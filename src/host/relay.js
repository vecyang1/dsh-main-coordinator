/**
 * Delivery relay: watches turns of dispatched threads and wakes the Main
 * Coordinator with a compact report when a dispatched turn ends.
 *
 * Everything here is in-memory for the lifetime of the host process. If the
 * host restarts while a dispatched turn is running, that report is lost; the
 * coordinator can still inspect the thread with mc_read_thread / mc_thread_status.
 */
import { clip, createUserMessage, oneLine, textOf } from './message.js'
import { describeReasonDetail, statusLabel } from './transcript.js'

const REPORT_MAX_CHARS = 1200
const OUTBOX_DEBOUNCE_MS = 900
const RETRY_MS = 4000
const MAX_DELIVERY_ATTEMPTS = 5
const PENDING_TTL_MS = 2 * 60 * 60 * 1000

/**
 * @typedef {{
 *   messageId: string,
 *   title?: string,
 *   workspaceTitle?: string,
 *   dispatchedAt: number,
 *   mode?: string,
 * }} PendingRecord
 *
 * @typedef {{
 *   turn?: number | string,
 *   messageIds: Set<string>,
 *   claimedIds: Set<string>,
 *   text: string,
 *   placeholder: boolean,
 * }} OpenTurn
 *
 * @typedef {{
 *   id: number,
 *   sessionId: string,
 *   title: string,
 *   workspaceTitle: string,
 *   outcome: 'completed' | 'failed',
 *   summary: string,
 *   attempts: number,
 * }} ReportEntry
 */

/**
 * @param {{
 *   ctx: any,
 *   getCoordinatorId: () => string | undefined,
 *   logger?: (message: string) => void,
 *   board?: any,
 * }} options
 */
export function createRelay({ ctx, getCoordinatorId, logger = () => {}, board = undefined }) {
  /** @type {Map<string, Map<string, PendingRecord>>} */
  const pending = new Map()
  /** @type {Map<string, OpenTurn>} */
  const openTurns = new Map()
  /** @type {ReportEntry[]} */
  const outbox = []
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  let flushing = false
  let closed = false
  let seq = 0

  /**
   * @param {string} sessionId
   * @returns {Map<string, PendingRecord>}
   */
  function pendingOf(sessionId) {
    let map = pending.get(sessionId)
    if (map === undefined) {
      map = new Map()
      pending.set(sessionId, map)
    }
    return map
  }

  /**
   * Remember a message id before delivering it. A record only settles when a
   * turn actually consumes that message id, so unrelated human turns do not
   * produce a report.
   *
   * @param {string} sessionId
   * @param {PendingRecord} record
   */
  function track(sessionId, record) {
    // Never relay a report back into the coordinator itself: a turn of the
    // coordinator must not be treated as a dispatched worker turn.
    if (sessionId === getCoordinatorId()) return
    pendingOf(sessionId).set(record.messageId, record)
    try {
      board?.open({
        messageId: record.messageId,
        sessionId,
        title: record.title ?? '',
        workspaceTitle: record.workspaceTitle ?? '',
        task: record.task ?? '',
        mode: record.mode ?? '',
        dispatchedAt: record.dispatchedAt ?? Date.now(),
      })
    } catch (error) {
      logger(`dsh-main-coordinator: 派发看板记录失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * @param {string} sessionId
   * @param {string} messageId
   */
  function untrack(sessionId, messageId) {
    const map = pending.get(sessionId)
    if (map === undefined) return
    const removed = map.delete(messageId)
    if (map.size === 0) pending.delete(sessionId)
    if (removed) {
      try {
        board?.cancel(messageId)
      } catch (error) {
        logger(`dsh-main-coordinator: 派发看板取消失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * @param {string} sessionId
   * @returns {OpenTurn}
   */
  function ensureTurn(sessionId) {
    let turn = openTurns.get(sessionId)
    if (turn === undefined) {
      turn = { turn: undefined, messageIds: new Set(), claimedIds: new Set(), text: '', placeholder: true }
      openTurns.set(sessionId, turn)
    }
    return turn
  }

  /**
   * Fold turn events for every session. Cheap: most events fall through.
   *
   * @param {{id?: string} | undefined} session
   * @param {any} event
   */
  function observeEvent(session, event) {
    if (closed) return
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return
    switch (event?.type) {
      case 'turn/start': {
        const existing = openTurns.get(sessionId)
        const turnNo = event.data?.turn
        if (existing !== undefined && existing.placeholder) {
          existing.placeholder = false
          if (turnNo !== undefined) existing.turn = turnNo
          existing.text = ''
        } else {
          openTurns.set(sessionId, {
            turn: turnNo,
            messageIds: new Set(),
            claimedIds: new Set(),
            text: '',
            placeholder: false,
          })
        }
        return
      }
      case 'user/message': {
        const id = event.data?.id
        if (typeof id !== 'string') return
        const records = pending.get(sessionId)
        if (records === undefined || !records.has(id)) return
        ensureTurn(sessionId).messageIds.add(id)
        return
      }
      case 'assistant/message': {
        const turn = openTurns.get(sessionId)
        if (turn === undefined) return
        const text = textOf(event.data?.message?.content)
        // Empty content (the host also emits it for an empty response) must not
        // overwrite the answer already folded for this turn.
        if (text.trim() !== '') turn.text = text
        return
      }
      case 'turn/end': {
        const turn = openTurns.get(sessionId)
        openTurns.delete(sessionId)
        if (turn === undefined) return
        settleTurn(sessionId, turn, event.data?.reason ?? {})
        return
      }
      default:
        return
    }
  }

  /**
   * `agent/inbox/claimed` tells us which message a turn took even when the turn
   * fails before it becomes a persisted user/message event (blocked / error in
   * pre-step). Only ids we actually delivered are remembered.
   *
   * @param {{agent?: any, message?: any, turn?: number}} [payload]
   */
  function observeClaim(payload) {
    if (closed) return
    const agent = payload?.agent
    const sessionId = typeof agent?.id === 'string' ? agent.id : agent?.session?.id
    const id = payload?.message?.id
    if (typeof sessionId !== 'string' || typeof id !== 'string') return
    const records = pending.get(sessionId)
    if (records === undefined || !records.has(id)) return
    const turn = ensureTurn(sessionId)
    if (turn.turn === undefined && typeof payload?.turn === 'number') turn.turn = payload.turn
    turn.claimedIds.add(id)
  }

  /**
   * @param {string} sessionId
   * @param {OpenTurn} turn
   * @param {any} reason
   */
  function settleTurn(sessionId, turn, reason) {
    if (sessionId === getCoordinatorId()) return
    const records = pending.get(sessionId)
    if (records === undefined || records.size === 0) return
    const consumed = new Set([...turn.messageIds, ...turn.claimedIds])
    for (const id of consumed) {
      const record = records.get(id)
      if (record === undefined) continue
      records.delete(id)
      const answer = turn.text.trim()
      if (reason?.kind === 'completed') {
        const summary = answer !== '' ? answer : '（本轮已完成，但没有文本输出）'
        board?.settle(record.messageId, 'done', summary)
        enqueue({
          sessionId,
          title: record.title ?? '',
          workspaceTitle: record.workspaceTitle ?? '',
          outcome: 'completed',
          summary,
        })
      } else {
        const detail = describeReasonDetail(reason)
        const label = statusLabel(typeof reason?.kind === 'string' ? reason.kind : undefined)
        const tail = answer !== '' ? `\n失败前最后的助手输出：${clip(answer, 500)}` : ''
        const summary = `${label}${detail !== '' ? `：${detail}` : ''}${tail}`
        board?.settle(record.messageId, 'failed', summary)
        enqueue({
          sessionId,
          title: record.title ?? '',
          workspaceTitle: record.workspaceTitle ?? '',
          outcome: 'failed',
          summary,
        })
      }
    }
    const now = Date.now()
    for (const [id, record] of records) {
      if (now - record.dispatchedAt > PENDING_TTL_MS) {
        records.delete(id)
        try {
          board?.expire(id)
        } catch (error) {
          logger(`dsh-main-coordinator: 派发看板过期记录失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (records.size === 0) pending.delete(sessionId)
  }

  /**
   * A session was disposed while a dispatched turn was pending. The host will
   * not emit turn/end for it, so settle everything still pending as failed
   * instead of leaving the coordinator waiting forever.
   *
   * @param {{agent?: any}} [payload]
   */
  function notifyDisposed(payload) {
    if (closed) return
    const agent = payload?.agent
    const sessionId = typeof agent?.id === 'string' ? agent.id : agent?.session?.id
    if (typeof sessionId !== 'string') return
    openTurns.delete(sessionId)
    const records = pending.get(sessionId)
    if (records === undefined || records.size === 0) return
    pending.delete(sessionId)
    const summary = '目标会话在任务完成前被销毁或关闭（可能被归档、卸载或宿主重启）；本轮没有正常结束。可用 mc_thread_status / mc_read_thread 确认后重新派发。'
    for (const record of records.values()) {
      try {
        board?.settle(record.messageId, 'failed', summary)
      } catch (error) {
        logger(`dsh-main-coordinator: 派发看板标记失败状态出错：${error instanceof Error ? error.message : String(error)}`)
      }
      enqueue({
        sessionId,
        title: record.title ?? '',
        workspaceTitle: record.workspaceTitle ?? '',
        outcome: 'failed',
        summary,
      })
    }
  }

  /**
   * @param {{sessionId: string, title: string, workspaceTitle: string, outcome: 'completed' | 'failed', summary: string}} report
   */
  function enqueue(report) {
    seq += 1
    outbox.push({ ...report, id: seq, attempts: 0 })
    schedule(OUTBOX_DEBOUNCE_MS)
  }

  /**
   * @param {number} delay
   */
  function schedule(delay) {
    if (closed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }

  async function flush() {
    if (closed || flushing || outbox.length === 0) return
    const coordinatorId = getCoordinatorId()
    if (typeof coordinatorId !== 'string' || coordinatorId === '') return
    const controller = ctx.get('sessionController')
    if (controller === undefined) {
      dropAll('sessionController 服务不可用')
      return
    }
    flushing = true
    try {
      let agent
      try {
        const resolved = await controller.resolveAgent(coordinatorId)
        if (resolved?.error !== undefined) throw resolved.error
        agent = resolved?.agent ?? (typeof resolved?.followup === 'function' ? resolved : undefined)
        if (agent === undefined) throw new Error('resolveAgent 未返回 agent')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        for (const entry of outbox) entry.attempts += 1
        const keep = []
        for (const entry of outbox) {
          if (entry.attempts >= MAX_DELIVERY_ATTEMPTS) {
            logger(`dsh-main-coordinator: 回报投递失败，已放弃（线程 ${entry.sessionId}）：${message}`)
          } else {
            keep.push(entry)
          }
        }
        outbox.length = 0
        outbox.push(...keep)
        if (outbox.length > 0 && !closed) schedule(RETRY_MS)
        return
      }

      const batch = outbox.splice(0, outbox.length)
      const text = composeReportMessage(batch)
      try {
        agent.followup(createUserMessage([{ type: 'text', text }], { kind: 'user' }))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        for (const entry of batch) entry.attempts += 1
        for (const entry of batch) {
          if (entry.attempts < MAX_DELIVERY_ATTEMPTS) outbox.push(entry)
          else logger(`dsh-main-coordinator: 回报投递失败，已放弃（线程 ${entry.sessionId}）：${message}`)
        }
        if (outbox.length > 0 && !closed) schedule(RETRY_MS)
        return
      }
      if (outbox.length > 0) schedule(OUTBOX_DEBOUNCE_MS)
    } finally {
      flushing = false
    }
  }

  /**
   * @param {string} reason
   */
  function dropAll(reason) {
    if (outbox.length > 0) logger(`dsh-main-coordinator: 丢弃 ${outbox.length} 条未投递回报：${reason}`)
    outbox.length = 0
  }

  /**
   * Subscribe to host events. The host ignores listener return values, and a
   * throw here would only surface in host logs — catch and log locally.
   */
  function subscribe() {
    const disposers = [
      ctx.on('session/event', (session, event) => {
        try {
          observeEvent(session, event)
        } catch (error) {
          logger(`dsh-main-coordinator: observeEvent 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }),
      ctx.on('agent/inbox/claimed', (payload) => {
        try {
          observeClaim(payload)
        } catch (error) {
          logger(`dsh-main-coordinator: observeClaim 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }),
      ctx.on('agent/disposed', (payload) => {
        try {
          notifyDisposed(payload)
        } catch (error) {
          logger(`dsh-main-coordinator: notifyDisposed 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {
          // best effort
        }
      }
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      outbox.length = 0
      openTurns.clear()
      pending.clear()
    }
  }

  return {
    track,
    untrack,
    subscribe,
    hasPending: (sessionId) => (pending.get(sessionId)?.size ?? 0) > 0,
    pendingCount: () => {
      let total = 0
      for (const map of pending.values()) total += map.size
      return total
    },
    /** test hooks */
    observeEvent,
    observeClaim,
    notifyDisposed,
    flush,
  }
}

/**
 * Compose the single user message that wakes the coordinator with one or more
 * finished report entries.
 *
 * @param {ReportEntry[]} entries
 * @returns {string}
 */
export function composeReportMessage(entries) {
  const lines = []
  lines.push(`【线程回报】你派发的任务有了新结果（共 ${entries.length} 条，自动通知，无需用户转述）。`)
  entries.forEach((entry, index) => {
    const outcome = entry.outcome === 'completed' ? '成功' : '失败'
    const title = oneLine(entry.title || '（未命名）', 120)
    const workspace = entry.workspaceTitle ? oneLine(entry.workspaceTitle, 60) : '未知工作区'
    lines.push('')
    lines.push(`— [${index + 1}/${entries.length}] 《${title}》 · ${outcome} · ${entry.sessionId} · 工作区：${workspace}`)
    lines.push(`摘要：${clip(entry.summary.trim(), REPORT_MAX_CHARS)}`)
  })
  lines.push('')
  lines.push('处理建议：成功→纳入汇总，必要时追问或追加任务；失败→判断是否用 mc_send_message 纠偏或换线程重派；需要用户决定的事→向用户提出具体选项。可以用 mc_read_thread 读取目标线程的完整回合。')
  return lines.join('\n')
}
