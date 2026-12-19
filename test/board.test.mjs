import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBoard } from '../src/host/board.js'
import { createBoardRemote } from '../src/host/board-remote.js'
import { createRelay } from '../src/host/relay.js'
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
    assert.equal(persisted.version, 1)
    assert.equal(persisted.tasks[0].status, 'done')

    // A fresh process reads the finished row back as-is.
    const reopened = createBoard({ filePath: file })
    assert.equal(reopened.list()[0].status, 'done')
    assert.equal(reopened.list()[0].summary, '最终结果')
  } finally {
    cleanup()
  }
})

test('board marks rows that were running when the host went away as interrupted', () => {
  const { file, cleanup } = tempBoard()
  try {
    writeFileSync(file, JSON.stringify({
      version: 1,
      tasks: [
        { messageId: 'm1', sessionId: 's1', status: 'running', title: 'T1', dispatchedAt: 10 },
        { messageId: 'm2', sessionId: 's2', status: 'done', title: 'T2', dispatchedAt: 10, finishedAt: 20, summary: 'ok' },
      ],
    }))
    const board = createBoard({ filePath: file, now: () => 50 })
    const byId = Object.fromEntries(board.list().map((task) => [task.messageId, task]))
    assert.equal(byId.m1.status, 'failed')
    assert.equal(byId.m1.finishedAt, 50)
    assert.match(byId.m1.summary, /宿主重启/)
    assert.equal(byId.m2.status, 'done')
    assert.equal(byId.m2.summary, 'ok')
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
  assert.deepEqual(marker.methods.map((method) => method.method), ['board'])

  const snapshot = await remote.board()
  assert.equal(snapshot.coordinatorId, 'coord')
  assert.deepEqual(snapshot.tasks, tasks)
  assert.equal(typeof snapshot.now, 'number')
  // Returning a copy keeps callers from mutating the board store's rows.
  snapshot.tasks[0].status = 'done'
  assert.equal((await remote.board()).tasks[0].status, 'running')
})

test('client module registers a coordinator-only board strip on the input dock', async () => {
  const calls = { locale: [], slots: [] }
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
  assert.deepEqual([...plugin.inject], ['slots', 'sessions', 'locale'])

  const effects = []
  let registered
  const ctx = {
    effect: (fn) => { effects.push(fn()); return () => {} },
    locale: { register: (ns, dictionary) => { calls.locale.push({ ns, dictionary }); return () => {} } },
    inject: () => {},
    slots: {
      inject: (name, fn) => { calls.slots.push(name); return fn() },
      register: (options, component) => { registered = { options, component }; return () => {} },
    },
    get: () => undefined,
    sessions: {},
  }
  plugin.apply(ctx)
  assert.deepEqual(calls.locale.map((entry) => entry.ns), ['dsh-main-coordinator'])
  assert.ok(calls.locale[0].dictionary.zh['board.title'])
  assert.ok(calls.locale[0].dictionary.en['board.title'])
  assert.deepEqual(calls.slots, ['conversation.input.dock'])
  assert.equal(registered.options.name, 'conversation.input.dock')
  assert.equal(registered.options.id, 'dsh-main-coordinator-board')
  assert.equal(registered.options.locale, 'dsh-main-coordinator')
  const injected = registered.options.inject()
  assert.equal(typeof injected.callBoard, 'function')
  assert.equal(typeof injected.getRemoteState, 'function')
  assert.equal(typeof injected.openSession, 'function')
  assert.equal(registered.component.name, 'ThreadBoard')
  delete globalThis.window
})
