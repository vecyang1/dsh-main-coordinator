import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COORDINATOR_PROMPT } from '../src/host/prompt.js'
import { createTools, TOOL_NAMES } from '../src/host/tools.js'

// The host validates parameter schemas against a closed subset of JSON Schema.
// Keeping this list tight turns an accidental unsupported keyword (which the
// host rejects at tool registration time) into a failing unit test instead.
const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'enum',
  'items',
  'description',
])

function buildTools() {
  return createTools({
    ctx: { get: () => undefined },
    state: { coordinatorId: 'coordinator-under-test' },
    relay: { hasPending: () => false },
  })
}

function collectKeywords(schema, found = new Map()) {
  if (schema === null || typeof schema !== 'object') return found
  for (const [key, value] of Object.entries(schema)) {
    found.set(key, (found.get(key) ?? 0) + 1)
    if (key === 'properties' && value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) collectKeywords(child, found)
    } else if (key === 'items') {
      collectKeywords(value, found)
    }
  }
  return found
}

test('TOOL_NAMES lists the eight mc_* tools in the documented order', () => {
  assert.deepEqual(TOOL_NAMES, [
    'mc_layout',
    'mc_list_workspaces',
    'mc_list_threads',
    'mc_search_threads',
    'mc_thread_status',
    'mc_read_thread',
    'mc_send_message',
    'mc_spawn_thread',
  ])
})

test('every mc_* tool declares a host-compatible contract', () => {
  const tools = buildTools()
  assert.equal(tools.length, TOOL_NAMES.length)
  assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES)

  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 10, `${tool.name}: description is too short`)
    assert.equal(tool.parameters.type, 'object', `${tool.name}: parameters must be an object schema`)
    assert.equal(tool.parameters.additionalProperties, false, `${tool.name}: must forbid unknown arguments`)
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.isConcurrencySafe, 'function')
    assert.equal(typeof tool.output?.schema?.type, 'string')
    assert.equal(typeof tool.output?.render, 'function')

    const rendered = tool.output.render({}, 'ok')
    assert.deepEqual(rendered, [{ type: 'text', text: 'ok' }])

    for (const keyword of collectKeywords(tool.parameters).keys()) {
      assert.ok(ALLOWED_SCHEMA_KEYWORDS.has(keyword), `${tool.name}: unsupported schema keyword "${keyword}"`)
    }
  }
})

test('the coordinator prompt names every tool and keeps its boundaries', () => {
  assert.match(COORDINATOR_PROMPT, /主协调/)
  for (const name of TOOL_NAMES) {
    assert.ok(COORDINATOR_PROMPT.includes(name), `prompt does not mention ${name}`)
  }
  assert.match(COORDINATOR_PROMPT, /mc_layout/)
})

test('the coordinator prompt treats "d "-prefixed threads as done and ignores them', () => {
  assert.match(COORDINATOR_PROMPT, /以 `d `（小写 d \+ 空格）开头/)
  assert.match(COORDINATOR_PROMPT, /标记为完成/)
  assert.match(COORDINATOR_PROMPT, /ignore/)
  assert.match(COORDINATOR_PROMPT, /历史参考/)
})

test('tools fail with a readable error when host services are missing', async () => {
  const layout = buildTools().find((tool) => tool.name === 'mc_layout')
  await assert.rejects(() => layout.execute({}, {}), /workspaceRegistry/)
})
