/**
 * WeCom bridge — host half.
 *
 * The plugin owns exactly one outbound WebSocket long connection to WeCom and
 * maps each WeCom conversation to its own DSH Session. Requirements become
 * `sessionController.prompt` calls; only final answers and decisions are sent
 * out; inbound media becomes a staged file receipt plus an on-disk copy.
 *
 * Everything is registered inside one ctx.effect so plugin unload closes the
 * socket, aborts in-flight work, and removes the event listeners.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WeComLongConnection } from './wecom.js'
import { BindingStore, defaultStateFile, harnessHome } from './store.js'
import { Bridge } from './bridge.js'
import { createConfigApi, secretRefOf } from './config-api.js'

export const inject = [
  'sessionController',
  'fileUploads',
  'fs',
  'sessions',
  'workingDirectory',
]

function makeLog(ctx, diagnostics) {
  const file = join(harnessHome(), 'dsh-wecom-bridge', 'bridge.log')
  try { mkdirSync(dirname(file), { recursive: true }) } catch { /* read-only home */ }
  let logger
  try { logger = typeof ctx.logger === 'function' ? ctx.logger('wecom-bridge') : ctx.logger } catch { logger = undefined }
  let pending = []
  let timer = null
  const flush = () => {
    if (timer !== null) { clearTimeout(timer); timer = null }
    if (pending.length === 0) return
    try { appendFileSync(file, `${pending.join('\n')}\n`) } catch { /* best effort */ }
    pending = []
  }
  const log = (message) => {
    const line = `${new Date().toISOString()} ${message}`
    diagnostics.recent.push(line)
    if (diagnostics.recent.length > 60) diagnostics.recent.shift()
    pending.push(line)
    if (timer === null) timer = setTimeout(flush, 20)
    try {
      if (logger && typeof logger.info === 'function') logger.info('%s', message)
      else console.log(`[dsh-wecom-bridge] ${message}`)
    } catch {
      console.log(`[dsh-wecom-bridge] ${message}`)
    }
  }
  log.flush = flush
  return log
}

/**
 * Read the long-connection secret: inline config, then the credential seam
 * (which also sees process env and .env files), then the environment directly.
 * Re-read on every connect so a changed secret applies without a restart.
 */
async function readSecret(ctx, config) {
  if (typeof config.secret === 'string' && config.secret.trim() !== '') return config.secret.trim()
  const ref = secretRefOf(config)
  try {
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    if (credentials && typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(ref)
      if (resolved && typeof resolved.value === 'string' && resolved.value !== '') return resolved.value
    }
  } catch {
    /* credential service absent: environment is the fallback */
  }
  return process.env[ref] || process.env.WECOM_BOT_SECRET || ''
}

export function apply(ctx, config = {}) {
  const diagnostics = { recent: [] }
  const log = makeLog(ctx, diagnostics)
  const botId = config.botId || process.env.WECOM_BOT_ID || ''
  const stateFile = config.stateFile || defaultStateFile()
  const store = new BindingStore(stateFile, log)
  const controller = new AbortController()

  const conn = new WeComLongConnection({
    botId,
    wsUrl: config.wsUrl,
    heartbeatMs: config.heartbeatMs,
    // Internal seam for offline checks; a YAML config never sets this.
    webSocketImpl: config.webSocketImpl,
    getSecret: () => readSecret(ctx, config),
    log,
  })
  const bridge = new Bridge({ ctx, config, conn, store, signal: controller.signal, log })
  const api = createConfigApi({ ctx, config, conn, store, bridge, log, diagnostics })

  conn.onMessage = (frame) => bridge.onMessage(frame)
  conn.onState = (state) => bridge.onState(state)
  conn.onEvent = (frame) => {
    const kind = frame.body?.event?.eventtype ?? frame.body?.eventtype
    if (kind === 'template_card_event') return bridge.onCardEvent(frame)
    if (kind !== 'enter_chat') return Promise.resolve()
    const welcome = config.welcomeText || '你好，我是 DSH 桥接机器人。直接发送需求即可，发送 /help 查看命令。'
    return conn.command('aibot_respond_welcome_msg',
      { msgtype: 'text', text: { content: welcome } },
      frame.headers?.req_id).catch((error) => log(`welcome reply failed: ${String(error)}`))
  }

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', (session, event) => {
      try { bridge.onSessionEvent(session, event) } catch (error) { log(`session event failed: ${String(error)}`) }
    })
    const offError = ctx.on('api-session/error', (sessionId, message) => {
      try { bridge.onSessionError(sessionId, message) } catch (error) { log(`session error notify failed: ${String(error)}`) }
    })
    const offApproval = ctx.on('approval/request', (req, next) => {
      try { return bridge.onApproval(req, next) } catch (error) {
        log(`approval listener failed: ${String(error)}`)
        return next()
      }
    }, { prepend: true })
    const offQuestion = ctx.on('user-questions/request', (req, next) => {
      try { return bridge.onUserQuestion(req, next) } catch (error) {
        log(`user-question listener failed: ${String(error)}`)
        return next()
      }
    }, { prepend: true })
    log('approval answerer registered')
    log('user-question answerer registered')
    log(`starting: bot=${String(botId || '(unset)')} url=${String(config.wsUrl || 'wss://openws.work.weixin.qq.com')} transport=${conn.transport} state=${stateFile} bindings=${String(store.size)}`)
    api.register()
    conn.start()
    return () => {
      controller.abort()
      conn.stop()
      bridge.dispose()
      offEvent()
      offError()
      offApproval()
      offQuestion()
      log('stopped')
      log.flush()
    }
  }, 'wecom-bridge: long connection and session progress')
}

export default { apply, inject }
