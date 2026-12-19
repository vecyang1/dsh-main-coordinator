/**
 * dsh-main-coordinator
 *
 * One pinned "Main Coordinator" (主协调线程) that sees every workspace & thread
 * on this DSH instance. The user chats with this single window; it finds the
 * right thread, dispatches work with mc_send_message, and is woken by an
 * automatic 【线程回报】 when a dispatched turn ends.
 *
 * Wiring summary
 *  - register 8 mc_* tools (src/host/tools.js) on the global tool registry
 *  - inject a runtime system-prompt context only into the coordinator session
 *  - create the coordinator session once in a dedicated workspace and pin it
 *  - relay turn lifecycles to the coordinator (src/host/relay.js)
 *  - tool gate: the coordinator is restricted to the mc_* tools (it can only
 *    read and dispatch, never execute work itself); every other agent is
 *    denied the mc_* tools
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRelay } from './src/host/relay.js'
import { createTools, TOOL_NAMES } from './src/host/tools.js'
import { COORDINATOR_PROMPT } from './src/host/prompt.js'

export const name = 'dsh-main-coordinator'
// `systemPrompt` and `tools` are provided by the base bundle. Everything else
// (sessionController, workspaceRegistry, sessionQuery, agents) is looked up
// lazily through ctx.get() so profiles without web-app never hang.
export const inject = ['tools', 'systemPrompt']

const WORKSPACE_TITLE = '主协调台'
const COORDINATOR_TITLE = '主协调 · Main Coordinator'
const PROMPT_CONTEXT_NAME = 'dsh-main-coordinator:coordinator'
const PROMPT_CONTEXT_ORDER = 950

/** @param {Record<string, unknown>} env */
function resolveDshHome(env = process.env) {
  const fromEnv = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return fromEnv !== '' ? resolve(fromEnv) : join(homedir(), '.dsh')
}

export function apply(ctx) {
  const logger = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // never let logging break the host
    }
  }

  const home = resolveDshHome()
  const stateDir = join(home, 'main-coordinator')
  const stateFile = join(stateDir, 'state.json')
  const workspaceDir = join(stateDir, 'workspace')

  /** Runtime + persisted coordinator identity. */
  const state = {
    /** @type {string | undefined} */
    coordinatorId: undefined,
    /** @type {string | undefined} */
    workspaceId: undefined,
  }

  /** @returns {{coordinatorId?: string, workspaceId?: string, createdAt?: string}} */
  function readPersistedState() {
    try {
      if (!existsSync(stateFile)) return {}
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch (error) {
      logger(`dsh-main-coordinator: 读取状态文件失败（将重新初始化主协调线程）：${error instanceof Error ? error.message : String(error)}`)
      return {}
    }
  }

  function persistState() {
    try {
      mkdirSync(stateDir, { recursive: true })
      const payload = {
        version: 1,
        coordinatorId: state.coordinatorId,
        workspaceId: state.workspaceId,
        updatedAt: new Date().toISOString(),
      }
      writeFileSync(stateFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    } catch (error) {
      logger(`dsh-main-coordinator: 保存状态文件失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Publish the persisted coordinator identity before any agent can be created:
  // gateAgent() must be able to recognise a resumed coordinator (restrict it to
  // mc_*) and gate every other agent from the very first agent/created event.
  // ensureCoordinator() re-validates this identity moments later.
  {
    const persisted = readPersistedState()
    if (typeof persisted.coordinatorId === 'string' && persisted.coordinatorId !== '') {
      state.coordinatorId = persisted.coordinatorId
    }
  }

  /** @param {any} ws */
  function wsIdOf(ws) {
    return typeof ws?.id === 'string' ? ws.id : String(ws?.id ?? '')
  }

  /**
   * Find or create the dedicated workspace + coordinator session, pin it, and
   * publish the identity into `state`.
   */
  async function ensureCoordinator() {
    const registry = ctx.get('workspaceRegistry')
    const controller = ctx.get('sessionController')
    if (registry === undefined || controller === undefined) return false

    const persisted = readPersistedState()
    let workspaces = registry.list() ?? []
    /** @type {any} */
    let workspace = workspaces.find((w) => persisted.workspaceId !== undefined && wsIdOf(w) === persisted.workspaceId)
      ?? workspaces.find((w) => w.title === WORKSPACE_TITLE)

    const listed = await controller.list({})
    const summaries = Array.isArray(listed) ? listed : Array.isArray(listed?.items) ? listed.items : []
    const known = new Set(summaries.map((s) => s.sessionId))
    const archivedRaw = registry.archivedSessionIds
    const archived = new Set(archivedRaw ? Array.from(archivedRaw) : [])

    // Locate a reusable coordinator session: persisted id first, then title.
    let coordinatorId = ''
    if (typeof persisted.coordinatorId === 'string' && persisted.coordinatorId !== ''
      && (known.has(persisted.coordinatorId) || workspaces.some((w) => (w.sessionIds ?? []).includes(persisted.coordinatorId)))
      && !archived.has(persisted.coordinatorId)) {
      coordinatorId = persisted.coordinatorId
    }
    if (coordinatorId === '') {
      const query = ctx.get('sessionQuery')
      const pool = workspaces.flatMap((w) => (w.sessionIds ?? []).filter((id) => !archived.has(id) && known.has(id)))
      for (const id of pool) {
        try {
          const title = await query?.readTitle?.(id)
          if (title === COORDINATOR_TITLE) {
            coordinatorId = id
            break
          }
        } catch {
          // ignore per-session title read failure
        }
      }
    }

    if (coordinatorId !== '') {
      // Reuse it: make sure it lives in a workspace and stays pinned.
      const owner = workspaces.find((w) => (w.sessionIds ?? []).includes(coordinatorId))
      if (owner !== undefined) workspace = owner
      state.coordinatorId = coordinatorId
      state.workspaceId = workspace === undefined ? undefined : wsIdOf(workspace)
      try {
        await registry.pinSession(coordinatorId)
      } catch (error) {
        logger(`dsh-main-coordinator: 置顶主协调线程失败（继续）：${error instanceof Error ? error.message : String(error)}`)
      }
      persistState()
      await restrictResolvedCoordinator(controller, coordinatorId)
      logger(`dsh-main-coordinator: 复用主协调线程 ${coordinatorId}（${workspace?.title ?? '未分组'}）`)
      return true
    }

    // Create the dedicated workspace if needed.
    if (workspace === undefined) {
      mkdirSync(dirname(workspaceDir), { recursive: true })
      mkdirSync(workspaceDir, { recursive: true })
      try {
        workspace = await registry.create(workspaceDir, WORKSPACE_TITLE)
      } catch (error) {
        workspaces = registry.list() ?? []
        workspace = workspaces.find((w) => w.path === workspaceDir) ?? workspaces.find((w) => w.title === WORKSPACE_TITLE)
        if (workspace === undefined) throw error
      }
      logger(`dsh-main-coordinator: 已创建工作区「${WORKSPACE_TITLE}」：${workspaceDir}`)
    }

    // Create the coordinator session. Publish its id first so the tool gate
    // recognises it as the coordinator while its first agent/created fires.
    const sessionId = `session-${randomUUID()}`
    state.coordinatorId = sessionId
    state.workspaceId = wsIdOf(workspace)
    try {
      const created = await controller.create({ workspaceId: wsIdOf(workspace), sessionId })
      const finalId = typeof created?.sessionId === 'string' ? created.sessionId : sessionId
      if (finalId !== sessionId) {
        state.coordinatorId = finalId
      }
      try {
        await controller.rename({ sessionId: finalId, title: COORDINATOR_TITLE })
      } catch (error) {
        logger(`dsh-main-coordinator: 重命名主协调线程失败（继续）：${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        await registry.pinSession(finalId)
      } catch (error) {
        logger(`dsh-main-coordinator: 置顶主协调线程失败（继续）：${error instanceof Error ? error.message : String(error)}`)
      }
      persistState()
      logger(`dsh-main-coordinator: 已创建并置顶主协调线程 ${finalId}`)
      return true
    } catch (error) {
      state.coordinatorId = undefined
      persistState()
      logger(`dsh-main-coordinator: 创建主协调线程失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  // ------------------------------------------------------------------
  // Tools
  // ------------------------------------------------------------------
  const relay = createRelay({
    ctx,
    getCoordinatorId: () => state.coordinatorId,
    logger,
  })
  const tools = createTools({ ctx, state, relay, logger })
  for (const tool of tools) ctx.tools.register(tool)

  // ------------------------------------------------------------------
  // System prompt context: only the coordinator session sees it
  // ------------------------------------------------------------------
  ctx.effect(() => ctx.systemPrompt.context({
    name: PROMPT_CONTEXT_NAME,
    order: PROMPT_CONTEXT_ORDER,
    interpolate: false,
    required: true,
    text: (context) => {
      const sessionId = context?.agent?.id
      if (typeof sessionId !== 'string' || sessionId === '' || sessionId !== state.coordinatorId) return ''
      return COORDINATOR_PROMPT
    },
  }), 'dsh-main-coordinator: 主协调线程系统提示上下文')

  // ------------------------------------------------------------------
  // Relay subscriptions (turn reports -> coordinator)
  // ------------------------------------------------------------------
  ctx.effect(() => {
    const dispose = relay.subscribe()
    return () => dispose()
  }, 'dsh-main-coordinator: 线程回报订阅')

  // ------------------------------------------------------------------
  // Tool gate: the coordinator may only use the mc_* scheduling tools; every
  // other agent is denied them.
  // ------------------------------------------------------------------
  /** Coordinator agents already narrowed to the mc_* tools (restriction + guard per agent). */
  const coordinatorRestricted = new WeakSet()

  /**
   * Remove a program tool another plugin included in an agent's own tool layer.
   * `cua_run_code` is installed per Agent by the CUA provider through
   * `agent.ctx.tools.include(...)`, and `tools.restrict()` deliberately never
   * masks a scope's own inclusions — so the allow-list alone leaves it visible
   * and callable. Dropping that inclusion hides it from the model's tool list.
   * If the cleanup is unavailable (a future DSH internal change), the guard
   * below still refuses every non-mc_* call, so the boundary holds.
   * @param {any} tools
   * @param {any} agent
   */
  function hideProgramInclude(tools, agent) {
    try {
      const includes = tools?.layers?.peek?.(agent)?.includes
      const data = includes?.data
      if (!(data instanceof Map)) return
      let removed = 0
      for (const [key, source] of [...data]) {
        let names = []
        try {
          names = [...source.getAll()].map((definition) => definition?.name)
        } catch {
          continue
        }
        if (!names.includes('cua_run_code')) continue
        data.delete(key)
        removed += 1
      }
      if (removed > 0) tools.notifyChange?.()
    } catch {
      // Non-fatal: the guard still blocks every non-mc_* call.
    }
  }

  /**
   * Restrict a coordinator agent to the mc_* tools. The host removes bash,
   * file, web, subagent and every other execution tool from its view, so the
   * coordinator can only read threads and dispatch work. A hard guard denies
   * any call outside that list even when a tool (such as the desktop program
   * entry `cua_run_code`) stays in the agent's own tool layer.
   * @param {any} agent
   * @param {number} [attempt]
   */
  function restrictCoordinator(agent, attempt = 0) {
    const tools = agent?.ctx?.tools
    if (agent === undefined || agent === null || typeof tools?.restrict !== 'function') return
    if (coordinatorRestricted.has(agent)) return
    try {
      tools.restrict({ allow: TOOL_NAMES })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (attempt < 4) {
        // A tool may still be registering right after plugin (re)load; retry
        // shortly, and only report when the restriction really cannot apply.
        const timer = setTimeout(() => {
          try {
            restrictCoordinator(agent, attempt + 1)
          } catch {
            // never let a retry break the host
          }
        }, 400 * (attempt + 1))
        timer.unref?.()
      } else {
        logger(`dsh-main-coordinator: 收紧主协调线程工具失败（它可能仍能看到执行类工具，请重载插件）：${message}`)
      }
      return
    }
    try {
      if (typeof tools.guard === 'function') {
        tools.guard((exec) => {
          const name = exec?.name
          if (typeof name === 'string' && TOOL_NAMES.includes(name)) return undefined
          return {
            reason: `主协调线程只调度、不执行：工具 ${String(name ?? '(unknown)')} 已被门禁拒绝。请用 mc_spawn_thread 或 mc_send_message 把它派给一个工作线程。`,
          }
        })
      }
    } catch (error) {
      logger(`dsh-main-coordinator: 安装主协调线程工具守卫失败：${error instanceof Error ? error.message : String(error)}`)
    }
    hideProgramInclude(tools, agent)
    coordinatorRestricted.add(agent)
    logger(`dsh-main-coordinator: 已将主协调线程 ${typeof agent.id === 'string' ? agent.id : ''} 的工具收紧为仅 ${TOOL_NAMES.length} 个 mc_* 调度工具（并拒绝其它工具调用）`)
  }

  /**
   * Restrict an already-live (or resumable) coordinator after plugin reload.
   * @param {any} controller
   * @param {string} coordinatorId
   */
  async function restrictResolvedCoordinator(controller, coordinatorId) {
    if (typeof controller?.resolveAgent !== 'function') return
    try {
      const resolved = await controller.resolveAgent(coordinatorId)
      if (resolved?.error !== undefined) {
        logger(`dsh-main-coordinator: 主协调线程暂未就绪（${String(resolved.error?.code ?? 'unknown')}）；它下次创建时会收紧工具`)
        return
      }
      const agent = resolved?.agent ?? (typeof resolved?.followup === 'function' ? resolved : undefined)
      if (agent === undefined) return
      restrictCoordinator(agent)
    } catch (error) {
      logger(`dsh-main-coordinator: 收紧已存在主协调线程的工具失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * @param {any} agent
   */
  function gateAgent(agent) {
    const id = typeof agent?.id === 'string' ? agent.id : agent?.session?.id
    if (typeof id === 'string' && id !== '' && id === state.coordinatorId) {
      restrictCoordinator(agent)
      return
    }
    // Every other agent (and any agent created before the coordinator exists)
    // must never see the mc_* tools.
    const restrict = agent?.ctx?.tools?.restrict
    if (typeof restrict !== 'function') return
    try {
      restrict.call(agent.ctx.tools, { deny: TOOL_NAMES })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger(`dsh-main-coordinator: 裁剪非协调线程的 mc_* 工具失败：${message}`)
    }
  }
  ctx.on('agent/created', ({ agent }) => {
    try {
      gateAgent(agent)
    } catch (error) {
      logger(`dsh-main-coordinator: 工具门禁异常：${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // ------------------------------------------------------------------
  // Bootstrap (wait for host services, then create / discover coordinator)
  // ------------------------------------------------------------------
  let disposed = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retryTimer
  let booting = false
  const startedAt = Date.now()

  const tick = () => {
    if (disposed || booting) return
    const registry = ctx.get('workspaceRegistry')
    const controller = ctx.get('sessionController')
    if (registry === undefined || controller === undefined) {
      if (Date.now() - startedAt > 120000) {
        logger('dsh-main-coordinator: 等待 workspaceRegistry / sessionController 超时；主协调线程未初始化')
        return
      }
      retryTimer = setTimeout(tick, 400)
      return
    }
    booting = true
    void ensureCoordinator().then((ok) => {
      booting = false
      if (ok || disposed) return
      if (Date.now() - startedAt > 120000) {
        logger('dsh-main-coordinator: 主协调线程初始化失败（超时放弃）')
        return
      }
      retryTimer = setTimeout(tick, 2500)
    }).catch((error) => {
      booting = false
      logger(`dsh-main-coordinator: 初始化主协调线程异常：${error instanceof Error ? error.message : String(error)}`)
      if (!disposed && Date.now() - startedAt <= 120000) retryTimer = setTimeout(tick, 2500)
    })
  }
  tick()

  ctx.effect(() => () => {
    disposed = true
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
  }, 'dsh-main-coordinator: 停止初始化重试')
}
