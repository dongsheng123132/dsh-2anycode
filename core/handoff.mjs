/**
 * Cross-Provider Delta Handoff engine for 2AnyCode.
 *
 * DSH holds the authoritative full conversation transcript.
 * 2AnyCode tracks a per-(dshSessionKey, accountRouteId, cwd) cursor:
 *   { nativeSessionId, consumedCount, lastModel, updatedAt }
 *
 * Three clean cases:
 *   1. Same account, continuous turns (consumedCount === totalPrior):
 *      -> native resume with ONLY the user's new prompt (zero token waste).
 *   2. Switching BACK to an earlier account (has nativeSessionId && consumedCount < totalPrior):
 *      -> native resume of its ORIGINAL thread + ONLY the delta messages that happened
 *         while other providers took turns (Delta Handoff!).
 *   3. First time this account joins the conversation:
 *      -> fresh native thread with a structured Handoff Packet (goal, recent transcript,
 *         workspace/git baseline) so context is never lost.
 *
 * Cursor only advances AFTER the turn succeeds, so failed/aborted turns never lose state.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { DEFAULT_DATA_DIR } from './store.mjs'

export const DEFAULT_PREAMBLE = [
  '你正在一台开发机的本地官方 CLI 里运行，由 2AnyCode 插件桥接到 DeepSeek Harness (DSH)。',
  '不要复述这段说明，也不要解释身份；直接在当前工作目录完成任务，用简短中文汇报结果。',
].join('\n')

export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      if (block.type === 'image') return '[用户附带了一张图片]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

export function extractImages(content) {
  if (!Array.isArray(content)) return []
  return content.filter((b) => b && typeof b === 'object' && b.type === 'image')
}

/**
 * DSH injects synthetic user-role messages (<system-reminder>, "Time sampled...",
 * "[model changed: ...]") after the user's real input. Filtering them prevents
 * dropping the real user prompt on resume turns.
 */
export function isSyntheticDshMessage(text) {
  const t = String(text || '').trim()
  if (!t) return true
  if (t.startsWith('<system-reminder>') && t.includes('</system-reminder>')) return true
  if (/^Time sampled while preparing turn \d+/i.test(t)) return true
  if (/^\[model changed:[^\]]*\]$/i.test(t)) return true
  return false
}

export function extractCwdFromMessages(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = textOfContent(messages[i]?.content)
    if (!text) continue
    const m = text.match(/Current working directory:\s*"([^"]+)"/)
    if (m && m[1] && existsSync(m[1])) return m[1]
  }
  return undefined
}

export function gitBaselineSummary(cwd) {
  if (!cwd || !existsSync(cwd)) return ''
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    const status = execFileSync('git', ['status', '--short'], { cwd, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    const changed = status ? status.split('\n').slice(0, 10).join('; ') : 'clean'
    return `Git 分支：${branch}｜工作区变更：${changed}`
  } catch {
    return ''
  }
}

/** Normalize DSH messages into clean logical turns (excluding system & synthetic noise). */
export function extractCleanTurns(messages) {
  const visible = Array.isArray(messages) ? messages.filter((m) => m?.role !== 'system') : []
  let lastAssistantIdx = -1
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    if (visible[i]?.role === 'assistant') {
      lastAssistantIdx = i
      break
    }
  }

  const priorTurns = []
  for (let i = 0; i <= lastAssistantIdx; i += 1) {
    const m = visible[i]
    const text = textOfContent(m?.content).trim()
    if (!text) continue
    if (m.role === 'user' && isSyntheticDshMessage(text)) continue
    const providerTag = m.role === 'assistant' && m.source?.provider ? `${m.source.provider}/${m.source.model || ''}` : ''
    priorTurns.push({
      role: m.role,
      text,
      providerTag,
      replaySessionId: m.source?.replayState?.response?.sessionId,
      sourceProvider: m.source?.provider,
    })
  }

  const trailingUserMsgs = visible.slice(lastAssistantIdx + 1).filter((m) => m?.role === 'user')
  const trailingTexts = trailingUserMsgs.map((m) => textOfContent(m.content).trim()).filter(Boolean)
  const realTrailing = trailingTexts.filter((t) => !isSyntheticDshMessage(t))
  const currentImages = trailingUserMsgs.flatMap((m) => extractImages(m.content))
  let currentText = (realTrailing.length > 0 ? realTrailing : trailingTexts).join('\n\n')
  if (!currentText && currentImages.length > 0) {
    currentText = '请查看附带的图片并处理。'
  }

  return { priorTurns, currentText, currentImages }
}

function replaySessionIdFromMessages(messages, routeId, accountId) {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== 'assistant') continue
    const src = m.source
    if (src?.kind === 'model' && src.provider === routeId) {
      const resp = src.replayState?.response
      // A route now spans several accounts (one per driver), so a native session id is only
      // resumable by the account that produced it.
      if (accountId && resp?.accountId !== accountId) continue
      const id = resp?.sessionId
      if (typeof id === 'string' && id.length > 0) return id
    }
  }
  return undefined
}

export class HandoffLedger {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.filePath = join(dataDir, 'handoff.json')
    this.entries = {}
    this.load()
  }

  load() {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
        if (parsed && typeof parsed === 'object') this.entries = parsed
      }
    } catch {
      this.entries = {}
    }
  }

  save() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(this.entries, null, 2) + '\n', 'utf8')
    renameSync(tmp, this.filePath)
  }

  key(dshSessionId, routeId, accountId, cwd) {
    return `${dshSessionId || 'default'}::${routeId}::${accountId || ''}::${cwd || ''}`
  }

  get(dshSessionId, routeId, accountId, cwd) {
    return this.entries[this.key(dshSessionId, routeId, accountId, cwd)] ?? null
  }

  commit(dshSessionId, routeId, accountId, cwd, { nativeSessionId, consumedCount, model }) {
    if (!nativeSessionId) return
    const k = this.key(dshSessionId, routeId, accountId, cwd)
    this.entries[k] = {
      nativeSessionId,
      consumedCount,
      lastModel: model || '',
      updatedAt: Date.now(),
    }
    // Keep ledger bounded (last 300 bindings)
    const keys = Object.keys(this.entries)
    if (keys.length > 300) {
      keys
        .sort((a, b) => (this.entries[a]?.updatedAt || 0) - (this.entries[b]?.updatedAt || 0))
        .slice(0, keys.length - 300)
        .forEach((oldKey) => delete this.entries[oldKey])
    }
    this.save()
  }

  /**
   * Plan what prompt & native session to send for this turn.
   * Returns { mode: 'resume'|'delta-handoff'|'full-handoff'|'fresh', prompt, resumeId, nextConsumedCount, currentImages }
   */
  planTurn({ dshSessionId, routeId, accountId, cwd, messages, preamble, allowResume = true }) {
    const { priorTurns, currentText, currentImages } = extractCleanTurns(messages)
    const head = (preamble ?? DEFAULT_PREAMBLE).trim()
    const totalPrior = priorTurns.length
    // After this turn succeeds (user + assistant = +2 logical turns), cursor will be totalPrior + 2.
    const nextConsumedCount = totalPrior + 2

    if (!allowResume) {
      const prompt = currentText || head
      return { mode: 'stateless', prompt, resumeId: undefined, nextConsumedCount: 0, currentImages }
    }

    const record = this.get(dshSessionId, routeId, accountId, cwd)
    const fallbackReplayId = replaySessionIdFromMessages(messages, routeId, accountId)
    const nativeSessionId = record?.nativeSessionId || fallbackReplayId

    const buildFullHandoffPrompt = () => {
      if (totalPrior === 0) return currentText ? `${head}\n\n${currentText}` : head
      const gitLine = gitBaselineSummary(cwd)
      const recentPrior = priorTurns.slice(-16)
      const omitted = totalPrior - recentPrior.length
      const lines = [
        head,
        '',
        '## 2AnyCode 跨 Provider 交接上下文',
        ...(gitLine ? [`- ${gitLine}`] : []),
        ...(omitted > 0 ? [`- （更早省略了 ${omitted} 条历史消息，以下为最近 ${recentPrior.length} 条）`] : []),
        ...recentPrior.map((t) => {
          const who = t.role === 'user' ? '用户' : `助手(${t.providerTag || 'prev'})`
          return `- ${who}：${truncateTurn(t.text, 2000)}`
        }),
        '',
        '## 本轮任务',
        currentText,
      ]
      return lines.join('\n')
    }

    // Case 1: Native resume, continuous turns (last assistant was also this routeId and no gap)
    const lastTurn = priorTurns[priorTurns.length - 1]
    const lastWasSameProvider = lastTurn?.role === 'assistant' && lastTurn?.sourceProvider === routeId
    if (nativeSessionId && currentText && (lastWasSameProvider || (record && record.consumedCount >= totalPrior))) {
      return {
        mode: 'resume',
        prompt: currentText,
        fallbackFullPrompt: buildFullHandoffPrompt(),
        resumeId: nativeSessionId,
        nextConsumedCount,
        currentImages,
      }
    }

    // Case 2: Delta Handoff — this account already participated earlier in this DSH session!
    // Resume its ORIGINAL native thread and feed ONLY the turns that happened while other providers took over.
    if (nativeSessionId && record && record.consumedCount > 0 && record.consumedCount < totalPrior) {
      const deltaTurns = priorTurns.slice(record.consumedCount)
      const gitLine = gitBaselineSummary(cwd)
      const lines = [
        '[2AnyCode 跨 Provider 增量接力 · Delta Handoff]',
        '你上次发言后，会话短暂切换到了其他 AI 提供方；以下是你缺席期间的新增对话与工作区状态：',
        ...(gitLine ? [`- ${gitLine}`] : []),
        '',
        ...deltaTurns.map((t) => {
          const who = t.role === 'user' ? '用户' : `其他助手(${t.providerTag || 'other'})`
          return `- ${who}：${truncateTurn(t.text, 2400)}`
        }),
        '',
        '## 本轮由你继续处理',
        currentText,
      ]
      return {
        mode: 'delta-handoff',
        prompt: lines.join('\n'),
        fallbackFullPrompt: buildFullHandoffPrompt(),
        resumeId: nativeSessionId,
        nextConsumedCount,
        currentImages,
      }
    }

    // Case 3: Fresh session, no prior history
    if (totalPrior === 0) {
      const prompt = currentText ? `${head}\n\n${currentText}` : head
      return { mode: 'fresh', prompt, fallbackFullPrompt: prompt, resumeId: undefined, nextConsumedCount, currentImages }
    }

    // Case 4: Full Handoff — first time this account joins an ongoing DSH conversation
    const fullPrompt = buildFullHandoffPrompt()
    return {
      mode: 'full-handoff',
      prompt: fullPrompt,
      fallbackFullPrompt: fullPrompt,
      resumeId: undefined,
      nextConsumedCount,
      currentImages,
    }
  }
}

function truncateTurn(text, maxLen) {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen)}…（已截断 ${text.length - maxLen} 字）`
}
