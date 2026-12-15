import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../lib/bridge.js'

const KEY = 'single:u1'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function fixture() {
  const cards = []
  const updates = []
  const briefs = []
  const events = []
  const conn = {
    ready: true,
    sendMarkdown: async (target, text) => { briefs.push({ target, text }); events.push('markdown') },
    sendTemplateCard: async (target, card) => { cards.push({ target, card }); events.push('card') },
    updateTemplateCard: async (frame, card) => { updates.push({ frame, card }) },
    replyMarkdown: async () => {},
  }
  const store = {
    keyForSession: (id) => id === 's1' ? KEY : undefined,
    get: () => ({ chatid: 'u1', chatType: 1, userid: 'u1' }),
    list: () => [],
  }
  const bridge = new Bridge({
    ctx: { get: () => undefined },
    config: {},
    conn,
    store,
    signal: new AbortController().signal,
    log: () => {},
  })
  return { bridge, cards, updates, briefs, events, conn }
}

function click(cardId, action, suffix = '') {
  return {
    headers: { req_id: 'click-1' },
    body: {
      chattype: 'single',
      from: { userid: 'u1' },
      event: { eventtype: 'template_card_event', template_card_event: { event_key: `${action}:${cardId}${suffix}`, task_id: cardId } },
    },
  }
}

const request = (questions) => ({ agent: { id: 's1' }, questions })
const next = () => { throw new Error('should not delegate') }

test('single-select question sends a card and returns the chosen option label', async () => {
  const { bridge, cards } = fixture()
  const result = bridge.onUserQuestion(request([{
    id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }],
  }]), next)
  await tick()
  assert.equal(cards.length, 1)
  assert.equal(cards[0].card.card_type, 'button_interaction')

  await bridge.onCardEvent(click(cards[0].card.task_id, 'qo', ':1'))
  assert.deepEqual(await result, { answers: [{ id: 'q1', selected: ['B'] }] })
  assert.equal(bridge.pendingQuestions(), 0)
})

test('multi-select toggles options and submits all chosen labels', async () => {
  const { bridge, cards, updates } = fixture()
  const result = bridge.onUserQuestion(request([{
    id: 'q1', question: 'Pick several', multiSelect: true,
    options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
  }]), next)
  await tick()
  const cardId = cards[0].card.task_id

  await bridge.onCardEvent(click(cardId, 'qt', ':0'))
  await bridge.onCardEvent(click(cardId, 'qt', ':2'))
  assert.equal(updates.length, 2)
  assert.equal(bridge.pendingQuestions(), 1)

  await bridge.onCardEvent(click(cardId, 'qdone'))
  assert.deepEqual(await result, { answers: [{ id: 'q1', selected: ['A', 'C'] }] })
})

test('custom button followed by a chat message becomes the answer', async () => {
  const { bridge, cards } = fixture()
  const result = bridge.onUserQuestion(request([{
    id: 'q1', question: 'Why?', options: [{ label: 'Because' }],
  }]), next)
  await tick()
  const cardId = cards[0].card.task_id

  await bridge.onCardEvent(click(cardId, 'qcustom'))
  assert.equal(bridge.consumeCustomText(KEY, 'my own reason'), true)
  await tick()
  assert.deepEqual(await result, { answers: [{ id: 'q1', selected: [], custom: 'my own reason' }] })
})

test('plan review returns the approve label selected', async () => {
  const { bridge, cards } = fixture()
  const result = bridge.onUserQuestion(request([{
    id: 'plan-review', question: 'Approve this plan?', detail: 'do the work',
    intent: { kind: 'plan-review', approve: 'Approve' },
    options: [{ label: 'Approve' }, { label: 'Keep planning' }],
  }]), next)
  await tick()
  await bridge.onCardEvent(click(cards[0].card.task_id, 'qo', ':0'))
  assert.deepEqual(await result, { answers: [{ id: 'plan-review', selected: ['Approve'] }] })
})

test('an unbound session delegates to the normal answerer', async () => {
  const { bridge, cards } = fixture()
  let delegated = false
  const answer = await bridge.onUserQuestion(
    { agent: { id: 'other' }, questions: [{ id: 'q1', question: 'Pick', options: [{ label: 'A' }] }] },
    async () => { delegated = true; return { answers: [] } },
  )
  assert.equal(delegated, true)
  assert.deepEqual(answer, { answers: [] })
  assert.equal(cards.length, 0)
})

const longDetail = '第一步：先检查配置文件与现有实现；\n第二步：补充单元测试覆盖长计划文本；\n第三步：提交并推送，然后在企微实测整个流程是否完整展示。'

test('a decision card is preceded by a brief with the full question and options', async () => {
  const { bridge, cards, briefs, events } = fixture()
  const result = bridge.onUserQuestion(request([{
    id: 'q1', header: '部署方式', question: '请选择这次的部署方式？', detail: longDetail,
    options: [{ label: '灰度', description: '先放 10% 流量观察' }, { label: '全量' }],
  }]), next)
  await tick()
  assert.deepEqual(events, ['markdown', 'card'])
  assert.equal(briefs.length, 1)
  assert.match(briefs[0].text, /需要你的决策/)
  assert.match(briefs[0].text, /部署方式/)
  assert.match(briefs[0].text, /请选择这次的部署方式/)
  assert.match(briefs[0].text, /第二步：补充单元测试覆盖长计划文本/)
  assert.match(briefs[0].text, /灰度 · 先放 10% 流量观察/)
  assert.match(briefs[0].text, /请在下方卡片中点选/)
  assert.equal(briefs[0].target.chatid, cards[0].target.chatid)

  await bridge.onCardEvent(click(cards[0].card.task_id, 'qo', ':0'))
  assert.deepEqual(await result, { answers: [{ id: 'q1', selected: ['灰度'] }] })
})

test('a plan review brief contains the whole plan markdown, not the card truncation', async () => {
  const { bridge, cards, briefs, events } = fixture()
  const plan = `# 改造计划\n${longDetail}\n## 风险\n需要重启桥接，期间企微连接会短暂断开。`
  const result = bridge.onUserQuestion(request([{
    id: 'plan-review', question: 'Approve this plan?', detail: plan,
    intent: { kind: 'plan-review', approve: 'Approve' },
    options: [{ label: 'Approve' }, { label: 'Keep planning' }],
  }]), next)
  await tick()
  assert.deepEqual(events, ['markdown', 'card'])
  assert.match(briefs[0].text, /计划待审阅/)
  assert.match(briefs[0].text, /改造计划/)
  assert.match(briefs[0].text, /需要重启桥接，期间企微连接会短暂断开/)

  await bridge.onCardEvent(click(cards[0].card.task_id, 'qo', ':0'))
  assert.deepEqual(await result, { answers: [{ id: 'plan-review', selected: ['Approve'] }] })
})

test('every question in a batch gets its own brief before its card', async () => {
  const { bridge, cards, briefs, events } = fixture()
  const result = bridge.onUserQuestion(request([
    { id: 'q1', question: 'First?', options: [{ label: 'A' }] },
    { id: 'q2', question: 'Second?', options: [{ label: 'B' }] },
  ]), next)
  await tick()
  await bridge.onCardEvent(click(cards[0].card.task_id, 'qo', ':0'))
  await tick()
  assert.deepEqual(events, ['markdown', 'card', 'markdown', 'card'])
  assert.equal(briefs.length, 2)
  assert.match(briefs[0].text, /First\?/)
  assert.match(briefs[1].text, /Second\?/)
  assert.match(briefs[0].text, /1\/2/)
  assert.match(briefs[1].text, /2\/2/)
  await bridge.onCardEvent(click(cards[1].card.task_id, 'qskip'))
  assert.deepEqual(await result, { answers: [
    { id: 'q1', selected: ['A'] }, { id: 'q2', selected: [] },
  ] })
})

test('a failed brief does not block the decision card', async () => {
  const { bridge, cards, conn } = fixture()
  conn.sendMarkdown = async () => { throw new Error('offline') }
  const result = bridge.onUserQuestion(request([{
    id: 'q1', question: 'Pick', options: [{ label: 'A' }],
  }]), next)
  await tick()
  assert.equal(cards.length, 1)
  await bridge.onCardEvent(click(cards[0].card.task_id, 'qo', ':0'))
  assert.deepEqual(await result, { answers: [{ id: 'q1', selected: ['A'] }] })
})
