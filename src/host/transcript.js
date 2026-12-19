/**
 * Pure transcript folding for mc_read_thread / mc_thread_status.
 * Events are the validated SessionEvent objects returned by sessionQuery.readSession.
 */
import { clip, formatStamp, relTime, textOf } from './message.js'

export const DEFAULT_READ_TURNS = 4
export const DEFAULT_READ_CHARS = 12000

/**
 * @typedef {{
 *   turn?: number | string,
 *   user: string[],
 *   assistant: string,
 *   toolCalls: number,
 *   reason?: string,
 *   detail?: string,
 *   ended: boolean,
 * }} FoldedTurn
 */

/**
 * Fold a session event stream into turns.
 *
 * - Only human prompts (source.kind === 'user') count as user text; host-injected
 *   context snapshots with another kind are ignored.
 * - The last non-empty assistant text in a turn is the turn's answer, matching
 *   what the host writes at the end of a step.
 *
 * @param {unknown} events
 * @returns {FoldedTurn[]}
 */
export function foldTurns(events) {
  /** @type {FoldedTurn[]} */
  const turns = []
  /** @type {FoldedTurn | undefined} */
  let cur
  const fresh = (turn) => ({ turn, user: [], assistant: '', toolCalls: 0, ended: false })

  for (const raw of Array.isArray(events) ? events : []) {
    if (raw === null || typeof raw !== 'object') continue
    const event = /** @type {{type?: string, data?: any}} */ (raw)
    switch (event.type) {
      case 'turn/start': {
        if (cur !== undefined) turns.push(cur)
        cur = fresh(event.data?.turn)
        break
      }
      case 'user/message': {
        if (cur === undefined) break
        const source = event.data?.source
        const kind = source !== null && typeof source === 'object' ? source.kind : undefined
        if (kind !== undefined && kind !== 'user') break
        const text = textOf(event.data?.content).trim()
        if (text !== '') cur.user.push(text)
        break
      }
      case 'assistant/message': {
        if (cur === undefined) break
        const text = textOf(event.data?.message?.content).trim()
        if (text !== '') cur.assistant = text
        break
      }
      case 'tool/call': {
        if (cur !== undefined) cur.toolCalls += 1
        break
      }
      case 'turn/end': {
        if (cur === undefined) {
          cur = fresh(event.data?.turn)
        }
        const reason = event.data?.reason
        cur.reason = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
        cur.detail = describeReasonDetail(reason)
        cur.ended = true
        turns.push(cur)
        cur = undefined
        break
      }
      default:
        break
    }
  }
  if (cur !== undefined) turns.push(cur)
  return turns
}

/**
 * Short, stable label for a turn/end reason.
 *
 * @param {string | undefined} kind
 * @returns {string}
 */
export function statusLabel(kind) {
  switch (kind) {
    case 'completed': return '完成'
    case 'aborted': return '已中止'
    case 'blocked': return '被阻止'
    case 'error': return '失败'
    case 'max-tokens': return '达到输出上限'
    case 'interrupted': return '被中断'
    case undefined: return '未知'
    default: return kind
  }
}

/**
 * @param {any} reason
 * @returns {string}
 */
export function describeReasonDetail(reason) {
  if (reason === null || reason === undefined) return ''
  const candidates = [
    reason.message,
    reason.error?.message,
    typeof reason.error === 'string' ? reason.error : undefined,
    typeof reason.reason === 'string' ? reason.reason : undefined,
    reason.detail,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return clip(value.trim(), 300)
  }
  return ''
}

/**
 * @param {FoldedTurn} turn
 * @param {number} index
 * @returns {string}
 */
export function renderTurn(turn, index) {
  const lines = []
  const state = turn.ended === false ? '进行中（回合尚未结束）' : statusLabel(turn.reason)
  lines.push(`### 回合 ${turn.turn ?? index + 1} · ${state}`)
  if (turn.user.length > 0) lines.push(`用户：${clip(turn.user.join('\n---\n'), 1800)}`)
  if (turn.assistant !== '') lines.push(`助手：${clip(turn.assistant, 4000)}`)
  if (turn.user.length === 0 && turn.assistant === '') lines.push('（本轮没有文本输出）')
  if (turn.toolCalls > 0) lines.push(`（本轮工具调用 ${turn.toolCalls} 次，细节已省略）`)
  if (turn.ended && turn.reason !== 'completed' && turn.detail) lines.push(`终止原因：${turn.detail}`)
  return lines.join('\n')
}

/**
 * Render the digest shown to the coordinator for one thread.
 *
 * @param {{
 *   sessionId: string,
 *   title?: string,
 *   workspaceTitle?: string,
 *   workspacePath?: string,
 *   running?: boolean,
 *   updatedAt?: number,
 * }} meta
 * @param {FoldedTurn[]} turns
 * @param {{maxTurns?: number, maxChars?: number, now?: number}} [options]
 * @returns {string}
 */
export function buildThreadDigest(meta, turns, options = {}) {
  const maxTurns = clampInt(options.maxTurns, 1, 12, DEFAULT_READ_TURNS)
  const maxChars = clampInt(options.maxChars, 800, 30000, DEFAULT_READ_CHARS)
  const chosen = turns.slice(-maxTurns)

  /** @type {string[]} */
  const blocks = []
  let budget = maxChars
  for (let i = chosen.length - 1; i >= 0; i -= 1) {
    const block = renderTurn(chosen[i], turns.length - chosen.length + i)
    if (block.length <= budget) {
      blocks.unshift(block)
      budget -= block.length + 2
    } else {
      if (blocks.length === 0) blocks.unshift(clip(block, budget))
      break
    }
  }
  const shown = blocks.length

  const header = [
    `线程：${meta.title || '（未命名）'}`,
    `会话 id：${meta.sessionId}`,
    `工作区：${meta.workspaceTitle || '（未知工作区）'}${meta.workspacePath ? ` · ${meta.workspacePath}` : ''}`,
    `状态：${meta.running ? '运行中' : '空闲'} · 最近更新：${relTime(meta.updatedAt, options.now)}${meta.updatedAt ? `（${formatStamp(meta.updatedAt)}）` : ''}`,
  ]
  if (turns.length === 0) {
    return [...header, '', '该线程还没有任何对话回合。'].join('\n')
  }
  header.push(`回合：共 ${turns.length} 个，以下显示最近 ${shown} 个（按时间正序）`)
  return [...header, '', ...blocks].join('\n\n')
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampInt(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}
