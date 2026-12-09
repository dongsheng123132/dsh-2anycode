/**
 * Lightweight local health & quota checker for 2AnyCode accounts.
 *
 * Strictly local / official-CLI only:
 *   - Checks binary availability & version
 *   - Checks isolated profile directory auth markers
 *   - For `agy`, parses `agy usage` remaining percentages (best-effort, non-blocking)
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expandHome, isCommandAvailable, resolveCommand } from './drivers.mjs'
import { buildCleanEnv } from './cli-runner.mjs'

function execShort(cmd, args, { env, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { env, timeout }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err?.message || '' })
      })
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: '', error: err?.message || String(err) })
    }
  })
}

export function parseAgyUsageText(text) {
  const rows = []
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t').map((s) => s.trim()).filter(Boolean)
    if (parts.length >= 3 && /%$/.test(parts[2])) {
      rows.push({
        group: parts[0],
        window: parts[1],
        remaining: parts[2],
        resetAt: parts[3] || '',
      })
    }
  }
  return rows
}

export async function checkAccountStatus(account) {
  const cmd = resolveCommand(account.driver, account.command)
  const available = isCommandAvailable(account.driver, account.command)
  const profileDir = account.profileDir ? expandHome(account.profileDir) : ''

  let authDetected = false
  if (account.driver === 'agy') {
    authDetected = profileDir
      ? existsSync(join(profileDir, 'antigravity-acp')) || existsSync(join(profileDir, 'antigravity-cli'))
      : existsSync(expandHome('~/.gemini/antigravity-cli'))
  } else if (account.driver === 'codex') {
    authDetected = existsSync(join(profileDir || expandHome('~/.codex'), 'auth.json'))
  } else if (account.driver === 'claude') {
    const d = profileDir || expandHome('~/.claude')
    authDetected = existsSync(join(d, '.credentials.json')) || existsSync(join(d, 'settings.json'))
  } else {
    authDetected = available
  }

  let version = ''
  let quota = []
  if (available && cmd) {
    const env = { ...buildCleanEnv(account.scrubEnv), ...(account.env || {}) }
    const vRes = await execShort(cmd, ['--version'], { env, timeout: 4000 })
    if (vRes.ok) version = vRes.stdout.trim().split('\n')[0].slice(0, 80)

    if (account.driver === 'agy') {
      const uRes = await execShort(cmd, ['usage'], { env, timeout: 8000 })
      if (uRes.ok) quota = parseAgyUsageText(uRes.stdout)
    }
  }

  return {
    accountId: account.id,
    driver: account.driver,
    available,
    authDetected,
    version,
    quota,
    circuitBreaker: account.circuitBreaker || { state: 'closed' },
    checkedAt: Date.now(),
  }
}
