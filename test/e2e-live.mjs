/**
 * Live end-to-end verification on this machine:
 *   1. Read-only scan & import from T3 Code (2 Antigravity accounts + Codex)
 *   2. Probe both Antigravity accounts via `agy acp --gemini-dir` (verifies 20 models each)
 *   3. Prove Cross-Provider Delta Handoff: agy1 -> agy2 -> back to original agy1 thread!
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostRuntime } from '../adapters/dsh-plugin/host.mjs'

const dir = mkdtempSync(join(tmpdir(), '2any-live-'))
let registeredRoutes = []
const ctx = {
  llm: {
    registerAdapter(routes) {
      registeredRoutes = [...routes]
      const h = () => { registeredRoutes = [] }
      h.replace = (next) => { registeredRoutes = [...next] }
      return h
    },
  },
  logger: {
    info: (m) => console.log('[info]', m),
    warn: (m) => console.log('[warn]', m),
  },
}

const rt = createHostRuntime(ctx, { dataDir: dir, autoSeed: true })

async function runTurn(routeId, model, messages) {
  let text = ''
  let reasoning = ''
  let finish = null
  for await (const chunk of rt.adapter.stream({
    provider: routeId,
    model,
    sessionId: 'live-e2e-session',
    messages,
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'reasoning-delta') reasoning += chunk.text
    if (chunk.type === 'finish') finish = chunk
  }
  return { text: text.trim(), reasoning: reasoning.trim(), finish }
}

try {
  console.log('Auto-seeded routes:', registeredRoutes.join(', '))
  const agys = rt.store.list().filter((a) => a.driver === 'agy')
  if (agys.length < 2) {
    console.error('SKIP (exit 2): only', agys.length, 'agy account(s); this live test needs 2 to prove Delta Handoff.')
    process.exit(2)
  }

  for (const acct of agys.slice(0, 2)) {
    const p = await rt.acpPool.probeAccount(acct, '/tmp')
    console.log(`Probe [${acct.displayName}]: ok=${p.ok}, models=${p.models.length}, latency=${p.latencyMs}ms`)
  }

  const [a1, a2] = agys
  const model = 'gemini-4-neon-low'

  // Turn 1 on Account 1
  const msgs = [{ role: 'user', content: '记住我的暗号数字是 8391。只回复三个字：记好了' }]
  const t1 = await runTurn(a1.routeId, model, msgs)
  console.log(`Turn 1 (${a1.displayName}): "${t1.text}" | mode=${t1.finish?.replayState?.response?.handoffMode} | sid=${t1.finish?.replayState?.response?.sessionId}`)
  msgs.push({ role: 'assistant', content: t1.text, source: { kind: 'model', provider: a1.routeId, model, replayState: t1.finish?.replayState } })

  // Turn 2 switch to Account 2 (Full Handoff)
  msgs.push({ role: 'user', content: '把刚才的暗号数字加 1，只回复最终的四位数字。' })
  const t2 = await runTurn(a2.routeId, model, msgs)
  console.log(`Turn 2 (${a2.displayName}): "${t2.text}" | mode=${t2.finish?.replayState?.response?.handoffMode} | sid=${t2.finish?.replayState?.response?.sessionId}`)
  msgs.push({ role: 'assistant', content: t2.text, source: { kind: 'model', provider: a2.routeId, model, replayState: t2.finish?.replayState } })

  // Turn 3 switch BACK to Account 1 (Delta Handoff!)
  msgs.push({ role: 'user', content: '刚才另一位助手算出的新四位数字是多少？只回复那个四位数字。' })
  const t3 = await runTurn(a1.routeId, model, msgs)
  console.log(`Turn 3 (${a1.displayName} RETURN): "${t3.text}" | mode=${t3.finish?.replayState?.response?.handoffMode} | sid=${t3.finish?.replayState?.response?.sessionId}`)

  const sid1 = t1.finish?.replayState?.response?.sessionId
  const sid3 = t3.finish?.replayState?.response?.sessionId
  if (!sid1 || !sid3) throw new Error(`native session id missing (t1=${sid1}, t3=${sid3}); cannot prove thread resume`)
  if (sid1 === sid3 && t3.text.includes('8392')) {
    console.log('✅ LIVE 3-TURN DELTA HANDOFF PASSED: Account 1 resumed its ORIGINAL thread AND got 8392 from Account 2!')
  } else {
    throw new Error(`Delta handoff assertion failed: t2="${t2.text}" t3="${t3.text}"`)
  }
} finally {
  rt.dispose()
  rmSync(dir, { recursive: true, force: true })
}
