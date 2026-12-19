import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { COORDINATOR_PROMPT } from '../src/host/prompt.js'
import { composeReportMessage, createRelay } from '../src/host/relay.js'
import { TOOL_NAMES } from '../src/host/tools.js'
import { buildThreadDigest, foldTurns } from '../src/host/transcript.js'
import { createUserMessage, textOf } from '../src/host/message.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('foldTurns folds user/assistant text, ignores non-user sources, and keeps open turns open', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'user/message', data: { id: 'ctx1', source: { kind: 'context' }, content: [{ type: 'text', text: 'injected' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'working' }] } } },
    { type: 'tool/call', data: {} },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最终答复' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { id: 'u2', source: { kind: 'user' }, content: '继续' } },
  ]
  const turns = foldTurns(events)
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0].user, ['你好'])
  assert.equal(turns[0].assistant, '最终答复')
  assert.equal(turns[0].toolCalls, 1)
  assert.equal(turns[0].reason, 'completed')
  assert.equal(turns[0].ended, true)
  assert.equal(turns[1].ended, false)
  assert.deepEqual(turns[1].user, ['继续'])

  const digest = buildThreadDigest({ sessionId: 's1', title: 'T', workspaceTitle: 'W', updatedAt: 0 }, turns, { maxTurns: 1, maxChars: 4000, now: 0 })
  assert.match(digest, /回合：共 2 个，以下显示最近 1 个/)
  assert.doesNotMatch(digest, /最终答复/)
  assert.match(digest, /继续/)
})

test('relay reports only turns that consumed a delivered message', async () => {
  const listeners = new Map()
  const delivered = []
  const ctx = {
    get: (key) => (key === 'sessionController' ? { resolveAgent: async () => ({ agent: { followup: (msg) => delivered.push(msg) } }) } : undefined),
    on: (name, cb) => {
      const arr = listeners.get(name) ?? []
      arr.push(cb)
      listeners.set(name, arr)
      return () => {}
    },
  }
  const relay = createRelay({ ctx, getCoordinatorId: () => 'coord' })
  const dispose = relay.subscribe()
  const emit = (session, event) => listeners.get('session/event').forEach((fn) => fn(session, event))

  relay.track('s1', { messageId: 'm1', title: '线程A', workspaceTitle: '工作区A', dispatchedAt: Date.now() })
  assert.equal(relay.hasPending('s1'), true)

  // A human turn that did not consume m1 must not settle it.
  emit({ id: 's1' }, { type: 'turn/start', data: { turn: 1 } })
  emit({ id: 's1' }, { type: 'user/message', data: { id: 'human-1', source: { kind: 'user' }, content: 'hi' } })
  emit({ id: 's1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'unrelated' }] } } })
  emit({ id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(relay.hasPending('s1'), true)

  // The dispatched message is claimed and the turn completes.
  listeners.get('agent/inbox/claimed').forEach((fn) => fn({ agent: { id: 's1' }, message: { id: 'm1' }, turn: 2 }))
  emit({ id: 's1' }, { type: 'turn/start', data: { turn: 2 } })
  emit({ id: 's1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '任务结果 OK' }] } } })
  emit({ id: 's1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(relay.hasPending('s1'), false)
  await relay.flush()
  assert.equal(delivered.length, 1)
  const text = delivered[0].content[0].text
  assert.match(text, /【线程回报】/)
  assert.match(text, /成功/)
  assert.match(text, /任务结果 OK/)
  assert.match(text, /线程A/)

  // Failure path
  relay.track('s2', { messageId: 'm2', title: '线程B', dispatchedAt: Date.now() })
  emit({ id: 's2' }, { type: 'turn/start', data: { turn: 1 } })
  emit({ id: 's2' }, { type: 'user/message', data: { id: 'm2', source: { kind: 'user' }, content: 'go' } })
  emit({ id: 's2' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', message: 'boom' } } })
  await relay.flush()
  assert.equal(delivered.length, 2)
  assert.match(delivered[1].content[0].text, /失败/)
  assert.match(delivered[1].content[0].text, /boom/)

  // Disposed while pending -> failed report
  relay.track('s3', { messageId: 'm3', title: '线程C', dispatchedAt: Date.now() })
  listeners.get('agent/disposed').forEach((fn) => fn({ agent: { id: 's3' } }))
  assert.equal(relay.hasPending('s3'), false)
  await relay.flush()
  assert.equal(delivered.length, 3)
  assert.match(delivered[2].content[0].text, /失败/)

  dispose()
  assert.match(composeReportMessage([{ id: 1, sessionId: 'x', title: '', workspaceTitle: '', outcome: 'completed', summary: 's', attempts: 0 }]), /\[1\/1\]/)
  assert.deepEqual(createUserMessage([{ type: 'text', text: 't' }], { kind: 'user' }, 'fixed').id, 'fixed')
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb')
})

function makeHarness() {
  const tools = []
  const contexts = []
  const listeners = new Map()
  const registry = {
    workspaces: [],
    archivedSessionIds: [],
    pinned: [],
    createCalls: [],
    deleted: [],
    async create(path, title) {
      const ws = { id: 'ws-1', title, path, sessionIds: [] }
      this.workspaces.push(ws)
      this.createCalls.push({ path, title })
      return ws
    },
    async delete(id) {
      this.deleted.push(id)
      this.workspaces = this.workspaces.filter((w) => w.id !== id)
      return true
    },
    list() { return this.workspaces },
    async pinSession(id) { this.pinned.push(id) },
  }
  const controller = {
    summaries: [],
    created: [],
    renamed: [],
    async list() { return { items: this.summaries.map((s) => ({ ...s })) } },
    async create(req) {
      this.created.push(req)
      const sessionId = req.sessionId ?? `session-spawn-${this.created.length}`
      const owner = registry.workspaces.find((w) => w.id === req.workspaceId)
      if (owner !== undefined) owner.sessionIds.push(sessionId)
      this.summaries.push({ sessionId, running: false, blank: false })
      return { sessionId }
    },
    async rename(r) { this.renamed.push(r) },
    async resolveAgent(id) {
      return { agent: { id, steer() {}, followup() {} } }
    },
  }
  const services = { workspaceRegistry: registry, sessionController: controller, sessionQuery: { readTitle: async () => undefined } }
  const ctx = {
    logger: { warn() {} },
    get: (key) => services[key],
    tools: { register(tool) { tools.push(tool) } },
    systemPrompt: { context(def) { contexts.push(def); return () => {} } },
    effect(fn) { const d = fn(); return () => d?.() },
    on(name, cb) {
      const arr = listeners.get(name) ?? []
      arr.push(cb)
      listeners.set(name, arr)
      return () => {}
    },
  }
  return { ctx, tools, contexts, listeners, registry, controller }
}

test('apply bootstraps a pinned coordinator, injects prompt only there, and gates tools', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-test-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const h = makeHarness()
    apply(h.ctx)
    await sleep(80)
    assert.equal(h.controller.created.length, 1)
    const ws = h.controller.created[0]
    // The coordinator lives OUTSIDE the workspace list: created with cwd only,
    // and no "主协调台" workspace is registered for it.
    assert.equal(ws.workspaceId, undefined)
    assert.equal(ws.cwd, join(home, 'main-coordinator', 'workspace'))
    assert.equal(h.registry.createCalls.length, 0)
    assert.equal(h.registry.workspaces.length, 0)
    assert.ok(ws.sessionId.startsWith('session-'))
    assert.deepEqual(h.registry.pinned, [ws.sessionId])
    assert.equal(h.controller.renamed[0].title, '主协调 · Main Coordinator')
    assert.deepEqual(h.tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort())
    for (const tool of h.tools) {
      assert.equal(typeof tool.execute, 'function')
      assert.equal(typeof tool.description, 'string')
      assert.equal(tool.parameters.type, 'object')
    }
    const def = h.contexts[0]
    assert.equal(def.name, 'dsh-main-coordinator:coordinator')
    assert.equal(def.interpolate, false)
    assert.equal(def.text({ agent: { id: ws.sessionId } }), COORDINATOR_PROMPT)
    assert.equal(def.text({ agent: { id: 'someone-else' } }), '')
    assert.equal(def.text(undefined), '')

    const denied = []
    for (const fn of h.listeners.get('agent/created') ?? []) fn({ agent: { id: 'other', ctx: { tools: { restrict(o) { denied.push(o) } } } } })
    assert.deepEqual(denied, [{ deny: TOOL_NAMES }])

    // The coordinator is restricted to the mc_* tools only: it can read and
    // dispatch, never execute work itself (no bash/file/web/subagent tools).
    const allowed = []
    const guards = []
    const coordinatorAgent = { id: ws.sessionId, ctx: { tools: { restrict(o) { allowed.push(o) }, guard(g) { guards.push(g) } } } }
    for (const fn of h.listeners.get('agent/created') ?? []) fn({ agent: coordinatorAgent })
    // Repeated events for the same agent do not stack restrictions.
    for (const fn of h.listeners.get('agent/created') ?? []) fn({ agent: coordinatorAgent })
    assert.deepEqual(allowed, [{ allow: TOOL_NAMES }])
    assert.equal(allowed[0].allow.includes('mc_send_message'), true)
    assert.equal(denied.length, 1)
    // The hard guard lets the mc_* tools through and denies everything else,
    // including a tool another plugin included in the agent's own layer
    // (the desktop program entry cua_run_code stays visible to tools.restrict).
    assert.equal(guards.length, 1)
    assert.equal(guards[0]({ name: 'mc_layout' }), undefined)
    assert.equal(guards[0]({ name: 'mc_spawn_thread' }), undefined)
    for (const blocked of ['bash', 'read', 'cua_run_code', 'run_code', 'subagent']) {
      const verdict = guards[0]({ name: blocked })
      assert.equal(typeof verdict?.reason, 'string')
      assert.match(verdict.reason, /只调度、不执行/)
    }
    assert.equal(typeof guards[0]({}).reason, 'string')

    // A failing restrict call never throws out of the gate.
    assert.doesNotThrow(() => {
      for (const fn of h.listeners.get('agent/created') ?? []) fn({ agent: { id: 'other2', ctx: { tools: { restrict() { throw new Error('boom') } } } } })
    })
    for (const fn of h.listeners.get('agent/created') ?? []) fn({ agent: { id: 'coord-fail', ctx: { tools: { restrict() { throw new Error('boom') } } } } })

    // The prompt states the hard rule: dispatch only, never execute.
    assert.match(COORDINATOR_PROMPT, /只调度，不执行/)
    assert.match(COORDINATOR_PROMPT, /外包/)
    assert.doesNotMatch(COORDINATOR_PROMPT, /常规文件\/命令工具完成/)

    const saved = JSON.parse(readFileSync(join(home, 'main-coordinator', 'state.json'), 'utf8'))
    assert.equal(saved.coordinatorId, ws.sessionId)
    assert.equal(saved.workspaceId, undefined)

    // A second apply (plugin reload) reuses the persisted coordinator.
    const h2 = makeHarness()
    h2.registry.workspaces = h.registry.workspaces
    h2.controller.summaries = h.controller.summaries
    const liveAllowed = []
    const liveGuards = []
    let resolvedId
    h2.controller.resolveAgent = async (id) => {
      resolvedId = id
      return { agent: { id: ws.sessionId, ctx: { tools: { restrict(o) { liveAllowed.push(o) }, guard(g) { liveGuards.push(g) } } } } }
    }
    apply(h2.ctx)
    await sleep(80)
    assert.equal(h2.controller.created.length, 0)
    assert.equal(resolvedId, ws.sessionId)
    assert.deepEqual(liveAllowed, [{ allow: TOOL_NAMES }])
    assert.equal(liveGuards.length, 1)
    assert.equal(typeof liveGuards[0]({ name: 'cua_run_code' })?.reason, 'string')
    assert.deepEqual(h2.registry.pinned, [ws.sessionId])
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('apply removes the legacy 主协调台 workspace registration and keeps the coordinator pinned outside workspaces', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-test-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const h = makeHarness()
    // Pre-0.1.2 state: 主协调台 was registered as a workspace holding threads.
    h.registry.workspaces = [{
      id: 'ws-legacy',
      title: '主协调台',
      path: join(home, 'main-coordinator', 'workspace'),
      sessionIds: ['session-worker-1'],
    }]
    apply(h.ctx)
    await sleep(80)
    assert.deepEqual(h.registry.deleted, ['ws-legacy'])
    assert.equal(h.registry.workspaces.length, 0)
    const created = h.controller.created[0]
    assert.equal(created.workspaceId, undefined)
    assert.equal(created.cwd, join(home, 'main-coordinator', 'workspace'))
    assert.deepEqual(h.registry.pinned, [created.sessionId])
    // A second apply does not try to delete again (no registration left).
    const h2 = makeHarness()
    h2.registry.workspaces = h.registry.workspaces
    h2.controller.summaries = h.controller.summaries
    apply(h2.ctx)
    await sleep(80)
    assert.deepEqual(h2.registry.deleted, [])
    assert.equal(h2.controller.created.length, 0)
    assert.deepEqual(h2.registry.pinned, [created.sessionId])
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('mc_spawn_thread picks the most recently updated real workspace and refuses the coordinator workspace', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-test-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const h = makeHarness()
    h.registry.workspaces = [
      { id: 'ws-a', title: 'Alpha', path: join(home, 'projects', 'alpha'), sessionIds: [], updatedAt: 100 },
      { id: 'ws-b', title: 'Beta', path: join(home, 'projects', 'beta'), sessionIds: [], updatedAt: 200 },
      { id: 'ws-decoy', title: '主协调台', path: '/tmp/not-the-coordinator-dir', sessionIds: [], updatedAt: 999 },
    ]
    apply(h.ctx)
    await sleep(80)
    const coordId = h.controller.created[0].sessionId
    assert.equal(h.controller.created[0].workspaceId, undefined)
    const spawn = h.tools.find((t) => t.name === 'mc_spawn_thread')
    const exec = { agent: { id: coordId } }

    const out = await spawn.execute({ message: '做一件事' }, exec)
    assert.match(out, /Beta/)
    assert.equal(h.controller.created.length, 2)
    assert.equal(h.controller.created[1].workspaceId, 'ws-b')

    await assert.rejects(() => spawn.execute({ message: 'x', workspace: '主协调台' }, exec), /主协调线程/)
    assert.equal(h.controller.created.length, 2)

    const out2 = await spawn.execute({ message: '再来一件', workspace: 'Alpha' }, exec)
    assert.match(out2, /Alpha/)
    assert.equal(h.controller.created[2].workspaceId, 'ws-a')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  }
})
