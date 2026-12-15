import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../lib/bridge.js'

const KEY = 'single:u1'
const frame = { headers: { req_id: 'r1' }, body: {} }

function fixture() {
  const sent = []
  const calls = []
  const services = {
    commands: {
      execute: async (agent, line, attachments, signal) => {
        calls.push({ kind: 'execute', agent: agent.id, line, attachments, signal })
        return { result: { kind: 'success', text: 'Compacted 3 history items (~120 tokens).' } }
      },
    },
    sessionController: {
      cancel: async (request) => { calls.push({ kind: 'cancel', request }); return { accepted: true } },
      create: async (request) => { calls.push({ kind: 'create', request }); return { sessionId: 's2' } },
      resolveAgent: async (sessionId) => ({ agent: { id: sessionId } }),
    },
  }
  const conn = {
    ready: true,
    replyMarkdown: async (_frame, text) => { sent.push(text) },
    sendMarkdown: async (_target, text) => { sent.push(text) },
  }
  const store = {
    keyForSession: () => KEY,
    get: () => ({ sessionId: 's1', chatid: 'u1', chatType: 1, userid: 'u1' }),
    bind: (key, sessionId) => calls.push({ kind: 'bind', key, sessionId }),
    list: () => [],
  }
  const ctx = { get: (name) => services[name], sessionController: services.sessionController }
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

test('/clear cancels the active turn, creates and binds a fresh session', async () => {
  const { bridge, sent, calls } = fixture()
  await bridge.handleCommand(frame, KEY, '/clear')
  assert.deepEqual(calls.map((call) => call.kind), ['cancel', 'create', 'bind'])
  assert.deepEqual(calls[0].request, { sessionId: 's1' })
  assert.equal(calls[2].sessionId, 's2')
  assert.match(sent[0], /已清空并绑定新的 DSH 会话 `s2`/)
})

test('/compact executes the built-in command on the bound session agent', async () => {
  const { bridge, sent, calls } = fixture()
  await bridge.handleCommand(frame, KEY, '/compact')
  assert.deepEqual(calls, [{
    kind: 'execute', agent: 's1', line: '/compact', attachments: [], signal: bridge.signal,
  }])
  assert.match(sent[0], /Compacted 3 history items/)
})

test('/compact on an unbound chat reports the missing binding', async () => {
  const { bridge, sent, calls } = fixture()
  bridge.store.get = () => ({ chatid: 'u1', chatType: 1, userid: 'u1' })
  let failure
  try { await bridge.handleCommand(frame, KEY, '/compact') } catch (error) { failure = error }
  assert.equal(calls.length, 0)
  assert.match(String(failure?.message), /未绑定/)
})
