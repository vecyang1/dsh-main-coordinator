import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBoard, INTERRUPTED_SUMMARY } from '../src/host/board.js'
import { classifyBoardThreads, createBoardRemote, isDoneTitle } from '../src/host/board-remote.js'
import { createRelay, findDispatchOutcome } from '../src/host/relay.js'
import { createUserMessage, textOf } from '../src/host/message.js'

function tempBoard() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-board-'))
  const file = join(dir, 'board.json')
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('board opens a running row, settles it once, and clips long text', () => {
  const { file, cleanup } = tempBoard()
  try {
    let clock = 1_000
    const board = createBoard({ filePath: file, now: () => clock })
    board.open({ messageId: 'm1', sessionId: 's1', title: '线程A', workspaceTitle: '工作区', task: '做一件事', mode: 'followup', dispatchedAt: 900 })
    assert.equal(board.list().length, 1)
    assert.equal(board.list()[0].status, 'running')
    assert.equal(board.list()[0].task, '做一件事')

    // Opening the same message twice is a no-op; settling unknown ids is ignored.
    board.open({ messageId: 'm1', sessionId: 's1', title: 'changed' })
    board.settle('unknown', 'done', 'x')
    assert.equal(board.list().length, 1)
    assert.equal(board.list()[0].title, '线程A')

    clock = 2_000
    board.settle('m1', 'done', '  最终结果  ')
    assert.equal(board.list()[0].status, 'done')
    assert.equal(board.list()[0].finishedAt, 2_000)
    assert.equal(board.list()[0].summary, '最终结果')
    // Settling again must not overwrite the first outcome.
    clock = 3_000
    board.settle('m1', 'failed', 'late')
    assert.equal(board.list()[0].status, 'done')

    const persisted = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(persisted.version, 2)
    assert.equal(persisted.tasks[0].status, 'done')
    assert.equal(persisted.tasks[0].reported, false)

    // A fresh process reads the finished row back as-is.
    const reopened = createBoard({ filePath: file })
    assert.equal(reopened.list()[0].status, 'done')
    assert.equal(reopened.list()[0].summary, '最终结果')
  } finally {
    cleanup()
  }
})

test('board keeps running rows across a reload; legacy interrupted rows are unreported', () => {
  const { file, cleanup } = tempBoard()
  try {
    writeFileSync(file, JSON.stringify({
      version: 1,
      tasks: [
        { messageId: 'm1', sessionId: 's1', status: 'running', title: 'T1', dispatchedAt: 10 },
        { messageId: 'm2', sessionId: 's2', status: 'done', title: 'T2', dispatchedAt: 10, finishedAt: 20, summary: 'ok' },
        { messageId: 'm3', sessionId: 's3', status: 'failed', title: 'T3', dispatchedAt: 10, finishedAt: 20, summary: INTERRUPTED_SUMMARY },
      ],
    }))
    const board = createBoard({ filePath: file, now: () => 50 })
    const byId = Object.fromEntries(board.list().map((task) => [task.messageId, task]))
    // A running row is no longer failed on load: the relay restores it and scans
    // the session record to find out what really happened to its turn.
    assert.equal(byId.m1.status, 'running')
    assert.equal(byId.m1.reported, false)
    assert.equal(byId.m2.status, 'done')
    assert.equal(byId.m2.summary, 'ok')
    assert.equal(byId.m2.reported, true)
    assert.equal(byId.m3.reported, false)
    assert.deepEqual(board.unreported().map((task) => task.messageId), ['m3'])
    // Unreported rows are protected from the finished-history pruning.
    board.markReported(['m3'])
    assert.equal(board.unreported().length, 0)
  } finally {
    cleanup()
  }
})

test('board recover() can re-settle a running or unreported row and reopen it', () => {
  const { file, cleanup } = tempBoard()
  try {
    const board = createBoard({ filePath: file })
    board.open({ messageId: 'm1', sessionId: 's1', title: 'T1', dispatchedAt: 10 })
    board.recover('m1', 'done', '补收结果')
    let task = board.list()[0]
    assert.equal(task.status, 'done')
    assert.equal(task.summary, '补收结果')
    assert.equal(task.reported, false)
    // An already reported row is never rewritten by a late recovery.
    board.markReported(['m1'])
    board.recover('m1', 'failed', 'late')
    assert.equal(board.list()[0].status, 'done')

    board.open({ messageId: 'm2', sessionId: 's2', title: 'T2', dispatchedAt: 10 })
    board.recover('m2', 'failed', '中断')
    board.markReported(['m2'])
    board.reopen('m2')
    task = board.list().find((entry) => entry.messageId === 'm2')
    assert.equal(task.status, 'running')
    assert.equal(task.summary, '')
    assert.equal(task.reported, false)
  } finally {
    cleanup()
  }
})

test('board cancel removes a running row; failSession settles only that session; expire fails stale rows', () => {
  const { file, cleanup } = tempBoard()
  try {
    const board = createBoard({ filePath: file })
    board.open({ messageId: 'm1', sessionId: 's1', dispatchedAt: 1 })
    board.open({ messageId: 'm2', sessionId: 's2', dispatchedAt: 2 })
    board.open({ messageId: 'm3', sessionId: 's3', dispatchedAt: 3 })
    board.cancel('m1')
    assert.deepEqual(board.list().map((task) => task.messageId).sort(), ['m2', 'm3'])
    board.failSession('s2', '会话已关闭')
    board.expire('m3')
    const byId = Object.fromEntries(board.list().map((task) => [task.messageId, task]))
    assert.equal(byId.m2.status, 'failed')
    assert.equal(byId.m2.summary, '会话已关闭')
    assert.equal(byId.m3.status, 'failed')
    assert.match(byId.m3.summary, /长时间/)
  } finally {
    cleanup()
  }
})

test('relay drives the dispatch board: running → done on consumed turn, failed on disposal, removed on failed delivery', async () => {
  const { file, cleanup } = tempBoard()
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
  try {
    const board = createBoard({ filePath: file })
    const relay = createRelay({ ctx, getCoordinatorId: () => 'coord', board })
    const dispose = relay.subscribe()
    const emit = (session, event) => listeners.get('session/event').forEach((fn) => fn(session, event))

    relay.track('s1', { messageId: 'm1', title: '线程A', workspaceTitle: 'W', task: '写总结', dispatchedAt: Date.now(), mode: 'followup' })
    assert.equal(board.list()[0].status, 'running')
    assert.equal(board.list()[0].task, '写总结')

    emit({ id: 's1' }, { type: 'turn/start', data: { turn: 1 } })
    emit({ id: 's1' }, { type: 'user/message', data: { id: 'human-1', source: { kind: 'user' }, content: 'hi' } })
    emit({ id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    // Unrelated human turn: the board row is still running.
    assert.equal(board.list()[0].status, 'running')

    emit({ id: 's1' }, { type: 'turn/start', data: { turn: 2 } })
    emit({ id: 's1' }, { type: 'user/message', data: { id: 'm1', source: { kind: 'user' }, content: '写总结' } })
    emit({ id: 's1' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '总结完成' }] } } })
    emit({ id: 's1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    assert.equal(board.list()[0].status, 'done')
    assert.equal(board.list()[0].summary, '总结完成')
    await relay.flush()
    assert.equal(delivered.length, 1)
    assert.match(textOf(delivered[0].content), /总结完成/)

    // Disposal settles the pending row as failed.
    relay.track('s2', { messageId: 'm2', title: '线程B', task: '另一个', dispatchedAt: Date.now(), mode: 'steer' })
    listeners.get('agent/disposed').forEach((fn) => fn({ agent: { id: 's2' } }))
    const failed = board.list().find((task) => task.messageId === 'm2')
    assert.equal(failed.status, 'failed')
    assert.match(failed.summary, /销毁或关闭/)

    // A delivery failure untracks the message and removes the row.
    relay.track('s3', { messageId: 'm3', title: '线程C', dispatchedAt: Date.now(), mode: 'steer' })
    relay.untrack('s3', 'm3')
    assert.equal(board.list().some((task) => task.messageId === 'm3'), false)

    dispose()
  } finally {
    cleanup()
  }
})

test('board remote exposes a read-only board() returning coordinatorId and tasks', async () => {
  const services = new Map()
  let providedKey
  const ctx = { provide: (key, value) => { providedKey = key; services.set(key, value) } }
  const tasks = [{ messageId: 'm1', sessionId: 's1', status: 'running' }]
  const remote = createBoardRemote({
    board: { list: () => tasks.map((task) => ({ ...task })) },
    getCoordinatorId: () => 'coord',
    ctx,
  })
  assert.equal(providedKey, 'dsh-main-coordinatorBoard')
  assert.equal(services.get(providedKey), remote)
  assert.deepEqual(remote.typertRemote.serviceKey, 'dsh-main-coordinatorBoard')
  assert.equal(remote.typertRemote.namespace, 'mainCoordinator')
  assert.equal(remote.typertRemote.service, remote)
  const marker = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(remote), '@deepseek-ai/dsh-typert-protocol/remote-methods').value
  assert.equal(marker.version, 1)
  assert.deepEqual(marker.methods.map((method) => method.method), ['board', 'meta'])

  const snapshot = await remote.board()
  assert.equal(snapshot.coordinatorId, 'coord')
  assert.deepEqual(snapshot.tasks, tasks)
  // No thread catalog was supplied, so the running ledger row still shows up.
  assert.deepEqual(snapshot.threads.map((row) => [row.sessionId, row.state]), [['s1', 'running']])
  assert.equal(snapshot.threadsUnavailable, false)
  assert.equal(typeof snapshot.now, 'number')
  // Returning a copy keeps callers from mutating the board store's rows.
  snapshot.tasks[0].status = 'done'
  assert.equal((await remote.board()).tasks[0].status, 'running')
  const identity = remote.meta()
  assert.equal(identity.coordinatorId, 'coord')
  assert.equal(typeof identity.now, 'number')
})

test('board remote caches the thread catalog and coalesces concurrent refreshes', async () => {
  const ctx = { provide: () => {} }
  let calls = 0
  let release
  const remote = createBoardRemote({
    board: { list: () => [] },
    getCoordinatorId: () => 'coord',
    ctx,
    catalogTtlMs: 60_000,
    catalogFirstWaitMs: 200,
    listThreads: async () => {
      calls += 1
      await new Promise((resolve) => { release = resolve })
      return { threads: [{ sessionId: 's1', title: '线程一', updatedAt: 10 }] }
    },
  })
  const first = remote.board()
  const second = remote.board()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(calls, 1)
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.threads[0].sessionId, 's1')
  assert.equal(b.threads[0].sessionId, 's1')
  assert.equal(a.threadsUnavailable, false)
  await remote.board()
  assert.equal(calls, 1)
})

test('classifyBoardThreads groups every ordinary thread into running / done / idle', () => {
  const threads = [
    { sessionId: 'run', title: '正在跑', workspaceId: 'w1', workspaceTitle: 'W1', running: true, archived: false, blank: false, updatedAt: 100 },
    { sessionId: 'marked', title: 'd 已标记完成', workspaceId: 'w1', workspaceTitle: 'W1', running: false, archived: false, updatedAt: 90 },
    { sessionId: 'settled', title: '派发结束', workspaceId: 'w2', workspaceTitle: 'W2', running: false, archived: false, updatedAt: 80 },
    { sessionId: 'failed', title: '派发失败', workspaceId: 'w2', workspaceTitle: 'W2', running: false, archived: false, updatedAt: 70 },
    { sessionId: 'idle', title: '空闲线程', workspaceId: 'w2', workspaceTitle: 'W2', running: false, archived: false, updatedAt: 60 },
    { sessionId: 'arch', title: '归档线程', archived: true, updatedAt: 50 },
    { sessionId: 'sub', title: '子代理', origin: 'subagent', updatedAt: 40 },
    { sessionId: 'side', title: '旁路', origin: 'side', updatedAt: 30 },
    { sessionId: 'blank', title: '', blank: true, updatedAt: 20 },
    { sessionId: 'coord', title: '主协调', running: true, updatedAt: 10 },
  ]
  const tasks = [
    { messageId: 'm1', sessionId: 'settled', status: 'done', task: '做A', summary: 'A好了', dispatchedAt: 500, finishedAt: 520 },
    { messageId: 'm2', sessionId: 'failed', status: 'failed', task: '做B', summary: '失败了', dispatchedAt: 510, finishedAt: 530 },
    { messageId: 'm3', sessionId: 'run', status: 'running', task: '做C', dispatchedAt: 540 },
    { messageId: 'm4', sessionId: 'ghost', status: 'running', task: '幽灵任务', dispatchedAt: 550 },
  ]
  const rows = classifyBoardThreads(threads, tasks, 'coord')
  const byId = Object.fromEntries(rows.map((row) => [row.sessionId, row]))
  assert.equal(byId.coord, undefined)
  assert.equal(byId.arch, undefined)
  assert.equal(byId.sub, undefined)
  assert.equal(byId.side, undefined)
  assert.equal(byId.blank, undefined)
  assert.equal(byId.run.state, 'running')
  assert.equal(byId.run.task, '做C')
  assert.equal(byId.marked.state, 'done')
  assert.equal(byId.marked.failed, false)
  assert.equal(byId.settled.state, 'done')
  assert.equal(byId.settled.summary, 'A好了')
  assert.equal(byId.failed.state, 'done')
  assert.equal(byId.failed.failed, true)
  assert.equal(byId.idle.state, 'idle')
  assert.equal(byId.ghost.state, 'running')
  assert.equal(byId.ghost.task, '幽灵任务')
  assert.equal(isDoneTitle('d 已做'), true)
  assert.equal(isDoneTitle('done'), false)
  assert.equal(isDoneTitle('D 大写不算'), false)
  assert.equal(isDoneTitle('text d x'), false)
})

test('board remote returns thread rows from listThreads and degrades when it fails', async () => {
  const ctx = { provide: () => {} }
  const tasks = [{ messageId: 'm1', sessionId: 's1', status: 'running', task: '做T', dispatchedAt: 100 }]
  const remote = createBoardRemote({
    board: { list: () => tasks.map((task) => ({ ...task })) },
    getCoordinatorId: () => 'coord',
    ctx,
    listThreads: async () => ({
      threads: [
        { sessionId: 's1', title: '线程一', workspaceTitle: 'WS', running: true, updatedAt: 100 },
        { sessionId: 's2', title: 'd 线程二', workspaceTitle: 'WS', running: false, updatedAt: 90 },
        { sessionId: 'coord', title: '主协调', running: true, updatedAt: 50 },
      ],
    }),
  })
  const snapshot = await remote.board()
  assert.equal(snapshot.threadsUnavailable, false)
  assert.deepEqual(snapshot.threads.map((row) => [row.sessionId, row.state]), [['s1', 'running'], ['s2', 'done']])
  assert.equal(snapshot.threads[0].task, '做T')

  const broken = createBoardRemote({
    board: { list: () => tasks.map((task) => ({ ...task })) },
    getCoordinatorId: () => 'coord',
    ctx,
    listThreads: async () => { throw new Error('catalog down') },
  })
  const degraded = await broken.board()
  assert.equal(degraded.threadsUnavailable, true)
  assert.equal(degraded.tasks.length, 1)
  assert.deepEqual(degraded.threads.map((row) => [row.sessionId, row.state]), [['s1', 'running']])
})

test('client module registers the dock strip, default-collapsed, plus an optional sidebar tab', async () => {
  const calls = { locale: [], slots: [], sidebarTabs: [] }
  let loaded
  globalThis.window = { __ModuleLoader__: { load: (definition) => { loaded = definition } } }
  try {
    await import('../client.js?board-test')
  } finally {
    // leave window for later tests? remove afterwards
  }
  assert.equal(loaded.id, 'dsh-main-coordinator')
  const react = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
  }
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual([...plugin.inject], ['slots', 'sessions', 'locale', 'sidebarRightTabs'])

  const effects = []
  const registrations = []
  const ctx = {
    effect: (fn) => { effects.push(fn()); return () => {} },
    locale: {
      register: (ns, dictionary) => { calls.locale.push({ ns, dictionary }); return () => {} },
      bind: () => (key) => key,
    },
    sidebarRightTabs: {
      register: (options) => { calls.sidebarTabs.push(options); return () => {} },
    },
    inject: () => {},
    slots: {
      inject: (name, fn) => { calls.slots.push(name); return fn() },
      register: (options, component) => { registrations.push({ options, component }); return () => {} },
    },
    get: () => undefined,
    sessions: {},
  }
  plugin.apply(ctx)
  assert.deepEqual(calls.locale.map((entry) => entry.ns), ['dsh-main-coordinator'])
  assert.ok(calls.locale[0].dictionary.zh['board.title'])
  assert.ok(calls.locale[0].dictionary.en['board.title'])
  assert.ok(calls.locale[0].dictionary.zh['board.sidebar.open'])
  assert.ok(calls.locale[0].dictionary.zh['board.showMore'])
  assert.deepEqual(calls.slots, ['conversation.input.dock', 'sidebar.right.pane.tab.title', 'sidebar.right.pane.tab'])
  assert.equal(calls.sidebarTabs.length, 1)
  assert.equal(calls.sidebarTabs[0].id, 'dsh-main-coordinator')
  assert.equal(calls.sidebarTabs[0].kind, 'dsh-main-coordinator-board')
  assert.equal(typeof calls.sidebarTabs[0].title(), 'string')
  assert.equal(calls.sidebarTabs[0].guide.length, 1)

  const dock = registrations[0]
  assert.equal(dock.options.name, 'conversation.input.dock')
  assert.equal(dock.options.id, 'dsh-main-coordinator-board')
  assert.equal(dock.options.locale, 'dsh-main-coordinator')
  const injected = dock.options.inject()
  assert.equal(typeof injected.callBoard, 'function')
  assert.equal(typeof injected.callMeta, 'function')
  assert.equal(typeof injected.getRemoteState, 'function')
  assert.equal(typeof injected.openSession, 'function')
  assert.equal(typeof injected.openSidebar, 'function')
  assert.equal(dock.component.name, 'ThreadBoard')

  const titleSlot = registrations[1]
  assert.equal(titleSlot.options.key, 'dsh-main-coordinator')
  assert.equal(titleSlot.component.name, 'BoardTabTitle')

  const sidebar = registrations[2]
  assert.equal(sidebar.options.name, 'sidebar.right.pane.tab')
  assert.equal(sidebar.options.key, 'dsh-main-coordinator')
  assert.equal(sidebar.options.locale, 'dsh-main-coordinator')
  assert.equal(typeof sidebar.options.inject().callBoard, 'function')
  assert.equal(sidebar.component.name, 'SidebarBoard')

  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(clientSource.includes('[MC-DEBUG]'), false)
  assert.equal(clientSource.includes('mc-board-calls'), false)
  // The dock strip must start collapsed: expanded is the only boolean state
  // initialised to false right at the top of ThreadBoard.
  assert.ok(clientSource.includes("const [expanded, setExpanded] = useState(false)"))
  // Expanded body is height-capped and scrolls instead of pushing the header out.
  assert.ok(clientSource.includes('max-height: min(40vh, 360px);'))
  assert.ok(clientSource.includes("t('board.showMore'"))
  // The sidebar board stacks all three groups in one panel: no filter chips,
  // collapsible group headers with counts instead.
  assert.equal(clientSource.includes('dsh-mc-chips'), false)
  assert.ok(clientSource.includes('dsh-mc-sidesectionbtn'))
  assert.ok(clientSource.includes("section('running', 'run', t('board.section.running'), runningRows)"))
  delete globalThis.window
})

function recoveryHarness(eventsBySession, delivered) {
  const listeners = new Map()
  return {
    listeners,
    ctx: {
      get: (key) => {
        if (key === 'sessionController') return { resolveAgent: async () => ({ agent: { followup: (msg) => delivered.push(msg) } }) }
        if (key === 'sessionQuery') return { readSession: async (sessionId) => ({ session: { id: sessionId }, events: eventsBySession[sessionId] ?? [] }) }
        return undefined
      },
      on: (name, cb) => {
        const arr = listeners.get(name) ?? []
        arr.push(cb)
        listeners.set(name, arr)
        return () => {}
      },
    },
    emit: (session, event) => listeners.get('session/event')?.forEach((fn) => fn(session, event)),
  }
}

test('findDispatchOutcome distinguishes not found / in flight / ended', () => {
  const events = [
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { id: 'm9', content: 'go' } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'part' }] } } },
  ]
  assert.deepEqual(findDispatchOutcome([], 'm9'), { found: false })
  assert.deepEqual(findDispatchOutcome(events, 'zzz'), { found: false })
  const flight = findDispatchOutcome(events, 'm9')
  assert.equal(flight.found, true)
  assert.equal(flight.ended, false)
  assert.equal(flight.turn, 2)
  assert.equal(flight.answer, 'part')
  const ended = findDispatchOutcome([...events,
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final' }] } } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ], 'm9')
  assert.equal(ended.ended, true)
  assert.equal(ended.answer, 'final')
  assert.equal(ended.reason.kind, 'completed')
})

test('relay recovers across a simulated restart: an ended turn is reported once with 重启补收', async () => {
  const { file, cleanup } = tempBoard()
  try {
    const boardBefore = createBoard({ filePath: file })
    boardBefore.open({ messageId: 'm1', sessionId: 's1', title: '线程A', workspaceTitle: 'W', task: '做A', mode: 'followup', dispatchedAt: Date.now() - 600_000 })

    const delivered = []
    const h = recoveryHarness({
      s1: [
        { type: 'turn/start', data: { turn: 7 } },
        { type: 'user/message', data: { id: 'm1', content: '做A' } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'A 已完成' }] } } },
        { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } },
      ],
    }, delivered)
    const boardAfter = createBoard({ filePath: file })
    const relay = createRelay({ ctx: h.ctx, getCoordinatorId: () => 'coord', board: boardAfter })
    const dispose = relay.subscribe()
    relay.restore()
    await relay.recover()
    await relay.flush()

    assert.equal(delivered.length, 1)
    const text = textOf(delivered[0].content)
    assert.match(text, /【线程回报】/)
    assert.match(text, /A 已完成/)
    assert.match(text, /重启补收/)
    const task = boardAfter.list()[0]
    assert.equal(task.status, 'done')
    assert.equal(task.reported, true)
    assert.equal(task.summary, 'A 已完成')
    dispose()

    // A second restart must not report the same dispatch again.
    const relay2 = createRelay({ ctx: h.ctx, getCoordinatorId: () => 'coord', board: createBoard({ filePath: file }) })
    relay2.restore()
    await relay2.recover()
    await relay2.flush()
    assert.equal(delivered.length, 1)
  } finally {
    cleanup()
  }
})

test('relay re-attaches live tracking to a restored dispatch whose turn is still in flight', async () => {
  const { file, cleanup } = tempBoard()
  try {
    const before = createBoard({ filePath: file })
    before.open({ messageId: 'm2', sessionId: 's2', title: '线程B', workspaceTitle: 'W', task: '做B', dispatchedAt: Date.now() })
    const delivered = []
    const h = recoveryHarness({
      s2: [
        { type: 'turn/start', data: { turn: 5 } },
        { type: 'user/message', data: { id: 'm2', content: '做B' } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '中间结果' }] } } },
      ],
    }, delivered)
    const board = createBoard({ filePath: file })
    const relay = createRelay({ ctx: h.ctx, getCoordinatorId: () => 'coord', board })
    const dispose = relay.subscribe()
    relay.restore()
    await relay.recover()

    assert.equal(board.list()[0].status, 'running')
    assert.equal(relay.hasPending('s2'), true)
    assert.equal(delivered.length, 0)

    h.emit({ id: 's2' }, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
    assert.equal(board.list()[0].status, 'done')
    assert.equal(board.list()[0].summary, '中间结果')
    await relay.flush()
    assert.equal(delivered.length, 1)
    const text = textOf(delivered[0].content)
    assert.match(text, /中间结果/)
    assert.equal(text.includes('重启补收'), false)
    assert.equal(board.list()[0].reported, true)
    dispose()
  } finally {
    cleanup()
  }
})

test('relay reports a restored dispatch as lost when its message never reached the session record', async () => {
  const { file, cleanup } = tempBoard()
  try {
    const before = createBoard({ filePath: file })
    before.open({ messageId: 'm3', sessionId: 's3', title: '线程C', dispatchedAt: Date.now() - 11 * 60 * 1000 })
    before.open({ messageId: 'm4', sessionId: 's4', title: '线程D', dispatchedAt: Date.now() })
    const delivered = []
    const h = recoveryHarness({ s3: [{ type: 'turn/start', data: { turn: 1 } }], s4: [] }, delivered)
    const board = createBoard({ filePath: file })
    const relay = createRelay({ ctx: h.ctx, getCoordinatorId: () => 'coord', board })
    const dispose = relay.subscribe()
    relay.restore()
    await relay.recover()
    await relay.flush()

    const byId = Object.fromEntries(board.list().map((task) => [task.messageId, task]))
    assert.equal(byId.m3.status, 'failed')
    assert.match(byId.m3.summary, /未在会话记录中找到/)
    assert.equal(byId.m3.reported, true)
    // A freshly dispatched row missing from the record is left alone for now.
    assert.equal(byId.m4.status, 'running')
    assert.equal(relay.hasPending('s4'), true)
    assert.equal(delivered.length, 1)
    assert.match(textOf(delivered[0].content), /重启补收/)
    dispose()
  } finally {
    cleanup()
  }
})

test('relay resolves a legacy interrupted row from the session record after reload', async () => {
  const { file, cleanup } = tempBoard()
  try {
    writeFileSync(file, JSON.stringify({
      version: 1,
      tasks: [
        { messageId: 'm5', sessionId: 's5', status: 'failed', title: '线程E', workspaceTitle: 'W', dispatchedAt: 100, finishedAt: 9999999999999, summary: INTERRUPTED_SUMMARY },
      ],
    }))
    const delivered = []
    const h = recoveryHarness({
      s5: [
        { type: 'turn/start', data: { turn: 9 } },
        { type: 'user/message', data: { id: 'm5', content: 'go' } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧任务其实成功' }] } } },
        { type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } } },
      ],
    }, delivered)
    const board = createBoard({ filePath: file })
    const relay = createRelay({ ctx: h.ctx, getCoordinatorId: () => 'coord', board })
    const dispose = relay.subscribe()
    relay.restore()
    await relay.recover()
    await relay.flush()
    const task = board.list()[0]
    assert.equal(task.status, 'done')
    assert.equal(task.summary, '旧任务其实成功')
    assert.equal(task.reported, true)
    assert.equal(delivered.length, 1)
    assert.match(textOf(delivered[0].content), /重启补收/)
    dispose()
  } finally {
    cleanup()
  }
})
