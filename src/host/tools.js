/**
 * mc_* tools: the Main Coordinator's console over every workspace and thread.
 *
 * The host runs one Main Coordinator thread (pinned). It is a dispatcher, not
 * a worker: the tool gate restricts it to these mc_* tools only (see
 * index.js), so it can read threads and dispatch work but cannot touch files,
 * run commands, use the web or spawn subagents itself.
 *
 * Every function here is lazy: services are looked up at call time through
 * ctx.get(...) so a missing optional plugin degrades to a readable error
 * instead of crashing the host at load time.
 */
import { resolve } from 'node:path'
import { buildThreadDigest, clampInt, describeReasonDetail, foldTurns, statusLabel } from './transcript.js'
import { clip, createUserMessage, formatStamp, oneLine, relTime } from './message.js'

export const TOOL_NAMES = [
  'mc_layout',
  'mc_list_workspaces',
  'mc_list_threads',
  'mc_search_threads',
  'mc_thread_status',
  'mc_read_thread',
  'mc_send_message',
  'mc_spawn_thread',
  'mc_wait_threads',
]

const LIST_LIMIT_DEFAULT = 50
const LIST_LIMIT_MAX = 200
const SEARCH_LIMIT_DEFAULT = 15
const SEARCH_LIMIT_MAX = 40
const STATUS_MAX = 16
const WAIT_MAX_SECONDS = 240
const MESSAGE_MAX = 20000

/** @param {unknown} value */
function errorMessage(value) {
  if (value instanceof Error) return value.message
  if (value !== null && typeof value === 'object' && typeof (/** @type {any} */ (value).message) === 'string') {
    return /** @type {any} */ (value).message
  }
  return String(value)
}

/**
 * @param {string} code
 * @param {any} error
 */
function describeRemoteError(code, error) {
  const message = errorMessage(error)
  const hint = {
    'session/not-found': '目标会话不存在或已被删除。',
    'session/writer-held': '目标会话正被另一个进程占用（例如另一个 DSH 实例）。',
    'session/agent-busy': '目标会话被 subagent 路由占用，暂时不能直接派发。',
    'gateway/internal': '宿主内部错误。',
  }[code]
  return `${code}${hint ? `（${hint}）` : ''}${message ? `：${message}` : ''}`
}

/** @param {unknown} value */
function normalizeText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * @param {any} value
 * @returns {number}
 */
function timeOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** @param {{running?: boolean}} thread */
function stateLabel(thread) {
  return thread.running === true ? '运行中' : '空闲'
}

/**
 * @param {any} workspace
 * @returns {string}
 */
function workspaceId(workspace) {
  return typeof workspace?.id === 'string' ? workspace.id : String(workspace?.id ?? workspace?.workspaceId ?? '')
}

/**
 * Resolve a workspace reference (exact id / title / path, then unique partial).
 *
 * @param {any[]} workspaces
 * @param {string} ref
 */
function resolveWorkspace(workspaces, ref) {
  const raw = ref.trim()
  if (raw === '') throw new Error('workspace 不能为空字符串')
  const lower = raw.toLowerCase()
  const exact = workspaces.filter((ws) => workspaceId(ws) === raw
    || normalizeText(ws.title) === normalizeText(raw)
    || normalizeText(ws.path) === lower
    || normalizeText(ws.path).endsWith(`/${lower}`))
  if (exact.length === 1) return exact[0]
  const partial = workspaces.filter((ws) => workspaceId(ws).startsWith(raw)
    || normalizeText(ws.title).includes(normalizeText(raw))
    || normalizeText(ws.path).includes(lower))
  if (partial.length === 1) return partial[0]
  if (partial.length === 0 && exact.length === 0) {
    throw new Error(`没有匹配的工作区：${ref}。可用工作区见 mc_list_workspaces。`)
  }
  const candidates = (exact.length > 0 ? exact : partial).slice(0, 8)
    .map((ws) => `  · ${ws.title || '（未命名）'} · ${workspaceId(ws)} · ${ws.path || '（无路径）'}`).join('\n')
  throw new Error(`工作区“${ref}”匹配到多个，请用更精确的名称、路径或 id：\n${candidates}`)
}

/**
 * Resolve a target thread by session id (exact or unique prefix) or by title
 * (optionally restricted to a workspace).
 *
 * @param {any[]} threads
 * @param {{session_id?: string, title?: string, workspace?: string}} ref
 */
function resolveThread(threads, ref) {
  const sessionId = typeof ref.session_id === 'string' ? ref.session_id.trim() : ''
  const title = typeof ref.title === 'string' ? ref.title.trim() : ''
  const workspaceRef = typeof ref.workspace === 'string' && ref.workspace.trim() !== '' ? ref.workspace.trim() : ''

  if (sessionId !== '') {
    const exact = threads.find((t) => t.sessionId === sessionId)
    if (exact !== undefined) return exact
    const prefixed = threads.filter((t) => t.sessionId.startsWith(sessionId))
    if (prefixed.length === 1) return prefixed[0]
    if (prefixed.length > 1) {
      throw new Error(`session_id “${sessionId}”是多个线程的前缀：\n${prefixed.slice(0, 8).map((t) => `  · 《${t.title || '（未命名）'}》 · ${t.sessionId}`).join('\n')}\n请给出完整 id。`)
    }
    // Unknown to the catalog: let resolveAgent decide (may be a brand-new/hidden session).
    return {
      sessionId,
      title: '',
      workspaceId: '',
      workspaceTitle: '',
      workspacePath: '',
      running: false,
      archived: false,
      updatedAt: 0,
      unknown: true,
    }
  }

  if (title === '') {
    throw new Error('需要 session_id 或 title 之一来指定线程。可先用 mc_list_threads / mc_search_threads 查找。')
  }

  let pool = threads.filter((t) => t.origin !== 'subagent' && t.origin !== 'side')
  if (workspaceRef !== '') {
    const ws = resolveWorkspace([...new Map(threads.filter((t) => t.workspaceId).map((t) => [t.workspaceId, {
      id: t.workspaceId, title: t.workspaceTitle, path: t.workspacePath,
    }])).values()], workspaceRef)
    const id = workspaceId(ws)
    pool = pool.filter((t) => t.workspaceId === id)
  }
  const wanted = normalizeText(title)
  let matches = pool.filter((t) => normalizeText(t.title) === wanted)
  if (matches.length === 0) matches = pool.filter((t) => normalizeText(t.title).includes(wanted))
  if (matches.length === 1) return matches[0]
  if (matches.length === 0) {
    throw new Error(`没有标题匹配“${title}”${workspaceRef ? `（工作区 ${workspaceRef}）` : ''}的线程。用 mc_list_threads / mc_search_threads 找准确标题或 session_id。`)
  }
  throw new Error(`标题“${title}”匹配到 ${matches.length} 个线程，请改用 session_id 或加 workspace 限定：\n${matches.slice(0, 10).map((t) => `  · 《${t.title || '（未命名）'}》 · ${t.sessionId} · ${t.workspaceTitle || '未分组'}${t.archived ? ' · 已归档' : ''}`).join('\n')}`)
}

/**
 * @param {string} text
 * @param {number} [max]
 */
function truncateTail(text, max = 400) {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `…${trimmed.slice(trimmed.length - max)}`
}

/**
 * @param {{ctx: any, state: {coordinatorId?: string}, relay: any, logger?: (message: string) => void}} deps
 */
export function createTools({ ctx, state, relay, logger = () => {}, coordinatorDir = '' }) {
  /**
   * The coordinator's private home directory is NOT a workspace: worker
   * threads must never be created inside it (see index.js).
   * @param {any} ws
   */
  function isCoordinatorWorkspace(ws) {
    if (ws === undefined || ws === null) return false
    if (typeof coordinatorDir === 'string' && coordinatorDir !== '' && typeof ws.path === 'string' && ws.path !== '') {
      try {
        if (resolve(ws.path) === resolve(coordinatorDir)) return true
      } catch {
        // fall through to the title check
      }
    }
    return normalizeText(ws.title) === normalizeText('主协调台')
  }

  /**
   * @returns {{registry: any, controller: any, query: any}}
   */
  function requireServices() {
    const registry = ctx.get('workspaceRegistry')
    const controller = ctx.get('sessionController')
    if (registry === undefined || controller === undefined) {
      throw new Error('mc_*: 工作区服务不可用（需要 workspaceRegistry 与 sessionController 服务）')
    }
    return { registry, controller, query: ctx.get('sessionQuery') }
  }

  /**
   * sessionController.list() returns `{ items }`; tolerate a plain array too.
   * @param {any} controller
   */
  async function listSummaries(controller) {
    // sessionController.list(request, signal): the host threads the signal
    // through its persistence reads, so give it a bounded one.
    const listed = await controller.list({}, AbortSignal.timeout(20000))
    if (Array.isArray(listed)) return listed
    if (Array.isArray(listed?.items)) return listed.items
    return []
  }

  async function buildCatalog() {
    const { registry, controller, query } = requireServices()
    const workspaces = registry.list() ?? []
    const summaries = await listSummaries(controller)
    const wsBySession = new Map()
    for (const ws of workspaces) {
      const sessions = ws.sessionIds ?? []
      for (const sid of sessions) wsBySession.set(sid, ws)
    }
    const archivedRaw = registry.archivedSessionIds
    let archived = new Set()
    try {
      archived = archivedRaw instanceof Set ? archivedRaw : new Set(archivedRaw ? Array.from(archivedRaw) : [])
    } catch {
      archived = new Set()
    }
    const ids = [...new Set(summaries.map((s) => s.sessionId))]
    /** @type {Map<string, string>} */
    const titles = new Map()
    if (query !== undefined && typeof query.readTitleSnapshots === 'function' && ids.length > 0) {
      try {
        const observations = await query.readTitleSnapshots(ids)
        for (const obs of Array.isArray(observations) ? observations : []) {
          if (obs?.status !== 'fulfilled') continue
          const value = obs.value
          const sid = value?.session?.id ?? value?.sessionId
          const raw = value?.title
          const text = typeof raw === 'string' ? raw : raw?.title
          if (typeof sid === 'string' && typeof text === 'string' && text.trim() !== '') titles.set(sid, text.trim())
        }
      } catch (error) {
        logger(`dsh-main-coordinator: readTitleSnapshots 失败：${errorMessage(error)}`)
      }
    }
    const threads = summaries.map((s) => {
      const ws = wsBySession.get(s.sessionId)
      return {
        sessionId: s.sessionId,
        title: titles.get(s.sessionId) ?? '',
        workspaceId: ws === undefined ? '' : workspaceId(ws),
        workspaceTitle: typeof ws?.title === 'string' ? ws.title : '',
        workspacePath: typeof ws?.path === 'string' ? ws.path : '',
        running: s.running === true,
        blank: s.blank === true,
        agentAvailable: s.agentAvailable === true,
        archived: archived.has(s.sessionId),
        origin: typeof s.origin === 'string' ? s.origin : undefined,
        updatedAt: timeOf(s.updatedAt),
      }
    })
    return { workspaces, threads }
  }

  /** @param {any} thread */
  function shortThreadLine(thread) {
    const label = thread.title || '（未命名）'
    const arch = thread.archived ? ' · 已归档' : ''
    const ws = thread.workspaceTitle ? ` · ${thread.workspaceTitle}` : ''
    return `《${oneLine(label, 100)}》 · ${thread.sessionId} · ${stateLabel(thread)}${ws}${arch} · ${relTime(thread.updatedAt)}`
  }

  /** @param {any} controller */
  async function liveSummaries(controller) {
    try {
      return await listSummaries(controller)
    } catch (error) {
      throw new Error(`无法读取线程列表：${errorMessage(error)}`)
    }
  }

  /**
   * String output shape accepted by the host tool registry.
   * @param {(args: any, value: any, exec: any) => string} renderText
   */
  function textOutput(renderText) {
    return {
      schema: { type: 'string' },
      render: (args, value) => [{ type: 'text', text: renderText(args, value) }],
    }
  }

  // ------------------------------------------------------------------
  // mc_layout
  // ------------------------------------------------------------------
  const layoutTool = {
    name: 'mc_layout',
    description: '主协调控制台概览：当前主协调线程、所有工作区与线程计数、正在运行的线程。开始一轮规划、拿到回报后判断全局时先调用它。只读，不唤醒任何线程。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => true,
    async execute() {
      const { workspaces, threads } = await buildCatalog()
      const coordId = typeof state.coordinatorId === 'string' ? state.coordinatorId : ''
      const ordinary = threads.filter((t) => t.origin !== 'subagent' && t.origin !== 'side' && !t.archived)
      const running = ordinary.filter((t) => t.running === true)
      const coord = coordId === '' ? undefined : threads.find((t) => t.sessionId === coordId)
      const lines = []
      lines.push('【主协调布局】')
      if (coord !== undefined) {
        lines.push(`主协调线程：《${oneLine(coord.title || '（未命名）', 100)}》 · ${coord.sessionId} · 工作区：${coord.workspaceTitle || '未分组'} · ${stateLabel(coord)} · 更新于 ${relTime(coord.updatedAt)}`)
      } else if (coordId !== '') {
        lines.push(`主协调线程：${coordId}（当前不在会话列表中，可能尚未创建或已被删除）`)
      } else {
        lines.push('主协调线程：尚未就绪')
      }
      lines.push(`工作区：${workspaces.length} 个 · 活动线程：${ordinary.length} 个（其中运行中 ${running.length} 个）`)
      if (workspaces.length > 0) {
        lines.push('工作区一览：')
        for (const ws of workspaces) {
          const id = workspaceId(ws)
          const mine = ordinary.filter((t) => t.workspaceId === id)
          const run = mine.filter((t) => t.running === true).length
          lines.push(`- ${ws.title || '（未命名）'} · ${mine.length} 个线程${run > 0 ? `（${run} 运行中）` : ''} · ${ws.path || ''}`)
        }
      }
      if (running.length > 0) {
        lines.push('正在运行的线程：')
        for (const t of running.slice(0, 14)) lines.push(`- ${shortThreadLine(t)}`)
        if (running.length > 14) lines.push(`…另有 ${running.length - 14} 个运行中的线程（用 mc_list_threads 查看）`)
      }
      lines.push('')
      lines.push('工作流：mc_list_threads / mc_search_threads 找线程 → mc_read_thread 读上下文 → mc_send_message 派发 → 回合结束自动收到【线程回报】（也可 mc_thread_status 查看状态、mc_wait_threads 等待）。')
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_list_workspaces
  // ------------------------------------------------------------------
  const listWorkspacesTool = {
    name: 'mc_list_workspaces',
    description: '列出所有工作区：名称、路径、id、线程数、运行中线程数、最近更新时间。只读。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => true,
    async execute() {
      const { workspaces, threads } = await buildCatalog()
      const lines = []
      lines.push(`工作区（${workspaces.length} 个）`)
      if (workspaces.length === 0) lines.push('（还没有工作区）')
      for (const ws of workspaces) {
        const id = workspaceId(ws)
        const mine = threads.filter((t) => t.workspaceId === id && t.origin !== 'subagent' && t.origin !== 'side')
        const ordinary = mine.filter((t) => !t.archived)
        const run = ordinary.filter((t) => t.running === true).length
        const latest = ordinary.reduce((max, t) => Math.max(max, t.updatedAt), 0)
        lines.push('')
        lines.push(`▪ ${ws.title || '（未命名）'} · id：${id}`)
        lines.push(`  路径：${ws.path || '（无）'}`)
        lines.push(`  线程：${ordinary.length} 个${run > 0 ? `（${run} 运行中）` : ''}${mine.length > ordinary.length ? ` · ${mine.length - ordinary.length} 已归档` : ''} · 最近更新：${latest > 0 ? relTime(latest) : '未知'}`)
      }
      lines.push('')
      lines.push('提示：用工作区标题或 id 传给 mc_list_threads 的 workspace 参数；跨工作区找东西用 mc_search_threads。')
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_list_threads
  // ------------------------------------------------------------------
  const listThreadsTool = {
    name: 'mc_list_threads',
    description: '按工作区列出线程（标题、session id、运行中/空闲、更新时间）。默认列出全部工作区的活动线程（不含归档）。只读，不唤醒线程。',
    parameters: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '可选：只列这个工作区（标题、路径或 id，支持唯一部分匹配）。省略则列出全部工作区。' },
        include_archived: { type: 'boolean', description: '可选：是否包含已归档线程（默认 false）。' },
        limit: { type: 'integer', description: `可选：最多返回多少个线程（默认 ${LIST_LIMIT_DEFAULT}，最大 ${LIST_LIMIT_MAX}）。超出时会提示剩余数量。` },
      },
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => true,
    async execute(args) {
      if (args?.workspace !== undefined && typeof args.workspace !== 'string') throw new Error('mc_list_threads: workspace 必须是字符串')
      if (args?.limit !== undefined && !Number.isInteger(args.limit)) throw new Error('mc_list_threads: limit 必须是整数')
      const { workspaces, threads } = await buildCatalog()
      const includeArchived = args?.include_archived === true
      const limit = clampInt(args?.limit, 1, LIST_LIMIT_MAX, LIST_LIMIT_DEFAULT)
      let picked = threads.filter((t) => t.origin !== 'subagent' && t.origin !== 'side')
      let wsFilter
      if (typeof args?.workspace === 'string' && args.workspace.trim() !== '') {
        wsFilter = resolveWorkspace(workspaces, args.workspace)
        const id = workspaceId(wsFilter)
        picked = picked.filter((t) => t.workspaceId === id)
      }
      if (!includeArchived) picked = picked.filter((t) => t.archived !== true)
      picked.sort((a, b) => b.updatedAt - a.updatedAt)
      const total = picked.length
      const shown = picked.slice(0, limit)
      const lines = []
      const groups = wsFilter !== undefined ? [wsFilter] : workspaces
      lines.push(`线程列表：共 ${total} 个${includeArchived ? '（含归档）' : '（不含归档）'}${wsFilter !== undefined ? ` · 工作区：${wsFilter.title || '（未命名）'}` : ''}${total > shown.length ? ` · 先显示最近更新的 ${shown.length} 个` : ''}`)
      let any = false
      for (const ws of groups) {
        const id = workspaceId(ws)
        const mine = shown.filter((t) => t.workspaceId === id)
        if (mine.length === 0) continue
        any = true
        lines.push('')
        lines.push(`▸ ${ws.title || '（未命名）'}（${id}）· 路径：${ws.path || '（无）'}`)
        for (const t of mine) lines.push(`  - 《${oneLine(t.title || '（未命名）', 110)}》 · ${t.sessionId} · ${stateLabel(t)}${t.blank ? ' · 空会话' : ''} · ${relTime(t.updatedAt)}${t.archived ? ' · 已归档' : ''}${t.origin === 'side' || t.origin === 'subagent' ? ` · ${t.origin}` : ''}`)
      }
      const ungrouped = shown.filter((t) => t.workspaceId === '' || !groups.some((ws) => workspaceId(ws) === t.workspaceId))
      if (ungrouped.length > 0) {
        any = true
        lines.push('')
        lines.push('▸ 未归入任何工作区')
        for (const t of ungrouped) lines.push(`  - 《${oneLine(t.title || '（未命名）', 110)}》 · ${t.sessionId} · ${stateLabel(t)} · ${relTime(t.updatedAt)}`)
      }
      if (!any) {
        lines.push('')
        lines.push('（这个范围内没有线程）')
      }
      if (total > shown.length) {
        lines.push('')
        lines.push(`还有 ${total - shown.length} 个线程未显示：用 workspace 限定范围，或提高 limit。跨工作区找特定主题用 mc_search_threads。`)
      }
      if (!includeArchived) lines.push('')
      lines.push('下一步：用 mc_read_thread 读某个线程的最近回合；用 mc_send_message 派发（session_id 必填时优先用完整 id）。')
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_search_threads
  // ------------------------------------------------------------------
  const searchThreadsTool = {
    name: 'mc_search_threads',
    description: '跨工作区搜索线程：按对话内容全文检索（若宿主启用会话搜索）或按标题匹配，返回命中的线程与片段。不唤醒线程，不修改任何线程。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词或短语（字面匹配）。空字符串会用标题搜索。' },
        workspace: { type: 'string', description: '可选：只在这个工作区内搜索（标题、路径或 id）。' },
        limit: { type: 'integer', description: `可选：最多返回多少条（默认 ${SEARCH_LIMIT_DEFAULT}，最大 ${SEARCH_LIMIT_MAX}）。` },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => true,
    async execute(args) {
      if (typeof args?.query !== 'string' || args.query.trim() === '') throw new Error('mc_search_threads: query 不能为空')
      if (args?.workspace !== undefined && typeof args.workspace !== 'string') throw new Error('mc_search_threads: workspace 必须是字符串')
      const limit = clampInt(args?.limit, 1, SEARCH_LIMIT_MAX, SEARCH_LIMIT_DEFAULT)
      const query = args.query.trim()
      const { registry, controller, query: sessionQuery } = requireServices()
      const workspaces = registry.list() ?? []
      let wsId = ''
      if (typeof args?.workspace === 'string' && args.workspace.trim() !== '') wsId = workspaceId(resolveWorkspace(workspaces, args.workspace))
      const catalog = await buildCatalog()
      const byId = new Map(catalog.threads.map((t) => [t.sessionId, t]))

      /** @type {Array<{sessionId: string, snippet?: string, source: string}>} */
      let hits = []
      /** @type {string | undefined} */
      let note
      if (typeof controller.search === 'function') {
        try {
          // controller.search(query: string, signal: AbortSignal) — the signal is
          // mandatory (the host calls signal.throwIfAborted() before searching).
          const result = await controller.search({ query }, AbortSignal.timeout(20000))
          const items = Array.isArray(result?.items) ? result.items : []
          for (const item of items) {
            if (typeof item?.sessionId !== 'string') continue
            hits.push({ sessionId: item.sessionId, snippet: typeof item.snippet === 'string' ? item.snippet : '', source: '全文' })
          }
          if (result?.hasMore === true) note = '搜索结果已截断（还有更多命中）'
        } catch (error) {
          note = `全文搜索索引不可用（${errorMessage(error)}）`
          hits = []
        }
      } else {
        note = '宿主未提供会话搜索服务'
      }
      // Fallback: the deployment may keep the session-query index closed
      // (openAt: never), but sessionQuery.filterEvents still scans a session's
      // live/prepared log on demand. Scan the most recently active threads
      // within a bounded budget before falling back to title matching.
      if (hits.length === 0 && sessionQuery !== undefined && typeof sessionQuery.filterEvents === 'function') {
        const candidates = catalog.threads
          .filter((t) => t.archived !== true && t.origin !== 'subagent' && t.origin !== 'side' && (wsId === '' || t.workspaceId === wsId))
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        const maxScan = wsId === '' ? 24 : 40
        const budgetEnd = Date.now() + 9000
        let scanned = 0
        for (const t of candidates.slice(0, maxScan)) {
          if (Date.now() > budgetEnd) break
          scanned += 1
          try {
            const docs = await sessionQuery.filterEvents(t.sessionId, [
              { kind: 'type', values: ['user/message', 'assistant/message'] },
              { kind: 'surface', values: ['current'] },
              { kind: 'text', text: query },
            ])
            if (Array.isArray(docs) && docs.length > 0) {
              const first = docs[0]
              hits.push({
                sessionId: t.sessionId,
                snippet: typeof first?.text === 'string' ? first.text : '',
                source: '内容',
                matches: docs.length,
              })
            }
          } catch {
            // unreadable session logs must not break the whole search
          }
          if (hits.length >= limit) break
        }
        if (scanned > 0) note = `${note !== undefined ? `${note}；` : ''}已改为扫描最近更新的 ${scanned} 个线程的对话内容（宿主全文索引关闭时）`
      }
      if (hits.length === 0) {
        const wanted = normalizeText(query)
        note = note === undefined ? '以下为标题匹配结果' : `${note}；以下为标题匹配结果`
        const local = catalog.threads.filter((t) => t.origin !== 'subagent' && t.origin !== 'side'
          && (normalizeText(t.title).includes(wanted)
            || normalizeText(t.workspaceTitle).includes(wanted)
            || normalizeText(t.workspacePath).includes(wanted)))
        hits = local.map((t) => ({ sessionId: t.sessionId, source: '标题' }))
      }
      // Filter to known threads in the requested workspace, hiding archived.
      hits = hits.filter((hit) => {
        const t = byId.get(hit.sessionId)
        return t !== undefined && t.archived !== true && t.origin !== 'subagent' && t.origin !== 'side'
          && (wsId === '' || t.workspaceId === wsId)
      })
      const total = hits.length
      const shown = hits.slice(0, limit)
      const lines = []
      lines.push(`搜索“${clip(query, 80)}”${wsId !== '' ? ` · 工作区：${workspaces.find((w) => workspaceId(w) === wsId)?.title ?? wsId}` : ''} · 命中 ${total} 个线程${total > shown.length ? `（显示前 ${shown.length} 个）` : ''}`)
      if (note !== undefined) lines.push(`注：${note}`)
      lines.push('')
      if (shown.length === 0) {
        lines.push('（没有命中。试试更短的关键词、换同义词，或先用 mc_list_threads 看标题。）')
      }
      for (const hit of shown) {
        const t = byId.get(hit.sessionId)
        lines.push(`▪ 《${oneLine(t?.title || '（未命名）', 110)}》 · ${hit.sessionId} · ${stateLabel(t ?? {})} · ${t?.workspaceTitle || '未分组'} · ${relTime(t?.updatedAt ?? 0)} · 命中来源：${hit.source}`)
        if (typeof hit.snippet === 'string' && hit.snippet.trim() !== '') lines.push(`    片段：${oneLine(hit.snippet, 300)}`)
      }
      lines.push('')
      lines.push('下一步：mc_read_thread(session_id) 读命中的线程；要派发用 mc_send_message。')
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_thread_status
  // ------------------------------------------------------------------
  const threadStatusTool = {
    name: 'mc_thread_status',
    description: '查看线程状态摘要：运行中/空闲、最近回合的结局、最近一条用户消息与助手输出的开头、是否有正在等待回报的派发。不传 session_ids 时显示所有运行中的线程与主协调线程。只读。',
    parameters: {
      type: 'object',
      properties: {
        session_ids: {
          type: 'array',
          items: { type: 'string' },
          description: `可选：最多 ${STATUS_MAX} 个 session id 或唯一前缀。省略时查看运行中的线程 + 主协调线程。`,
        },
      },
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => true,
    async execute(args) {
      if (args?.session_ids !== undefined && (!Array.isArray(args.session_ids) || args.session_ids.some((x) => typeof x !== 'string'))) {
        throw new Error('mc_thread_status: session_ids 必须是字符串数组')
      }
      const { controller, query } = requireServices()
      const catalog = await buildCatalog()
      const byId = new Map(catalog.threads.map((t) => [t.sessionId, t]))
      /** @type {string[]} */
      let ids = []
      if (Array.isArray(args?.session_ids) && args.session_ids.length > 0) {
        if (args.session_ids.length > STATUS_MAX) throw new Error(`mc_thread_status: 一次最多 ${STATUS_MAX} 个 session id`)
        ids = args.session_ids.map((raw) => {
          if (raw.startsWith('session-')) {
            const hit = resolveThread(catalog.threads, { session_id: raw })
            return hit.sessionId
          }
          return resolveThread(catalog.threads, { session_id: raw }).sessionId
        })
      } else {
        ids = catalog.threads.filter((t) => t.running === true).map((t) => t.sessionId)
        if (typeof state.coordinatorId === 'string' && state.coordinatorId !== '' && !ids.includes(state.coordinatorId)) ids.unshift(state.coordinatorId)
        if (ids.length === 0) {
          return '当前没有运行中的线程，主协调线程也未登记。用 mc_list_threads 查看全部线程。'
        }
      }
      const unique = [...new Set(ids)]
      const lines = ['【线程状态】']
      for (const id of unique) {
        const t = byId.get(id)
        lines.push('')
        if (t === undefined) {
          lines.push(`▪ ${id}（不在当前会话列表中）`)
          continue
        }
        const pending = relay.hasPending(id)
        lines.push(`▪ 《${oneLine(t.title || '（未命名）', 110)}》 · ${t.sessionId}`)
        lines.push(`  工作区：${t.workspaceTitle || '未分组'}${t.workspacePath ? `（${t.workspacePath}）` : ''} · ${stateLabel(t)} · 更新于 ${t.updatedAt > 0 ? `${relTime(t.updatedAt)}（${formatStamp(t.updatedAt)}）` : '未知'}`)
        lines.push(`  回报：${pending ? '有已派发消息等待结果，回合结束后会自动通知' : '没有等待回报的派发'}${pending && t.running !== true ? '（目标当前空闲，可能刚被唤醒、宿主的回合状态尚未刷新）' : ''}`)
        try {
          const snapshot = await query.readSession(id)
          const turns = foldTurns(snapshot?.events)
          if (turns.length === 0) {
            lines.push('  最近回合：无（还没有对话）')
          } else {
            const last = turns[turns.length - 1]
            const label = last.ended === false ? '进行中（回合尚未结束）' : statusLabel(last.reason)
            const detail = last.ended && last.reason !== 'completed' ? describeReasonDetail({ message: last.detail }) : ''
            lines.push(`  最近回合：#${last.turn ?? turns.length} · ${label}${detail !== '' ? ` · ${oneLine(detail, 160)}` : ''}${turns.length > 1 ? `（共 ${turns.length} 个回合）` : ''}`)
            if (last.user.length > 0) lines.push(`  最近用户：${oneLine(truncateTail(last.user[last.user.length - 1], 160), 200)}`)
            if (last.assistant !== '') lines.push(`  最近助手：${oneLine(truncateTail(last.assistant, 260), 280)}`)
            else lines.push('  最近助手：（还没有文本输出）')
          }
        } catch (error) {
          lines.push(`  最近回合：读取失败（${errorMessage(error)}）`)
        }
      }
      lines.push('')
      lines.push('要读完整回合用 mc_read_thread；要继续派发用 mc_send_message。')
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_read_thread
  // ------------------------------------------------------------------
  const readThreadTool = {
    name: 'mc_read_thread',
    description: '读取某个线程的最近对话回合（用户消息、助手输出、工具调用次数、回合终止状态）。用于在派发前了解上下文，或在收到回报后核对细节。不唤醒线程。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '目标线程的 session id（完整或唯一前缀）。' },
        turns: { type: 'integer', description: '可选：读取最近多少个回合（默认 4，最大 12）。' },
        max_chars: { type: 'integer', description: '可选：返回文本的字符预算（默认 12000）。' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => true,
    async execute(args) {
      if (typeof args?.session_id !== 'string' || args.session_id.trim() === '') throw new Error('mc_read_thread: session_id 不能为空')
      if (args?.turns !== undefined && !Number.isInteger(args.turns)) throw new Error('mc_read_thread: turns 必须是整数')
      if (args?.max_chars !== undefined && !Number.isInteger(args.max_chars)) throw new Error('mc_read_thread: max_chars 必须是整数')
      const { query } = requireServices()
      if (query === undefined) throw new Error('mc_read_thread: 宿主未启用 sessionQuery，无法读取会话记录')
      const catalog = await buildCatalog()
      const t = resolveThread(catalog.threads, { session_id: args.session_id })
      const id = t.sessionId
      let snapshot
      try {
        snapshot = await query.readSession(id)
      } catch (error) {
        throw new Error(`mc_read_thread: 读取会话 ${id} 失败：${errorMessage(error)}`)
      }
      let title = t.title
      if (title === '') {
        try {
          const raw = await query.readTitleSnapshot?.(id)
          const rt = raw?.title
          if (typeof rt === 'string') title = rt
          else if (typeof rt?.title === 'string') title = rt.title
        } catch {
          // optional
        }
      }
      const header = snapshot?.session?.header ?? snapshot?.session ?? {}
      const turns = foldTurns(snapshot?.events)
      const meta = {
        sessionId: id,
        title,
        workspaceTitle: t.workspaceTitle,
        workspacePath: t.workspacePath || (typeof header.cwd === 'string' ? header.cwd : ''),
        running: t.running,
        updatedAt: t.updatedAt || timeOf(header.updatedAt),
      }
      const digest = buildThreadDigest(meta, turns, { maxTurns: clampInt(args?.turns, 1, 12, 4), maxChars: clampInt(args?.max_chars, 800, 30000, 12000) })
      const note = turns.length === 0 && snapshot?.inheritedEventCount ? `\n\n（此会话继承了 ${snapshot.inheritedEventCount} 条父会话事件，未在当前回合中展开。）` : ''
      const pending = relay.hasPending(id) ? '\n回报：这个线程有已派发消息等待结果；它结束时会自动通知你。' : ''
      return `${digest}${note}${pending}`
    },
  }

  // ------------------------------------------------------------------
  // mc_send_message
  // ------------------------------------------------------------------
  const sendMessageTool = {
    name: 'mc_send_message',
    description: '向任意工作区的任意线程派发消息/任务/追问。默认 steer：目标空闲时立即开一轮；目标忙时在它下一步并入当前回合。followup：排到目标下一回合。目标回合结束（成功或失败）后，主协调线程会自动收到【线程回报】。只能发给其它线程，不能发给自己。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '目标线程的 session id（完整或唯一前缀）。与 title 二选一；两个都给时按 session_id。' },
        title: { type: 'string', description: '目标线程标题（精确或唯一部分匹配，大小写不敏感）。与 session_id 二选一。' },
        workspace: { type: 'string', description: '可选：配合 title 限定工作区（标题、路径或 id）。' },
        message: { type: 'string', description: '发给目标线程的正文。自包含：目标线程看不到你的上下文，写清背景、要做的事、验收标准与边界。' },
        mode: { type: 'string', enum: ['steer', 'followup'], description: '可选：steer（默认，下一步注入；空闲立即开工、忙时并入当前回合同步处理）或 followup（排到目标下一回合）。' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (typeof args?.message !== 'string' || args.message.trim() === '') throw new Error('mc_send_message: message 不能为空')
      if (args.message.length > MESSAGE_MAX) throw new Error(`mc_send_message: message 过长（${args.message.length} 字符，上限 ${MESSAGE_MAX}）`)
      if (args?.session_id !== undefined && typeof args.session_id !== 'string') throw new Error('mc_send_message: session_id 必须是字符串')
      if (args?.title !== undefined && typeof args.title !== 'string') throw new Error('mc_send_message: title 必须是字符串')
      if (args?.workspace !== undefined && typeof args.workspace !== 'string') throw new Error('mc_send_message: workspace 必须是字符串')
      const mode = args?.mode ?? 'steer'
      if (mode !== 'steer' && mode !== 'followup') throw new Error('mc_send_message: mode 只能是 steer 或 followup')
      const { controller } = requireServices()
      const catalog = await buildCatalog()
      const target = resolveThread(catalog.threads, {
        session_id: args?.session_id,
        title: args?.session_id === undefined ? args?.title : undefined,
        workspace: args?.workspace,
      })
      const callerId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      if (target.sessionId === callerId) {
        throw new Error('mc_send_message: 不能向调用中的线程自身派发。要派人做别的事，选另一个线程。')
      }
      if (typeof state.coordinatorId === 'string' && target.sessionId === state.coordinatorId) {
        throw new Error('mc_send_message: 不能向主协调线程自身派发（那会形成自我唤醒循环）。')
      }
      let resolved
      try {
        resolved = await controller.resolveAgent(target.sessionId)
      } catch (error) {
        throw new Error(`mc_send_message: 无法解析目标线程 ${target.sessionId}：${errorMessage(error)}`)
      }
      if (resolved?.error !== undefined) {
        const code = typeof resolved.error.code === 'string' ? resolved.error.code : ''
        throw new Error(`mc_send_message: 无法向目标线程 ${target.sessionId} 派发：${describeRemoteError(code, resolved.error)}`)
      }
      const agent = resolved?.agent
      if (agent === undefined || typeof agent.steer !== 'function' || typeof agent.followup !== 'function') {
        throw new Error(`mc_send_message: 宿主没有返回可投递的 agent（${target.sessionId}）`)
      }
      const wasIdle = agent.status === 'idle'
      const message = createUserMessage([{ type: 'text', text: args.message }], { kind: 'user' })
      relay.track(target.sessionId, {
        messageId: message.id,
        title: target.title,
        workspaceTitle: target.workspaceTitle,
        dispatchedAt: Date.now(),
        mode,
      })
      try {
        if (mode === 'steer') agent.steer(message)
        else agent.followup(message)
      } catch (error) {
        relay.untrack(target.sessionId, message.id)
        throw new Error(`mc_send_message: 投递失败（${target.sessionId}）：${errorMessage(error)}`)
      }
      const titleText = target.title || '（未命名）'
      const lines = []
      lines.push(`已派发 → 《${oneLine(titleText, 120)}》 · ${target.sessionId}`)
      lines.push(`工作区：${target.workspaceTitle || '未分组'} · 投递模式：${mode === 'steer' ? 'steer（下一步注入）' : 'followup（下一回合）'} · 派发时状态：${wasIdle ? '空闲，将立即开始新一轮' : '运行中，消息会并入它的执行流程'}`)
      lines.push(`任务：${clip(args.message.trim(), 500)}`)
      lines.push(`回报：目标本轮结束（成功或失败）时，你会自动收到一条【线程回报】。不用轮询；需要等待可调用 mc_wait_threads。`)
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_spawn_thread
  // ------------------------------------------------------------------
  const spawnThreadTool = {
    name: 'mc_spawn_thread',
    description: '在指定工作区新建一个线程并立即向它派发首条任务（本轮结束后自动收到【线程回报】）。用于没有现成合适线程、或需要并行开新战线时。workspace 用名称/路径/id 指定；省略时自动落到最近更新的真实工作区（绝不会建在主协调目录里；主协调线程是唯一的，没有“主协调台工作区”）。可选 title 设置初始标题（不写则宿主按首条消息自动命名）。',
    parameters: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '可选：目标工作区（名称、路径或 id）。省略时自动选择最近更新的真实工作区；选不到时会报错，需要用 mc_list_workspaces 查看后指定。' },
        title: { type: 'string', description: '可选：新线程标题（最长 80 字符）。省略时由宿主根据首条消息自动命名。' },
        message: { type: 'string', description: '首条任务消息。自包含：目标线程看不到你与用户的对话，写清目标、背景、验收标准、边界与要回报什么。' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (typeof args?.message !== 'string' || args.message.trim() === '') throw new Error('mc_spawn_thread: message 不能为空')
      if (args.message.length > MESSAGE_MAX) throw new Error(`mc_spawn_thread: message 过长（${args.message.length} 字符，上限 ${MESSAGE_MAX}）`)
      if (args?.workspace !== undefined && typeof args.workspace !== 'string') throw new Error('mc_spawn_thread: workspace 必须是字符串')
      if (args?.title !== undefined && typeof args.title !== 'string') throw new Error('mc_spawn_thread: title 必须是字符串')
      const title = typeof args?.title === 'string' ? args.title.trim() : ''
      if (title.length > 80) throw new Error('mc_spawn_thread: title 最长 80 字符')
      const { registry, controller } = requireServices()
      const workspaces = registry.list() ?? []
      const usable = workspaces.filter((w) => !isCoordinatorWorkspace(w))
      let ws
      if (typeof args?.workspace === 'string' && args.workspace.trim() !== '') {
        ws = resolveWorkspace(workspaces, args.workspace)
        if (isCoordinatorWorkspace(ws)) {
          throw new Error('mc_spawn_thread: 主协调台只属于主协调线程，不能在其中新建线程；请用 mc_list_workspaces 查一个真实工作区并用 workspace 指定。')
        }
      } else {
        // No explicit workspace: pick the most recently updated real workspace.
        ws = [...usable].sort((a, b) => timeOf(b?.updatedAt) - timeOf(a?.updatedAt))[0]
      }
      if (ws === undefined) throw new Error('mc_spawn_thread: 还没有可用的真实工作区（主协调目录不算）；请先用 mc_list_workspaces 查看工作区，用 workspace 参数指定，或先让用户添加工作区。')
      if (typeof controller.create !== 'function') throw new Error('mc_spawn_thread: 宿主不支持创建会话（sessionController.create 不可用）')
      const created = await controller.create({ workspaceId: workspaceId(ws) })
      const sessionId = created?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') throw new Error('mc_spawn_thread: 宿主没有返回新会话 id')
      const callerId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      if (sessionId === callerId) throw new Error('mc_spawn_thread: 新线程 id 与调用者相同，拒绝投递。')
      if (title !== '' && typeof controller.rename === 'function') {
        try {
          await controller.rename({ sessionId, title })
        } catch (error) {
          logger(`dsh-main-coordinator: 新线程标题设置失败：${errorMessage(error)}`)
        }
      }
      let resolved
      try {
        resolved = await controller.resolveAgent(sessionId)
      } catch (error) {
        throw new Error(`mc_spawn_thread: 新线程已创建（${sessionId}），但无法解析 agent：${errorMessage(error)}`)
      }
      if (resolved?.error !== undefined) {
        const code = typeof resolved.error.code === 'string' ? resolved.error.code : ''
        throw new Error(`mc_spawn_thread: 新线程已创建（${sessionId}），但无法解析 agent：${describeRemoteError(code, resolved.error)}`)
      }
      const agent = resolved?.agent
      if (agent === undefined || typeof agent.steer !== 'function' || typeof agent.followup !== 'function') {
        throw new Error(`mc_spawn_thread: 新线程已创建（${sessionId}），但宿主没有返回可投递的 agent`)
      }
      const message = createUserMessage([{ type: 'text', text: args.message }], { kind: 'user' })
      relay.track(sessionId, {
        messageId: message.id,
        title,
        workspaceTitle: typeof ws.title === 'string' ? ws.title : '',
        dispatchedAt: Date.now(),
        mode: 'steer',
      })
      try {
        agent.steer(message)
      } catch (error) {
        relay.untrack(sessionId, message.id)
        throw new Error(`mc_spawn_thread: 新线程已创建（${sessionId}），但投递失败：${errorMessage(error)}`)
      }
      const lines = []
      lines.push(`已新建并派发 → 《${oneLine(title || '（待自动命名）', 120)}》 · ${sessionId}`)
      lines.push(`工作区：${ws.title || '（未命名）'} · 投递模式：steer（立即开始首轮）`)
      lines.push(`任务：${clip(args.message.trim(), 500)}`)
      lines.push('回报：它本轮结束（成功或失败）时，你会自动收到一条【线程回报】。不用轮询；需要等待可调用 mc_wait_threads。')
      return lines.join('\n')
    },
  }

  // ------------------------------------------------------------------
  // mc_wait_threads
  // ------------------------------------------------------------------
  const waitThreadsTool = {
    name: 'mc_wait_threads',
    description: '等待一个或多个线程完成当前回合（运行中状态消失且没有等待回报的派发），最多等待若干秒。通常不需要：回报会自动送达。需要在一个回合内按顺序衔接下一步（A 完成后马上用结果派发 B）时使用。',
    parameters: {
      type: 'object',
      properties: {
        session_ids: { type: 'array', items: { type: 'string' }, description: '可选：要等待的 session id 或唯一前缀。省略时等待所有有派发等待回报的线程。' },
        timeout_seconds: { type: 'integer', description: `可选：最长等待秒数（默认 120，最大 ${WAIT_MAX_SECONDS}）。` },
      },
      additionalProperties: false,
    },
    output: textOutput((_args, value) => value),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (args?.session_ids !== undefined && (!Array.isArray(args.session_ids) || args.session_ids.some((x) => typeof x !== 'string'))) {
        throw new Error('mc_wait_threads: session_ids 必须是字符串数组')
      }
      const { controller } = requireServices()
      const timeoutSec = clampInt(args?.timeout_seconds, 1, WAIT_MAX_SECONDS, 120)
      let catalog = await buildCatalog()
      /** @type {string[]} */
      let ids = []
      if (Array.isArray(args?.session_ids) && args.session_ids.length > 0) {
        ids = args.session_ids.map((raw) => resolveThread(catalog.threads, { session_id: raw }).sessionId)
      } else {
        ids = catalog.threads.filter((t) => relay.hasPending(t.sessionId)).map((t) => t.sessionId)
      }
      const unique = [...new Set(ids)]
      if (unique.length === 0) return '当前没有等待中的派发，也没有可等待的线程。用 mc_thread_status 查看运行中的线程。'
      const started = Date.now()
      const deadline = started + timeoutSec * 1000
      const aborted = () => exec?.signal?.aborted === true
      let timedOut = true
      for (;;) {
        if (aborted()) {
          return `已取消等待（已等 ${Math.round((Date.now() - started) / 1000)} 秒）。目标线程仍在继续，回报仍会自动送达。`
        }
        const summaries = await liveSummaries(controller)
        const running = new Set(summaries.filter((s) => s.running === true).map((s) => s.sessionId))
        const stillRunning = unique.filter((id) => running.has(id))
        const pendingIds = unique.filter((id) => relay.hasPending(id))
        if (stillRunning.length === 0 && pendingIds.length === 0) {
          timedOut = false
          break
        }
        if (Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      // Re-read catalog once for updated statuses/titles.
      catalog = await buildCatalog()
      const byId = new Map(catalog.threads.map((t) => [t.sessionId, t]))
      const summaries = await liveSummaries(controller)
      const runningNow = new Set(summaries.filter((s) => s.running === true).map((s) => s.sessionId))
      const spent = Math.round((Date.now() - started) / 1000)
      const lines = []
      if (timedOut) {
        const pendingIds = unique.filter((id) => relay.hasPending(id) || runningNow.has(id))
        lines.push(`等待 ${spent} 秒后超时：还有 ${pendingIds.length} 个线程在运行或等待回报。报告会自动送达，不必重复等待。`)
        for (const id of pendingIds) lines.push(`- ${shortThreadLine(byId.get(id) ?? { sessionId: id, running: runningNow.has(id), updatedAt: 0 })}`)
      } else {
        lines.push(`等待完成（用了 ${spent} 秒）：${unique.length} 个目标线程都已结束本轮。`)
        for (const id of unique) {
          const t = byId.get(id)
          lines.push(`- ${t !== undefined ? shortThreadLine(t) : `${id} · 已结束`}`)
        }
        lines.push('各线程的【线程回报】会在片刻内进入你的收件箱；如果本回合还没看到，就等回报消息到达后再汇总。')
      }
      return lines.join('\n')
    },
  }

  return [
    layoutTool,
    listWorkspacesTool,
    listThreadsTool,
    searchThreadsTool,
    threadStatusTool,
    readThreadTool,
    sendMessageTool,
    spawnThreadTool,
    waitThreadsTool,
  ]
}
