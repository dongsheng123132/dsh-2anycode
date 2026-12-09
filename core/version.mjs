import { readFileSync } from 'node:fs'

/**
 * The package version, read from package.json — the single source of truth.
 * Never hardcode a version anywhere else (ACP clientInfo, MCP serverInfo, API responses).
 */
export const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()
