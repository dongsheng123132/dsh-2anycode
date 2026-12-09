/**
 * Driver catalog for 2AnyCode (dsh-2anycode).
 *
 * Each driver describes one unmodified official CLI agent, how to detect its
 * binary, how to isolate multiple subscription accounts cleanly, and what
 * transport it uses (acp | codex-exec | claude-stream | generic-cli).
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function expandHome(input) {
  if (typeof input !== 'string') return input
  if (input === '~') return homedir()
  if (input.startsWith('~/')) return join(homedir(), input.slice(2))
  return input
}

export const PERMISSION_MODES = [
  { id: 'workspace', label: '工作区安全写 (推荐)', description: '只允许修改当前项目目录，阻止越权操作' },
  { id: 'yolo', label: '全自动放行 (YOLO)', description: '自动批准工具调用，适合高频开发' },
  { id: 'plan', label: '只读规划 (Plan)', description: '只分析代码与出方案，不修改文件' },
]

export const DRIVERS = {
  agy: {
    id: 'agy',
    label: 'Antigravity (Google 订阅)',
    shortLabel: 'AGY',
    tier: 1,
    transport: 'acp',
    defaultCommand: '~/.local/bin/agy',
    candidateCommands: ['~/.local/bin/agy', '/opt/homebrew/bin/agy', '/usr/local/bin/agy', 'agy'],
    isolation: 'gemini-dir',
    supportsReverseMcp: true,
    supportsImages: true,
    supportsResume: true,
    supportsModelDiscovery: true,
    // Ids match what `agy` model discovery reports today, so the fallback list and the
    // default favorites line up (a fresh, never-probed account still looks right).
    defaultModels: [
      { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
      { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
      { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Neon)' },
    ],
    // Discovery returns 20+ effort variants. The DSH model menu renders every one as a flat
    // row, so only favorites are shown by default; the user edits them in the settings page
    // (per driver, so switching accounts keeps the same short list). `modelPreset: 'all'`
    // still exposes everything.
    defaultFavorites: ['claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'claude-opus-5-5-high'],
    loginHint: 'agy acp --login --gemini-dir <profileDir> --app-data-dir antigravity-acp',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI (ChatGPT 订阅)',
    shortLabel: 'Codex',
    tier: 1,
    transport: 'codex-exec',
    defaultCommand: '~/.local/bin/codex',
    candidateCommands: ['~/.local/bin/codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex', 'codex'],
    isolation: 'codex-home',
    supportsReverseMcp: false,
    supportsImages: true,
    supportsResume: true,
    supportsModelDiscovery: false,
    defaultModels: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
      { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
      { id: 'default', name: 'Codex 默认模型' },
    ],
    defaultFavorites: ['gpt-6.2-sol', 'gpt-6-luna', 'default'],
    loginHint: 'CODEX_HOME=<profileDir> codex login',
  },
  claude: {
    id: 'claude',
    label: 'Claude Code (订阅 / 自定义网关)',
    shortLabel: 'Claude',
    tier: 1,
    transport: 'claude-stream',
    defaultCommand: '~/.local/bin/claude',
    candidateCommands: ['~/.local/bin/claude', '/opt/homebrew/bin/claude', '/usr/local/bin/claude', 'claude'],
    isolation: 'claude-config-dir',
    supportsReverseMcp: false,
    supportsImages: true,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [
      { id: 'default', name: 'Claude 默认模型' },
      { id: 'claude-opus-4-6', name: 'Claude Opus' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku' },
    ],
    defaultFavorites: ['default', 'claude-opus-4-6', 'claude-sonnet-4-6'],
    loginHint: 'CLAUDE_CONFIG_DIR=<profileDir> claude login',
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi CLI',
    shortLabel: 'Kimi',
    tier: 2,
    transport: 'acp',
    acpArgs: ['acp'],
    defaultCommand: '~/.local/bin/kimi',
    candidateCommands: ['~/.local/bin/kimi', '/opt/homebrew/bin/kimi', 'kimi'],
    isolation: 'env-home',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'Kimi 默认模型' }],
    loginHint: 'kimi login',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor CLI (cursor-agent)',
    shortLabel: 'Cursor',
    tier: 2,
    transport: 'acp',
    acpArgs: ['acp'],
    defaultCommand: '~/.local/bin/cursor-agent',
    candidateCommands: ['~/.local/bin/cursor-agent', '/usr/local/bin/cursor-agent', 'cursor-agent'],
    isolation: 'env-home',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'Cursor 默认模型' }],
    loginHint: 'cursor-agent login',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    shortLabel: 'Gemini',
    tier: 2,
    transport: 'acp',
    acpArgs: ['--experimental-acp'],
    defaultCommand: 'gemini',
    candidateCommands: ['~/.local/bin/gemini', '/opt/homebrew/bin/gemini', '/usr/local/bin/gemini', 'gemini'],
    isolation: 'env-home',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'Gemini CLI 默认模型' }],
    loginHint: 'gemini',
  },
  pi: {
    id: 'pi',
    label: 'Pi CLI',
    shortLabel: 'Pi',
    tier: 2,
    transport: 'acp',
    acpArgs: ['acp'],
    defaultCommand: '~/.local/bin/pi',
    candidateCommands: ['~/.local/bin/pi', '/opt/homebrew/bin/pi', 'pi'],
    isolation: 'env-home',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'Pi 默认模型' }],
    loginHint: 'pi',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode CLI',
    shortLabel: 'OpenCode',
    tier: 2,
    transport: 'acp',
    acpArgs: ['acp'],
    defaultCommand: 'opencode',
    candidateCommands: ['~/.local/bin/opencode', '/opt/homebrew/bin/opencode', 'opencode'],
    isolation: 'env-home',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'OpenCode 默认模型' }],
    loginHint: 'opencode',
  },
  omp: {
    id: 'omp',
    label: 'OMP CLI',
    shortLabel: 'OMP',
    tier: 2,
    transport: 'acp',
    acpArgs: ['acp'],
    defaultCommand: 'omp',
    candidateCommands: ['~/.local/bin/omp', '/opt/homebrew/bin/omp', 'omp'],
    isolation: 'env-home',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'OMP 默认模型' }],
    loginHint: 'omp',
  },
  acp: {
    id: 'acp',
    label: '自定义 ACP Agent',
    shortLabel: 'ACP',
    tier: 2,
    transport: 'acp',
    acpArgs: ['acp'],
    defaultCommand: '',
    candidateCommands: [],
    isolation: 'none',
    supportsReverseMcp: false,
    supportsImages: false,
    supportsResume: true,
    supportsModelDiscovery: true,
    defaultModels: [{ id: 'default', name: 'ACP 默认模型' }],
    loginHint: '配置自定义命令与参数',
  },
}

export function getDriver(driverId) {
  return DRIVERS[driverId] ?? null
}

export function resolveCommand(driverId, configuredCommand) {
  if (configuredCommand && typeof configuredCommand === 'string' && configuredCommand.trim()) {
    const expanded = expandHome(configuredCommand.trim())
    if (expanded.includes('/') && existsSync(expanded)) return expanded
    return expanded
  }
  const driver = getDriver(driverId)
  if (!driver) return ''
  for (const cand of driver.candidateCommands ?? []) {
    const expanded = expandHome(cand)
    if (expanded.includes('/') && existsSync(expanded)) return expanded
  }
  return expandHome(driver.defaultCommand || '')
}

export function isCommandAvailable(driverId, configuredCommand) {
  const cmd = resolveCommand(driverId, configuredCommand)
  if (!cmd) return false
  if (cmd.includes('/')) return existsSync(cmd)
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean)
  return pathDirs.some((dir) => existsSync(join(dir, cmd)))
}

function readJsonObj(filePath) {
  try {
    if (!existsSync(filePath)) return null
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isOfficialAnthropicModelId(id) {
  return /^(default|opus|sonnet|haiku|claude-(opus|sonnet|haiku))/i.test(String(id || '').trim())
}

function isCustomAnthropicBaseUrl(url) {
  const trimmed = String(url || '').trim()
  if (!trimmed) return false
  return !/^https?:\/\/api\.anthropic\.com(\/|$)/i.test(trimmed)
}

/**
 * Discover custom / gateway-routed models configured in a Claude Code profile directory
 * (`settings.json` + optional `settings.local.json`), such as magpie `modelPicker.options`,
 * `availableModels`, or `env.ANTHROPIC_BASE_URL` + `env.ANTHROPIC_*_MODEL`.
 *
 * Returns `{ models, defaultModel, baseUrl, isCustom }`.
 * When `isCustom` is false (standard Anthropic subscription with no custom modelPicker),
 * `models` is empty so callers keep `DRIVERS.claude.defaultModels`.
 */
export function discoverClaudeModels(profileDir) {
  const empty = { models: [], defaultModel: '', baseUrl: '', isCustom: false }
  if (!profileDir || typeof profileDir !== 'string' || !profileDir.trim()) return empty

  const dir = expandHome(profileDir.trim())
  const base = readJsonObj(join(dir, 'settings.json'))
  const local = readJsonObj(join(dir, 'settings.local.json'))
  if (!base && !local) return empty

  const env = {
    ...(base?.env && typeof base.env === 'object' ? base.env : {}),
    ...(local?.env && typeof local.env === 'object' ? local.env : {}),
  }
  const baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim()
  const customGateway = isCustomAnthropicBaseUrl(baseUrl)
  const configuredModel = String(local?.model || base?.model || '').trim()

  const rawPicker = Array.isArray(local?.modelPicker?.options)
    ? local.modelPicker.options
    : Array.isArray(base?.modelPicker?.options)
      ? base.modelPicker.options
      : []

  const pickerModels = []
  const seenPicker = new Set()
  for (const opt of rawPicker) {
    if (!opt || typeof opt !== 'object') continue
    const id = String(opt.model || opt.id || '').trim()
    if (!id || seenPicker.has(id)) continue
    seenPicker.add(id)
    const name = String(opt.label || opt.name || id).trim() || id
    pickerModels.push({ id, name })
  }

  const rawAvailable = Array.isArray(local?.availableModels)
    ? local.availableModels
    : Array.isArray(base?.availableModels)
      ? base.availableModels
      : []
  const availableModels = []
  for (const item of rawAvailable) {
    if (typeof item === 'string' && item.trim()) {
      availableModels.push({ id: item.trim(), name: item.trim() })
    } else if (item && typeof item === 'object') {
      const id = String(item.model || item.id || '').trim()
      if (id) availableModels.push({ id, name: String(item.label || item.name || id).trim() || id })
    }
  }

  const envModelKeys = [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
  ]
  const envModels = []
  for (const k of envModelKeys) {
    const val = String(env[k] || '').trim()
    if (val) envModels.push({ id: val, name: val })
  }

  const mergeUnique = (lists) => {
    const out = []
    const seen = new Set()
    for (const list of lists) {
      for (const m of list) {
        if (!m?.id || seen.has(m.id)) continue
        seen.add(m.id)
        out.push({ id: m.id, name: m.name || m.id })
      }
    }
    return out
  }

  if (pickerModels.length > 0) {
    const head = configuredModel && !seenPicker.has(configuredModel)
      ? [{ id: configuredModel, name: configuredModel }]
      : []
    const models = mergeUnique([head, pickerModels, availableModels, envModels])
    return {
      models,
      defaultModel: configuredModel || models[0]?.id || '',
      baseUrl,
      isCustom: true,
    }
  }

  const nonPicker = mergeUnique([
    configuredModel ? [{ id: configuredModel, name: configuredModel }] : [],
    availableModels,
    envModels,
  ])
  const hasNonOfficial = nonPicker.some((m) => !isOfficialAnthropicModelId(m.id))

  if (customGateway || hasNonOfficial) {
    const models = nonPicker.length > 0
      ? nonPicker
      : [{ id: 'default', name: 'Claude 默认模型 (自定义网关)' }]
    return {
      models,
      defaultModel: configuredModel || models[0]?.id || '',
      baseUrl,
      isCustom: true,
    }
  }

  return { models: [], defaultModel: configuredModel, baseUrl, isCustom: false }
}
