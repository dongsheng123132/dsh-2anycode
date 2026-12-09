/**
 * JSONL CLI runner for non-ACP official CLIs (Codex CLI & Claude Code CLI).
 *
 * - Codex:  `codex exec --json` / `codex exec resume <id>` with `CODEX_HOME=<profileDir>`
 * - Claude: `claude -p --output-format stream-json --verbose` / `--resume <id>` with
 *           `CLAUDE_CONFIG_DIR=<profileDir>` (NEVER passes `--bare`!)
 *
 * Includes strict env scrubbing so API keys/gateways never contaminate native OAuth logins,
 * plus live tool/thinking status surfaced as `reasoning` deltas.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expandHome, resolveCommand } from './drivers.mjs'

const DEFAULT_ENV_SCRUB = [
  /^(OPENAI|CODEX|ANTHROPIC|GEMINI|GOOGLE|GROQ|MISTRAL|OPENROUTER|DEEPSEEK)_[A-Z0-9_]*(KEY|TOKEN|SECRET|BASE_URL|API_BASE|API_URL)$/i,
  /^ANTHROPIC_AUTH_TOKEN$/i,
  /^CLAUDE_CODE_[A-Z0-9_]+$/i,
  /^DSH_[A-Z0-9_]+$/i,
]

export function buildCleanEnv(scrub) {
  const env = { ...process.env }
  if (scrub === false) return env
  const patterns = Array.isArray(scrub) && scrub.length > 0
    ? scrub.map((p) => new RegExp(p, 'i'))
    : DEFAULT_ENV_SCRUB
  for (const key of Object.keys(env)) {
    if (patterns.some((re) => re.test(key))) delete env[key]
  }
  return env
}

function mimeToExt(mimeType) {
  const m = String(mimeType || '').toLowerCase()
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg'
  if (m.includes('webp')) return '.webp'
  if (m.includes('gif')) return '.gif'
  return '.png'
}

export function materializeImageFiles(images = []) {
  const paths = []
  let tempDir = null
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i]
    if (!img) continue
    if (typeof img === 'string' && existsSync(img)) {
      paths.push(img)
      continue
    }
    if (img.hostPath && existsSync(img.hostPath)) {
      paths.push(img.hostPath)
      continue
    }
    if (img.data) {
      if (!tempDir) tempDir = mkdtempSync(join(tmpdir(), '2any-img-'))
      const file = join(tempDir, `img-${i}${mimeToExt(img.mimeType)}`)
      writeFileSync(file, Buffer.from(img.data, 'base64'))
      paths.push(file)
    }
  }
  return {
    paths,
    cleanup: () => {
      if (tempDir) {
        try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
      }
    },
  }
}

export function planCliInvocation({ account, model, prompt, cwd, resumeId, imagePaths = [], images = [] }) {
  const command = resolveCommand(account.driver, account.command)
  if (!command) throw new Error(`账号 "${account.displayName}" 未配置可执行命令`)
  const extra = Array.isArray(account.args) ? [...account.args] : []
  const useModel = model && model !== 'default' ? model : undefined
  const env = { ...buildCleanEnv(account.scrubEnv), ...(account.env || {}) }

  if (account.driver === 'codex') {
    if (account.profileDir) env.CODEX_HOME = expandHome(account.profileDir)
    const yolo = account.permissionMode === 'yolo'
    // `codex exec --help`: `-i/--image <FILE>...` is GREEDY (multi-value), so the prompt
    // must be separated with `--` or Codex swallows it as another image path and then
    // blocks waiting for stdin ("No prompt provided via stdin"). Verified on codex-cli 0.174.0.
    // `codex exec resume` has a DIFFERENT flag set (no -C/-s), so it is built separately.
    // Non-interactive runs must disable approval prompts: otherwise every approval request
    // is auto-rejected and the turn dies.
    const approval = yolo ? [] : ['-c', 'approval_policy="never"']
    if (resumeId) {
      const args = [...extra, 'exec', 'resume', '--json', '--skip-git-repo-check']
      if (useModel) args.push('-m', useModel)
      if (yolo) args.push('--dangerously-bypass-approvals-and-sandbox')
      args.push(...approval)
      for (const imgPath of imagePaths) args.push('-i', imgPath)
      args.push(resumeId, '--', prompt)
      return { command, args, env, stdinPayload: null }
    }
    const args = [...extra, 'exec', '--json', '--skip-git-repo-check']
    if (cwd) args.push('-C', cwd)
    if (useModel) args.push('-m', useModel)
    if (yolo) args.push('--dangerously-bypass-approvals-and-sandbox')
    else if (account.permissionMode === 'plan') args.push('-s', 'read-only')
    else args.push('-s', 'workspace-write')
    args.push(...approval)
    for (const imgPath of imagePaths) args.push('-i', imgPath)
    args.push('--', prompt)
    return { command, args, env, stdinPayload: null }
  }

  // claude (NEVER pass --bare; --bare forces ANTHROPIC_API_KEY!)
  if (account.profileDir) env.CLAUDE_CONFIG_DIR = expandHome(account.profileDir)
  const validImages = (Array.isArray(images) ? images : []).filter((img) => img?.data && img?.mimeType)
  if (validImages.length > 0) {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    if (useModel) args.push('--model', useModel)
    if (account.permissionMode === 'yolo') args.push('--dangerously-skip-permissions')
    else if (account.permissionMode === 'plan') args.push('--permission-mode', 'plan')
    if (resumeId) args.push('--resume', resumeId)
    const content = [
      { type: 'text', text: prompt },
      ...validImages.map((img) => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.data },
      })),
    ]
    const stdinPayload = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
    return { command, args: [...extra, ...args], env, stdinPayload }
  }

  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
  if (useModel) args.push('--model', useModel)
  if (account.permissionMode === 'yolo') args.push('--dangerously-skip-permissions')
  else if (account.permissionMode === 'plan') args.push('--permission-mode', 'plan')
  if (resumeId) args.push('--resume', resumeId)
  return { command, args: [...extra, ...args], env, stdinPayload: null }
}

export async function* streamCliTurn({ account, model, prompt, cwd, resumeId, imagePaths = [], images = [], signal }) {
  const materialized =
    account.driver === 'codex'
      ? materializeImageFiles([...imagePaths, ...images])
      : { paths: imagePaths, cleanup: () => {} }

  const { command, args, env, stdinPayload } = planCliInvocation({
    account,
    model,
    prompt,
    cwd,
    resumeId,
    imagePaths: materialized.paths,
    images,
  })
  const timeoutMs = account.timeoutMs || 20 * 60 * 1000

  let child
  let spawnErr = null
  try {
    child = spawn(command, args, {
      cwd: cwd || undefined,
      env,
      stdio: [stdinPayload ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    materialized.cleanup()
    yield { kind: 'error', code: 'spawn', message: `启动 CLI 失败: ${err.message}` }
    return
  }

  if (stdinPayload && child.stdin) {
    child.stdin.on('error', () => {})
    child.stdin.end(stdinPayload)
  }

  // Attach error listener IMMEDIATELY so async ENOENT/EACCES never crashes DSH!
  const closePromise = new Promise((resolve) => {
    child.once('error', (err) => {
      spawnErr = err
      resolve(-1)
    })
    child.once('close', (code) => resolve(code))
  })

  let stderrTail = ''
  child.stderr?.on('data', (buf) => {
    stderrTail = (stderrTail + buf.toString()).slice(-4000)
  })

  let aborted = false
  let timedOut = false
  const kill = () => {
    try {
      child.kill('SIGTERM')
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000).unref?.()
    } catch {}
  }
  const onAbort = () => { aborted = true; kill() }
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)
  timer.unref?.()

  let sessionId
  let usage
  let parseError

  try {
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let evt
      try { evt = JSON.parse(trimmed) } catch { continue }
      const parsed = parseJsonlEvent(account.driver, evt)
      if (parsed.sessionId) sessionId = parsed.sessionId
      if (parsed.usage) usage = parsed.usage
      if (parsed.reasoning) yield { kind: 'reasoning', text: parsed.reasoning }
      if (parsed.text) yield { kind: 'text', text: parsed.text }
      if (parsed.error) parseError = parsed.error
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    const exit = await closePromise
    materialized.cleanup()
    if (spawnErr) yield { kind: 'error', code: 'spawn', message: `启动 CLI (${command}) 失败: ${spawnErr.message}` }
    else if (aborted) yield { kind: 'error', code: 'aborted', message: 'aborted by caller' }
    else if (timedOut) yield { kind: 'error', code: 'timeout', message: `CLI 超时 (${timeoutMs}ms)` }
    else if (exit !== 0 && !parseError) {
      yield { kind: 'error', code: 'process', message: `CLI 退出码 ${exit}${stderrTail ? `: ${stderrTail.slice(-600)}` : ''}` }
    } else if (parseError) {
      yield { kind: 'error', code: 'cli', message: parseError }
    }
    if (sessionId) yield { kind: 'session', sessionId }
    if (usage) yield { kind: 'usage', usage }
  }
}

function toUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const input = Number(raw.input_tokens ?? raw.inputTokens ?? 0)
  const cached = Number(raw.cached_input_tokens ?? raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0)
  const output = Number(raw.output_tokens ?? raw.outputTokens ?? 0)
  const reasoning = Number(raw.reasoning_output_tokens ?? raw.thinking_tokens ?? raw.reasoningTokens ?? 0)
  const usage = { inputTokens: Math.max(0, input - cached), outputTokens: output }
  if (cached > 0) usage.cacheReadTokens = cached
  if (reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

function parseJsonlEvent(driver, evt) {
  const out = {}
  if (driver === 'codex') {
    if (evt.type === 'thread.started' && evt.thread_id) out.sessionId = evt.thread_id
    if (evt.type === 'item.started' && evt.item?.type === 'command_execution') {
      const cmd = evt.item.command || ''
      if (cmd) out.reasoning = `\n[2Any·Codex 执行] ${cmd}\n`
    }
    if (evt.type === 'item.completed') {
      const item = evt.item ?? {}
      if (item.type === 'reasoning' && typeof item.text === 'string') out.reasoning = `${item.text}\n`
      if (item.type === 'agent_message' && typeof item.text === 'string') out.text = item.text
    }
    if (evt.type === 'turn.completed') out.usage = toUsage(evt.usage)
    if (evt.type === 'turn.failed' || evt.type === 'error') {
      out.error = evt.error?.message ?? evt.message ?? 'codex turn failed'
    }
    return out
  }
  // claude
  if (evt.type === 'system' && evt.session_id) out.sessionId = evt.session_id
  if (evt.type === 'assistant') {
    const content = evt.message?.content ?? []
    const texts = []
    const thoughts = []
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
      if (block?.type === 'thinking' && typeof block.thinking === 'string') thoughts.push(block.thinking)
      if (block?.type === 'tool_use' && block.name) thoughts.push(`\n[2Any·Claude 工具] ${block.name}\n`)
    }
    if (thoughts.length) out.reasoning = thoughts.join('')
    if (texts.length) out.text = texts.join('')
  }
  if (evt.type === 'result') {
    if (evt.session_id) out.sessionId = evt.session_id
    if (evt.usage) out.usage = toUsage(evt.usage)
    if (evt.is_error) out.error = typeof evt.result === 'string' ? evt.result : 'claude result error'
  }
  return out
}
