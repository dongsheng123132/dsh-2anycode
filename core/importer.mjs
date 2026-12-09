/**
 * Read-only scanner & one-click importer for 2AnyCode.
 *
 * Discovers existing native CLI accounts from:
 *   1. T3 Code (~/.t3/userdata/settings.json + ~/.t3/userdata/providers/antigravity/<sha256>)
 *   2. Orca (~/.orca + ~/Library/Application Support/Orca)
 *   3. Local installed CLIs (~/.codex, ~/.claude, ~/.gemini, ~/.kimi, ~/.cursor, ~/.pi, ~/.config/opencode)
 *
 * Strictly read-only on source files; never extracts or copies OAuth secrets.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DRIVERS, discoverClaudeModels, isCommandAvailable, resolveCommand } from './drivers.mjs'
import { sanitizeAccountId } from './store.mjs'

function sha256(str) {
  return createHash('sha256').update(str).digest('hex')
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function t3DriverTo2Any(driver) {
  if (driver === 'antigravity') return 'agy'
  if (driver === 'codex') return 'codex'
  if (driver === 'claudeAgent' || driver === 'claude') return 'claude'
  if (driver === 'pi') return 'pi'
  if (driver === 'opencode') return 'opencode'
  return null
}

export function scanT3Code(home = homedir()) {
  const base = join(home, '.t3', 'userdata')
  const settingsPath = join(base, 'settings.json')
  const settings = readJsonSafe(settingsPath)
  if (!settings || typeof settings !== 'object') return []

  const instances = settings.providerInstances
  if (!instances || typeof instances !== 'object') return []

  const favorites = Array.isArray(settings.favorites) ? settings.favorites : []
  const candidates = []

  for (const [instanceKey, spec] of Object.entries(instances)) {
    if (!spec || typeof spec !== 'object') continue
    if (spec.enabled === false) continue
    const driver = t3DriverTo2Any(spec.driver)
    if (!driver) continue

    let profileDir = ''
    let authReady = false
    if (driver === 'agy') {
      const hashed = join(base, 'providers', 'antigravity', sha256(instanceKey))
      if (existsSync(hashed)) {
        profileDir = hashed
        authReady = existsSync(join(hashed, 'antigravity-acp'))
      }
    } else if (driver === 'codex') {
      // T3 shares default ~/.codex unless custom codexHome is set
      const codexDir = typeof spec.codexHome === 'string' && spec.codexHome ? spec.codexHome : join(home, '.codex')
      if (existsSync(codexDir)) {
        profileDir = codexDir
        authReady = existsSync(join(codexDir, 'auth.json'))
      }
    } else if (driver === 'claude') {
      const claudeDir = join(home, '.claude')
      if (existsSync(claudeDir)) {
        profileDir = claudeDir
        authReady = existsSync(join(claudeDir, '.credentials.json')) || existsSync(join(claudeDir, 'settings.json'))
      }
    }

    const favModels = favorites
      .filter((f) => f?.provider === instanceKey && typeof f?.model === 'string')
      .map((f) => f.model)

    const id = sanitizeAccountId(
      driver === 'agy'
        ? instanceKey.replace(/^antigravity/, 'agy')
        : instanceKey,
    )
    const displayName = String(spec.displayName || `${DRIVERS[driver].shortLabel} · ${instanceKey}`)

    candidates.push({
      source: 't3code',
      sourceLabel: 'T3 Code',
      id,
      driver,
      displayName,
      accentColor: typeof spec.accentColor === 'string' ? spec.accentColor : '',
      profileDir,
      authReady,
      cliAvailable: isCommandAvailable(driver),
      favoriteModels: favModels,
      importedFrom: `t3code:${instanceKey}`,
    })
  }
  return candidates
}

export function scanOrca(home = homedir()) {
  const dirs = [
    join(home, 'Library', 'Application Support', 'orca'),
    join(home, 'Library', 'Application Support', 'Orca'),
    join(home, '.orca'),
  ]
  const found = []
  const seen = new Set()

  const addUnique = (item) => {
    const k = `${item.driver}:${item.profileDir || item.id}`
    if (seen.has(k)) return
    seen.add(k)
    found.push(item)
  }

  for (const dir of dirs) {
    if (!existsSync(dir)) continue

    // Real Orca macOS layout: codex-runtime-home & codex-pane-accounts.json
    const codexRuntimeHome = join(dir, 'codex-runtime-home')
    if (existsSync(codexRuntimeHome) && existsSync(join(codexRuntimeHome, 'auth.json'))) {
      addUnique({
        source: 'orca',
        sourceLabel: 'Orca',
        id: 'orca-codex',
        driver: 'codex',
        displayName: 'Codex (Orca)',
        accentColor: '',
        profileDir: codexRuntimeHome,
        authReady: true,
        cliAvailable: isCommandAvailable('codex'),
        favoriteModels: [],
        importedFrom: 'orca:codex-runtime-home',
      })
    }

    const paneAccounts = readJsonSafe(join(dir, 'codex-pane-accounts.json'))
    if (paneAccounts?.panes && typeof paneAccounts.panes === 'object') {
      for (const [paneKey, spec] of Object.entries(paneAccounts.panes)) {
        const homeDir = typeof spec?.codexHome === 'string' ? spec.codexHome : typeof spec?.homeDir === 'string' ? spec.homeDir : ''
        if (!homeDir || !existsSync(homeDir)) continue
        const label = String(spec?.label || spec?.name || paneKey)
        addUnique({
          source: 'orca',
          sourceLabel: 'Orca',
          id: sanitizeAccountId(`orca-codex-${label}`),
          driver: 'codex',
          displayName: `${label} (Orca)`,
          accentColor: '',
          profileDir: homeDir,
          authReady: existsSync(join(homeDir, 'auth.json')),
          cliAvailable: isCommandAvailable('codex'),
          favoriteModels: [],
          importedFrom: `orca:pane:${paneKey}`,
        })
      }
    }

    // Generic Orca JSON settings/accounts fallback
    for (const file of ['settings.json', 'accounts.json', 'providers.json']) {
      const data = readJsonSafe(join(dir, file))
      if (!data) continue
      const accounts = Array.isArray(data.accounts)
        ? data.accounts
        : Array.isArray(data.providers)
          ? data.providers
          : []
      for (const item of accounts) {
        const rawDriver = String(item?.provider || item?.driver || item?.type || '').toLowerCase()
        const driver = rawDriver.includes('codex')
          ? 'codex'
          : rawDriver.includes('claude')
            ? 'claude'
            : rawDriver.includes('antigravity') || rawDriver.includes('agy')
              ? 'agy'
              : null
        if (!driver) continue
        const name = String(item?.label || item?.name || item?.id || `${driver}-orca`)
        const pdir = typeof item?.homeDir === 'string' ? item.homeDir : typeof item?.configDir === 'string' ? item.configDir : ''
        addUnique({
          source: 'orca',
          sourceLabel: 'Orca',
          id: sanitizeAccountId(`orca-${name}`),
          driver,
          displayName: `${name} (Orca)`,
          accentColor: '',
          profileDir: pdir,
          authReady: Boolean(pdir && existsSync(pdir)),
          cliAvailable: isCommandAvailable(driver),
          favoriteModels: [],
          importedFrom: `orca:${name}`,
        })
      }
    }
  }
  return found
}

export function scanLocalClis(home = homedir()) {
  const probes = [
    { driver: 'agy', id: 'agy-local', displayName: 'Antigravity · 本机默认', dir: join(home, '.gemini'), marker: 'antigravity-cli' },
    { driver: 'codex', id: 'codex-local', displayName: 'Codex · 本机默认', dir: join(home, '.codex'), marker: 'auth.json' },
    { driver: 'claude', id: 'claude-local', displayName: 'Claude Code · 本机默认', dir: join(home, '.claude'), markers: ['.credentials.json', 'settings.json'] },
    { driver: 'kimi', id: 'kimi-local', displayName: 'Kimi CLI · 本机默认', dir: join(home, '.kimi'), marker: '' },
    { driver: 'cursor', id: 'cursor-local', displayName: 'Cursor CLI · 本机默认', dir: join(home, '.cursor'), marker: '' },
    { driver: 'pi', id: 'pi-local', displayName: 'Pi CLI · 本机默认', dir: join(home, '.pi'), marker: '' },
    { driver: 'opencode', id: 'opencode-local', displayName: 'OpenCode · 本机默认', dir: join(home, '.config', 'opencode'), marker: '' },
  ]
  const results = []
  for (const p of probes) {
    const cliAvailable = isCommandAvailable(p.driver)
    const dirExists = existsSync(p.dir)
    if (!cliAvailable && !dirExists) continue
    const markers = Array.isArray(p.markers) ? p.markers : p.marker ? [p.marker] : []
    const authReady = dirExists && (markers.length > 0 ? markers.some((m) => existsSync(join(p.dir, m))) : safeHasFiles(p.dir))
    results.push({
      source: 'local',
      sourceLabel: '本机 CLI',
      id: p.id,
      driver: p.driver,
      displayName: p.displayName,
      accentColor: '',
      profileDir: dirExists ? p.dir : '',
      authReady,
      cliAvailable,
      favoriteModels: [],
      importedFrom: `local:${p.driver}`,
    })
  }
  return results
}

function safeHasFiles(dir) {
  try {
    return readdirSync(dir).length > 0
  } catch {
    return false
  }
}

export function scanAllImportSources({ home = homedir(), existingAccounts = [] } = {}) {
  const existingKeys = new Set()
  const existingDirs = new Set()
  for (const acct of existingAccounts) {
    existingKeys.add(acct.id)
    if (acct.importedFrom) existingKeys.add(acct.importedFrom)
    if (acct.profileDir) existingDirs.add(`${acct.driver}:${acct.profileDir}`)
  }

  const all = [...scanT3Code(home), ...scanOrca(home), ...scanLocalClis(home)]
  const seenProfile = new Set()
  return all
    .filter((item) => {
      const dedupKey = item.profileDir ? `${item.driver}:${item.profileDir}` : `${item.source}:${item.id}`
      if (seenProfile.has(dedupKey)) return false
      seenProfile.add(dedupKey)
      return true
    })
    .map((item) => ({
      ...item,
      alreadyImported:
        existingKeys.has(item.id) ||
        existingKeys.has(item.importedFrom) ||
        (Boolean(item.profileDir) && existingDirs.has(`${item.driver}:${item.profileDir}`)),
    }))
}

export function importCandidates(store, candidateIds, { home = homedir(), tier = 2 } = {}) {
  const scanned = scanAllImportSources({ home, existingAccounts: store.list() })
  const want = Array.isArray(candidateIds) && candidateIds.length > 0 ? new Set(candidateIds) : null
  const imported = []
  for (const c of scanned) {
    // Default `--all` imports only the battle-tested Tier-1 drivers (agy / codex / claude):
    // Tier-2 CLIs need an extra official login step, so importing them blindly would add
    // dead routes to the model picker. `--tier2` opts in.
    if (!want && (DRIVERS[c.driver]?.tier ?? 9) > tier) continue
    if (want && !want.has(c.id) && !want.has(c.importedFrom)) continue
    if (!want && c.alreadyImported) continue
    const claudeDiscovered = c.driver === 'claude' ? discoverClaudeModels(c.profileDir) : null
    const acct = store.upsert({
      id: c.id,
      driver: c.driver,
      displayName: c.displayName,
      accentColor: c.accentColor,
      command: resolveCommand(c.driver),
      profileDir: c.profileDir,
      permissionMode: 'workspace',
      enabled: true,
      importedFrom: c.importedFrom,
      // Keep driver defaults; agy discovers models via ACP, claude reads settings.json (e.g. magpie).
      models: claudeDiscovered?.isCustom && claudeDiscovered.models.length > 0
        ? claudeDiscovered.models
        : DRIVERS[c.driver]?.defaultModels,
    })
    imported.push(acct)
  }
  return imported
}
