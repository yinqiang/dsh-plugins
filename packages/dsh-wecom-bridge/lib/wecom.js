/**
 * WeCom AI bot WebSocket long-connection client.
 *
 * Implements the frame protocol documented at
 * https://developer.work.weixin.qq.com/document/path/101463 and the media
 * upload flow at https://developer.work.weixin.qq.com/document/path/101838
 * with node: builtins only (global WebSocket on Node 22+/Electron).
 *
 * Frames are `{ cmd, headers: { req_id }, body }`. A command's acknowledgement
 * is a frame with no `cmd` that echoes `req_id`; replies to a callback must
 * reuse that callback's `req_id`, while proactive sends mint their own.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createRequire, globalPaths } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com'
const CHUNK_BYTES = 512 * 1024
const MAX_CHUNKS = 100
const ACK_TIMEOUT_MS = 15_000
const DEDUPE_MS = 10 * 60 * 1000
const require = createRequire(import.meta.url)
const decoder = new TextDecoder()

/**
 * Node/Electron's built-in `WebSocket` (undici) cannot complete the handshake
 * with `wss://openws.work.weixin.qq.com`: the gateway closes it with 1006.
 * The official SDK and the WeCom long-connection integrations use `ws`, which
 * is present in the DSH installation (and usually in the profile's
 * node_modules). It exposes `addEventListener`, so the rest of this client
 * keeps the browser-shaped API. Fall back to the global only when no `ws` can
 * be resolved.
 */
function resolveWebSocket(log = () => {}) {
  const anchors = []
  if (process.env.DSH_INSTALL_DIR) anchors.push(process.env.DSH_INSTALL_DIR)
  if (process.env.DSH_PROFILE_DIR) anchors.push(join(process.env.DSH_PROFILE_DIR, 'node_modules'))
  anchors.push(join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules'))
  // The Host process does not necessarily carry DSH_* env vars (the shell tool
  // does). Locate the installed DSH through npm's global paths and resolve ws
  // from there, the same place the official SDK gets it.
  try {
    const globalRequire = createRequire(process.execPath)
    const dshManifest = globalRequire.resolve('@deepseek-ai/dsh/package.json', { paths: globalPaths })
    anchors.push(dirname(dshManifest))
  } catch {
    /* not a global DSH install: profile/environment anchors are the fallback */
  }
  for (const anchor of [...new Set(anchors)]) {
    try {
      const found = require.resolve('ws', { paths: [anchor] })
      const mod = require(found)
      const Impl = mod?.WebSocket || mod
      if (typeof Impl === 'function') return Impl
      log(`ws at ${found} has no callable export`)
    } catch {
      /* try the next anchor */
    }
  }
  log(`ws resolve failed with anchors=${JSON.stringify(anchors)}`)
  return globalThis.WebSocket
}

const markdownBody = (content) => ({ msgtype: 'markdown', markdown: { content: String(content) } })
const mediaBody = (type, mediaId) => ({ msgtype: type, [type]: { media_id: mediaId } })

function reqId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
}

function parseFrame(raw) {
  try {
    const text = typeof raw === 'string' ? raw : decoder.decode(raw)
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/**
 * One outbound long connection for one bot. Owns authentication, heartbeats,
 * acknowledgement correlation, reconnect backoff, and callback deduplication.
 */
export class WeComLongConnection {
  /**
   * @param options - connection options.
   * @param options.botId - bot id from the WeCom admin console.
   * @param options.getSecret - async secret reader, called again on each connect.
   * @param options.onMessage - async handler for `aibot_msg_callback` frames.
   * @param options.onEvent - async handler for `aibot_event_callback` frames.
   * @param options.onState - state-change reporter.
   * @param options.log - diagnostic logger.
   */
  constructor(options = {}) {
    this.url = options.wsUrl || DEFAULT_WS_URL
    this.botId = options.botId || ''
    this.getSecret = options.getSecret || (async () => '')
    this.onMessage = options.onMessage || (async () => {})
    this.onEvent = options.onEvent || (async () => {})
    this.onState = options.onState || (() => {})
    this.log = options.log || (() => {})
    this.heartbeatMs = Math.max(5_000, Number(options.heartbeatMs) || 30_000)
    this.reconnectBaseMs = Math.max(500, Number(options.reconnectBaseMs) || 1_000)
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, Number(options.reconnectMaxMs) || 30_000)
    this.webSocketImpl = options.webSocketImpl || resolveWebSocket(this.log)
    this.transport = this.webSocketImpl === globalThis.WebSocket ? 'builtin' : 'ws'

    this.ws = null
    this.pending = new Map()
    this.seen = new Map()
    this.running = false
    this.authenticated = false
    this.displaced = false
    this.attempt = 0
    this.missedPong = 0
    this.reconnectTimer = null
    this.heartbeatTimer = null
    this.connecting = null
    this.reason = ''
    this.lastFrame = ''
    this.lastError = ''
    this.opens = 0
    this.closes = 0
    this.subscribeAck = ''
  }

  start() {
    if (this.running) return
    this.running = true
    void this.connect()
  }

  stop() {
    this.running = false
    this.authenticated = false
    this.clearTimers()
    this.rejectPending(new Error('wecom connection stopped'))
    const ws = this.ws
    this.ws = null
    if (ws) {
      try { ws.close() } catch { /* already closed */ }
    }
    this.reportDown('stopped')
  }

  reportDown(detail) {
    this.onState({ connected: false, authenticated: false, detail })
  }

  get canSend() {
    return this.running && this.ws !== null && this.ws.readyState === 1
  }

  get ready() {
    return this.canSend && this.authenticated
  }

  clearTimers() {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer)
    this.reconnectTimer = null
    this.heartbeatTimer = null
  }

  rejectPending(error) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  restart() {
    if (!this.running) return
    this.clearTimers()
    this.rejectPending(new Error('reconnect requested'))
    const ws = this.ws
    this.ws = null
    this.authenticated = false
    this.attempt = 0
    this.reason = ''
    if (ws) { try { ws.close() } catch { /* already closed */ } }
    setTimeout(() => { if (this.running && this.connecting === null && this.ws === null) void this.connect() }, 0)
  }

  async connect() {
    if (!this.running || this.connecting !== null) return
    const run = (async () => {
      if (!this.botId) {
        this.log('botId is empty; configure it in the wecom-bridge row to connect')
        this.reason = 'botId missing'
        this.reportDown(this.reason)
        this.displaced = true // wait the cap: a missing credential is not a flapping network
        this.scheduleReconnect()
        return
      }
      let secret = ''
      try { secret = await this.getSecret() } catch (error) { this.log(`secret read failed: ${String(error)}`) }
      if (!this.running) return
      if (!secret) {
        this.log(`secret is empty (credential ref or WECOM_BOT_SECRET); not connecting`)
        this.reason = 'secret missing'
        this.reportDown(this.reason)
        this.displaced = true // wait the cap: a missing credential is not a flapping network
        this.scheduleReconnect()
        return
      }
      const Impl = this.webSocketImpl
      if (typeof Impl !== 'function') {
        this.log('no WebSocket implementation available')
        this.reason = 'no WebSocket implementation'
        this.reportDown(this.reason)
        return
      }
      let ws
      try { ws = new Impl(this.url) } catch (error) {
        this.lastError = String(error)
        this.log(`WebSocket open failed: ${this.lastError}`)
        this.scheduleReconnect()
        return
      }
      this.ws = ws
      ws.addEventListener('open', () => {
        this.opens += 1
        this.log(`socket open (${this.transport})`)
        void this.authenticate(secret).catch((error) => {
          this.lastError = String(error)
          this.reason = `subscribe failed: ${this.lastError}`
          this.log(this.reason)
          try { ws.close() } catch { /* already closed */ }
        })
      })
      ws.addEventListener('message', (event) => {
        this.handleFrame(event.data)
      })
      ws.addEventListener('error', (event) => {
        const cause = event?.error
        this.lastError = [event?.message, cause?.code, cause?.message].filter(Boolean).join(' | ') || 'unknown'
        this.reason = `socket error: ${this.lastError}`
        this.log(this.reason)
      })
      ws.addEventListener('close', (event) => {
        if (this.ws !== ws) return
        this.closes += 1
        this.ws = null
        this.authenticated = false
        this.clearTimers()
        this.rejectPending(new Error('wecom connection closed'))
        const code = event?.code === undefined ? '' : ` code=${String(event.code)}`
        this.log(`socket closed${code}`)
        this.reportDown(`closed${code}`)
        this.scheduleReconnect()
      })
    })().catch((error) => {
      this.log(`connect failed: ${String(error)}`)
      this.scheduleReconnect()
    }).finally(() => {
      if (this.connecting === run) this.connecting = null
    })
    this.connecting = run
    return run
  }

  async authenticate(secret) {
    const ack = await this.command('aibot_subscribe', { bot_id: this.botId, secret })
    this.subscribeAck = `errcode=${String(ack.errcode ?? 0)} errmsg=${String(ack.errmsg ?? '')}`
    if (ack.errcode !== undefined && ack.errcode !== 0) {
      throw new Error(`aibot_subscribe ${this.subscribeAck}`)
    }
    this.authenticated = true
    this.attempt = 0
    this.missedPong = 0
    this.displaced = false
    this.reason = ''
    this.onState({ connected: true, authenticated: true, detail: 'subscribed' })
    this.log('subscribed')
    this.scheduleHeartbeat()
  }

  scheduleHeartbeat() {
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null
      if (!this.ready) return
      if (this.missedPong >= 2) {
        this.log('two heartbeats unanswered; reconnecting')
        try { this.ws?.close() } catch { /* already closed */ }
        return
      }
      this.missedPong += 1
      void this.command('ping', {}).then(() => { this.missedPong = 0 }).catch((error) => {
        this.log(`ping failed: ${String(error)}`)
      }).finally(() => { if (this.running && this.ready) this.scheduleHeartbeat() })
    }, this.heartbeatMs)
  }

  scheduleReconnect() {
    if (!this.running || this.reconnectTimer !== null) return
    const base = this.displaced ? this.reconnectMaxMs : Math.min(this.reconnectBaseMs * (2 ** this.attempt), this.reconnectMaxMs)
    this.attempt = Math.min(this.attempt + 1, 20)
    this.displaced = false
    this.reportDown([this.reason, `reconnect in ${String(base)}ms`].filter(Boolean).join('; '))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, base)
  }

  handleFrame(raw) {
    const frame = parseFrame(raw)
    if (frame === null) return
    const cmd = frame.cmd
    const id = frame.headers?.req_id
    this.lastFrame = `cmd=${String(cmd ?? '-')} req_id=${String(id ?? '-')} errcode=${String(frame.errcode ?? '-')} errmsg=${String(frame.errmsg ?? '')} body=${String(frame.body ? Object.keys(frame.body).join(',') : '-')}`
    // Acknowledgements have no cmd in the official protocol, but tolerate a
    // cmd on any frame whose req_id we are waiting for before treating it as
    // a callback or an unknown frame.
    const entry = typeof id === 'string' ? this.pending.get(id) : undefined
    if (cmd !== 'aibot_msg_callback' && cmd !== 'aibot_event_callback' && entry) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      if (frame.errcode !== undefined && frame.errcode !== 0) {
        entry.reject(new Error(`${String(frame.errcode)}: ${String(frame.errmsg ?? 'command rejected')}`))
      } else {
        entry.resolve(frame)
      }
      return
    }
    if (cmd === 'aibot_msg_callback') {
      const msgid = frame.body?.msgid
      if (typeof msgid === 'string' && this.isDuplicate(msgid)) return
      void Promise.resolve(this.onMessage(frame)).catch((error) => {
        this.log(`message handler failed: ${String(error)}`)
      })
      return
    }
    if (cmd === 'aibot_event_callback') {
      const kind = frame.body?.event?.eventtype ?? frame.body?.eventtype
      if (kind === 'disconnected_event') {
        this.displaced = true
        this.log('displaced by another connection for the same bot')
        try { this.ws?.close() } catch { /* already closed */ }
      }
      void Promise.resolve(this.onEvent(frame)).catch((error) => {
        this.log(`event handler failed: ${String(error)}`)
      })
      return
    }
    this.log(`unhandled frame: ${this.lastFrame}`)
  }

  isDuplicate(msgid) {
    const now = Date.now()
    // Map order is monotone in `at` (hits never refresh a key), so expiring
    // only the front removes exactly the same set as a full sweep.
    for (const [id, at] of this.seen) {
      if (now - at <= DEDUPE_MS) break
      this.seen.delete(id)
    }
    if (this.seen.has(msgid)) return true
    this.seen.set(msgid, now)
    while (this.seen.size > 1000) this.seen.delete(this.seen.keys().next().value)
    return false
  }

  command(cmd, body = {}, explicitId) {
    const id = typeof explicitId === 'string' && explicitId !== '' ? explicitId : reqId(cmd)
    if (!this.canSend) return Promise.reject(new Error('wecom connection is not ready'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`wecom command ${cmd} timed out`))
      }, ACK_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ cmd, headers: { req_id: id }, body }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  reply(frame, body) {
    return this.command('aibot_respond_msg', body, frame?.headers?.req_id)
  }

  /**
   * Reply with one ordinary markdown message. Unlike `stream`, this has no
   * 10-minute refresh window, no full-content refreshes and no intermediate
   * frame cap — it is the safest way to deliver a final answer.
   */
  replyMarkdown(frame, content) {
    return this.reply(frame, markdownBody(content))
  }

  sendProactive(target, body) {
    return this.command('aibot_send_msg', {
      chatid: target.chatid,
      chat_type: target.chatType,
      ...body,
    })
  }

  sendMarkdown(target, content) {
    return this.sendProactive(target, markdownBody(content))
  }

  /** Proactively publish a button card into a chat (no message callback needed). */
  sendTemplateCard(target, card) {
    return this.sendProactive(target, { msgtype: 'template_card', template_card: card })
  }

  /** Replace a card after a button click; keeps the click frame's req_id. */
  updateTemplateCard(frame, card) {
    const body = { card_action: { type: 1, url: 'https://work.weixin.qq.com/' }, ...card }
    return this.command('aibot_respond_update_msg',
      { response_type: 'update_template_card', template_card: body }, frame?.headers?.req_id)
  }

  replyMedia(frame, type, mediaId) {
    return this.reply(frame, mediaBody(type, mediaId))
  }

  sendMedia(target, type, mediaId) {
    return this.sendProactive(target, mediaBody(type, mediaId))
  }

  async uploadMedia(buffer, options = {}) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
    const type = options.type || 'file'
    const filename = options.filename || 'file.bin'
    const total = bytes.length
    const totalChunks = Math.max(1, Math.ceil(total / CHUNK_BYTES))
    if (totalChunks > MAX_CHUNKS) throw new Error(`media has ${String(totalChunks)} chunks, limit is ${String(MAX_CHUNKS)}`)
    const md5 = createHash('md5').update(bytes).digest('hex')
    const init = await this.command('aibot_upload_media_init', {
      type, filename, total_size: total, total_chunks: totalChunks, md5,
    })
    const uploadId = init?.body?.upload_id
    if (typeof uploadId !== 'string' || uploadId === '') throw new Error('upload init returned no upload_id')
    for (let index = 0; index < totalChunks; index += 1) {
      const chunk = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)
      await this.command('aibot_upload_media_chunk', {
        upload_id: uploadId,
        chunk_index: index,
        base64_data: chunk.toString('base64'),
      })
    }
    const finish = await this.command('aibot_upload_media_finish', { upload_id: uploadId })
    const mediaId = finish?.body?.media_id
    if (typeof mediaId !== 'string' || mediaId === '') throw new Error('upload finish returned no media_id')
    return mediaId
  }
}

export default WeComLongConnection
