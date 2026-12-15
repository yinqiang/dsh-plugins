import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../lib/bridge.js'

const KEY = 'single:u1'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function fixture() {
  const cards = []
  const updates = []
  const conn = {
    ready: true,
    sendTemplateCard: async (target, card) => { cards.push({ target, card }) },
    updateTemplateCard: async (frame, card) => { updates.push({ frame, card }) },
    replyMarkdown: async () => {},
    sendMarkdown: async () => {},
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
  return { bridge, cards, updates }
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
