/**
 * Small message / text helpers shared by the host modules.
 * Kept free of any DeepSeek Harness import so the plugin runs from a plain
 * profile `link:` install with no dependency resolution of its own.
 */
import { randomUUID } from 'node:crypto'

/**
 * Build a persisted user message. Shape matches what the host writes for a
 * normal human prompt: `{ id, role: 'user', content, source }`.
 *
 * @param {Array<{type: 'text', text: string}>} content
 * @param {{kind: string, [key: string]: unknown}} [source]
 * @param {string} [id]
 * @returns {Readonly<{id: string, role: 'user', content: Array<{type: 'text', text: string}>, source: object}>}
 */
export function createUserMessage(content, source = { kind: 'user' }, id = randomUUID()) {
  return Object.freeze({ id, role: 'user', content, source })
}

/**
 * Extract plain text from a message content value (string or block array).
 *
 * @param {unknown} content
 * @param {string} [separator]
 * @returns {string}
 */
export function textOf(content, separator = '\n') {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join(separator)
}

/**
 * Trim to at most `max` characters, marking the cut explicitly.
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function clip(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (!Number.isFinite(max) || max <= 0) return ''
  if (value.length <= max) return value
  if (max <= 1) return value.slice(0, max)
  return `${value.slice(0, max - 1)}…`
}

/**
 * Collapse whitespace/newlines for a single-line listing.
 *
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function oneLine(text, max = 160) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  const flat = value.replace(/\s+/g, ' ').trim()
  return max > 0 ? clip(flat, max) : flat
}

/**
 * Human-readable relative time (zh-CN), falling back to a date for old items.
 *
 * @param {number | undefined} ms
 * @param {number} [now]
 * @returns {string}
 */
export function relTime(ms, now = Date.now()) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '时间未知'
  const diff = now - ms
  if (diff < 0) {
    const ahead = Math.abs(diff)
    if (ahead < 60_000) return '刚刚'
    if (ahead < 3_600_000) return `${Math.round(ahead / 60_000)} 分钟后`
    return formatStamp(ms)
  }
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return formatStamp(ms)
}

const STAMP = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

/**
 * Absolute time in Asia/Shanghai, e.g. `2026/12/19 03:57`.
 *
 * @param {number | Date} ms
 * @returns {string}
 */
export function formatStamp(ms) {
  const date = ms instanceof Date ? ms : new Date(ms)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return STAMP.format(date)
}

/**
 * Normalise the many shapes a stored title can arrive in.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function titleText(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const candidate = /** @type {{title?: unknown, value?: unknown}} */ (value)
    if (typeof candidate.title === 'string') return candidate.title
    if (typeof candidate.value === 'string') return candidate.value
    if (candidate.value !== null && typeof candidate.value === 'object') {
      const inner = /** @type {{title?: unknown}} */ (candidate.value)
      if (typeof inner.title === 'string') return inner.title
    }
  }
  return ''
}
