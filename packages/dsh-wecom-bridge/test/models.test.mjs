import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../lib/bridge.js'

const KEY = 'single:u1'
const frame = { headers: { req_id: 'r1' }, body: {} }

function fixture() {
  const sent = []
  const selections = []
  const services = {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async (provider) => [
        { provider, id: 'chat', name: 'Chat' },
        { provider, id: 'reasoner', name: 'Reasoner' },
      ],
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek', model: 'chat' }),
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      selectModel: async (request) => {
        selections.push(request)
        return { selected: { provider: request.provider, model: request.model } }
      },
    },
  }
  const conn = {
    ready: true,
    replyMarkdown: async (_frame, text) => { sent.push(text) },
    sendMarkdown: async (_target, text) => { sent.push(text) },
  }
  const store = {
    keyForSession: (id) => id === 's1' ? KEY : undefined,
    get: () => ({ chatid: 'u1', chatType: 1, userid: 'u1' }),
    bind: () => {},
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
  return { bridge, sent, selections }
}

test('/models lists provider/model routes and the current default', async () => {
  const { bridge, sent, selections } = fixture()
  await bridge.handleCommand(frame, KEY, '/models')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /可用模型/)
  assert.match(sent[0], /deepseek\/chat/)
  assert.match(sent[0], /deepseek\/reasoner/)
  assert.match(sent[0], /当前默认：`deepseek\/chat`/)
  assert.equal(selections.length, 0)
})

test('/models <number> selects from the last list for this chat', async () => {
  const { bridge, sent, selections } = fixture()
  await bridge.handleCommand(frame, KEY, '/models')
  await bridge.handleCommand(frame, KEY, '/models 2')
  assert.equal(selections.length, 1)
  assert.deepEqual(selections[0], { sessionId: 's1', provider: 'deepseek', model: 'reasoner' })
  assert.match(sent[1], /已切换当前会话模型：`deepseek\/reasoner`/)
})

test('/models <provider>/<model> selects directly', async () => {
  const { bridge, sent, selections } = fixture()
  await bridge.handleCommand(frame, KEY, '/models deepseek/chat')
  assert.deepEqual(selections[0], { sessionId: 's1', provider: 'deepseek', model: 'chat' })
  assert.match(sent[0], /已切换当前会话模型：`deepseek\/chat`/)
})

test('an invalid selection shows usage without calling selectModel', async () => {
  const { bridge, sent, selections } = fixture()
  await bridge.handleCommand(frame, KEY, '/models 99')
  assert.equal(selections.length, 0)
  assert.match(sent[0], /用法：`\/models`/)
})
