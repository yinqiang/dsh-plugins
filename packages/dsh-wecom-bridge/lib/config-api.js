/**
 * In-app configuration surface for the WeCom bridge.
 *
 * A single prefix route on the local Web GUI serves the plugin's configuration
 * page: read/write the BotID and Secret, generate a WeCom authorization QR
 * code, poll its result, and force a reconnect. The Secret goes through
 * `ctx.credentials`; the BotID goes through `ctx.configEditor`, which restarts
 * the plugin with the new Loader config. No secret is ever written to YAML.
 *
 * WeCom's QR onboarding endpoints back the admin console:
 *   GET https://work.weixin.qq.com/ai/qc/generate?source=<source>&plat=3
 *       -> data.scode, data.auth_url
 *   GET https://work.weixin.qq.com/ai/qc/query_result?scode=<scode>
 *       -> data.status === 'success', data.bot_info.{botid, secret}
 */
import { createRequire } from 'node:module'
import { qrSvg } from './qr.js'

const PACKAGE = createRequire(import.meta.url)('../package.json')
const MESSAGE_FLOW = 'results-and-decisions'

export const ROUTE_PREFIX = '/plugins/wecom-bridge'
const QR_TTL_MS = 5 * 60 * 1000
const BODY_LIMIT = 64 * 1024
export const DEFAULT_REF = 'WECOM_BOT_SECRET'
export const secretRefOf = (config) =>
  (typeof config.secretRef === 'string' && config.secretRef !== '' ? config.secretRef : DEFAULT_REF)

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, max-age=0',
    'content-length': String(Buffer.byteLength(text)),
  })
  res.end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object')
  return parsed
}

const origins = new WeakMap()
function admitted(req, webServer) {
  if (!origins.has(webServer)) {
    let expected
    try { expected = new URL(webServer.getOrigin()) } catch { expected = undefined }
    origins.set(webServer, expected)
  }
  const expected = origins.get(webServer)
  const sent = req.headers.origin
  if (typeof sent === 'string' && sent !== 'null' && expected !== undefined && sent !== expected.origin) return false
  const host = req.headers.host
  if (expected !== undefined && typeof host === 'string' && host !== expected.host) return false
  return true
}

async function wecomJson(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { 'user-agent': 'dsh-wecom-bridge/0.2', accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`WeCom HTTP ${String(response.status)}`)
  return response.json()
}

/**
 * Own the config API for one plugin activation.
 * @param options - plugin dependencies.
 * @returns the API object whose `register()` installs the route.
 */
export function createConfigApi({ ctx, config, conn, store, bridge, log, diagnostics = { recent: [] } }) {
  const qrSessions = new Map()
  const source = typeof config.qrSource === 'string' && config.qrSource !== '' ? config.qrSource : 'dsh-wecom-bridge'
  const secretRef = () => secretRefOf(config)

  async function status() {
    let secretConfigured = false
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    if (credentials && typeof credentials.describe === 'function') {
      try { secretConfigured = Boolean((await credentials.describe(secretRef())).configured) } catch { /* absent provider */ }
    }
    const raw = typeof config.secret === 'string' ? config.secret.trim() : ''
    return {
      botId: conn.botId,
      secretRef: secretRef(),
      secretConfigured: secretConfigured || raw !== '',
      connected: bridge.state.connected,
      authenticated: bridge.state.authenticated,
      detail: bridge.state.detail,
      bindings: store.size,
      approvals: bridge.pendingApprovals(),
      questions: bridge.pendingQuestions(),
      wsUrl: conn.url,
      qrSource: source,
      version: PACKAGE.version,
      messageFlow: MESSAGE_FLOW,
      transport: conn.transport,
      opens: conn.opens,
      closes: conn.closes,
      lastFrame: conn.lastFrame,
      lastError: conn.lastError,
      subscribeAck: conn.subscribeAck,
      diagnostics: diagnostics.recent.slice(-20),
    }
  }

  /**
   * Persist BotID (config editor) and Secret (credential store), then refresh
   * the connection. A config edit restarts the plugin, so avoid stacking a
   * second connection on the old generation.
   */
  async function save({ botId, secret, secretRef: nextRef, clear }) {
    const ref = typeof nextRef === 'string' && nextRef !== '' ? nextRef : secretRef()
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
    if (clear === true) {
      if (credentials?.unset) await credentials.unset(ref)
    } else if (typeof secret === 'string' && secret.trim() !== '') {
      if (!credentials || typeof credentials.set !== 'function') throw new Error('credentials service is unavailable')
      await credentials.set(ref, secret.trim())
    }
    const changes = {}
    if (clear === true) changes.botId = ''
    else if (typeof botId === 'string') changes.botId = botId.trim()
    if (typeof nextRef === 'string' && nextRef !== '') changes.secretRef = nextRef.trim()
    if (Object.keys(changes).length === 0) {
      conn.restart()
      return
    }
    if (!editor || typeof editor.edit !== 'function') throw new Error('configEditor is unavailable in this profile')
    const entry = ctx.fiber?.entry
    if (!entry) throw new Error('the plugin config row is unavailable')
    await editor.edit(entry, (current) => ({ ...current, ...changes }))
  }

  async function qrStart() {
    const url = `https://work.weixin.qq.com/ai/qc/generate?source=${encodeURIComponent(source)}&plat=3`
    const payload = await wecomJson(url)
    const data = payload?.data || {}
    const scode = typeof data.scode === 'string' ? data.scode : ''
    const authUrl = typeof data.auth_url === 'string' ? data.auth_url : ''
    if (scode === '' || authUrl === '') throw new Error('unexpected generate response (missing scode or auth_url)')
    const now = Date.now()
    for (const [key, value] of qrSessions) if (now - value.at > QR_TTL_MS) qrSessions.delete(key)
    qrSessions.set(scode, { at: now, authUrl })
    return {
      status: 'pending',
      scode,
      authUrl,
      qrPage: `https://work.weixin.qq.com/ai/qc/gen?source=${encodeURIComponent(source)}&scode=${encodeURIComponent(scode)}`,
      qrSvg: qrSvg(authUrl),
      expiresAt: now + QR_TTL_MS,
    }
  }

  async function qrPoll(scode) {
    const session = qrSessions.get(scode)
    if (!session) return { status: 'expired', detail: 'unknown or expired scode' }
    if (Date.now() - session.at > QR_TTL_MS) { qrSessions.delete(scode); return { status: 'expired' } }
    const payload = await wecomJson(`https://work.weixin.qq.com/ai/qc/query_result?scode=${encodeURIComponent(scode)}`)
    const data = payload?.data || {}
    const state = String(data.status || '').toLowerCase()
    if (state !== 'success') {
      return { status: state === 'failed' || state === 'expired' ? state : 'pending' }
    }
    const info = data.bot_info || {}
    const botId = String(info.botid || info.bot_id || '')
    const secret = String(info.secret || '')
    if (botId === '' || secret === '') return { status: 'pending', detail: 'bot_info is incomplete' }
    await save({ botId, secret })
    qrSessions.delete(scode)
    log('QR authorization succeeded; credentials saved')
    return { status: 'success', botId }
  }

  async function handle(req, res, webServer) {
    if (!admitted(req, webServer)) { send(res, 403, { error: 'forbidden origin' }); return }
    const asked = new URL(req.url || ROUTE_PREFIX, 'http://localhost')
    const path = asked.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '')
    try {
      const routes = {
        'GET config': status,
        'HEAD config': status,
        'POST config': async () => { await save(await readBody(req)); return { ok: true } },
        'GET qrcode/start': qrStart,
        'GET qrcode/poll': () => qrPoll(asked.searchParams.get('scode') || ''),
        'POST reconnect': () => { conn.restart(); return { ok: true } },
      }
      const route = routes[`${req.method} ${path}`]
      if (!route) { send(res, 404, { error: 'not found' }); return }
      send(res, 200, await route())
    } catch (error) {
      log(`config api failed: ${String(error)}`)
      send(res, 400, { error: String(error?.message ?? error) })
    }
  }

  function register() {
    if (typeof ctx.inject !== 'function') return
    try {
      ctx.inject(['webServer'], (web) => {
        web.effect(() => {
          const disposer = web.webServer.register({
            kind: 'prefix',
            path: ROUTE_PREFIX,
            handler: (req, res) => { void handle(req, res, web.webServer) },
          })
          return () => { disposer(); qrSessions.clear() }
        }, 'wecom-bridge: config API')
      })
    } catch (error) {
      log(`config route unavailable: ${String(error)}`)
    }
  }

  return { register, handle }
}

export default createConfigApi
