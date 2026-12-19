/**
 * Read-only Typert remote service for the dispatch board (host side).
 *
 * Mirrors the shape used by the official plugin remotes: a Cordis service
 * registered under a unique key, with the method list written on the
 * prototype under the stable protocol marker. The web client mounts a matching
 * descriptor (`client.js`) and calls `remote.mainCoordinator.board()` over the
 * official `/api` channel; no extra entitlement or transport is involved.
 *
 * The board is only the coordinator's dispatch ledger — workers never see this
 * service and the client only renders it inside the coordinator session.
 */
export const BOARD_REMOTE_SERVICE_KEY = 'dsh-main-coordinatorBoard'
export const BOARD_REMOTE_NAMESPACE = 'mainCoordinator'
export const BOARD_REMOTE_METHODS = Object.freeze(['board', 'meta'])

/** Stable marker string read by the host's SRC channel (not a package import). */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/** @param {Promise<any>} promise @param {number} ms */
function waitAtMost(promise, ms) {
  if (!(ms > 0)) return Promise.resolve()
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** A thread title starting with `d ` is the user's "done" mark (see AGENTS.md). */
export function isDoneTitle(title) {
  return typeof title === 'string' && title.trimStart().startsWith('d ')
}

/**
 * Turn the raw thread catalog + dispatch ledger into the small set of rows the
 * board renders: one row per ordinary thread with a state of `running`,
 * `done` or `idle`.
 *
 *  - `running`: the live session summary says the agent is working now.
 *  - `done`: the user marked the thread done (`d ` title prefix), or the last
 *    task the coordinator dispatched to it has settled (done or failed).
 *  - `idle`: everything else.
 *
 * Side/subagent/blank/archived threads and the coordinator itself are hidden.
 * Dispatch-ledger rows without a matching catalog thread are appended so a
 * just-dispatched task never disappears from the board.
 *
 * @param {any[]} threads catalog rows from tools.js buildCatalog()
 * @param {any[]} tasks dispatch ledger rows from board.list()
 * @param {string | null | undefined} coordinatorId
 */
export function classifyBoardThreads(threads, tasks, coordinatorId) {
  const taskRows = Array.isArray(tasks) ? tasks : []
  /** @type {Map<string, any>} */
  const latestBySession = new Map()
  for (const task of taskRows) {
    if (task === null || typeof task !== 'object' || typeof task.sessionId !== 'string') continue
    const prev = latestBySession.get(task.sessionId)
    const at = Number.isFinite(task.dispatchedAt) ? task.dispatchedAt : 0
    const prevAt = prev !== undefined && Number.isFinite(prev.dispatchedAt) ? prev.dispatchedAt : 0
    if (prev === undefined || at >= prevAt) latestBySession.set(task.sessionId, task)
  }

  /** @type {any[]} */
  const rows = []
  const seen = new Set()
  for (const t of Array.isArray(threads) ? threads : []) {
    if (t === null || typeof t !== 'object') continue
    const sessionId = t.sessionId
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId === coordinatorId) continue
    if (seen.has(sessionId)) continue
    if (t.archived === true) continue
    if (t.origin === 'subagent' || t.origin === 'side') continue
    if (t.blank === true) continue
    seen.add(sessionId)

    const title = typeof t.title === 'string' ? t.title : ''
    const latest = latestBySession.get(sessionId)
    const marked = isDoneTitle(title)
    const settled = latest !== undefined && (latest.status === 'done' || latest.status === 'failed')
    const state = t.running === true ? 'running' : (marked || settled ? 'done' : 'idle')
    rows.push({
      sessionId,
      title,
      workspaceId: typeof t.workspaceId === 'string' ? t.workspaceId : '',
      workspaceTitle: typeof t.workspaceTitle === 'string' ? t.workspaceTitle : '',
      state,
      markedDone: marked,
      failed: state === 'done' && !marked && latest?.status === 'failed',
      updatedAt: Number.isFinite(t.updatedAt) ? t.updatedAt : 0,
      task: typeof latest?.task === 'string' ? latest.task : '',
      summary: typeof latest?.summary === 'string' ? latest.summary : '',
      dispatchedAt: Number.isFinite(latest?.dispatchedAt) ? latest.dispatchedAt : 0,
      finishedAt: Number.isFinite(latest?.finishedAt) ? latest.finishedAt : 0,
    })
  }

  // Ledger rows whose thread is missing from the catalog (e.g. hidden or
  // archived between polls) still belong on the board while they exist.
  for (const [sessionId, latest] of latestBySession) {
    if (seen.has(sessionId) || sessionId === coordinatorId) continue
    const state = latest.status === 'running' ? 'running' : (latest.status === 'done' || latest.status === 'failed' ? 'done' : 'idle')
    rows.push({
      sessionId,
      title: typeof latest.title === 'string' ? latest.title : '',
      workspaceId: '',
      workspaceTitle: typeof latest.workspaceTitle === 'string' ? latest.workspaceTitle : '',
      state,
      markedDone: false,
      failed: state === 'done' && latest.status === 'failed',
      updatedAt: Number.isFinite(latest.finishedAt) ? latest.finishedAt : (Number.isFinite(latest.dispatchedAt) ? latest.dispatchedAt : 0),
      task: typeof latest.task === 'string' ? latest.task : '',
      summary: typeof latest.summary === 'string' ? latest.summary : '',
      dispatchedAt: Number.isFinite(latest.dispatchedAt) ? latest.dispatchedAt : 0,
      finishedAt: Number.isFinite(latest.finishedAt) ? latest.finishedAt : 0,
    })
  }
  return rows
}

/**
 * @param {{
 *   board: ReturnType<import('./board.js').createBoard>,
 *   getCoordinatorId: () => string | undefined,
 *   ctx: any,
 *   listThreads?: () => Promise<any[] | { threads?: any[] }>,
 *   catalogTtlMs?: number,
 *   catalogRetryMs?: number,
 *   catalogFirstWaitMs?: number,
 * }} options
 */
export function createBoardRemote({
  board,
  getCoordinatorId,
  ctx,
  listThreads,
  catalogTtlMs = 15_000,
  catalogRetryMs = 30_000,
  catalogFirstWaitMs = 1_000,
}) {
  if (board === undefined || typeof board.list !== 'function') {
    throw new Error('dsh-main-coordinator: createBoardRemote 需要 board')
  }

  /** @type {any[] | null} */
  let cachedThreads = null
  let cachedAt = 0
  let lastAttemptAt = 0
  /** @type {Promise<void> | null} */
  let catalogInFlight = null

  function refreshCatalog() {
    if (catalogInFlight !== null) return catalogInFlight
    let task
    task = (async () => {
      try {
        const catalog = await listThreads()
        cachedThreads = Array.isArray(catalog) ? catalog : (Array.isArray(catalog?.threads) ? catalog.threads : [])
        cachedAt = Date.now()
      } catch {
        // Keep the last good catalog (if any); the next call retries after the cooldown.
      } finally {
        if (catalogInFlight === task) catalogInFlight = null
      }
    })()
    catalogInFlight = task
    return task
  }

  /** @param {number} now */
  function maybeRefreshCatalog(now) {
    if (typeof listThreads !== 'function' || catalogInFlight !== null) return
    if (cachedThreads === null) {
      if (lastAttemptAt === 0 || now - lastAttemptAt >= catalogRetryMs) {
        lastAttemptAt = now
        void refreshCatalog()
      }
      return
    }
    if (now - cachedAt >= catalogTtlMs) {
      lastAttemptAt = now
      void refreshCatalog()
    }
  }

  class CoordinatorBoardRemote {
    constructor() {
      /** @type {any} */
      this.ledger = board
      this.typertRemote = {
        service: this,
        serviceKey: BOARD_REMOTE_SERVICE_KEY,
        namespace: BOARD_REMOTE_NAMESPACE,
      }
    }

    /**
     * Cheap identity probe so a non-coordinator session can decide to render
     * nothing without triggering the expensive thread catalog build.
     * @returns {{ coordinatorId: string | null, now: number }}
     */
    meta() {
      const coordinatorId = getCoordinatorId()
      return {
        coordinatorId: typeof coordinatorId === 'string' && coordinatorId !== '' ? coordinatorId : null,
        now: Date.now(),
      }
    }

    /**
     * Snapshot of the dispatch board. The client filters by coordinatorId so a
     * worker (or any other) session never shows the coordinator's board.
     * All threads across workspaces plus the dispatch ledger. The client
     * filters by coordinatorId so a worker (or any other) session never shows
     * the coordinator's board.
     * @returns {Promise<{ coordinatorId: string | null, tasks: Array<any>, threads: Array<any>, threadsUnavailable: boolean, now: number }>}
     */
    async board() {
      const coordinatorId = getCoordinatorId()
      const safeCoordinatorId = typeof coordinatorId === 'string' && coordinatorId !== '' ? coordinatorId : null
      const tasks = this.ledger.list()
      let rawThreads = []
      let threadsUnavailable = false
      if (typeof listThreads === 'function') {
        const now = Date.now()
        maybeRefreshCatalog(now)
        if (cachedThreads === null && catalogInFlight !== null) {
          await waitAtMost(catalogInFlight, catalogFirstWaitMs)
        }
        rawThreads = cachedThreads ?? []
        threadsUnavailable = cachedThreads === null
      }
      const classified = classifyBoardThreads(rawThreads, tasks, safeCoordinatorId)
      return {
        coordinatorId: safeCoordinatorId,
        tasks,
        threads: classified,
        threadsUnavailable,
        now: Date.now(),
      }
    }
  }

  Object.defineProperty(CoordinatorBoardRemote.prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze(BOARD_REMOTE_METHODS.map((method) => Object.freeze({
        method,
        invocation: Object.freeze({ kind: 'direct' }),
      }))),
    }),
  })

  const remote = new CoordinatorBoardRemote()
  ctx.provide(BOARD_REMOTE_SERVICE_KEY, remote)
  return remote
}
