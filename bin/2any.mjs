#!/usr/bin/env node
/**
 * 2any — AI-friendly CLI for 2AnyCode (dsh-2anycode).
 *
 * Five clean subcommands (all support `--json` for autonomous AI setup & PRs):
 *   2any doctor [--json]                  Check local CLIs, DSH profile, and configured accounts
 *   2any scan [--json]                    Read-only scan of T3 Code / Orca / local CLIs
 *   2any setup [--all | --ids a,b | --add ...] [--json]
 *                                         Idempotently import or add/update subscription accounts
 *   2any test [--account id] [--json]     Probe connectivity + model discovery on accounts
 *   2any pr --title "..." [--body "..."] [--draft] [--dry-run] [--json]
 *                                         Verify `npm test`, create branch if needed, and open GitHub PR
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AccountStore,
  AcpPool,
  DRIVERS,
  checkAccountStatus,
  importCandidates,
  isCommandAvailable,
  scanAllImportSources,
  probeVision,
  streamCliTurn,
} from '../core/index.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

function parseArgs(argv) {
  const pos = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1)
      } else {
        const key = tok.slice(2)
        const next = argv[i + 1]
        if (next && !next.startsWith('--')) {
          flags[key] = next
          i += 1
        } else {
          flags[key] = true
        }
      }
    } else {
      pos.push(tok)
    }
  }
  return { cmd: pos[0] || 'help', rest: pos.slice(1), flags }
}

function output(data, asJson, humanFn) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n')
  } else {
    humanFn(data)
  }
}

async function cmdDoctor(flags) {
  const store = new AccountStore(flags['data-dir'])
  const drivers = Object.values(DRIVERS).map((d) => ({
    id: d.id,
    label: d.label,
    tier: d.tier,
    available: isCommandAvailable(d.id),
    supportsImages: d.supportsImages,
  }))
  const accounts = store.list()
  const statuses = []
  for (const a of accounts) {
    statuses.push(await checkAccountStatus(a))
  }
  const payload = { ok: true, dataDir: store.dataDir, drivers, accounts: accounts.length, statuses }
  output(payload, Boolean(flags.json), (d) => {
    console.log(`2AnyCode Doctor (${d.dataDir})`)
    console.log('已安装 CLI：', d.drivers.filter((x) => x.available).map((x) => `${x.id}${x.supportsImages ? '(图+文)' : ''}`).join(', ') || '无')
    console.log(`已配置账号 (${d.accounts})：`)
    for (const s of d.statuses) {
      const q = s.quota?.length ? ' | ' + s.quota.map((r) => `${r.group}:${r.remaining}`).join(', ') : ''
      console.log(`  - ${s.accountId} (${s.driver}) | CLI=${s.available ? 'OK' : '缺'} | 登录态=${s.authDetected ? 'OK' : '未检出'}${q}`)
    }
  })
}

async function cmdScan(flags) {
  const store = new AccountStore(flags['data-dir'])
  const candidates = scanAllImportSources({ existingAccounts: store.list() })
  output({ ok: true, candidates }, Boolean(flags.json), ({ candidates: list }) => {
    if (list.length === 0) {
      console.log('未扫描到可导入账号。')
      return
    }
    console.log(`扫描到 ${list.length} 个本机账号候选：`)
    for (const c of list) {
      console.log(`  - [${c.sourceLabel}] ${c.id} (${c.driver}) "${c.displayName}" | 就绪=${c.authReady} | 已导入=${c.alreadyImported}`)
    }
  })
}

async function cmdSetup(flags) {
  const store = new AccountStore(flags['data-dir'])

  if (flags.add || flags.driver) {
    const saved = store.upsert({
      id: flags.id || flags.name,
      driver: flags.driver || 'agy',
      displayName: flags.name || flags.id || 'New Account',
      profileDir: flags.profile || flags['profile-dir'] || '',
      command: flags.command || '',
      permissionMode: flags.mode || 'workspace',
      reverseMcp: Boolean(flags['reverse-mcp']),
      registerSubagent: Boolean(flags.subagent),
      enabled: flags.disabled ? false : true,
    })
    output({ ok: true, action: 'upsert', account: saved }, Boolean(flags.json), (d) => {
      console.log(`✅ 已保存账号：${d.account.displayName} (${d.account.routeId})`)
    })
    return
  }

  const ids = typeof flags.ids === 'string' ? flags.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined
  // `--all` = battle-tested Tier-1 only (agy / codex / claude), which are ready right after import.
  // `--tier2` additionally imports Kimi / Cursor / Gemini / Pi / OpenCode / OMP (needs an official login first).
  const tier = flags.tier2 || flags['tier-2'] ? 2 : 1
  const imported = importCandidates(store, ids, { tier })
  output({ ok: true, action: 'import', tier, imported, totalAccounts: store.list().length }, Boolean(flags.json), (d) => {
    console.log(`✅ 已导入 ${d.imported.length} 个账号，当前共 ${d.totalAccounts} 个账号。`)
    for (const a of d.imported) console.log(`  + ${a.displayName} (${a.routeId})`)
    if (d.tier === 1) console.log('提示：Kimi / Cursor / Gemini / Pi 等 Tier-2 CLI 需要先官方登录，加 --tier2 才会导入。')
  })
}

function loginCommandFor(acct) {
  const driver = DRIVERS[acct.driver]
  const hint = driver?.loginHint
  if (!hint) return undefined
  return hint.replaceAll('<profileDir>', acct.profileDir || '~/.dsh/2anycode/profiles/' + acct.driver + '/' + acct.id)
}

async function cmdAccount(flags) {
  const store = new AccountStore(flags['data-dir'])
  if (flags.use) {
    const acct = store.setActive(flags.use)
    if (!acct) {
      output({ ok: false, error: `找不到账号 ${flags.use}` }, Boolean(flags.json), (d) => console.log(`❌ ${d.error}`))
      process.exitCode = 1
      return
    }
    output(
      { ok: true, account: { id: acct.id, displayName: acct.displayName, driver: acct.driver }, active: store.activeMap() },
      Boolean(flags.json),
      (d) => console.log(`✅ 已把 ${d.account.displayName} 设为 ${d.account.driver} 的当前账号（模型菜单立即生效）`),
    )
    return
  }
  const target = flags.disable || flags.enable || flags.id
  if (!target) {
    output({ ok: false, error: '用法：2any account --use <id> | --enable <id> | --disable <id> [--json]' }, Boolean(flags.json), (d) => console.log(d.error))
    process.exitCode = 1
    return
  }
  const acct = store.getById(target) || store.getByRouteId(target)
  if (!acct) {
    output({ ok: false, error: `找不到账号 ${target}` }, Boolean(flags.json), (d) => console.log(`❌ ${d.error}`))
    process.exitCode = 1
    return
  }
  const enabled = Boolean(flags.enable) && !flags.disable
  const saved = store.upsert({ ...acct, enabled })
  output({ ok: true, account: { id: saved.id, displayName: saved.displayName, enabled: saved.enabled } }, Boolean(flags.json), (d) => {
    console.log(`${d.account.enabled ? '✅ 已启用' : '⏸️ 已停用'} ${d.account.displayName} (${d.account.id})`)
  })
}

async function cmdTest(flags) {
  const store = new AccountStore(flags['data-dir'])
  const pool = new AcpPool()
  try {
    const targets = flags.account
      ? [store.getById(flags.account) || store.getByRouteId(flags.account)].filter(Boolean)
      : store.enabled()
    const wantsVision = Boolean(flags.image || flags.vision)
    const results = []
    for (const acct of targets) {
      const hint = loginCommandFor(acct)
      if (DRIVERS[acct.driver]?.transport === 'acp') {
        try {
          const p = await pool.probeAccount(acct, process.cwd())
          if (p.models.length > 0) store.upsert({ ...acct, models: p.models })
          results.push({ id: acct.id, displayName: acct.displayName, ok: true, models: p.models.length, latencyMs: p.latencyMs })
          if (wantsVision) {
            const v = await probeVision({ account: store.getById(acct.id) || acct, acpPool: pool, streamCliTurn, timeoutMs: Number(flags['vision-timeout']) || 120000 })
            results[results.length - 1].vision = v
            if (!v.ok) results[results.length - 1].ok = false
          }
        } catch (err) {
          results.push({ id: acct.id, displayName: acct.displayName, ok: false, error: err.message, loginCommand: hint })
        }
      } else {
        if (acct.driver === 'claude') store.syncClaudeModels(acct.id)
        const latest = store.getById(acct.id) || acct
        const st = await checkAccountStatus(latest)
        let ok = st.available && st.authDetected
        const row = {
          id: latest.id,
          displayName: latest.displayName,
          ok,
          version: st.version,
          ...(latest.driver === 'claude' ? { models: latest.models.length } : {}),
          ...(ok ? {} : { error: st.error || '登录态缺失', loginCommand: hint }),
        }
        if (ok && wantsVision) {
          const v = await probeVision({ account: latest, acpPool: pool, streamCliTurn, timeoutMs: Number(flags['vision-timeout']) || 180000 })
          row.vision = v
          if (!v.ok) row.ok = false
          ok = row.ok
        }
        results.push(row)
      }
    }
    const allOk = results.length > 0 && results.every((r) => r.ok)
    output({ ok: allOk, results }, Boolean(flags.json), ({ results: list }) => {
      for (const r of list) {
        console.log(`${r.ok ? '✅' : '❌'} ${r.displayName} (${r.id}) ${r.models ? `models=${r.models} (${r.latencyMs}ms)` : (r.version || r.error || '')}`)
        if (r.vision) console.log(`   ↳ 图像自测：${r.vision.ok ? '✅ 模型正确读出颜色' : '❌ 未能读出'} "${r.vision.answer}" (${r.vision.latencyMs}ms)`)
        if (!r.ok && r.loginCommand) console.log(`   ↳ 登录命令：${r.loginCommand}`)
      }
    })
    if (!allOk) process.exitCode = 1
  } finally {
    pool.disposeAll()
  }
}

async function cmdPr(flags) {
  const title = typeof flags.title === 'string' ? flags.title.trim() : ''
  if (!title) {
    const err = { ok: false, error: '缺少 --title，例如：2any pr --title "feat: support xxx" --draft' }
    output(err, Boolean(flags.json), (d) => console.error(d.error))
    process.exitCode = 2
    return
  }
  // `2any pr` needs a source checkout (tests + git). An npm-installed package has neither,
  // so fail with a clear remedy instead of running `npm test` in an empty test dir.
  if (!existsSync(join(REPO_ROOT, 'test')) || !existsSync(join(REPO_ROOT, '.git'))) {
    const err = {
      ok: false,
      error: '2any pr 只在源码 checkout（含 test/ 与 .git）里可用；npm 安装的包请直接到 GitHub 仓库提 PR：https://github.com/dongsheng123132/dsh-2anycode',
    }
    output(err, Boolean(flags.json), (d) => console.error(d.error))
    process.exitCode = 2
    return
  }
  const body = typeof flags.body === 'string' ? flags.body : 'Automated PR verified with `npm test` via `2any pr`.'
  const dryRun = Boolean(flags['dry-run'])

  // 1. Always run npm test gate first
  execFileSync('npm', ['test'], { cwd: REPO_ROOT, stdio: flags.json ? 'pipe' : 'inherit' })

  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO_ROOT }).toString().trim()
  const status = execFileSync('git', ['status', '--short'], { cwd: REPO_ROOT }).toString().trim()
  if (dryRun) {
    output({ ok: true, dryRun: true, branch, dirtyFiles: status ? status.split('\n') : [], title }, Boolean(flags.json), (d) => {
      console.log(`✅ [dry-run] 测试全过；分支=${d.branch}；标题="${d.title}"`)
    })
    return
  }

  if (branch === 'main' || branch === 'master') {
    const err = { ok: false, error: '请先切到一个功能分支（git checkout -b feat/xxx）再提交 PR，不要直接在 main 上提 PR。' }
    output(err, Boolean(flags.json), (d) => console.error(d.error))
    process.exitCode = 2
    return
  }

  execFileSync('git', ['push', '-u', 'origin', branch], { cwd: REPO_ROOT, stdio: flags.json ? 'pipe' : 'inherit' })
  const ghArgs = ['pr', 'create', '--title', title, '--body', body]
  if (flags.draft) ghArgs.push('--draft')
  const url = execFileSync('gh', ghArgs, { cwd: REPO_ROOT }).toString().trim()
  output({ ok: true, branch, url }, Boolean(flags.json), (d) => console.log(`✅ PR 已创建：${d.url}`))
}

function showHelp() {
  console.log(`2AnyCode (2any) CLI — DSH 原生多订阅控制台

用法：
  2any doctor [--json]                             检查本机 CLI、登录态与额度
  2any scan [--json]                               只读扫描 T3 Code / Orca / 本机 CLI
  2any setup [--all | --ids a,b] [--json]          一键导入扫描到的账号
  2any setup --add --driver agy --name "Agy3"      手动添加或修改账号
  2any test [--account id] [--image] [--json]      测通并拉取最新模型列表；--image 额外做真实看图自测
  2any account --disable <id> | --enable <id>       临时停用/启用某个账号（不删除配置）
  2any account --use <id>                           把该账号设为所属 CLI 的当前账号（模型菜单里每组只显示一个账号）
  2any pr --title "..." [--draft] [--dry-run]      跑完单测后一键提交 GitHub PR
`)
}

const { cmd, flags } = parseArgs(process.argv.slice(2))
try {
  if (cmd === 'doctor') await cmdDoctor(flags)
  else if (cmd === 'scan') await cmdScan(flags)
  else if (cmd === 'setup') await cmdSetup(flags)
  else if (cmd === 'test') await cmdTest(flags)
  else if (cmd === 'account') await cmdAccount(flags)
  else if (cmd === 'pr') await cmdPr(flags)
  else showHelp()
} catch (err) {
  output({ ok: false, error: err?.message || String(err) }, Boolean(flags.json), (d) => console.error('❌', d.error))
  process.exitCode = 1
}
