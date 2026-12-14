/**
 * Durable chat <-> DSH session bindings. The session log is the source of
 * truth for work; this file is only the routing table across restarts.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export function harnessHome() {
  const custom = process.env.DSH_HOME
  return typeof custom === 'string' && custom.trim() !== '' ? custom.trim() : join(homedir(), '.dsh')
}

export function defaultStateFile() {
  return join(harnessHome(), 'dsh-wecom-bridge', 'state.json')
}

export function chatKey(chatType, chatid) {
  return `${chatType === 2 ? 'group' : 'single'}:${String(chatid)}`
}

export class BindingStore {
  constructor(file, log = () => {}) {
    this.file = file
    this.log = log
    this.state = this.load()
    try { mkdirSync(dirname(file), { recursive: true }) } catch { /* read-only home */ }
    this.bySession = this.index()
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.chats && typeof parsed.chats === 'object') {
        return { version: 1, chats: parsed.chats }
      }
    } catch { /* first launch or a damaged file */ }
    return { version: 1, chats: {} }
  }

  index() {
    const out = new Map()
    for (const [key, value] of Object.entries(this.state.chats)) {
      if (value.sessionId && !out.has(value.sessionId)) out.set(value.sessionId, key)
    }
    return out
  }

  save() {
    try {
      const temp = `${this.file}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`)
      renameSync(temp, this.file)
    } catch (error) {
      this.log(`state save failed: ${String(error)}`)
    }
  }

  get size() { return Object.keys(this.state.chats).length }

  list() {
    return Object.entries(this.state.chats).map(([key, value]) => ({ key, ...value }))
  }

  get(key) { return this.state.chats[key] }

  keyForSession(sessionId) { return this.bySession.get(sessionId) }

  touch(key, fields = {}) {
    const now = Date.now()
    const previous = this.state.chats[key] || {}
    this.state.chats[key] = { ...previous, ...fields, key,
      createdAt: previous.createdAt ?? now, updatedAt: now }
    this.bySession = this.index()
    this.save()
    return this.state.chats[key]
  }

  bind(key, sessionId, fields = {}) {
    return this.touch(key, { ...fields, sessionId })
  }
}

export default BindingStore
