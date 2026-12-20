/**
 * Dispatch board: a durable ledger of what the Main Coordinator dispatched and
 * how each dispatched turn ended.
 *
 * The relay owns the truthful lifecycle — a task is only settled when its
 * message is actually consumed by a turn (see relay.js). This store only keeps
 * the last few dozen rows so the coordinator's UI can show "进行中 / 已完成"
 * at a glance, across host restarts. It is not a source of truth for the
 * coordinator's work: the threads themselves are.
 *
 * Data lives at `$DSH_HOME/main-coordinator/board.json`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const VERSION = 2
const MAX_FINISHED = 80
const MAX_TASK_CHARS = 600
const MAX_SUMMARY_CHARS = 1200
const INTERRUPTED_SUMMARY = '宿主重启或插件重载前没有收到本轮回报（中断）；任务可能已经完成，可用 mc_read_thread 确认。'
const EXPIRED_SUMMARY = '派发后长时间没有产生可追踪的回合（消息可能没有送达或回合从未开始）。'

/** @param {unknown} value */
function asText(value) {
  return typeof value === 'string' ? value : ''
}

/** @param {string} value @param {number} limit */
function clipText(value, limit) {
  const text = value.trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * @param {unknown} raw
 * @returns {any | undefined}
 */
function normalizeTask(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const entry = /** @type {Record<string, any>} */ (raw)
  const messageId = asText(entry.messageId)
  const sessionId = asText(entry.sessionId)
  if (messageId === '' || sessionId === '') return undefined
  const status = entry.status === 'running' || entry.status === 'done' || entry.status === 'failed' ? entry.status : 'failed'
  const reported = typeof entry.reported === 'boolean'
    ? entry.reported
    // Rows written before `reported` existed were assumed delivered, except
    // the old "interrupted" rows: those are exactly the ones we never managed
    // to report, so a recovery scan should look at them again.
    : status === 'running' ? false : asText(entry.summary) !== INTERRUPTED_SUMMARY
  const task = {
    messageId,
    sessionId,
    title: asText(entry.title),
    workspaceTitle: asText(entry.workspaceTitle),
    task: clipText(asText(entry.task), MAX_TASK_CHARS),
    mode: asText(entry.mode),
    dispatchedAt: Number.isFinite(entry.dispatchedAt) ? entry.dispatchedAt : 0,
    status,
    summary: clipText(asText(entry.summary), MAX_SUMMARY_CHARS),
    reported,
  }
  if (Number.isFinite(entry.finishedAt)) task.finishedAt = entry.finishedAt
  return task
}

/**
 * @param {{
 *   filePath: string,
 *   now?: () => number,
 *   logger?: (message: string) => void,
 * }} options
 */
export function createBoard({ filePath, now = () => Date.now(), logger = () => {} }) {
  if (typeof filePath !== 'string' || filePath === '') throw new Error('dsh-main-coordinator: createBoard 需要 filePath')

  /** @type {Array<any>} */
  let tasks = []

  function load() {
    let parsed
    try {
      if (!existsSync(filePath)) return
      parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    } catch (error) {
      logger(`dsh-main-coordinator: 读取派发看板失败（将从空看板开始）：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const raw = Array.isArray(parsed?.tasks) ? parsed.tasks : []
    tasks = raw.map(normalizeTask).filter((entry) => entry !== undefined)
    // A running row is NOT failed here any more: the relay restores its pending
    // records from this ledger and runs a recovery scan that checks the session
    // record to find out whether the dispatched turn ended while the plugin was
    // away (see relay.js recover()).
  }

  function save() {
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const temp = `${filePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify({ version: VERSION, tasks }, null, 2)}\n`, 'utf8')
      renameSync(temp, filePath)
    } catch (error) {
      logger(`dsh-main-coordinator: 保存派发看板失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function prune() {
    const finished = tasks.filter((task) => task.status !== 'running' && task.reported !== false).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    if (finished.length <= MAX_FINISHED) return false
    const keep = new Set(finished.slice(0, MAX_FINISHED).map((task) => task.messageId))
    const before = tasks.length
    tasks = tasks.filter((task) => task.status === 'running' || task.reported === false || keep.has(task.messageId))
    return tasks.length !== before
  }

  /**
   * Remember a dispatched message. Called by the relay right before delivery;
   * the row stays "running" until the relay settles it or the dispatch fails.
   * @param {{ messageId: string, sessionId: string, title?: string, workspaceTitle?: string, task?: string, mode?: string, dispatchedAt?: number }} record
   */
  function open(record) {
    if (record === null || typeof record !== 'object') return
    if (typeof record.messageId !== 'string' || record.messageId === '') return
    if (typeof record.sessionId !== 'string' || record.sessionId === '') return
    if (tasks.some((task) => task.messageId === record.messageId)) return
    tasks.push({
      messageId: record.messageId,
      sessionId: record.sessionId,
      title: asText(record.title),
      workspaceTitle: asText(record.workspaceTitle),
      task: clipText(asText(record.task), MAX_TASK_CHARS),
      mode: asText(record.mode),
      dispatchedAt: Number.isFinite(record.dispatchedAt) ? record.dispatchedAt : now(),
      status: 'running',
      summary: '',
      reported: false,
    })
    prune()
    save()
  }

  /**
   * Settle a running row once its dispatched turn ended.
   * @param {string} messageId
   * @param {'done' | 'failed'} status
   * @param {string} summary
   */
  function settle(messageId, status, summary) {
    const task = tasks.find((entry) => entry.messageId === messageId)
    if (task === undefined || task.status !== 'running') return
    task.status = status === 'done' ? 'done' : 'failed'
    task.finishedAt = now()
    task.summary = clipText(asText(summary), MAX_SUMMARY_CHARS)
    task.reported = false
    prune()
    save()
  }

  /**
   * Re-settle a row from a recovery scan: allowed for a running row or for an
   * unreported one (e.g. an old "interrupted" row) even though it already has a
   * finished status. Rows the coordinator was already told about are never
   * rewritten.
   * @param {string} messageId
   * @param {'done' | 'failed'} status
   * @param {string} summary
   */
  function recover(messageId, status, summary) {
    const task = tasks.find((entry) => entry.messageId === messageId)
    if (task === undefined) return
    if (task.status !== 'running' && task.reported !== false) return
    task.status = status === 'done' ? 'done' : 'failed'
    task.finishedAt = now()
    task.summary = clipText(asText(summary), MAX_SUMMARY_CHARS)
    task.reported = false
    prune()
    save()
  }

  /**
   * A recovery scan found the dispatched turn still in flight: put the row back
   * into the running state so live tracking can settle it when it ends.
   * @param {string} messageId
   */
  function reopen(messageId) {
    const task = tasks.find((entry) => entry.messageId === messageId)
    if (task === undefined || task.status === 'running') return
    task.status = 'running'
    task.summary = ''
    task.reported = false
    delete task.finishedAt
    save()
  }

  /**
   * Mark finished rows as delivered to the coordinator. Persisting this closes
   * the crash window between "settled" and "report handed to the coordinator".
   * @param {string[]} messageIds
   */
  function markReported(messageIds) {
    const ids = new Set(Array.isArray(messageIds) ? messageIds : [])
    let changed = false
    for (const task of tasks) {
      if (task.reported === true || !ids.has(task.messageId)) continue
      task.reported = true
      changed = true
    }
    if (changed) save()
  }

  /** Finished rows whose report has not been delivered yet. */
  function unreported() {
    return tasks.filter((task) => task.status !== 'running' && task.reported === false).map((task) => ({ ...task }))
  }

  /**
   * A dispatch failed before delivery: never show it as running.
   * @param {string} messageId
   */
  function cancel(messageId) {
    const index = tasks.findIndex((entry) => entry.messageId === messageId && entry.status === 'running')
    if (index === -1) return
    tasks.splice(index, 1)
    save()
  }

  /**
   * The session was disposed before its dispatched turn ended.
   * @param {string} sessionId
   * @param {string} summary
   */
  function failSession(sessionId, summary) {
    let changed = false
    for (const task of tasks) {
      if (task.sessionId !== sessionId || task.status !== 'running') continue
      task.status = 'failed'
      task.finishedAt = now()
      task.summary = clipText(summary, MAX_SUMMARY_CHARS)
      changed = true
    }
    if (!changed) return
    prune()
    save()
  }

  /**
   * A pending dispatch outlived its usefulness without ever being consumed.
   * @param {string} messageId
   */
  function expire(messageId) {
    settle(messageId, 'failed', EXPIRED_SUMMARY)
  }

  /** @returns {Array<any>} */
  function list() {
    return tasks.map((task) => ({ ...task }))
  }

  load()

  return { open, settle, cancel, failSession, expire, list, recover, reopen, markReported, unreported }
}

export { INTERRUPTED_SUMMARY, EXPIRED_SUMMARY }
