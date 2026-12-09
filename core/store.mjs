/**
 * Persistent multi-account store + circuit-breaker state for 2AnyCode.
 *
 * Stored in ~/.dsh/2anycode/accounts.json with atomic rename writes so a crash
 * never corrupts user configuration. Zero secrets are stored here — only
 * profile directory paths and display metadata.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { DRIVERS, discoverClaudeModels, expandHome, resolveCommand } from './drivers.mjs'

export const DEFAULT_DATA_DIR = join(homedir(), '.dsh', '2anycode')

/** Placeholder returned to the settings UI in place of stored env values. */
export const SECRET_MASK = '••••••'

export function sanitizeAccountId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || `acct-${Date.now().toString(36)}`
}

export function providerRouteId(accountId) {
  const id = sanitizeAccountId(accountId)
  return id.startsWith('2any-') ? id : `2any-${id}`
}

/**
 * One DSH provider route per *driver* (agy / codex / claude …), not per account.
 * The picker would otherwise repeat an identical 20-row model list for every account of
 * the same CLI; the active account for each driver is chosen in the settings page and
 * can be hot-swapped without DSH ever seeing a new route id.
 */
export function driverRouteId(driver) {
  return `2any-${sanitizeAccountId(driver)}`
}

export function normalizeAccount(input) {
  const driverId = DRIVERS[input?.driver] ? input.driver : 'agy'
  const driver = DRIVERS[driverId]
  const id = sanitizeAccountId(input?.id || input?.name || driverId)
  const routeId = providerRouteId(id)
  const models = Array.isArray(input?.models) && input.models.length > 0
    ? input.models.map((m) => (typeof m === 'string' ? { id: m, name: m } : { id: String(m.id), name: String(m.name || m.id) }))
    : driver.defaultModels.map((m) => ({ ...m }))

  return {
    id,
    routeId,
    driver: driverId,
    displayName: String(input?.displayName || input?.name || `${driver.shortLabel} · ${id}`),
    shortName: typeof input?.shortName === 'string' ? input.shortName.trim() : '',
    badge: typeof input?.badge === 'string' ? input.badge : '',
    modelPreset: input?.modelPreset === 'all' ? 'all' : 'concise',
    accentColor: typeof input?.accentColor === 'string' ? input.accentColor : '',
    enabled: input?.enabled !== false,
    registerSubagent: input?.registerSubagent === true,
    command: typeof input?.command === 'string' && input.command.trim() ? input.command.trim() : resolveCommand(driverId),
    args: Array.isArray(input?.args) ? input.args.map(String) : [],
    profileDir: typeof input?.profileDir === 'string' ? input.profileDir.trim() : '',
    permissionMode: ['workspace', 'yolo', 'plan'].includes(input?.permissionMode) ? input.permissionMode : 'workspace',
    reverseMcp: input?.reverseMcp === true && driver.supportsReverseMcp,
    scrubEnv: input?.scrubEnv !== false,
    env: input?.env && typeof input.env === 'object' && !Array.isArray(input.env) ? { ...input.env } : {},
    models,
    // 'settings' = follow what the CLI profile reports (Claude gateways are re-discovered from
    // settings.json); 'user' = the model list was typed in the settings page and auto-sync
    // must leave it alone, otherwise a save would silently revert on the next /state fetch.
    modelsSource: input?.modelsSource === 'user' ? 'user' : 'settings',
    contextWindow: Number(input?.contextWindow) > 0 ? Number(input.contextWindow) : 200_000,
    timeoutMs: Number(input?.timeoutMs) > 0 ? Number(input.timeoutMs) : 20 * 60 * 1000,
    importedFrom: typeof input?.importedFrom === 'string' ? input.importedFrom : '',
    circuitBreaker: normalizeCircuit(input?.circuitBreaker),
  }
}

function normalizeCircuit(cb) {
  if (!cb || typeof cb !== 'object') return { state: 'closed', reason: '', cooldownUntil: 0, trippedAt: 0 }
  return {
    state: ['closed', 'cooldown', 'disabled'].includes(cb.state) ? cb.state : 'closed',
    reason: typeof cb.reason === 'string' ? cb.reason : '',
    cooldownUntil: Number(cb.cooldownUntil) || 0,
    trippedAt: Number(cb.trippedAt) || 0,
  }
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(tmp, filePath)
}

function normalizeActive(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [driver, id] of Object.entries(input)) {
    if (typeof id === 'string' && id) out[sanitizeAccountId(driver)] = id
  }
  return out
}

/**
 * True when two model lists describe the same ids in the same order (names may be re-derived).
 */
function sameModelList(a, b) {
  const left = Array.isArray(a) ? a : []
  const right = Array.isArray(b) ? b : []
  return left.length === right.length && left.every((m, i) => m.id === right[i]?.id)
}

/** driver -> ordered model ids the user starred in the settings page. */
function normalizeFavorites(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [driver, ids] of Object.entries(input)) {
    if (!Array.isArray(ids)) continue
    const clean = ids.map((id) => String(id || '').trim()).filter(Boolean)
    if (clean.length > 0) out[sanitizeAccountId(driver)] = [...new Set(clean)]
  }
  return out
}

export class AccountStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = expandHome(dataDir)
    this.filePath = join(this.dataDir, 'accounts.json')
    this.profilesDir = join(this.dataDir, 'profiles')
    this.listeners = new Set()
    this.state = { version: 1, accounts: [], active: {}, favorites: {} }
    this.load()
  }

  /**
   * Browser-safe view: same accounts, but every `env` value is masked. The settings UI never
   * renders env values, so it must not receive secrets a user may have put there (API keys,
   * base URLs). `upsert` restores masked values from the stored account before saving.
   */
  publicList() {
    return this.list().map((a) => ({
      ...a,
      env: Object.fromEntries(Object.keys(a.env || {}).map((k) => [k, SECRET_MASK])),
    }))
  }

  static publicAccount(account) {
    if (!account) return account
    return {
      ...account,
      env: Object.fromEntries(Object.keys(account.env || {}).map((k) => [k, SECRET_MASK])),
    }
  }

  load() {
    if (!existsSync(this.filePath)) {
      this.state = { version: 1, accounts: [], active: {}, favorites: {} }
      return this.state
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      const list = Array.isArray(parsed?.accounts) ? parsed.accounts : []
      this.state = {
        version: 1,
        accounts: list.map(normalizeAccount),
        active: normalizeActive(parsed?.active),
        favorites: normalizeFavorites(parsed?.favorites),
      }
    } catch {
      this.state = { version: 1, accounts: [], active: {}, favorites: {} }
    }
    return this.state
  }

  save() {
    atomicWriteJson(this.filePath, this.state)
    for (const fn of this.listeners) {
      try { fn(this.list()) } catch {}
    }
  }

  onChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  list() {
    return this.state.accounts.map((a) => ({ ...a, circuitBreaker: { ...a.circuitBreaker }, models: a.models.map((m) => ({ ...m })) }))
  }

  enabled() {
    return this.list().filter((a) => a.enabled !== false)
  }

  getById(id) {
    const clean = sanitizeAccountId(id)
    return this.state.accounts.find((a) => a.id === clean) ?? null
  }

  getByRouteId(routeId) {
    return this.state.accounts.find((a) => a.routeId === routeId) ?? null
  }

  /** The account a driver's single DSH route currently points at (first enabled as fallback). */
  activeIdFor(driver) {
    const list = this.state.accounts.filter((a) => a.driver === driver && a.enabled !== false)
    if (list.length === 0) return null
    const wanted = this.state.active?.[driver]
    return (list.find((a) => a.id === wanted) || list[0]).id
  }

  activeAccountFor(driver) {
    const id = this.activeIdFor(driver)
    return id ? this.getById(id) : null
  }

  /** driver -> active account id, for the settings UI. */
  activeMap() {
    const out = {}
    for (const a of this.state.accounts) {
      if (a.enabled === false || out[a.driver]) continue
      out[a.driver] = this.activeIdFor(a.driver)
    }
    return out
  }

  setActive(idOrRoute) {
    const acct = this.getById(idOrRoute) || this.getByRouteId(idOrRoute)
    if (!acct) return null
    this.state.active = { ...(this.state.active || {}), [acct.driver]: acct.id }
    this.save()
    return acct
  }

  /** Ordered unique models across enabled accounts of a driver, active account first. */
  driverCatalog(driver) {
    const activeId = this.activeIdFor(driver)
    const list = this.state.accounts
      .filter((a) => a.driver === driver && a.enabled !== false)
      .sort((a, b) => (a.id === activeId ? 0 : 1) - (b.id === activeId ? 0 : 1))
    const seen = new Set()
    const out = []
    for (const a of list) {
      for (const m of a.models || []) {
        if (!m?.id || seen.has(m.id)) continue
        seen.add(m.id)
        out.push({ id: m.id, name: m.name || m.id })
      }
    }
    return out
  }

  /** Ordered unique model ids across enabled accounts of a driver, active account first. */
  driverCatalogIds(driver) {
    return this.driverCatalog(driver).map((m) => m.id)
  }

  /**
   * Starred model ids for a driver; falls back to the driver's curated default (2-3 ids),
   * or the first 3 discovered models when a custom gateway/router (e.g. Claude via magpie)
   * replaces the built-in official model IDs entirely.
   */
  favoritesFor(driver) {
    const catalogIds = this.driverCatalogIds(driver)
    const catalogSet = new Set(catalogIds)
    const stored = this.state.favorites?.[driver]
    if (Array.isArray(stored) && stored.length > 0) {
      if (catalogIds.length === 0) return [...stored]
      const valid = stored.filter((id) => catalogSet.has(id))
      if (valid.length > 0) return valid
    }
    const defaults = DRIVERS[driver]?.defaultFavorites || []
    if (catalogIds.length === 0) return [...defaults]
    if (defaults.some((id) => catalogSet.has(id))) return [...defaults]
    return catalogIds.slice(0, 3)
  }

  /**
   * Sync Claude accounts whose profileDir configures custom/gateway models in settings.json
   * (such as magpie modelPicker.options or ANTHROPIC_BASE_URL). Drops stale stored favorites
   * when none of them exist in the newly discovered catalog.
   */
  syncClaudeModels(targetId = null, { force = false } = {}) {
    const cleanTarget = targetId ? sanitizeAccountId(targetId) : null
    let changed = false
    for (const acct of this.state.accounts) {
      if (acct.driver !== 'claude' || !acct.profileDir) continue
      if (cleanTarget && acct.id !== cleanTarget && acct.routeId !== targetId) continue
      if (acct.modelsSource === 'user' && !force) continue
      const discovered = discoverClaudeModels(acct.profileDir)
      if (!discovered.isCustom || discovered.models.length === 0) continue
      const same =
        Array.isArray(acct.models) &&
        acct.models.length === discovered.models.length &&
        acct.models.every((m, i) => m.id === discovered.models[i].id && m.name === discovered.models[i].name)
      if (!same) {
        acct.models = discovered.models.map((m) => ({ ...m }))
        changed = true
      }
      const storedFavs = this.state.favorites?.claude
      if (Array.isArray(storedFavs) && storedFavs.length > 0) {
        const validIds = new Set(discovered.models.map((m) => m.id))
        if (!storedFavs.some((id) => validIds.has(id))) {
          delete this.state.favorites.claude
          changed = true
        }
      }
    }
    if (changed) this.save()
    return changed
  }

  /** driver -> favorites, for the settings UI. */
  favoritesMap() {
    const out = {}
    for (const a of this.state.accounts) {
      if (a.enabled === false || out[a.driver]) continue
      out[a.driver] = this.favoritesFor(a.driver)
    }
    return out
  }

  /**
   * Replace a driver's favorites. An empty list means "show everything" — the model menu must
   * never end up with an empty group the user cannot escape from.
   */
  setFavorites(driver, ids) {
    const clean = (Array.isArray(ids) ? ids : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
    const next = { ...(this.state.favorites || {}) }
    if (clean.length === 0) delete next[driver]
    else next[driver] = [...new Set(clean)]
    this.state.favorites = next
    this.save()
    return this.favoritesFor(driver)
  }

  /** One route per driver that has at least one enabled account. */
  driverRoutes() {
    const seen = new Set()
    const routes = []
    for (const a of this.state.accounts) {
      if (a.enabled === false || seen.has(a.driver)) continue
      seen.add(a.driver)
      const account = this.activeAccountFor(a.driver)
      if (account) routes.push({ routeId: driverRouteId(a.driver), driver: a.driver, account })
    }
    return routes
  }

  /**
   * routeId -> live account. `accountId` is the internal escape hatch used by subagent tools
   * that must target one specific account even when it is not the driver's active one.
   */
  resolveRoute(routeId, accountId) {
    if (accountId) {
      const exact = this.getById(accountId)
      if (exact) return exact
    }
    const merged = this.driverRoutes().find((r) => r.routeId === routeId)
    if (merged) return merged.account
    return this.getByRouteId(routeId)
  }

  /**
   * Models this account exposes to DSH: only the driver's starred favorites by default.
   * Discovery can return 20 effort variants per account, which floods the picker; the user
   * edits favorites in the settings page, and `modelPreset: 'all'` bypasses them entirely.
   * Favorites resolve against the driver's union catalog as fallback, so starring a model
   * discovered on another account of the same CLI (e.g. agy) still takes effect immediately.
   */
  effectiveModels(account) {
    if (!account) return []
    const all = Array.isArray(account.models) ? account.models : []
    if (account.modelPreset === 'all') return all
    const favorites = this.favoritesFor(account.driver)
    if (favorites.length === 0) return all
    const byId = new Map(all.map((m) => [m.id, m]))
    for (const m of this.driverCatalog(account.driver)) {
      if (!byId.has(m.id)) byId.set(m.id, m)
    }
    const picked = favorites.map((id) => byId.get(id)).filter(Boolean)
    return picked.length > 0 ? picked : all
  }

  defaultProfileDir(driver, id) {
    const dir = join(this.profilesDir, driver, sanitizeAccountId(id))
    mkdirSync(dir, { recursive: true })
    return dir
  }

  upsert(input) {
    const existing = this.state.accounts.find((a) => a.id === input?.id || a.routeId === input?.routeId)
    const explicitModels = Array.isArray(input?.models) && input.models.length > 0
    const normalized = normalizeAccount(
      existing && input && typeof input.env === 'object' && input.env !== null
        ? {
            ...input,
            // A masked value means "keep what is stored"; never persist the mask itself.
            env: Object.fromEntries(
              Object.entries(input.env).map(([k, v]) => [k, v === SECRET_MASK ? existing.env?.[k] ?? '' : v]),
            ),
          }
        : input,
    )
    if (!explicitModels && existing) {
      // No list in the payload means "unchanged", not "reset to the driver defaults".
      normalized.models = existing.models.map((m) => ({ ...m }))
      normalized.modelsSource = existing.modelsSource === 'user' ? 'user' : 'settings'
    } else if (explicitModels) {
      // 'settings' = the list is not the user's own: it either matches what the CLI profile
      // reports (import / discovery output), is unchanged from what was stored, or is just the
      // driver defaults that an older build left behind. Anything else is a deliberate edit and
      // auto-sync must leave it alone — otherwise a save silently reverts on the next /state.
      const discovered = normalized.driver === 'claude' && normalized.profileDir
        ? discoverClaudeModels(normalized.profileDir)
        : null
      const followsProfile =
        sameModelList(normalized.models, DRIVERS[normalized.driver]?.defaultModels) ||
        Boolean(discovered?.isCustom) && sameModelList(normalized.models, discovered.models) ||
        Boolean(existing) && existing.modelsSource !== 'user' && sameModelList(normalized.models, existing.models)
      normalized.modelsSource = followsProfile ? 'settings' : 'user'
    } else {
      normalized.modelsSource = 'settings'
    }
    const idx = this.state.accounts.findIndex((a) => a.id === normalized.id || a.routeId === normalized.routeId)
    if (idx >= 0) {
      this.state.accounts[idx] = { ...this.state.accounts[idx], ...normalized }
    } else {
      this.state.accounts.push(normalized)
    }
    this.save()
    return normalized
  }

  remove(id) {
    const clean = sanitizeAccountId(id)
    const before = this.state.accounts.length
    this.state.accounts = this.state.accounts.filter((a) => a.id !== clean && a.routeId !== id)
    if (this.state.accounts.length !== before) {
      // Drop active pointers that now reference a removed account; activeIdFor falls back anyway.
      for (const [driver, activeId] of Object.entries(this.state.active || {})) {
        if (!this.state.accounts.some((a) => a.driver === driver && a.id === activeId)) delete this.state.active[driver]
      }
      this.save()
      return true
    }
    return false
  }

  /**
   * First-strike circuit breaker (per agy/codex TOS protection rules):
   *  - 429 => cooldown (default 10 min); never auto-rotates to another account.
   *  - 403 => disabled pending user diagnosis.
   */
  tripCircuit(routeOrId, { kind, reason, cooldownMs = 10 * 60 * 1000 }) {
    const acct = this.state.accounts.find((a) => a.routeId === routeOrId || a.id === routeOrId)
    if (!acct) return null
    const now = Date.now()
    acct.circuitBreaker = {
      state: kind === '403' ? 'disabled' : 'cooldown',
      reason: String(reason || kind),
      trippedAt: now,
      cooldownUntil: kind === '403' ? 0 : now + cooldownMs,
    }
    this.save()
    return { ...acct.circuitBreaker }
  }

  resetCircuit(routeOrId) {
    const acct = this.state.accounts.find((a) => a.routeId === routeOrId || a.id === routeOrId)
    if (!acct) return false
    acct.circuitBreaker = { state: 'closed', reason: '', cooldownUntil: 0, trippedAt: 0 }
    this.save()
    return true
  }

  checkCircuit(account) {
    const cb = account?.circuitBreaker
    if (!cb || cb.state === 'closed') return { allowed: true }
    if (cb.state === 'disabled') {
      return {
        allowed: false,
        code: 'circuit-disabled',
        message: `账号 "${account.displayName}" 已触发 403 保护熔断（${cb.reason}）。为防止封号，已禁止自动重试或轮号；请在 2AnyCode 设置页确认账号状态后手动解除。`,
      }
    }
    if (cb.state === 'cooldown' && cb.cooldownUntil > Date.now()) {
      const mins = Math.max(1, Math.ceil((cb.cooldownUntil - Date.now()) / 60_000))
      return {
        allowed: false,
        code: 'circuit-cooldown',
        message: `账号 "${account.displayName}" 处于 429 冷却期（约剩 ${mins} 分钟，原因：${cb.reason}）。请等待冷却结束、手动换号，或在 2AnyCode 设置页解除熔断。`,
      }
    }
    // Cooldown expired — auto-close.
    this.resetCircuit(account.id)
    return { allowed: true }
  }
}
