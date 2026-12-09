/**
 * ACP (Agent Client Protocol) client & worker pool for 2AnyCode.
 *
 * Drives official signed CLI binaries over stdio JSON-RPC:
 *   - Antigravity: `agy acp --gemini-dir <profileDir> --app-data-dir antigravity-acp`
 *   - Generic ACP: `<command> <acpArgs...>` (kimi, cursor-agent, pi, opencode, omp, custom)
 *
 * Guarantees:
 *   1. True multi-account isolation via `--gemini-dir` (reuses T3 Code's accounts directly!)
 *   2. Env scrubbing so API keys never leak into native subscription traffic.
 *   3. First-strike 429/403 circuit breaker: immediately sends `session/cancel` to stop
 *      upstream retry storms and trips the account's breaker (never silently rotates).
 *   4. Real-time streaming of thoughts, tool progress, and text deltas.
 *   5. Live model catalog discovery from `session/new`.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { DRIVERS, expandHome, resolveCommand } from './drivers.mjs'
import { buildCleanEnv } from './cli-runner.mjs'
import { PKG_VERSION } from './version.mjs'

const RATE_LIMIT_RE = /\b429\b|RESOURCE_EXHAUSTED|rate[\s_-]?limit/i
const TOS_BAN_RE = /\b403\b|TOS_VIOLATION|PERMISSION_DENIED|account.*suspended/i

function acpSpawnSpec(account, cwd) {
  const driver = DRIVERS[account.driver] ?? DRIVERS.acp
  const command = resolveCommand(account.driver, account.command)
  if (!command) throw new Error(`账号 "${account.displayName}" 未配置可执行命令`)

  const extra = Array.isArray(account.args) ? [...account.args] : []
  let args
  const env = { ...buildCleanEnv(account.scrubEnv), ...(account.env || {}) }

  if (account.driver === 'agy') {
    args = ['acp']
    if (account.profileDir) {
      args.push('--gemini-dir', expandHome(account.profileDir), '--app-data-dir', 'antigravity-acp')
    }
    args.push(...extra)
  } else {
    const baseAcp = Array.isArray(driver.acpArgs) ? driver.acpArgs : ['acp']
    args = [...baseAcp, ...extra]
    if (account.profileDir && driver.isolation === 'env-home') {
      const dir = expandHome(account.profileDir)
      env.XDG_CONFIG_HOME = dir
      env.XDG_DATA_HOME = dir
    }
  }

  return { command, args, cwd: cwd || undefined, env }
}

function mapPermissionModeToAcp(permissionMode, availableModes) {
  const ids = new Set((availableModes || []).map((m) => m?.id).filter(Boolean))
  if (permissionMode === 'plan') {
    // Strictly never downgrade read-only `plan` to a writable mode.
    return ids.has('plan') ? 'plan' : undefined
  }
  if (permissionMode === 'yolo') {
    if (ids.has('yolo')) return 'yolo'
    if (ids.has('full-access')) return 'full-access'
    if (ids.has('auto')) return 'auto'
  }
  if (ids.has('accept-edits')) return 'accept-edits'
  if (ids.has('auto')) return 'auto'
  return undefined
}

function choosePermissionOption(permissionMode, requestParams) {
  const options = Array.isArray(requestParams?.options) ? requestParams.options : []
  const byKind = (kind) => options.find((o) => o?.kind === kind)?.optionId
  if (permissionMode === 'plan') {
    // Strictly reject or cancel in read-only mode; never pick an allow fallback.
    return byKind('reject_once') || byKind('reject_always') || undefined
  }
  if (permissionMode === 'yolo') {
    return byKind('allow_always') || byKind('allow_once') || options[0]?.optionId
  }
  // workspace mode: allow_once for standard operations
  return byKind('allow_once') || byKind('allow_always') || options[0]?.optionId
}

/**
 * Single ACP worker process bound to one account + cwd.
 * Reused across turns for fast follow-ups and true native resume.
 */
class AcpWorker {
  constructor(account, cwd) {
    this.account = account
    this.cwd = cwd
    this.child = null
    this.startingPromise = null
    this.nextId = 1
    this.pending = new Map()
    this.sessionHandlers = new Map() // nativeSessionId -> handler(msg)
    this.stderrTail = ''
    this.capabilities = {}
    this.availableModels = []
    this.availableModes = []
    this.activeSessions = new Set()
    this.lastUsedAt = Date.now()
    this.closed = false
  }

  isAlive() {
    return !this.closed && this.child && this.child.exitCode === null && !this.child.killed
  }

  #failAllPending(err) {
    this.closed = true
    for (const [, p] of this.pending) p.reject(err)
    this.pending.clear()
  }

  async ensureStarted() {
    if (this.isAlive()) return
    if (this.startingPromise) return this.startingPromise
    this.startingPromise = this.#startInternal().finally(() => {
      this.startingPromise = null
    })
    return this.startingPromise
  }

  async #startInternal() {
    this.closed = false
    const { command, args, cwd, env } = acpSpawnSpec(this.account, this.cwd)
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    this.stderrTail = ''

    // Attach 'error' immediately so missing binaries NEVER crash the DSH host process!
    const spawnFailed = new Promise((_, reject) => {
      child.once('error', (err) => {
        const wrapped = new Error(`启动 ACP CLI (${command}) 失败: ${err.message}`)
        this.#failAllPending(wrapped)
        reject(wrapped)
      })
    })
    spawnFailed.catch(() => {})

    child.stderr?.on('data', (buf) => {
      const chunk = buf.toString()
      this.stderrTail = (this.stderrTail + chunk).slice(-6000)
      if (RATE_LIMIT_RE.test(chunk) || TOS_BAN_RE.test(chunk)) {
        for (const handler of this.sessionHandlers.values()) {
          handler({ method: '2any/stderr-hazard', params: { text: chunk } })
        }
      }
    })

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      this.#onMessage(msg)
    })

    child.once('exit', (code) => {
      this.#failAllPending(new Error(`ACP 进程已退出 (code=${code})${this.stderrTail ? `: ${this.stderrTail.slice(-400)}` : ''}`))
    })

    const init = await Promise.race([
      this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-2anycode', version: PKG_VERSION },
      }),
      spawnFailed,
    ])
    this.capabilities = init?.agentCapabilities || {}
  }

  #onMessage(msg) {
    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error))
        err.rpcCode = msg.error.code
        err.rpcData = msg.error.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Server-initiated request (e.g. session/request_permission)
    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        const optionId = choosePermissionOption(this.account.permissionMode, msg.params)
        this.#write({
          jsonrpc: '2.0',
          id: msg.id,
          result: optionId
            ? { outcome: { outcome: 'selected', optionId } }
            : { outcome: { outcome: 'cancelled' } },
        })
        const sid = msg.params?.sessionId
        const target = sid ? this.sessionHandlers.get(sid) : undefined
        if (target) target({ method: '2any/permission', params: msg.params })
        return
      }
      this.#write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unhandled: ${msg.method}` } })
      return
    }

    // Notification (session/update, etc.) — strictly demuxed by sessionId so concurrent turns never cross-talk!
    if (msg.method) {
      const sid = msg.params?.sessionId
      if (sid) {
        const handler = this.sessionHandlers.get(sid)
        if (handler) handler(msg)
      } else if (this.sessionHandlers.size === 1) {
        for (const handler of this.sessionHandlers.values()) handler(msg)
      }
    }
  }

  #write(obj) {
    if (!this.isAlive()) throw new Error('ACP 进程未运行')
    this.child.stdin.write(JSON.stringify(obj) + '\n')
  }

  request(method, params, timeoutMs = 60_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP 请求超时 (${method}, ${timeoutMs}ms)`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val) },
        reject: (err) => { clearTimeout(timer); reject(err) },
      })
      try {
        this.#write({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  notify(method, params) {
    try {
      this.#write({ jsonrpc: '2.0', method, params })
    } catch {}
  }

  dispose() {
    this.closed = true
    if (this.child && this.child.exitCode === null) {
      try {
        this.child.kill('SIGTERM')
        setTimeout(() => {
          try { this.child?.kill('SIGKILL') } catch {}
        }, 2500).unref?.()
      } catch {}
    }
    this.child = null
    this.activeSessions.clear()
  }
}

export class AcpPool {
  constructor({ idleMs = 45 * 60 * 1000 } = {}) {
    this.workers = new Map() // key -> AcpWorker
    this.idleMs = idleMs
    this.reaper = setInterval(() => this.reapIdle(), 5 * 60 * 1000)
    this.reaper.unref?.()
  }

  workerKey(account, cwd) {
    return `${account.routeId}::${account.profileDir || ''}::${cwd || ''}`
  }

  getWorker(account, cwd) {
    const key = this.workerKey(account, cwd)
    let worker = this.workers.get(key)
    if (!worker || !worker.isAlive()) {
      worker = new AcpWorker(account, cwd)
      this.workers.set(key, worker)
    }
    worker.account = account
    worker.lastUsedAt = Date.now()
    return worker
  }

  reapIdle() {
    const now = Date.now()
    for (const [key, worker] of this.workers.entries()) {
      if (now - worker.lastUsedAt > this.idleMs) {
        worker.dispose()
        this.workers.delete(key)
      }
    }
  }

  disposeAll() {
    clearInterval(this.reaper)
    for (const worker of this.workers.values()) worker.dispose()
    this.workers.clear()
  }

  /** Probe an ACP account: verifies auth, returns discovered real models & latency. */
  async probeAccount(account, cwd = process.cwd()) {
    const started = Date.now()
    const worker = this.getWorker(account, cwd)
    await worker.ensureStarted()
    const res = await worker.request('session/new', { cwd, mcpServers: [] }, 30_000)
    const models = (res?.models?.availableModels || []).map((m) => ({
      id: String(m.modelId || m.id),
      name: String(m.name || m.modelId || m.id),
    }))
    if (models.length > 0) worker.availableModels = models
    if (res?.modes?.availableModes) worker.availableModes = res.modes.availableModes
    return {
      ok: true,
      sessionId: res?.sessionId || '',
      models,
      modes: (res?.modes?.availableModes || []).map((m) => m.id),
      latencyMs: Date.now() - started,
    }
  }

  /**
   * Stream one prompt turn over ACP.
   * Yields normalized events:
   *   { kind: 'reasoning' | 'text' | 'session' | 'usage' | 'hazard' | 'error', ... }
   */
  async *streamTurn({ account, model, prompt, fallbackFullPrompt, images = [], cwd, resumeId, mcpServers = [], signal }) {
    const worker = this.getWorker(account, cwd)
    try {
      await worker.ensureStarted()
    } catch (err) {
      yield { kind: 'error', code: 'spawn', message: String(err?.message || err) }
      return
    }

    let sessionId = resumeId
    let resumedOk = false

    // Try resuming existing ACP session if we have one.
    if (sessionId) {
      if (worker.activeSessions.has(sessionId)) {
        resumedOk = true
      } else if (worker.capabilities?.loadSession || worker.capabilities?.sessionCapabilities?.resume) {
        try {
          const loadMethod = worker.capabilities?.sessionCapabilities?.resume ? 'session/resume' : 'session/load'
          await worker.request(loadMethod, { sessionId, cwd: cwd || process.cwd(), mcpServers }, 20_000)
          worker.activeSessions.add(sessionId)
          resumedOk = true
        } catch {
          resumedOk = false
        }
      }
    }

    let effectivePrompt = prompt
    if (!resumedOk) {
      const created = await worker.request('session/new', { cwd: cwd || process.cwd(), mcpServers }, 30_000)
      sessionId = created?.sessionId
      if (!sessionId) throw new Error('ACP session/new 未返回 sessionId')
      worker.activeSessions.add(sessionId)
      if (created?.models?.availableModels) {
        worker.availableModels = created.models.availableModels.map((m) => ({
          id: String(m.modelId || m.id),
          name: String(m.name || m.modelId || m.id),
        }))
      }
      if (created?.modes?.availableModes) {
        worker.availableModes = created.modes.availableModes
      }
      // If resume failed, seamlessly promote to full handoff prompt so ZERO context is lost!
      if (resumeId && fallbackFullPrompt) {
        effectivePrompt = fallbackFullPrompt
      }
    }

    yield { kind: 'session', sessionId }

    // Set model & mode if supported.
    if (model && model !== 'default') {
      try {
        await worker.request('session/set_model', { sessionId, modelId: model }, 10_000)
      } catch {
        // Ignore if agent rejects or uses default model.
      }
    }
    const targetMode = mapPermissionModeToAcp(account.permissionMode, worker.availableModes)
    if (targetMode) {
      try {
        await worker.request('session/set_mode', { sessionId, modeId: targetMode }, 10_000)
      } catch {}
    }

    // Async event queue between worker notifications and our async generator.
    const queue = []
    let wake = null
    let done = false
    let hazardTripped = null
    const push = (item) => {
      queue.push(item)
      if (wake) {
        const fn = wake
        wake = null
        fn()
      }
    }

    const cancelNow = () => {
      worker.notify('session/cancel', { sessionId })
    }

    const onAbort = () => {
      cancelNow()
      push({ kind: 'error', code: 'aborted', message: 'aborted by caller' })
      done = true
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    worker.sessionHandlers.set(sessionId, (msg) => {
      if (msg.method === '2any/stderr-hazard') {
        const txt = String(msg.params?.text || '')
        const kind = TOS_BAN_RE.test(txt) ? '403' : '429'
        if (!hazardTripped) {
          hazardTripped = { kind, reason: txt.trim().slice(0, 240) }
          cancelNow()
          push({ kind: 'hazard', hazardKind: kind, reason: hazardTripped.reason })
        }
        return
      }
      if (msg.method !== 'session/update') return
      const upd = msg.params?.update
      if (!upd) return
      const kind = upd.sessionUpdate
      if (kind === 'agent_message_chunk') {
        const text = upd.content?.text
        if (typeof text === 'string' && text.length > 0) push({ kind: 'text', text })
      } else if (kind === 'agent_thought_chunk') {
        const text = upd.content?.text
        if (typeof text === 'string' && text.length > 0) push({ kind: 'reasoning', text })
      } else if (kind === 'tool_call') {
        const title = upd.title || upd.toolName || 'tool'
        push({ kind: 'reasoning', text: `\n[2Any·执行] ${title}\n` })
      } else if (kind === 'tool_call_update' && upd.status === 'completed') {
        const title = upd.title || ''
        if (title) push({ kind: 'reasoning', text: `[2Any·完成] ${title}\n` })
      }
    })

    const promptBlocks = [{ type: 'text', text: effectivePrompt }]
    for (const img of images) {
      if (img?.data && img?.mimeType) {
        promptBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType })
      }
    }

    const promptPromise = worker
      .request('session/prompt', { sessionId, prompt: promptBlocks }, account.timeoutMs || 20 * 60 * 1000)
      .then((res) => {
        if (res?.usage) {
          const u = res.usage
          const input = Number(u.inputTokens ?? 0)
          const cached = Number(u.cachedReadTokens ?? 0)
          const usage = {
            inputTokens: Math.max(0, input - cached),
            outputTokens: Number(u.outputTokens ?? 0),
          }
          if (cached > 0) usage.cacheReadTokens = cached
          if (Number(u.cachedWriteTokens ?? 0) > 0) usage.cacheWriteTokens = Number(u.cachedWriteTokens)
          if (Number(u.thoughtTokens ?? 0) > 0) usage.reasoningTokens = Number(u.thoughtTokens)
          push({ kind: 'usage', usage })
        }
        done = true
        push(null)
      })
      .catch((err) => {
        const msg = String(err?.message || err)
        if (!hazardTripped && (TOS_BAN_RE.test(msg) || RATE_LIMIT_RE.test(msg))) {
          const hKind = TOS_BAN_RE.test(msg) ? '403' : '429'
          hazardTripped = { kind: hKind, reason: msg.slice(0, 240) }
          cancelNow()
          push({ kind: 'hazard', hazardKind: hKind, reason: hazardTripped.reason })
        }
        push({ kind: 'error', code: hazardTripped ? `circuit-${hazardTripped.kind}` : 'acp', message: msg })
        done = true
        push(null)
      })

    try {
      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise((r) => { wake = r })
          continue
        }
        const evt = queue.shift()
        if (evt === null) break
        yield evt
      }
      await promptPromise
    } finally {
      signal?.removeEventListener('abort', onAbort)
      worker.sessionHandlers.delete(sessionId)
      worker.lastUsedAt = Date.now()
    }
  }
}
