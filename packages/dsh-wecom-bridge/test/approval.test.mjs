import test from 'node:test'
import assert from 'node:assert/strict'
import { Bridge } from '../lib/bridge.js'
import { chatKey } from '../lib/store.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function fixture(config = {}) {
  const sent = []
  const briefs = []
  const events = []
  const updated = []
  const conn = {
    ready: true,
    sendMarkdown: async (target, text) => { briefs.push({ target, text }); events.push('markdown') },
    sendTemplateCard: async (target, card) => { sent.push({ target, card }); events.push('card') },
    updateTemplateCard: async (frame, card) => { updated.push({ frame, card }) },
  }
  const store = {
    keyForSession: (id) => id === 's1' ? chatKey(1, 'u1') : undefined,
    get: () => ({ chatid: 'u1', chatType: 1, userid: 'u1' }),
    list: () => [],
  }
  const bridge = new Bridge({
    ctx: {},
    config: { approvalTimeoutMs: 200, ...config },
    conn,
    store,
    signal: new AbortController().signal,
    log: () => {},
  })
  return { bridge, conn, sent, updated, briefs, events }
}

const request = { agent: { id: 's1' }, toolName: 'bash', reason: 'delete a temp directory' }
const click = (taskId, key, userid = 'u1') => ({
  headers: { req_id: 'click-1' },
  body: {
    chattype: 'single',
    from: { userid },
    event: { eventtype: 'template_card_event', template_card_event: { event_key: key, task_id: taskId } },
  },
})

test('bound session gets a button card; approve returns allowed-once and updates the card', async () => {
  const { bridge, sent, updated } = fixture()
  let delegated = false
  const result = bridge.onApproval(request, async () => { delegated = true; return 'rejected' })
  await tick()

  assert.equal(sent.length, 1)
  const card = sent[0].card
  assert.equal(card.card_type, 'button_interaction')
  assert.equal(sent[0].target.chatid, 'u1')
  assert.match(card.button_list[0].key, /^approve:/)
  assert.match(card.button_list[1].key, /^reject:/)

  await bridge.onCardEvent(click(card.task_id, card.button_list[0].key))
  assert.equal(await result, 'allowed-once')
  assert.equal(delegated, false)
  assert.equal(updated.length, 1)
  assert.equal(updated[0].card.card_type, 'text_notice')
  assert.equal(bridge.pendingApprovals(), 0)
})

test('unbound session delegates to the normal answerer without sending a card', async () => {
  const { bridge, sent } = fixture()
  let delegated = false
  const outcome = await bridge.onApproval({ agent: { id: 'unknown' } }, async () => {
    delegated = true
    return 'rejected'
  })
  assert.equal(outcome, 'rejected')
  assert.equal(delegated, true)
  assert.equal(sent.length, 0)
})

test('a click from another chat or user is ignored', async () => {
  const { bridge, sent } = fixture({ approvalTimeoutMs: 500 })
  const result = bridge.onApproval(request, async () => 'unavailable')
  await tick()
  const taskId = sent[0].card.task_id

  await bridge.onCardEvent(click(taskId, `approve:${taskId}`, 'intruder'))
  assert.equal(bridge.pendingApprovals(), 1)

  const mismatched = click(taskId, `approve:${taskId}`)
  mismatched.body.event.template_card_event.task_id = 'another-task'
  await bridge.onCardEvent(mismatched)
  assert.equal(bridge.pendingApprovals(), 1)

  await bridge.onCardEvent({ ...click(taskId, `reject:${taskId}`), body: {
    chattype: 'group', chatid: 'another-group', from: { userid: 'u1' },
    event: { eventtype: 'template_card_event', template_card_event: { event_key: `reject:${taskId}`, task_id: taskId } },
  } })
  assert.equal(bridge.pendingApprovals(), 1)

  await bridge.onCardEvent(click(taskId, `reject:${taskId}`))
  assert.equal(await result, 'rejected')
})

test('timeout delegates to the GUI instead of leaving the approval hanging', async () => {
  const { bridge } = fixture({ approvalTimeoutMs: 20 })
  let delegated = false
  const outcome = await bridge.onApproval(request, async () => {
    delegated = true
    return 'rejected'
  })
  assert.equal(delegated, true)
  assert.equal(outcome, 'rejected')
  assert.equal(bridge.pendingApprovals(), 0)
})

test('failure to send the card delegates to the GUI', async () => {
  const { bridge, conn } = fixture()
  conn.sendTemplateCard = async () => { throw new Error('offline') }
  let delegated = false
  const outcome = await bridge.onApproval(request, async () => {
    delegated = true
    return 'unavailable'
  })
  assert.equal(delegated, true)
  assert.equal(outcome, 'unavailable')
  assert.equal(bridge.pendingApprovals(), 0)
})

test('the approval card is preceded by a brief with the full reason', async () => {
  const { bridge, sent, briefs, events } = fixture()
  const reason = '需要在仓库外写入 12 个文件，其中包含配置目录与日志目录；请先确认这些路径，再决定是否允许本次执行。'
  const result = bridge.onApproval({ agent: { id: 's1' }, toolName: 'bash', reason }, async () => 'rejected')
  await tick()
  assert.deepEqual(events, ['markdown', 'card'])
  assert.match(briefs[0].text, /审批请求/)
  assert.match(briefs[0].text, /bash/)
  assert.match(briefs[0].text, /请先确认这些路径，再决定是否允许本次执行/)
  assert.equal(briefs[0].target.chatid, sent[0].target.chatid)

  await bridge.onCardEvent(click(sent[0].card.task_id, sent[0].card.button_list[0].key))
  assert.equal(await result, 'allowed-once')
})
