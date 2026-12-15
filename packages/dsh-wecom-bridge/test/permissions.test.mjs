import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../lib/bridge.js'

const KEY = 'single:u1'
const frame = { headers: { req_id: 'r1' }, body: {} }
const OPTIONS = [
  { value: 'workspace-write', name: 'Workspace Write', description: 'Edit inside the workspace, ask for approval' },
  { value: 'danger-full-access', name: 'Full Access', description: 'No sandbox, no approvals' },
]
const SPECS = {
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
}

function fixture(overrides = {}) {
  const sent = []
  const calls = []
  const services = {
    permissionPresets: {
      catalog: () => ({ options: OPTIONS, defaultOptions: OPTIONS, defaultPreset: 'workspace-write' }),
      current: () => 'workspace-write',
      resolve: (name) => SPECS[name],
    },
    commands: {
      execute: async (agent, line, attachments, signal) => {
        calls.push({ kind: 'execute', agent: agent.id, line, attachments, signal })
        return { result: { kind: 'success', text: 'preset danger-full-access' } }
      },
    },
    sessionController: {
      create: async (request) => { calls.push({ kind: 'create', request }); return { sessionId: 's1' } },
      resolveAgent: async (sessionId) => ({ agent: { id: sessionId } }),
    },
  }
  if (overrides.services) Object.assign(services, overrides.services)
  const conn = {
    ready: true,
    replyMarkdown: async (_frame, text) => { sent.push(text) },
    sendMarkdown: async (_target, text) => { sent.push(text) },
  }
  const store = {
    keyForSession: () => KEY,
    get: () => overrides.unbound
      ? { chatid: 'u1', chatType: 1, userid: 'u1' }
      : { sessionId: 's1', chatid: 'u1', chatType: 1, userid: 'u1' },
    bind: (key, sessionId) => calls.push({ kind: 'bind', key, sessionId }),
    list: () => [],
  }
  const ctx = {
    get: (name) => services[name],
    sessions: { get: () => ({ id: 's1' }) },
    sessionController: services.sessionController,
  }
  const bridge = new Bridge({
    ctx,
    config: {},
    conn,
    store,
    signal: new AbortController().signal,
    log: () => {},
  })
  return { bridge, sent, calls }
}

test('/permissions lists the catalog with the current session value', async () => {
  const { bridge, sent, calls } = fixture()
  await bridge.handleCommand(frame, KEY, '/permissions')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /当前会话权限/)
  assert.match(sent[0], /当前：`workspace-write`/)
  assert.match(sent[0], /1\. `workspace-write`/)
  assert.match(sent[0], /2\. `danger-full-access`/)
  assert.match(sent[0], /沙箱 workspace-write · 审批 ask/)
  assert.match(sent[0], /沙箱 danger-full-access · 审批 never/)
  assert.match(sent[0], /\/permissions <编号\|名称>/)
  assert.equal(calls.filter((call) => call.kind === 'execute').length, 0)
})

test('/permissions <number> switches using the last list for this chat', async () => {
  const { bridge, sent, calls } = fixture()
  await bridge.handleCommand(frame, KEY, '/permissions')
  await bridge.handleCommand(frame, KEY, '/permissions 2')
  assert.deepEqual(calls, [{
    kind: 'execute', agent: 's1', line: '/permission danger-full-access',
    attachments: [], signal: bridge.signal,
  }])
  assert.match(sent[1], /已切换当前会话权限：`danger-full-access`/)
})

test('/permissions <name> switches directly through the built-in command', async () => {
  const { bridge, sent, calls } = fixture()
  await bridge.handleCommand(frame, KEY, '/permissions workspace-write')
  assert.equal(calls[0].line, '/permission workspace-write')
  assert.match(sent[0], /已切换当前会话权限：`workspace-write`/)
})

test('an unknown preset shows usage without switching', async () => {
  const { bridge, sent, calls } = fixture()
  await bridge.handleCommand(frame, KEY, '/permissions yolo')
  assert.equal(calls.filter((call) => call.kind === 'execute').length, 0)
  assert.match(sent[0], /没有这个权限预设/)
})

test('an unbound chat creates a session before switching', async () => {
  const { bridge, sent, calls } = fixture({ unbound: true })
  await bridge.handleCommand(frame, KEY, '/permissions 1')
  assert.deepEqual(calls.map((call) => call.kind), ['create', 'bind', 'execute'])
  assert.equal(calls[1].sessionId, 's1')
})

test('a missing permission service reports the unavailable composition', async () => {
  const { bridge, sent } = fixture({ services: { permissionPresets: undefined } })
  let failure
  try { await bridge.handleCommand(frame, KEY, '/permissions') } catch (error) { failure = error }
  assert.equal(sent.length, 0)
  assert.match(String(failure?.message), /权限服务在当前组合中不可用/)
})

test('an error result from the built-in command is surfaced', async () => {
  const { bridge, sent } = fixture({
    services: {
      commands: { execute: async () => ({ result: { kind: 'error', text: 'permission: unknown preset "auto"' } }) },
    },
  })
  let failure
  try { await bridge.handleCommand(frame, KEY, '/permissions workspace-write') } catch (error) { failure = error }
  assert.equal(sent.length, 0)
  assert.match(String(failure?.message), /unknown preset/)
})
