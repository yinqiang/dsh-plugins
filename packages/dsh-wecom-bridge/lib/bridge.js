/**
 * WeCom <-> DSH orchestration.
 *
 * One WeCom conversation (single or group) owns one DSH Session; the routing
 * table is durable so many conversations keep their own session across DSH
 * restarts. Inbound text becomes `sessionController.prompt`, inbound media
 * becomes a staged file receipt on the same prompt.
 *
 * Outbound messages are deliberately sparse. WeCom caps a conversation at
 * 30 messages/minute and 1000/hour, its `stream` type needs full-content
 * refreshes under one req_id, at most ~85 intermediate frames, and a
 * `finish=true` within 10 minutes (846608/846604 afterwards). Streaming the
 * model's thinking and tool calls into that channel both floods the UI and
 * fails on long turns. So the bridge sends only:
 *   - one `收到，正在处理…` acknowledgement when a requirement is accepted,
 *   - one final markdown answer (or `aibot_send_msg` when no callback window),
 *   - a few decision notices (approval asked/decided, goal, plan mode),
 *   - errors. Tools, steps, todos, compaction, subagents and `<think>` blocks
 *     stay on the Host side.
 */
import { createDecipheriv, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { chatKey } from './store.js'

const MESSAGE_BYTES = 20_480
const REPLY_WINDOW_MS = 23 * 60 * 60 * 1000
const APPROVAL_TTL_MS = 5 * 60 * 1000
const MAX_DECISIONS_PER_RUN = 3
const errorText = (error) => String(error?.message ?? error)

function byteTruncate(text, max) {
  const value = String(text ?? '')
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= max) return value
  let end = max
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

function textOf(value, depth = 0) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    let out = ''
    for (const item of value) out += textOf(item, depth + 1)
    return out
  }
  if (value === null || typeof value !== 'object' || depth > 5) return ''
  if (typeof value.text === 'string') return value.text
  if (typeof value.content === 'string') return value.content
  if (Array.isArray(value.content)) return textOf(value.content, depth + 1)
  if (Array.isArray(value.parts)) return textOf(value.parts, depth + 1)
  if (value.message !== undefined) return textOf(value.message, depth + 1)
  return ''
}

function shortTitle(text, limit = 48) {
  const clean = String(text ?? '').replace(/[\r\n`*_\[\]<>]/g, ' ').replace(/\s+/g, ' ').trim()
  if (clean === '') return ''
  const points = [...clean]
  if (points.length <= limit) return clean
  let end = 0
  for (let index = 0; index < limit; index += 1) end += points[index].length
  return `${clean.slice(0, end)}…`
}

const DECISION_LABELS = new Map([
  ['approval/asked', '⚠️ 需要你确认'],
  ['approval/decided', '✅ 已确认'],
  ['goal/change', '🎯 目标更新'],
  ['plan/mode', '📐 计划模式调整'],
])

function decisionText(type, data) {
  const value = data && typeof data === 'object' ? data : {}
  const detail = shortTitle(textOf(
    value.reason ?? value.description ?? value.objective ?? value.text ?? value.title ?? value.request ?? '',
  ), 72)
  const label = DECISION_LABELS.get(type)
  return label === undefined ? '' : `${label}${detail ? `：${detail}` : ''}`
}

function safeName(name, fallback) {
  const leaf = basename(String(name || '')).replace(/[^\w.\-\u4e00-\u9fff]/g, '_')
  return (leaf && leaf.length <= 200 ? leaf : fallback).replace(/^\.+/, '') || fallback
}

/** WeCom encrypts downloaded media with AES-256-CBC and 32-byte PKCS#7 padding. */
function decryptMedia(buffer, aesKey) {
  if (typeof aesKey !== 'string' || aesKey === '') return buffer
  const key = Buffer.from(aesKey, 'base64')
  if (key.length !== 32) return buffer
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  decipher.setAutoPadding(false)
  const decrypted = Buffer.concat([decipher.update(buffer), decipher.final()])
  const pad = decrypted[decrypted.length - 1]
  if (pad >= 1 && pad <= 32 && pad <= decrypted.length) {
    let valid = true
    for (let index = decrypted.length - pad; index < decrypted.length; index += 1) {
      if (decrypted[index] !== pad) { valid = false; break }
    }
    if (valid) return decrypted.subarray(0, decrypted.length - pad)
  }
  return decrypted
}

function dispositionName(header) {
  if (typeof header !== 'string') return ''
  const extended = /filename\*=UTF-8''([^;\s]+)/i.exec(header)
  if (extended) { try { return decodeURIComponent(extended[1]) } catch { /* keep raw */ } }
  const plain = /filename="?([^";\s]+)"?/i.exec(header)
  return plain ? plain[1] : ''
}

async function * singleChunk(buffer) {
  yield buffer
}

class Progress {
  constructor(bridge) {
    this.bridge = bridge
    this.states = new Map()
  }

  has(key) { return this.states.has(key) }

  begin(key, frame, acknowledgement) {
    if (this.states.has(key)) return this.states.get(key)
    const state = {
      key, frame,
      startedAt: Date.now(),
      answer: '',
      queue: Promise.resolve(),
      decisions: 0,
      lastDecision: '',
      finished: false,
    }
    this.states.set(key, state)
    // Same serial queue: replies under one req_id must wait for their ack.
    if (frame && acknowledgement) this.enqueue(state, acknowledgement)
    return state
  }

  beginAmbient(key) { return this.begin(key, null) }

  answer(key, text) {
    const state = this.states.get(key)
    if (state === undefined || state.finished || !text) return
    state.answer = String(text)
  }

  decision(key, text) {
    const state = this.states.get(key)
    if (state === undefined || state.finished || !text) return
    if (state.decisions >= MAX_DECISIONS_PER_RUN || state.lastDecision === text) return
    state.decisions += 1
    state.lastDecision = text
    void this.enqueue(state, text)
  }

  enqueue(state, text) {
    const body = byteTruncate(text, MESSAGE_BYTES)
    if (body.trim() === '') return state.queue
    state.queue = state.queue.then(async () => {
      await this.send(state, body)
    }).catch((error) => {
      this.bridge.log(`message send failed: ${String(error)}`)
    })
    return state.queue
  }

  async send(state, text) {
    const active = Date.now() - state.startedAt < REPLY_WINDOW_MS
    await this.bridge.answerTo(active ? state.frame : undefined, state.key, text,
      'reply failed, using proactive:')
  }

  finish(key) {
    const state = this.states.get(key)
    if (state === undefined || state.finished) return Promise.resolve()
    state.finished = true
    const run = this.enqueue(state, state.answer.trim() || '✅ 本轮已完成')
    this.states.delete(key)
    return run
  }

  clear() { this.states.clear() }
}

export class Bridge {
  /**
   * @param options - dependencies.
   * @param options.ctx - plugin context (root context, sees scoped Session events).
   * @param options.config - row config.
   * @param options.conn - WeComLongConnection.
   * @param options.store - BindingStore.
   * @param options.signal - plugin lifetime signal.
   * @param options.log - diagnostic logger.
   */
  constructor({ ctx, config, conn, store, signal, log }) {
    this.ctx = ctx
    this.config = config || {}
    this.conn = conn
    this.store = store
    this.signal = signal
    this.log = log || (() => {})
    this.progress = new Progress(this)
    this.state = { connected: false, authenticated: false, detail: 'starting' }
    this.approvals = new Map()
    this.approvalTimeoutMs = Math.max(1_000, Number(this.config.approvalTimeoutMs) || APPROVAL_TTL_MS)
    this.questions = new Map()
    this.questionCards = new Map()
    this.questionTimeoutMs = Math.max(1_000, Number(this.config.questionTimeoutMs) || APPROVAL_TTL_MS)
    this.modelLists = new Map()
    this.modelCatalogCache = { at: 0, rows: [] }
    this.permissionLists = new Map()
  }

  service(name) {
    return typeof this.ctx.get === 'function' ? this.ctx.get(name) : undefined
  }

  onState(next) {
    if (next.connected === this.state.connected && next.authenticated === this.state.authenticated
      && next.detail === this.state.detail) return
    this.state = { ...this.state, ...next }
  }

  progressEnabled(key) {
    return this.config.progress !== false && this.store.get(key)?.progress !== false
  }

  ackText() {
    return typeof this.config.ackText === 'string' && this.config.ackText.trim() !== ''
      ? this.config.ackText.trim() : '收到，正在处理…'
  }

  targetFor(key) {
    const binding = this.store.get(key)
    if (!binding || !binding.chatid) return undefined
    return { chatid: binding.chatid, chatType: binding.chatType === 2 ? 2 : 1 }
  }

  async answerTo(frame, key, text, label = 'command reply failed, using proactive:') {
    const body = byteTruncate(text, MESSAGE_BYTES)
    if (frame?.headers?.req_id) {
      try {
        await this.conn.replyMarkdown(frame, body)
        return
      } catch (error) {
        this.log(`${label} ${String(error)}`)
      }
    }
    const target = this.targetFor(key)
    if (target) await this.conn.sendMarkdown(target, body)
  }

  async onMessage(frame) {
    const body = frame.body || {}
    const single = body.chattype !== 'group' && body.chattype !== 2
    const chatType = single ? 1 : 2
    const chatid = single
      ? (body.from?.userid || body.chatid || '')
      : (body.chatid || body.from?.userid || '')
    if (!chatid) { this.log('callback has no chat identity'); return }
    const userid = body.from?.userid || ''
    const allowed = Array.isArray(this.config.allowedUserIds) ? this.config.allowedUserIds : []
    if (allowed.length > 0 && !allowed.includes(userid)) {
      this.log(`user ${userid} is not in allowedUserIds`)
      return
    }
    const key = chatKey(chatType, chatid)
    const { text, media } = this.readCallback(body)
    const content = (text || '').trim()
    if (!content && media.length === 0) return
    if (!content.startsWith('/') && this.consumeCustomText(key, content)) return
    this.store.touch(key, { chatid, chatType, userid, lastReqId: frame.headers?.req_id })
    if (content.startsWith('/')) {
      await this.handleCommand(frame, key, content).catch((error) => {
        this.log(`command failed: ${String(error)}`)
        return this.answerTo(frame, key, `⚠️ 命令执行失败：${errorText(error)}`)
      })
      return
    }
    if (!content && media.length === 0) return
    await this.forward(frame, key, content, media).catch((error) => {
      this.log(`forward failed: ${String(error)}`)
      return this.answerTo(frame, key, `⚠️ 提交需求失败：${errorText(error)}`)
    })
  }

  readCallback(body) {
    const media = []
    const parts = []
    const type = body.msgtype
    if (type === 'text') parts.push(body.text?.content || '')
    else if (type === 'voice') parts.push(body.voice?.content || '')
    else if (type === 'mixed') {
      for (const item of body.mixed?.msg_item || []) {
        if (item.msgtype === 'text') parts.push(item.text?.content || '')
        else this.pushMedia(media, item.msgtype, item[item.msgtype])
      }
    } else this.pushMedia(media, type, body[type])
    // A quoted message is context, not a command.
    if (body.quote?.msgtype === 'text' && body.quote.text?.content) {
      parts.push(`（引用）${body.quote.text.content}`)
    }
    return { text: parts.filter(Boolean).join('\n'), media }
  }

  pushMedia(media, type, payload) {
    if (!payload || typeof payload !== 'object') return
    if (typeof payload.url !== 'string' || payload.url === '') return
    if (!['file', 'image', 'video', 'voice'].includes(type)) return
    media.push({
      type,
      url: payload.url,
      aeskey: payload.aeskey,
      filename: payload.filename || '',
    })
  }

  async forward(frame, key, text, media) {
    const sessionId = await this.ensureSession(key)
    const admitted = await Promise.all(media.map(async (item) => {
      try { return { item, saved: await this.admitMedia(sessionId, item) } }
      catch (error) { return { item, error } }
    }))
    const content = []
    const receipts = []
    const notes = []
    for (const { item, saved, error } of admitted) {
      if (error) { notes.push(`⚠️ 文件 ${item.filename || item.type} 处理失败：${errorText(error)}`); continue }
      if (saved.receiptId) receipts.push({ type: 'file', receiptId: saved.receiptId })
      notes.push(`📎 已收到文件 ${saved.name}${saved.path ? `（保存到 ${saved.path}）` : ''}`)
    }
    const requirement = [text, ...notes].filter(Boolean).join('\n')
    if (requirement.trim() !== '') content.push({ type: 'text', text: requirement })
    for (const receipt of receipts) content.push(receipt)
    if (content.length === 0) {
      await this.answerTo(frame, key, '⚠️ 空需求，未提交。')
      return
    }
    await this.ctx.sessionController.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content,
    }, this.signal)
    // Always acknowledge a requirement, even when result/decision pushes are off.
    if (this.progressEnabled(key)) this.progress.begin(key, frame, this.ackText())
    else await this.answerTo(frame, key, this.ackText())
  }

  async admitMedia(sessionId, item) {
    const maxBytes = this.maxBytes()
    const response = await fetch(item.url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`download HTTP ${String(response.status)}`)
    const raw = Buffer.from(await response.arrayBuffer())
    if (maxBytes > 0 && raw.length > maxBytes) throw new Error(`file exceeds ${String(maxBytes)} bytes`)
    const bytes = decryptMedia(raw, item.aeskey)
    const name = safeName(item.filename || dispositionName(response.headers.get('content-disposition')), `${item.type}_${Date.now()}.bin`)
    let receiptId
    if (this.ctx.fileUploads && typeof this.ctx.fileUploads.uploadStream === 'function') {
      try {
        const staged = await this.ctx.fileUploads.uploadStream({
          sessionId,
          data: singleChunk(bytes),
          name,
          signal: this.signal,
        })
        receiptId = staged?.receiptId
      } catch (error) {
        this.log(`file staging failed, falling back to disk only: ${String(error)}`)
      }
    }
    let path
    if (this.config.saveInboundFiles !== false) {
      try {
        const cwd = await this.sessionCwd(sessionId)
        const dir = join(cwd, '.dsh-wecom-inbox')
        mkdirSync(dir, { recursive: true })
        path = join(dir, name)
        writeFileSync(path, bytes)
      } catch (error) {
        this.log(`inbound file save failed: ${String(error)}`)
        path = undefined
      }
    }
    return { receiptId, name, path }
  }

  maxBytes() {
    return Math.max(0, Number(this.config.maxFileBytes) || 20 * 1024 * 1024)
  }

  async ensureSession(key) {
    const binding = this.store.get(key)
    if (binding?.sessionId) return binding.sessionId
    const request = {}
    const directory = this.config.defaultCwd
    if (typeof directory === 'string' && directory.trim() !== '') request.cwd = directory.trim()
    const created = await this.ctx.sessionController.create(request)
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionController.create returned no sessionId')
    this.store.bind(key, sessionId)
    return sessionId
  }

  async sessionCwd(sessionId) {
    let session = this.ctx.sessions.get(sessionId)
    if (session === undefined) {
      try {
        const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
        if (resolved && 'agent' in resolved) session = resolved.agent.session
      } catch (error) {
        this.log(`resolveAgent failed: ${String(error)}`)
      }
    }
    if (session !== undefined) {
      try { return this.ctx.workingDirectory.get(session) } catch (error) { this.log(`cwd read failed: ${String(error)}`) }
    }
    return typeof this.config.defaultCwd === 'string' && this.config.defaultCwd !== '' ? this.config.defaultCwd : process.cwd()
  }

  async fsTarget(sessionId, path) {
    const cwd = await this.sessionCwd(sessionId)
    const absolute = isAbsolute(path) ? path : join(cwd, path)
    return this.ctx.fs.resolve(absolute, { cwd })
  }

  onSessionEvent(session, event) {
    const type = event?.type
    const isResult = type === 'assistant/message' || type === 'turn/end'
    const isDecision = DECISION_LABELS.has(type)
    if (!isResult && !isDecision) return
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return
    const key = this.store.keyForSession(sessionId)
    if (key === undefined || !this.progressEnabled(key)) return
    if (!this.progress.has(key)) this.progress.beginAmbient(key)
    if (type === 'assistant/message') {
      const answer = textOf(event?.data)
      if (answer.trim() !== '') this.progress.answer(key, answer.trim())
      return
    }
    if (isDecision) {
      const line = decisionText(type, event?.data)
      if (line) this.progress.decision(key, line)
      return
    }
    if (type === 'turn/end') {
      void this.progress.finish(key).catch((error) => this.log(`result send failed: ${String(error)}`))
    }
  }

  onSessionError(sessionId, message) {
    const key = this.store.keyForSession(sessionId)
    if (key === undefined) return
    void this.answerTo(undefined, key, `⚠️ 会话报错：${message}`)
      .catch((error) => this.log(`error notify failed: ${String(error)}`))
  }

  pendingApprovals() {
    return this.approvals.size
  }

  approvalCard(taskId, toolName, reason) {
    const tool = shortTitle(String(toolName || 'tool'), 40)
    const detail = shortTitle(String(reason || ''), 120)
    return {
      card_type: 'button_interaction',
      main_title: {
        title: 'DSH 审批请求',
        desc: [tool, detail].filter(Boolean).join('：'),
      },
      button_list: [
        { text: '允许一次', key: `approve:${taskId}`, style: 1 },
        { text: '拒绝', key: `reject:${taskId}`, style: 2 },
      ],
      task_id: taskId,
    }
  }

  /** The full, untruncated context behind an approval card. */
  approvalBrief(toolName, reason) {
    const lines = ['**⚠️ DSH 审批请求**', `工具：\`${String(toolName || 'tool')}\``]
    const detail = String(reason || '').trim()
    if (detail !== '') lines.push('', detail)
    lines.push('', '请在下方卡片点「允许一次」或「拒绝」。')
    return byteTruncate(lines.join('\n'), 4000)
  }

  /**
   * Claim an approval only for a WeCom-bound Session. Anything else is handed
   * back to the normal answerer chain so an approval never hangs because of us.
   */
  async onApproval(req, next) {
    const sessionId = req?.agent?.id
    const boundKey = this.store.keyForSession(sessionId)
    this.log(`approval request observed: session=${String(sessionId || '(none)')} chat=${String(boundKey || '(unbound)')} tool=${String(req?.toolName || '')}`)
    const delegate = typeof next === 'function' ? next : async () => 'unavailable'
    const key = boundKey
    if (!key || !this.conn.ready) return delegate()
    const binding = this.store.get(key)
    const target = this.targetFor(key)
    if (!target) return delegate()

    const taskId = randomUUID()
    const reason = req?.displayReason?.zh || req?.displayReason?.en || req?.reason || ''
    let resolveDecision
    const decision = new Promise((resolve) => { resolveDecision = resolve })
    let resolveDelegated
    const delegated = new Promise((resolve) => { resolveDelegated = resolve })
    let settled = false
    let timer = null
    let onAbort

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      if (req?.signal && onAbort) req.signal.removeEventListener('abort', onAbort)
      this.approvals.delete(taskId)
    }
    const settle = (outcome) => {
      if (settled) return
      settled = true
      cleanup()
      resolveDecision(outcome)
    }
    const fallback = async () => {
      if (settled) return
      settled = true
      cleanup()
      try { resolveDelegated(await delegate()) } catch (error) {
        this.log(`approval delegate failed: ${String(error)}`)
        resolveDelegated('unavailable')
      }
    }

    onAbort = () => settle('cancelled')
    if (req?.signal?.aborted) return delegate()
    req?.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      this.log(`approval ${taskId} timed out; delegating to GUI`)
      void fallback()
    }, this.approvalTimeoutMs)
    timer.unref?.()

    this.approvals.set(taskId, { key, target, userid: binding?.userid || '', settle, fallback })
    try {
      await this.conn.sendMarkdown(target, this.approvalBrief(req?.toolName, reason))
    } catch (error) {
      this.log(`approval brief failed: ${String(error)}`)
    }
    try {
      await this.conn.sendTemplateCard(target, this.approvalCard(taskId, req?.toolName, reason))
      this.log(`approval card sent: task=${taskId} session=${String(sessionId)} chat=${key}`)
    } catch (error) {
      this.log(`approval card failed: ${String(error)}; delegating to GUI`)
      void fallback()
    }
    return Promise.race([decision, delegated])
  }

  clickIdentity(frame) {
    const single = frame?.body?.chattype !== 'group' && frame?.body?.chattype !== 2
    const chatid = single
      ? (frame?.body?.from?.userid || frame?.body?.chatid || '')
      : (frame?.body?.chatid || frame?.body?.from?.userid || '')
    return { key: chatKey(single ? 1 : 2, chatid), userid: frame?.body?.from?.userid || '' }
  }

  async onCardEvent(frame) {
    const event = frame?.body?.event || {}
    const nested = event.template_card_event || {}
    const eventKey = String(nested.event_key ?? nested.key ?? event.event_key ?? event.key ?? event.eventkey
      ?? frame?.body?.event_key ?? frame?.body?.key ?? '')
    const taskId = String(nested.task_id ?? event.task_id ?? event.taskid ?? frame?.body?.task_id ?? '')
    if (eventKey === '') {
      this.log(`card event without key: body=${JSON.stringify(frame?.body ?? {}).slice(0, 600)}`)
    }
    const identity = this.clickIdentity(frame)
    const approveMatch = /^(approve|reject):(.+)$/.exec(eventKey)
    const questionMatch = /^(qo|qt|qdone|qcustom|qskip):([^:]+)(?::(\d+))?$/.exec(eventKey)

    if (approveMatch) {
      const id = approveMatch[2]
      if (taskId !== '' && id !== taskId) {
        this.log(`approval card click with mismatched task id ignored: ${eventKey} / ${taskId}`)
        return
      }
      const pending = this.approvals.get(id)
      if (!pending) { this.log(`approval card click ignored (no pending task): ${eventKey}`); return }
      if (identity.key !== pending.key || (pending.userid && identity.userid !== pending.userid)) {
        this.log(`approval card click from another chat/user ignored: task=${id}`)
        return
      }
      const approve = approveMatch[1] === 'approve'
      pending.settle(approve ? 'allowed-once' : 'rejected')
      try {
        await this.conn.updateTemplateCard(frame, {
          card_type: 'text_notice',
          main_title: { title: approve ? '已允许一次 ✅' : '已拒绝 ❌', desc: shortTitle(eventKey, 80) },
          task_id: id,
        })
      } catch (error) {
        this.log(`approval card update failed: ${String(error)}`)
      }
      return
    }

    if (questionMatch) {
      const cardId = questionMatch[2]
      if (taskId !== '' && cardId !== taskId) {
        this.log(`question card click with mismatched task id ignored: ${eventKey} / ${taskId}`)
        return
      }
      const ref = this.questionCards.get(cardId)
      const pending = ref ? this.questions.get(ref.batchId) : undefined
      if (!pending) { this.log(`question card click ignored (no pending question): ${eventKey}`); return }
      if (identity.key !== pending.key || (pending.userid && identity.userid !== pending.userid)) {
        this.log(`question card click from another chat/user ignored: task=${cardId}`)
        return
      }
      if (pending.currentCard !== cardId) {
        this.log(`stale question card click ignored: task=${cardId}`)
        return
      }
      await this.onQuestionClick(pending, cardId, questionMatch[1], Number(questionMatch[3] ?? -1), frame)
      return
    }

    this.log(`card click ignored (unknown key): ${eventKey || taskId}`)
  }

  pendingQuestions() {
    return this.questions.size
  }

  /**
   * A card's `main_title.desc` is capped by WeCom, so a plan markdown or a
   * long decision would be cut away. Send the complete question, detail (the
   * plan markdown for `plan-review`), and option descriptions as text first,
   * then let the card carry only the clickable choices.
   */
  questionBrief(question, index, total) {
    const options = Array.isArray(question?.options) ? question.options : []
    const isPlan = question?.intent?.kind === 'plan-review'
    const lines = [isPlan ? '**📐 计划待审阅**' : '**❓ 需要你的决策**']
    if (total > 1) lines[0] += `（${String(index + 1)}/${String(total)}）`
    const header = shortTitle(String(question?.header || ''), 80)
    const prompt = String(question?.question || '').trim()
    const detail = String(question?.detail || '').trim()
    if (header !== '') lines.push(`**${header}**`)
    if (prompt !== '') lines.push(prompt)
    if (detail !== '') lines.push('', detail)
    if (options.length > 0) {
      lines.push('', '**选项**')
      for (let item = 0; item < options.length; item += 1) {
        const label = String(options[item]?.label ?? '')
        const description = shortTitle(String(options[item]?.description ?? ''), 200)
        lines.push(`${String(item + 1)}. ${label}${description !== '' ? ` · ${description}` : ''}`)
      }
    }
    lines.push('', '请在下方卡片中点选；也可以点「自定义」后直接发文字，或点「跳过」。')
    return byteTruncate(lines.join('\n'), 4000)
  }

  questionCard(taskId, question, selected) {
    const options = Array.isArray(question.options) ? question.options : []
    const multi = question.multiSelect === true
    const limit = multi ? 3 : 4
    const buttons = []
    for (let index = 0; index < Math.min(options.length, limit); index += 1) {
      const chosen = selected.includes(index)
      buttons.push({
        text: shortTitle(`${chosen ? '✓ ' : ''}${String(options[index].label || '')}`, 10),
        key: `${multi ? 'qt' : 'qo'}:${taskId}:${index}`,
        style: chosen ? 2 : 1,
      })
    }
    if (multi) buttons.push({ text: '提交', key: `qdone:${taskId}`, style: 1 })
    buttons.push({ text: '自定义', key: `qcustom:${taskId}`, style: 3 })
    buttons.push({ text: '跳过', key: `qskip:${taskId}`, style: 4 })
    const detail = [question.question, question.detail].filter(Boolean).join(' · ')
    return {
      card_type: 'button_interaction',
      main_title: { title: shortTitle(question.header || question.question || '请选择', 26), desc: shortTitle(detail, 60) },
      button_list: buttons,
      task_id: taskId,
    }
  }

  async sendQuestionCard(pending, index) {
    const cardId = randomUUID()
    pending.currentCard = cardId
    pending.cardTasks.add(cardId)
    this.questionCards.set(cardId, { batchId: pending.id, index })
    try {
      await this.conn.sendMarkdown(pending.target,
        this.questionBrief(pending.questions[index], index, pending.questions.length))
    } catch (error) {
      this.log(`question brief send failed: ${String(error)}`)
    }
    try {
      await this.conn.sendTemplateCard(pending.target, this.questionCard(cardId, pending.questions[index], [...pending.selections]))
    } catch (error) {
      this.log(`question card send failed: ${String(error)}; delegating to GUI`)
      void pending.fallback()
    }
  }

  async onQuestionClick(pending, cardId, action, index, frame) {
    const question = pending.questions[pending.index]
    const options = Array.isArray(question.options) ? question.options : []
    if ((action === 'qo' || action === 'qt') && (index < 0 || index >= options.length)) {
      this.log(`question option out of range: ${index}`)
      return
    }
    if (action === 'qt') {
      if (pending.selections.has(index)) pending.selections.delete(index)
      else pending.selections.add(index)
      try {
        await this.conn.updateTemplateCard(frame, this.questionCard(cardId, question, [...pending.selections]))
      } catch (error) {
        this.log(`question card refresh failed: ${String(error)}`)
      }
      return
    }
    if (action === 'qcustom') {
      pending.awaitingCustom = question.id
      pending.customFrame = frame
      try {
        await this.conn.updateTemplateCard(frame, {
          card_type: 'text_notice',
          main_title: { title: '请输入自定义答案', desc: '下一条文字消息会作为本题答案。' },
          task_id: cardId,
        })
      } catch (error) {
        this.log(`question card update failed: ${String(error)}`)
      }
      return
    }

    let selected = []
    let custom
    if (action === 'qo') selected = [options[index].label]
    else if (action === 'qdone') selected = [...pending.selections].sort((a, b) => a - b).map((at) => options[at].label)
    else if (action === 'qskip') selected = []
    await this.finishQuestion(pending, cardId, frame, selected, custom)
  }

  async finishQuestion(pending, cardId, frame, selected, custom) {
    const question = pending.questions[pending.index]
    pending.answers.push({ id: question.id, selected, ...(custom === undefined ? {} : { custom }) })
    pending.selections = new Set()
    pending.awaitingCustom = null
    this.questionCards.delete(cardId)
    pending.cardTasks.delete(cardId)
    try {
      await this.conn.updateTemplateCard(frame, {
        card_type: 'text_notice',
        main_title: { title: '已记录 ✅', desc: shortTitle(selected.join('、') || (custom || '跳过'), 60) },
        task_id: cardId,
      })
    } catch (error) {
      this.log(`question card update failed: ${String(error)}`)
    }
    pending.index += 1
    if (pending.index < pending.questions.length) await this.sendQuestionCard(pending, pending.index)
    else pending.settle({ answers: pending.answers })
  }

  consumeCustomText(key, text) {
    for (const pending of this.questions.values()) {
      if (pending.key !== key || pending.awaitingCustom === null) continue
      const cardId = pending.currentCard
      pending.awaitingCustom = null
      const frame = pending.customFrame || { headers: { req_id: '' } }
      pending.customFrame = undefined
      void this.finishQuestion(pending, cardId, frame, [], text)
      return true
    }
    return false
  }

  async onUserQuestion(req, next) {
    const sessionId = req?.agent?.id
    const boundKey = this.store.keyForSession(sessionId)
    this.log(`user question observed: session=${String(sessionId || '(none)')} chat=${String(boundKey || '(unbound)')} questions=${String(req?.questions?.length ?? 0)}`)
    const delegate = typeof next === 'function' ? next : async () => ({ answers: [] })
    const key = boundKey
    if (!key || !this.conn.ready) return delegate()
    const questions = Array.isArray(req?.questions) ? req.questions : []
    if (questions.length === 0) return delegate()
    const binding = this.store.get(key)
    const target = this.targetFor(key)
    if (!target) return delegate()

    const id = randomUUID()
    let resolveDecision
    const decision = new Promise((resolve) => { resolveDecision = resolve })
    let resolveDelegated
    const delegated = new Promise((resolve) => { resolveDelegated = resolve })
    let settled = false
    let timer = null
    let onAbort
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      if (req?.signal && onAbort) req.signal.removeEventListener('abort', onAbort)
      for (const cardId of pending.cardTasks) this.questionCards.delete(cardId)
      this.questions.delete(id)
    }
    const settle = (answer) => {
      if (settled) return
      settled = true
      cleanup()
      resolveDecision(answer)
    }
    const fallback = async () => {
      if (settled) return
      settled = true
      cleanup()
      try { resolveDelegated(await delegate()) } catch (error) {
        this.log(`user-question delegate failed: ${String(error)}`)
        resolveDelegated({ answers: [] })
      }
    }

    const pending = {
      id, key, target, userid: binding?.userid || '', questions,
      index: 0, answers: [], selections: new Set(), awaitingCustom: null,
      cardTasks: new Set(), currentCard: '', settle, fallback,
    }
    onAbort = () => fallback()
    if (req?.signal?.aborted) return delegate()
    req?.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      this.log(`user question ${id} timed out; delegating to GUI`)
      void fallback()
    }, this.questionTimeoutMs)
    timer.unref?.()
    this.questions.set(id, pending)
    await this.sendQuestionCard(pending, 0)
    return Promise.race([decision, delegated])
  }

  async commandTestCard(frame, key) {
    const binding = this.store.get(key)
    if (!binding?.chatid) return this.answerTo(frame, key, '当前会话尚未绑定，先发一条消息。')
    const taskId = randomUUID()
    try {
      await this.conn.sendTemplateCard({ chatid: binding.chatid, chatType: binding.chatType === 2 ? 2 : 1 }, {
        card_type: 'button_interaction',
        main_title: { title: '按钮测试', desc: '点击任一按钮确认模板卡片能正常显示。' },
        button_list: [
          { text: '收到', key: `test:${taskId}`, style: 1 },
          { text: '取消', key: `testno:${taskId}`, style: 2 },
        ],
        task_id: taskId,
      })
      return this.answerTo(frame, key, '已发送测试卡片；若只看到这条文字，说明企微没有渲染模板卡片。')
    } catch (error) {
      return this.answerTo(frame, key, `测试卡片发送失败：${errorText(error)}`)
    }
  }

  async modelCatalog() {
    if (Date.now() - this.modelCatalogCache.at < 60_000 && this.modelCatalogCache.rows.length > 0) {
      return this.modelCatalogCache.rows
    }
    const llm = this.service('llm')
    if (!llm || typeof llm.listProviders !== 'function') throw new Error('模型服务在当前组合中不可用')
    const providers = await llm.listProviders()
    const rows = []
    const seen = new Set()
    for (const provider of providers || []) {
      let models = []
      try {
        models = typeof llm.listModels === 'function' ? await llm.listModels(provider.id) : []
      } catch (error) {
        this.log(`model list for ${provider.id} failed: ${String(error)}`)
        continue
      }
      for (const model of models || []) {
        const id = String(model.id || '')
        if (id === '') continue
        const name = `${provider.id}/${id}`
        if (seen.has(name)) continue
        seen.add(name)
        rows.push({ provider: provider.id, id, name, label: String(model.name || id) })
        if (rows.length >= 60) break
      }
      if (rows.length >= 60) break
    }
    this.modelCatalogCache = { at: Date.now(), rows }
    return rows
  }

  currentModelText() {
    try {
      const selected = this.service('agentDefaultModel')?.currentSelection?.()
      if (selected?.provider && selected?.model) return `${selected.provider}/${selected.model}`
    } catch (error) {
      this.log(`current model read failed: ${String(error)}`)
    }
    return '(unknown)'
  }

  async commandModels(frame, key, argument) {
    const usage = '用法：`/models` 列出模型，`/models <编号>` 按本会话最近一次列表选择，或 `/models <provider>/<model>` 直接指定。'
    const rows = await this.modelCatalog()
    if (rows.length === 0) return this.answerTo(frame, key, '当前没有可用模型。\n\n' + usage)
    this.modelLists.set(key, rows)

    if (argument === '') {
      const lines = rows.map((row, index) => `${String(index + 1)}. \`${row.provider}/${row.id}\`${row.label !== row.id ? ` · ${row.label}` : ''}`)
      return this.answerTo(frame, key,
        `**可用模型**（当前默认：\`${this.currentModelText()}\`）\n\n${lines.join('\n')}\n\n` +
        `共 ${String(rows.length)} 个。${usage}\n切换只作用于当前会话，并会记住为默认。`)
    }

    let selected
    if (/^\d+$/.test(argument)) {
      selected = rows[Number(argument) - 1]
      if (!selected) return this.answerTo(frame, key, `没有编号 ${argument} 的模型。${usage}`)
    } else {
      const slash = argument.indexOf('/')
      if (slash <= 0 || slash === argument.length - 1) return this.answerTo(frame, key, usage)
      const provider = argument.slice(0, slash).trim()
      const model = argument.slice(slash + 1).trim()
      selected = rows.find((row) => row.provider === provider && row.id === model)
      if (!selected) return this.answerTo(frame, key, `列表里没有 \`${provider}/${model}\`。先用 /models 查看可选项。\n\n${usage}`)
    }

    const sessionId = await this.ensureSession(key)
    const outcome = await this.ctx.sessionController.selectModel({
      sessionId,
      provider: selected.provider,
      model: selected.id,
    })
    const installed = outcome?.selected || selected
    return this.answerTo(frame, key,
      `✅ 已切换当前会话模型：\`${installed.provider}/${installed.model}\`（默认也已更新）。`)
  }

  /**
   * DSH's permission presets bundle a sandbox mode and an approval policy.
   * `ctx.permissionPresets` is not a hard dependency: other compositions may
   * leave it out, in which case the command reports that instead of guessing.
   */
  async permissionCatalog() {
    const presets = this.service('permissionPresets')
    if (!presets || typeof presets.catalog !== 'function') throw new Error('权限服务在当前组合中不可用')
    const catalog = await presets.catalog()
    const options = (catalog?.options || []).filter(
      (option) => option && typeof option.value === 'string' && option.value !== '')
    return { presets, options }
  }

  permissionSpec(presets, value) {
    try {
      const spec = typeof presets.resolve === 'function' ? presets.resolve(value) : undefined
      if (spec?.sandbox && spec?.approval) return `沙箱 ${spec.sandbox} · 审批 ${spec.approval}`
    } catch { /* a live-only preset such as auto may not resolve */ }
    return ''
  }

  async permissionCurrent(presets, sessionId) {
    try {
      const session = this.ctx.sessions?.get?.(sessionId)
      if (session && typeof presets.current === 'function') return presets.current(session)
    } catch (error) {
      this.log(`permission current read failed: ${String(error)}`)
    }
    try {
      const projection = await this.ctx.sessionController.projections({ sessionId }, this.signal)
      const value = projection?.values?.permissions?.currentValue
      if (typeof value === 'string' && value !== '') return value
    } catch (error) {
      this.log(`permission projection read failed: ${String(error)}`)
    }
    return '(unknown)'
  }

  async commandPermissions(frame, key, argument) {
    const usage = '用法：`/permissions` 列出可选权限，`/permissions <编号|名称>` 切换当前会话的权限预设。'
    const { presets, options } = await this.permissionCatalog()
    this.permissionLists.set(key, options)
    if (options.length === 0) return this.answerTo(frame, key, `当前没有可选权限预设。\n\n${usage}`)

    if (argument === '') {
      const sessionId = this.store.get(key)?.sessionId
      const current = sessionId ? await this.permissionCurrent(presets, sessionId) : '(未绑定会话)'
      const lines = options.map((option, index) => {
        const pieces = [`${String(index + 1)}. \`${option.value}\``]
        if (option.name && option.name !== option.value) pieces.push(String(option.name))
        if (option.description) pieces.push(shortTitle(option.description, 90))
        const spec = this.permissionSpec(presets, option.value)
        if (spec !== '') pieces.push(spec)
        return `${pieces.join(' · ')}${option.value === current ? ' 👉' : ''}`
      })
      return this.answerTo(frame, key,
        `**当前会话权限**\n\n当前：\`${current}\`\n\n${lines.join('\n')}\n\n` +
        `共 ${String(options.length)} 项。${usage}\n切换只作用于当前会话（沙箱模式 + 审批策略）。`)
    }

    let selected
    if (/^\d+$/.test(argument)) {
      selected = options[Number(argument) - 1]
      if (!selected) return this.answerTo(frame, key, `没有编号 ${argument} 的权限预设。${usage}`)
    } else {
      selected = options.find((option) => option.value === argument)
      if (!selected) {
        return this.answerTo(frame, key,
          `没有这个权限预设 \`${argument}\`。先用 /permissions 查看可选项。\n\n${usage}`)
      }
    }

    const commands = this.service('commands')
    if (!commands || typeof commands.execute !== 'function') throw new Error('命令服务在当前组合中不可用')
    const sessionId = await this.ensureSession(key)
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
    const agent = resolved?.agent
    if (!agent) throw new Error('会话当前没有可执行的 Agent')
    const execution = await commands.execute(agent, `/permission ${selected.value}`, [], this.signal)
    if (!execution) throw new Error('/permission 命令在当前组合中不可用')
    if (execution.result?.kind === 'error') throw new Error(errorText(execution.result.text || '/permission 命令执行失败'))
    return this.answerTo(frame, key,
      `✅ 已切换当前会话权限：\`${selected.value}\`（沙箱模式与审批策略按预设生效）。`)
  }

  async handleCommand(frame, key, line) {
    const [raw, ...args] = line.split(/\s+/)
    const command = raw.toLowerCase()
    const argument = args.join(' ').trim()
    const binding = this.store.get(key)
    switch (command) {
      case '/help': return this.answerTo(frame, key, HELP)
      case '/whoami': return this.answerTo(frame, key,
        `chat key: \`${key}\`\nuserid: \`${binding?.userid || ''}\`\nchatid: \`${binding?.chatid || ''}\`\nchat_type: ${String(binding?.chatType ?? 1)}`)
      case '/status': return this.commandStatus(frame, key, binding)
      case '/new': return this.commandNew(frame, key, argument)
      case '/clear': return this.commandClear(frame, key, binding)
      case '/compact': return this.commandCompact(frame, key, binding)
      case '/sessions': return this.commandSessions(frame, key)
      case '/use': return this.commandUse(frame, key, argument)
      case '/models': return this.commandModels(frame, key, argument)
      case '/permissions': return this.commandPermissions(frame, key, argument)
      case '/testcard': return this.commandTestCard(frame, key)
      case '/stop': return this.commandStop(frame, key, binding)
      case '/progress': return this.commandProgress(frame, key, argument)
      case '/files': return this.commandFiles(frame, key, argument)
      case '/read': return this.commandRead(frame, key, argument)
      case '/write': return this.commandWrite(frame, key, argument)
      case '/get': return this.commandGet(frame, key, argument)
      default: return this.answerTo(frame, key, `未知命令 \`${command}\`。\n\n${HELP}`)
    }
  }

  async commandStatus(frame, key, binding) {
    const [state, cwd] = await Promise.all([
      (async () => {
        if (!binding?.sessionId) return '未绑定会话'
        try {
          const value = await this.ctx.sessionController.state({ sessionId: binding.sessionId }, this.signal)
          return `running=${String(value?.running)} active=${String(value?.active)} queue=${String(value?.queue?.length ?? 0)} cursor=${String(value?.cursor)}`
        } catch (error) { return `state 读取失败：${errorText(error)}` }
      })(),
      binding?.sessionId ? this.sessionCwd(binding.sessionId) : '(none)',
    ])
    await this.answerTo(frame, key,
      `**DSH · WeCom 桥接状态**\n` +
      `长连接：${this.state.authenticated ? '✅ 已订阅' : `⏳ ${this.state.detail}`}\n` +
      `会话绑定：${binding?.sessionId || '(none)'}\n` +
      `会话状态：${state}\n` +
      `工作目录：\`${cwd}\`\n` +
      `已绑定会话数：${String(this.store.size)}\n` +
      `消息推送：${this.progressEnabled(key) ? '结果+决策' : '关闭'}`)
  }

  async commandNew(frame, key, cwd) {
    const created = await this.ctx.sessionController.create(
      cwd ? { cwd } : (this.config.defaultCwd ? { cwd: this.config.defaultCwd } : {}),
    )
    const sessionId = created?.sessionId
    if (!sessionId) throw new Error('create returned no sessionId')
    this.store.bind(key, sessionId)
    await this.answerTo(frame, key, `✅ 已新建并绑定 DSH 会话 \`${sessionId}\`${cwd ? `，工作目录 \`${cwd}\`` : ''}`)
  }

  async commandClear(frame, key, binding) {
    if (binding?.sessionId) {
      try {
        await this.ctx.sessionController.cancel({ sessionId: binding.sessionId })
      } catch (error) {
        this.log(`clear cancel failed: ${String(error)}`)
      }
    }
    const request = this.config.defaultCwd ? { cwd: this.config.defaultCwd } : {}
    const created = await this.ctx.sessionController.create(request)
    const sessionId = created?.sessionId
    if (!sessionId) throw new Error('create returned no sessionId')
    this.store.bind(key, sessionId)
    await this.answerTo(frame, key,
      `✅ 已清空并绑定新的 DSH 会话 \`${sessionId}\`；旧会话保留但不再接收此聊天的消息。`)
  }

  async commandCompact(frame, key, binding) {
    if (!binding?.sessionId) throw new Error('当前会话未绑定，先发一条需求或用 /new')
    const commands = this.service('commands')
    if (!commands || typeof commands.execute !== 'function') throw new Error('命令服务在当前组合中不可用')
    const resolved = await this.ctx.sessionController.resolveAgent(binding.sessionId)
    const agent = resolved?.agent
    if (!agent) throw new Error('会话当前没有可执行的 Agent')
    const execution = await commands.execute(agent, '/compact', [], this.signal)
    if (!execution) throw new Error('/compact 命令在当前组合中不可用')
    const text = execution.result?.text || (execution.result?.kind === 'success' ? '压缩完成' : '压缩失败')
    await this.answerTo(frame, key, text)
  }

  /**
   * Read the display title of each Session, newest-first list included.
   * `sessionQuery.readTitleSnapshots` reads cold Sessions without reviving an
   * Agent; live Sessions and list projection hints are fallbacks.
   */
  async sessionTitles(rows) {
    const ids = rows.map((item) => item.sessionId)
    const titles = new Map()
    try {
      const observed = await this.ctx.sessionQuery.readTitleSnapshots(ids, this.signal)
      for (const entry of observed || []) {
        if (entry?.status === 'fulfilled' && entry.value?.title?.title) {
          titles.set(entry.sessionId, String(entry.value.title.title))
        }
      }
    } catch (error) {
      this.log(`title batch read failed: ${String(error)}`)
    }
    for (const item of rows) {
      if (titles.has(item.sessionId)) continue
      try {
        const session = this.ctx.sessions?.get?.(item.sessionId)
        const snapshot = session ? this.ctx.sessionTitle?.get?.(session) : undefined
        if (snapshot?.title) { titles.set(item.sessionId, String(snapshot.title)); continue }
      } catch { /* title service may not be composed */ }
      const hint = item.projections?.values?.title
      if (typeof hint === 'string' && hint !== '') titles.set(item.sessionId, hint)
    }
    return titles
  }

  async commandSessions(frame, key) {
    const result = await this.ctx.sessionController.list({}, this.signal)
    const rows = (result?.items || []).slice(0, 20)
    const titles = await this.sessionTitles(rows)
    const bound = new Map(this.store.list().map((item) => [item.sessionId, item.key]))
    const current = this.store.get(key)?.sessionId
    const text = rows.length === 0
      ? '暂无会话。'
      : rows.map((item, index) => {
        const mark = item.sessionId === current ? '👉 ' : '   '
        const name = shortTitle(titles.get(item.sessionId)) || '未命名会话'
        const short = `\`${String(item.sessionId).slice(0, 8)}\``
        const place = bound.has(item.sessionId) ? ` · ${bound.get(item.sessionId)}` : ''
        const state = item.running ? ' · 🟢 running' : ''
        return `${mark}${String(index + 1)}. **${name}** · ${short}${place}${state}`
      }).join('\n')
    await this.answerTo(frame, key,
      `**会话列表**（\`${key}\`）\n\n${text}\n\n用 \`/use <编号或会话ID>\` 切换；👉 为当前会话，\`/status\` 可看完整会话ID。`)
  }

  async commandUse(frame, key, argument) {
    if (!argument) throw new Error('用法：/use <编号或会话ID>')
    let sessionId = argument
    if (/^\d+$/.test(argument)) {
      const result = await this.ctx.sessionController.list({}, this.signal)
      const row = (result?.items || [])[Number(argument) - 1]
      if (!row) throw new Error(`没有第 ${argument} 个会话`)
      sessionId = row.sessionId
    }
    this.store.bind(key, sessionId)
    await this.answerTo(frame, key, `✅ 当前会话已切换到 \`${sessionId}\``)
  }

  async commandStop(frame, key, binding) {
    if (!binding?.sessionId) throw new Error('当前会话未绑定，先发一条需求或用 /new')
    this.ctx.sessionController.cancel({ sessionId: binding.sessionId })
    await this.answerTo(frame, key, `🛑 已请求停止会话 \`${binding.sessionId}\``)
  }

  async commandProgress(frame, key, argument) {
    const on = argument !== 'off' && argument !== '0'
    this.store.touch(key, { progress: on })
    await this.answerTo(frame, key, `结果/决策推送已${on ? '开启' : '关闭'}（当前会话）`)
  }

  async commandFiles(frame, key, argument) {
    const sessionId = await this.ensureSession(key)
    const path = argument || '.'
    const target = await this.fsTarget(sessionId, path)
    const entries = await this.ctx.fs.listDir(target, this.signal)
    const rows = (entries || []).slice(0, 80).map((entry) =>
      `${entry.type === 'directory' ? '📁' : '📄'} ${entry.name}${entry.size !== undefined ? ` (${String(entry.size)}B)` : ''}`)
    await this.answerTo(frame, key, `**目录 \`${path}\`**\n\n${rows.length ? rows.join('\n') : '(空)'}`)
  }

  async commandRead(frame, key, argument) {
    const sessionId = await this.ensureSession(key)
    const path = argument.split(/\s+/)[0]
    if (!path) throw new Error('用法：/read <路径>')
    const target = await this.fsTarget(sessionId, path)
    const text = await this.ctx.fs.readText(target, this.signal)
    await this.answerTo(frame, key, `**\`${path}\`**\n\n\`\`\`\n${byteTruncate(text, 8_000)}\n\`\`\``)
  }

  async commandWrite(frame, key, argument) {
    const sessionId = await this.ensureSession(key)
    const at = argument.indexOf(' ')
    if (at === -1) throw new Error('用法：/write <路径> <内容>')
    const path = argument.slice(0, at)
    const content = argument.slice(at + 1)
    const target = await this.fsTarget(sessionId, path)
    const outcome = await this.ctx.fs.writeText(target, content, undefined, this.signal)
    await this.answerTo(frame, key, `✅ 已写入 \`${path}\`（${outcome?.operation || 'write'}）`)
  }

  async commandGet(frame, key, argument) {
    const sessionId = await this.ensureSession(key)
    const path = argument.split(/\s+/)[0]
    if (!path) throw new Error('用法：/get <路径>')
    const target = await this.fsTarget(sessionId, path)
    const maxBytes = this.maxBytes()
    const bytes = Buffer.from(await this.ctx.fs.readBytes(target, this.signal, maxBytes))
    if (bytes.length === 0) throw new Error('文件为空或不是普通文件')
    const filename = safeName(basename(path), 'file.bin')
    const mediaId = await this.conn.uploadMedia(bytes, { type: 'file', filename })
    try {
      await this.conn.replyMedia(frame, 'file', mediaId)
    } catch (error) {
      this.log(`replyMedia failed, using proactive: ${String(error)}`)
      const targetChat = this.targetFor(key)
      if (targetChat) await this.conn.sendMedia(targetChat, 'file', mediaId)
    }
    await this.answerTo(frame, key, `📤 已发送文件 \`${filename}\`（${String(bytes.length)} 字节）`)
  }

  dispose() {
    this.progress.clear()
    for (const entry of [...this.approvals.values()]) entry.fallback()
    this.approvals.clear()
    for (const entry of [...this.questions.values()]) entry.fallback()
    this.questions.clear()
    this.questionCards.clear()
  }
}

const HELP = [
  '**DSH · WeCom 桥接命令**',
  '',
  '**会话**',
  '- `/new [目录]` 新建并绑定会话',
  '- `/clear` 清空当前聊天并绑定一个新会话',
  '- `/compact` 压缩当前会话的历史',
  '- `/sessions` 按名称列出会话',
  '- `/use <编号|ID>` 切换到已有会话',
  '- `/models [编号|provider/model]` 列出/切换当前会话模型',
  '- `/permissions [编号|名称]` 列出/切换当前会话权限（沙箱 + 审批）',
  '- `/status` 连接与会话状态',
  '- `/stop` 停止当前会话',
  '- `/progress on|off` 开关结果/决策推送',
  '',
  '**文件**',
  '- `/files [路径]` 列出目录',
  '- `/read <路径>` 读取文本',
  '- `/write <路径> <内容>` 写入文件',
  '- `/get <路径>` 把会话文件发回企微',
  '',
  '**其他**',
  '- `/whoami` 查看 chatid / userid',
  '- `/help` 显示本列表',
  '- `/testcard` 发送一张测试按钮卡片（排障用）',
  '',
  '直接发文字或文件 = 向当前 DSH 会话提交需求（每个企微会话独立 session）。',
  '发来的文件会作为会话附件提交，并保存到 `<cwd>/.dsh-wecom-inbox/`。',
].join('\n')

export default Bridge
