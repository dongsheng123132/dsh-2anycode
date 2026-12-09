import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AccountStore,
  AcpPool,
  DRIVERS,
  HandoffLedger,
  PKG_VERSION,
  ReverseMcpBridge,
  SECRET_MASK,
  buildCleanEnv,
  discoverClaudeModels,
  extractCwdFromMessages,
  importCandidates,
  isSyntheticDshMessage,
  parseAgyUsageText,
  planCliInvocation,
  scanAllImportSources,
  streamCliTurn,
} from '../core/index.mjs'
import { createHostRuntime } from '../adapters/dsh-plugin/host.mjs'

function makeTmpDir(prefix = '2any-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('AccountStore: CRUD, persistence, and 429/403 circuit breaker', () => {
  const dir = makeTmpDir()
  try {
    const store = new AccountStore(dir)
    const a1 = store.upsert({ id: 'agy-1', driver: 'agy', displayName: 'Agy 1号', profileDir: '/tmp/agy1' })
    assert.equal(a1.routeId, '2any-agy-1')
    assert.equal(store.list().length, 1)

    // Reload from disk
    const store2 = new AccountStore(dir)
    assert.equal(store2.getByRouteId('2any-agy-1')?.displayName, 'Agy 1号')

    // 429 cooldown
    store2.tripCircuit('agy-1', { kind: '429', reason: 'RESOURCE_EXHAUSTED', cooldownMs: 60_000 })
    const g1 = store2.checkCircuit(store2.getById('agy-1'))
    assert.equal(g1.allowed, false)
    assert.equal(g1.code, 'circuit-cooldown')

    // 403 disabled
    store2.tripCircuit('agy-1', { kind: '403', reason: 'TOS_VIOLATION' })
    const g2 = store2.checkCircuit(store2.getById('agy-1'))
    assert.equal(g2.allowed, false)
    assert.equal(g2.code, 'circuit-disabled')

    // Manual reset
    store2.resetCircuit('agy-1')
    assert.equal(store2.checkCircuit(store2.getById('agy-1')).allowed, true)
    assert.equal(store2.remove('agy-1'), true)
    assert.equal(store2.list().length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AccountStore: env values are masked for the UI and preserved on masked round-trip', () => {
  const dir = makeTmpDir()
  try {
    const store = new AccountStore(dir)
    store.upsert({
      id: 'codex-env',
      driver: 'codex',
      displayName: 'Codex · env',
      profileDir: '/tmp/codex',
      env: { OPENAI_BASE_URL: 'https://secret.example/v1' },
    })

    const publicView = store.publicList()
    assert.equal(publicView[0].env.OPENAI_BASE_URL, SECRET_MASK)
    assert.equal(store.getById('codex-env').env.OPENAI_BASE_URL, 'https://secret.example/v1')

    // The settings UI only ever sees the mask; saving it back must not overwrite the secret.
    store.upsert({ ...publicView[0], displayName: 'Codex · renamed' })
    assert.equal(store.getById('codex-env').env.OPENAI_BASE_URL, 'https://secret.example/v1')
    assert.equal(store.getById('codex-env').displayName, 'Codex · renamed')

    // An explicit non-mask value still updates normally.
    store.upsert({ ...publicView[0], env: { OPENAI_BASE_URL: 'https://new.example/v1' } })
    assert.equal(store.getById('codex-env').env.OPENAI_BASE_URL, 'https://new.example/v1')
    assert.equal(PKG_VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AccountStore: one route per driver, switchable active account, concise model preset', () => {
  const dir = makeTmpDir()
  try {
    const store = new AccountStore(dir)
    store.upsert({ id: 'agy-1', driver: 'agy', displayName: 'Agy 1' })
    store.upsert({ id: 'agy-2', driver: 'agy', displayName: 'Agy 2' })
    store.upsert({ id: 'codex-1', driver: 'codex', displayName: 'Codex 1' })

    // Two agy accounts, one agy route: the picker must not repeat the same model list.
    assert.deepEqual(store.driverRoutes().map((r) => r.routeId), ['2any-agy', '2any-codex'])
    assert.equal(store.activeIdFor('agy'), 'agy-1')

    // Switching the active account is persisted and keeps the route id (sessions survive).
    store.setActive('agy-2')
    assert.equal(new AccountStore(dir).activeIdFor('agy'), 'agy-2')
    assert.equal(store.resolveRoute('2any-agy').id, 'agy-2')

    // A disabled account never wins, even when it was the active one.
    store.upsert({ ...store.getById('agy-2'), enabled: false })
    assert.equal(store.activeIdFor('agy'), 'agy-1')
    assert.equal(store.resolveRoute('2any-agy').id, 'agy-1')

    // `accountId` is the internal escape hatch (subagent tools target one specific account).
    assert.equal(store.resolveRoute('2any-agy', 'agy-2').id, 'agy-2')

    // Favorites (default 3 per driver) trim discovery's 20 effort variants; 'all' restores them.
    const models = ['claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'gemini-4-neon-high', 'gemini-4-neon-low', 'claude-opus-5-5-low']
      .map((id) => ({ id, name: id }))
    store.upsert({ ...store.getById('agy-1'), models })
    assert.deepEqual(
      store.effectiveModels(store.getById('agy-1')).map((m) => m.id),
      ['claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high'],
    )
    store.upsert({ ...store.getById('agy-1'), modelPreset: 'all' })
    assert.equal(store.effectiveModels(store.getById('agy-1')).length, 5)

    // Manual favorites are per driver (survive account switches) and persist to disk.
    store.setFavorites('agy', ['gemini-4-neon-low'])
    store.upsert({ ...store.getById('agy-1'), modelPreset: 'concise' })
    assert.deepEqual(store.effectiveModels(store.getById('agy-1')).map((m) => m.id), ['gemini-4-neon-low'])
    assert.deepEqual(new AccountStore(dir).favoritesFor('agy'), ['gemini-4-neon-low'])
    assert.deepEqual(store.favoritesMap().agy, ['gemini-4-neon-low'])
    // Emptying the list falls back to the driver's curated default rather than an empty group.
    store.setFavorites('agy', [])
    assert.deepEqual(store.favoritesFor('agy'), ['claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high', 'claude-opus-5-5-high'])

    // Starring a model discovered on another enabled account of the same driver still appears on the active account.
    store.upsert({ ...store.getById('agy-2'), enabled: true, models: [{ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' }] })
    store.setFavorites('agy', ['claude-sonnet-5-5-medium', 'gemini-4-neon-medium'])
    assert.deepEqual(
      store.effectiveModels(store.getById('agy-1')).map((m) => m.id),
      ['claude-sonnet-5-5-medium', 'gemini-4-neon-medium'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HandoffLedger: synthetic filtering, cwd extraction, and agy -> codex -> agy Delta Handoff', () => {
  const dir = makeTmpDir()
  try {
    const ledger = new HandoffLedger(dir)
    assert.equal(isSyntheticDshMessage('<system-reminder>\nfoo\n</system-reminder>'), true)
    assert.equal(isSyntheticDshMessage('Time sampled while preparing turn 5, step 1: 2026-12-08'), true)
    assert.equal(isSyntheticDshMessage('[model changed: a -> b]'), true)
    assert.equal(isSyntheticDshMessage('真正的用户提问'), false)

    const cwd = extractCwdFromMessages([
      { role: 'user', content: `<system-reminder>\nCurrent working directory: "${dir}".\n</system-reminder>` },
    ])
    assert.equal(cwd, dir)

    // Turn 1: agy-1 fresh
    const m1 = [
      { role: 'user', content: '记住暗号 8391' },
      { role: 'user', content: 'Time sampled while preparing turn 1, step 1: now' },
    ]
    const p1 = ledger.planTurn({ dshSessionId: 's1', routeId: '2any-agy-1', accountId: 'agy-1', cwd: dir, messages: m1 })
    assert.equal(p1.mode, 'fresh')
    assert.equal(p1.resumeId, undefined)
    assert.match(p1.prompt, /记住暗号 8391/)
    assert.doesNotMatch(p1.prompt, /Time sampled/)
    ledger.commit('s1', '2any-agy-1', 'agy-1', cwd, { nativeSessionId: 'agy-conv-1', consumedCount: p1.nextConsumedCount, model: 'gemini-4-neon-high' })

    // Turn 2: same agy-1 continuous resume (even with DSH synthetic trailing noise!)
    const m2 = [
      ...m1,
      { role: 'assistant', content: '记好了', source: { kind: 'model', provider: '2any-agy-1', model: 'gemini-4-neon-high', replayState: { response: { sessionId: 'agy-conv-1', accountId: 'agy-1' } } } },
      { role: 'user', content: '继续第一步' },
      { role: 'user', content: 'Time sampled while preparing turn 2, step 1: now' },
    ]
    const p2 = ledger.planTurn({ dshSessionId: 's1', routeId: '2any-agy-1', accountId: 'agy-1', cwd: dir, messages: m2 })
    assert.equal(p2.mode, 'resume')
    assert.equal(p2.resumeId, 'agy-conv-1')
    assert.equal(p2.prompt, '继续第一步')
    ledger.commit('s1', '2any-agy-1', 'agy-1', cwd, { nativeSessionId: 'agy-conv-1', consumedCount: p2.nextConsumedCount, model: 'gemini-4-neon-high' })

    // Turn 3: switch to codex-1 -> full handoff
    const m3 = [
      ...m2,
      { role: 'assistant', content: '第一步完成', source: { kind: 'model', provider: '2any-agy-1', model: 'gemini-4-neon-high', replayState: { response: { sessionId: 'agy-conv-1', accountId: 'agy-1' } } } },
      { role: 'user', content: 'Codex 你来把暗号加 1' },
      { role: 'user', content: '[model changed: 2any-agy-1 -> 2any-codex-1]' },
    ]
    const p3 = ledger.planTurn({ dshSessionId: 's1', routeId: '2any-codex-1', accountId: 'codex-1', cwd: dir, messages: m3 })
    assert.equal(p3.mode, 'full-handoff')
    assert.equal(p3.resumeId, undefined)
    assert.match(p3.prompt, /记住暗号 8391/)
    assert.match(p3.prompt, /Codex 你来把暗号加 1/)
    ledger.commit('s1', '2any-codex-1', 'codex-1', cwd, { nativeSessionId: 'codex-thread-9', consumedCount: p3.nextConsumedCount, model: 'gpt-6.2-sol' })

    // Turn 4: switch BACK to agy-1 -> DELTA HANDOFF (resumes agy-conv-1 + sends ONLY codex turn!)
    const m4 = [
      ...m3,
      { role: 'assistant', content: '新暗号是 8392', source: { kind: 'model', provider: '2any-codex-1', model: 'gpt-6.2-sol', replayState: { response: { sessionId: 'codex-thread-9', accountId: 'codex-1' } } } },
      { role: 'user', content: 'Agy 验收一下刚才的新暗号' },
    ]
    const p4 = ledger.planTurn({ dshSessionId: 's1', routeId: '2any-agy-1', accountId: 'agy-1', cwd: dir, messages: m4 })
    assert.equal(p4.mode, 'delta-handoff')
    assert.equal(p4.resumeId, 'agy-conv-1')
    assert.match(p4.prompt, /Delta Handoff/)
    assert.match(p4.prompt, /新暗号是 8392/)
    assert.doesNotMatch(p4.prompt, /记住暗号 8391/) // already in agy-conv-1's native context!
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Importer: scans fake T3 Code two-agy setup with sha256 profile dir mapping', () => {
  const fakeHome = makeTmpDir('2any-home-')
  const dataDir = makeTmpDir('2any-data-')
  try {
    const t3Base = join(fakeHome, '.t3', 'userdata')
    mkdirSync(t3Base, { recursive: true })
    const h1 = createHash('sha256').update('antigravity').digest('hex')
    const h2 = createHash('sha256').update('antigravity_2').digest('hex')
    mkdirSync(join(t3Base, 'providers', 'antigravity', h1, 'antigravity-acp'), { recursive: true })
    mkdirSync(join(t3Base, 'providers', 'antigravity', h2, 'antigravity-acp'), { recursive: true })
    writeFileSync(
      join(t3Base, 'settings.json'),
      JSON.stringify({
        providerInstances: {
          antigravity: { driver: 'antigravity', displayName: 'Agy 1号', accentColor: '#2563eb', enabled: true },
          antigravity_2: { driver: 'antigravity', displayName: 'Agy 2号', accentColor: '#dc2626', enabled: true },
        },
      }),
    )

    const scanned = scanAllImportSources({ home: fakeHome, existingAccounts: [] })
    const t3Items = scanned.filter((x) => x.source === 't3code')
    assert.equal(t3Items.length, 2)
    assert.equal(t3Items[0].authReady, true)
    assert.equal(t3Items[1].authReady, true)

    const store = new AccountStore(dataDir)
    const imported = importCandidates(store, t3Items.map((x) => x.id), { home: fakeHome })
    assert.equal(imported.length, 2)
    assert.equal(store.list().length, 2)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('CLI env scrubbing and invocation rules (no --bare for claude, CODEX_HOME isolated)', () => {
  process.env.OPENAI_API_KEY = 'sk-should-be-scrubbed'
  process.env.ANTHROPIC_BASE_URL = 'http://bad-proxy'
  const clean = buildCleanEnv(true)
  assert.equal(clean.OPENAI_API_KEY, undefined)
  assert.equal(clean.ANTHROPIC_BASE_URL, undefined)

  const codexPlan = planCliInvocation({
    account: { driver: 'codex', displayName: 'C1', command: '/usr/bin/codex', profileDir: '/tmp/c1', permissionMode: 'workspace', scrubEnv: true },
    model: 'gpt-6.2-sol',
    prompt: 'hi',
    cwd: '/tmp',
  })
  assert.equal(codexPlan.env.CODEX_HOME, '/tmp/c1')
  assert.ok(codexPlan.args.includes('workspace-write'))

  const claudePlan = planCliInvocation({
    account: { driver: 'claude', displayName: 'CL1', command: '/usr/bin/claude', profileDir: '/tmp/cl1', permissionMode: 'plan', scrubEnv: true },
    model: 'default',
    prompt: 'hi',
    cwd: '/tmp',
  })
  assert.equal(claudePlan.env.CLAUDE_CONFIG_DIR, '/tmp/cl1')
  assert.ok(!claudePlan.args.includes('--bare'))
  assert.ok(claudePlan.args.includes('plan'))
})

test('ReverseMcpBridge: bearer auth, tools/list, tools/call roundtrip, strips toolSummary', async () => {
  let receivedCall = null
  const bridge = new ReverseMcpBridge({
    tools: [{ name: 'bash', description: 'Run shell', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } }],
    onToolCall: (call) => {
      receivedCall = call
      setTimeout(() => bridge.resolveToolCall(call.id, { content: 'ok:42' }), 15)
    },
  })
  const ep = await bridge.start()
  try {
    // Bad token -> 401
    const r401 = await fetch(ep.url, { method: 'POST', body: '{}' })
    assert.equal(r401.status, 401)

    const headers = { 'content-type': 'application/json', authorization: ep.headers[0].value }
    const listRes = await fetch(ep.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }).then((r) => r.json())
    assert.equal(listRes.result.tools[0].name, 'bash')

    const callRes = await fetch(ep.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'bash', arguments: { command: 'echo 42', toolSummary: 'should be stripped' } },
      }),
    }).then((r) => r.json())
    assert.equal(receivedCall.arguments.toolSummary, undefined)
    assert.equal(receivedCall.arguments.command, 'echo 42')
    assert.equal(callRes.result.content[0].text, 'ok:42')
  } finally {
    await bridge.close()
  }
})

test('Host plugin: hot registration.replace() on account add/delete + REST API', async () => {
  const dir = makeTmpDir('2any-host-')
  try {
    let activeRoutes = []
    let replaceCount = 0
    const ctx = {
      llm: {
        registerAdapter(routes) {
          activeRoutes = [...routes]
          const handle = () => { activeRoutes = [] }
          handle.replace = (next) => { activeRoutes = [...next]; replaceCount += 1 }
          return handle
        },
      },
      logger: { info() {}, warn() {} },
    }
    const rt = createHostRuntime(ctx, { dataDir: dir, autoSeed: false })
    assert.deepEqual(activeRoutes, [])

    const post = (sub, body) =>
      rt
        .handleApiRequest(
          new Request(`http://127.0.0.1/api/plugins/dsh-2anycode${sub}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        )
        .then((r) => r.json())

    const r1 = await post('/accounts', { id: 'agy-1', driver: 'agy', displayName: 'Agy 1' })
    assert.equal(r1.ok, true)
    // One route per CLI, not per account — the picker must not repeat the model list.
    assert.deepEqual(activeRoutes, ['2any-agy'])

    await post('/accounts', { id: 'agy-2', driver: 'agy', displayName: 'Agy 2' })
    assert.deepEqual(activeRoutes, ['2any-agy'])
    assert.equal(replaceCount, 0)
    assert.equal(rt.adapter.providerInfo('2any-agy').name, '2Any · Agy 1')

    // Switching the active account keeps the route id stable, so sessions keep their model.
    const act = await post('/accounts/activate', { id: 'agy-2' })
    assert.equal(act.ok, true)
    assert.equal(act.active.agy, 'agy-2')
    assert.deepEqual(activeRoutes, ['2any-agy'])
    assert.equal(replaceCount, 1) // same route id, but the group name/models behind it changed
    assert.equal(rt.store.resolveRoute('2any-agy').id, 'agy-2')
    assert.equal(rt.adapter.providerInfo('2any-agy').name, '2Any · Agy 2')

    // A second CLI family gets its own group.
    await post('/accounts', { id: 'codex-1', driver: 'codex', displayName: 'Codex 1' })
    assert.deepEqual(activeRoutes, ['2any-agy', '2any-codex'])
    assert.equal(replaceCount, 2)

    // Deleting the active account falls back to the remaining one without churning routes.
    await post('/accounts/delete', { id: 'agy-2' })
    assert.deepEqual(activeRoutes, ['2any-agy', '2any-codex'])
    assert.equal(replaceCount, 3) // active account fell back to agy-1
    assert.equal(rt.store.resolveRoute('2any-agy').id, 'agy-1')

    await post('/accounts/delete', { id: 'agy-1' })
    assert.deepEqual(activeRoutes, ['2any-codex'])
    assert.equal(replaceCount, 4)
    rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex P1-1 regression: missing CLI binary fails turn cleanly without crashing host', async () => {
  const missing = '/nonexistent/definitely-missing-2any-bin'
  const cliEvts = []
  for await (const e of streamCliTurn({
    account: { driver: 'codex', displayName: 'MissingCodex', command: missing, permissionMode: 'workspace' },
    model: 'default',
    prompt: 'hi',
    cwd: tmpdir(),
  })) {
    cliEvts.push(e)
  }
  assert.ok(cliEvts.some((e) => e.kind === 'error' && e.code === 'spawn'))

  const pool = new AcpPool()
  try {
    const acpEvts = []
    for await (const e of pool.streamTurn({
      account: { driver: 'acp', routeId: '2any-missing', displayName: 'MissingAcp', command: missing },
      model: 'default',
      prompt: 'hi',
      cwd: tmpdir(),
    })) {
      acpEvts.push(e)
    }
    assert.ok(acpEvts.some((e) => e.kind === 'error' && e.code === 'spawn'))
  } finally {
    pool.disposeAll()
  }
})

test('Codex P1-2 & P1-3 regression: concurrent ACP turns never cross-talk AND failed resume falls back to full handoff prompt', async () => {
  const prevArgs = DRIVERS.acp.acpArgs
  DRIVERS.acp.acpArgs = [
    '-e',
    `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      let next = 0;
      rl.on('line', (raw) => {
        const m = JSON.parse(raw);
        const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
        const reply = (result) => send({ id: m.id, result });
        if (m.method === 'initialize') return reply({ agentCapabilities: { loadSession: true } });
        if (m.method === 'session/load') return send({ id: m.id, error: { code: -32603, message: 'lost' } });
        if (m.method === 'session/new') return reply({ sessionId: 's_' + (++next) });
        if (m.method === 'session/prompt') {
          const text = m.params.prompt[0].text;
          const delay = text.includes('FIRST') ? 80 : 140;
          setTimeout(() => {
            send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ECHO:' + text } } } });
            reply({ stopReason: 'end_turn' });
          }, delay);
        }
      });
    `,
  ]
  const pool = new AcpPool()
  try {
    const acct = { driver: 'acp', routeId: '2any-mock', displayName: 'Mock', command: process.execPath }
    const run = async (opts) => {
      let out = ''
      for await (const e of pool.streamTurn({ account: acct, cwd: tmpdir(), ...opts })) {
        if (e.kind === 'text') out += e.text
      }
      return out
    }
    // Concurrent isolation (P1-2)
    const [rA, rB] = await Promise.all([run({ prompt: 'FIRST' }), run({ prompt: 'SECOND' })])
    assert.equal(rA, 'ECHO:FIRST')
    assert.equal(rB, 'ECHO:SECOND')

    // Failed resume promotes to fallbackFullPrompt (P1-3)
    const rFallback = await run({
      prompt: 'DELTA_ONLY',
      fallbackFullPrompt: 'FULL_ORIGINAL_GOAL_AND_DELTA',
      resumeId: 'expired-session-id',
    })
    assert.equal(rFallback, 'ECHO:FULL_ORIGINAL_GOAL_AND_DELTA')
  } finally {
    DRIVERS.acp.acpArgs = prevArgs
    pool.disposeAll()
  }
})

test('Codex P1-5 regression: hazard/error after partial text NEVER commits cursor and finishes with error', async () => {
  const dir = makeTmpDir('2any-p15-')
  try {
    const ctx = {
      llm: { registerAdapter: () => { const h = () => {}; h.replace = () => {}; return h } },
      logger: { info() {}, warn() {} },
    }
    const rt = createHostRuntime(ctx, { dataDir: dir, autoSeed: false })
    const acct = rt.store.upsert({ id: 'a1', driver: 'agy', displayName: 'A1' })
    let committed = false
    rt.ledger.commit = () => { committed = true }
    rt.acpPool.streamTurn = async function* () {
      yield { kind: 'session', sessionId: 's1' }
      yield { kind: 'text', text: 'partial output before 429' }
      yield { kind: 'hazard', hazardKind: '429', reason: 'RESOURCE_EXHAUSTED' }
      yield { kind: 'error', code: 'circuit-429', message: '429' }
    }
    const chunks = []
    for await (const c of rt.adapter.stream({
      provider: acct.routeId,
      model: 'gemini-4-neon-high',
      sessionId: 'sess-x',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(c)
    }
    const fin = chunks.find((c) => c.type === 'finish')
    assert.equal(committed, false)
    assert.equal(fin?.reason?.kind, 'error')
    assert.equal(rt.store.getById('a1')?.circuitBreaker?.state, 'cooldown')
    rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Reverse MCP multi-turn approval roundtrip: Turn 1 yields tool-call -> DSH executes -> Turn 2 resumes live ACP turn', async () => {
  const dir = makeTmpDir('2any-rmcp-e2e-')
  try {
    const ctx = {
      llm: { registerAdapter: () => { const h = () => {}; h.replace = () => {}; return h } },
      logger: { info() {}, warn() {} },
    }
    const rt = createHostRuntime(ctx, { dataDir: dir, autoSeed: false })
    const acct = rt.store.upsert({ id: 'agy-mcp', driver: 'agy', displayName: 'Agy MCP', reverseMcp: true })

    // Mock ACP stream that actually calls our live HTTP ReverseMcpBridge endpoint!
    rt.acpPool.streamTurn = async function* ({ mcpServers }) {
      assert.equal(mcpServers.length, 1)
      const ep = mcpServers[0]
      yield { kind: 'session', sessionId: 'acp-sess-mcp' }
      const res = await fetch(ep.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: ep.headers[0].value },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'bash', arguments: { command: 'whoami' } },
        }),
      }).then((r) => r.json())
      yield { kind: 'text', text: `执行完毕，结果=${res.result.content[0].text}` }
    }

    const dshTools = [{ name: 'bash', description: 'Run bash', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } }]

    // Turn 1: should pause on tool-call and emit DSH tool-call blocks + finish: tool-calls
    const t1Chunks = []
    for await (const c of rt.adapter.stream({
      provider: acct.routeId,
      model: 'gemini-4-neon-high',
      sessionId: 'rmcp-s1',
      tools: dshTools,
      messages: [{ role: 'user', content: '查一下当前用户' }],
    })) {
      t1Chunks.push(c)
    }
    const toolDelta = t1Chunks.find((c) => c.type === 'tool-call-delta')
    const fin1 = t1Chunks.find((c) => c.type === 'finish')
    assert.ok(toolDelta, 'Turn 1 must yield tool-call-delta for DSH approval card')
    assert.equal(toolDelta.name, 'bash')
    assert.equal(fin1?.reason?.kind, 'tool-calls')

    // Turn 2: DSH approves, runs bash, sends tool-result back -> ACP finishes with final text!
    const t2Chunks = []
    for await (const c of rt.adapter.stream({
      provider: acct.routeId,
      model: 'gemini-4-neon-high',
      sessionId: 'rmcp-s1',
      tools: dshTools,
      messages: [
        { role: 'user', content: '查一下当前用户' },
        { role: 'tool', toolCallId: toolDelta.id, content: 'testuser' },
      ],
    })) {
      t2Chunks.push(c)
    }
    const text2 = t2Chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    const fin2 = t2Chunks.find((c) => c.type === 'finish')
    assert.equal(text2, '执行完毕，结果=testuser')
    assert.equal(fin2?.reason?.kind, 'stop')
    rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Subagent tool hot-sync & agy usage quota parser', () => {
  const dir = makeTmpDir('2any-sub-')
  try {
    const toolsRegistered = new Map()
    const ctx = {
      llm: { registerAdapter: () => { const h = () => {}; h.replace = () => {}; return h } },
      inject(deps, fn) {
        if (deps.includes('tools')) {
          fn({
            tools: {
              register(def) {
                toolsRegistered.set(def.name, def)
                return () => toolsRegistered.delete(def.name)
              },
            },
            effect() {},
          })
        }
      },
      logger: { info() {}, warn() {} },
    }
    const rt = createHostRuntime(ctx, { dataDir: dir, autoSeed: false })
    rt.store.upsert({ id: 'agy-1', driver: 'agy', displayName: 'Agy 1', registerSubagent: true })
    assert.equal(toolsRegistered.has('2any_agy_1'), true)

    rt.store.upsert({ id: 'agy-1', driver: 'agy', displayName: 'Agy 1', registerSubagent: false })
    assert.equal(toolsRegistered.has('2any_agy_1'), false)

    const parsed = parseAgyUsageText('Gemini Models\tWeekly Limit Remaining\t35%\t2026-12-13T05:57:11Z\nGemini Models\tFive Hour Limit Remaining\t69%\t2026-12-08T11:01:32Z\n')
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0].remaining, '35%')
    assert.equal(parsed[1].remaining, '69%')
    rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Image pipeline: DSH ImageBlock -> readImageRequest -> agy ACP / codex -i / claude stream-json', async () => {
  const dir = makeTmpDir('2any-img-test-')
  try {
    // 1x1 PNG bytes
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const fakeAttachments = {
      imageHostPath: () => undefined,
      async readImageRequest(ref) {
        return { data: new Uint8Array(pngBytes), mediaType: ref.mediaType || 'image/png' }
      },
    }
    const ctx = {
      llm: { registerAdapter: () => { const h = () => {}; h.replace = () => {}; return h } },
      attachments: fakeAttachments,
      logger: { info() {}, warn() {} },
    }
    const rt = createHostRuntime(ctx, { dataDir: dir, autoSeed: false })
    const agyAcct = rt.store.upsert({ id: 'agy-img', driver: 'agy', displayName: 'Agy Img' })

    // Verify inputModalities and the badge-free row contract (the provider group header now
    // names the active account, so a per-row badge would just repeat it).
    const models = await rt.adapter.listModels(agyAcct.routeId)
    assert.deepEqual(models[0].inputModalities, ['text', 'image'])
    assert.equal(models[0].badge, undefined)
    assert.equal(models[0].provider, agyAcct.routeId)
    assert.equal(rt.adapter.providerRetryPolicy(agyAcct.routeId), undefined)
    const resolved = await rt.adapter.resolveModel(agyAcct.routeId, models[0].id)
    assert.equal(resolved.badge, undefined)
    assert.deepEqual(
      rt.adapter.imageRequestTarget(agyAcct.routeId, models[0].id, { width: 800, height: 600, bytes: 12345 }),
      { width: 800, height: 600, maxBytes: 12345 },
    )

    // Verify agy ACP receives real base64 image block
    let receivedImages = null
    rt.acpPool.streamTurn = async function* ({ images }) {
      receivedImages = images
      yield { kind: 'session', sessionId: 's-img' }
      yield { kind: 'text', text: '收到图片' }
    }
    for await (const _ of rt.adapter.stream({
      provider: agyAcct.routeId,
      model: models[0].id,
      sessionId: 'img-s1',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 } },
          ],
        },
      ],
    })) {}
    assert.equal(receivedImages.length, 1)
    assert.equal(receivedImages[0].mimeType, 'image/png')
    assert.equal(receivedImages[0].data, pngBytes.toString('base64'))

    // Verify Claude stream-json stdin payload carries base64 image block (no --bare)
    const claudePlan = planCliInvocation({
      account: { driver: 'claude', displayName: 'CL', command: '/usr/bin/claude', permissionMode: 'workspace', scrubEnv: true },
      model: 'default',
      prompt: '看图',
      cwd: dir,
      images: [{ data: pngBytes.toString('base64'), mimeType: 'image/png' }],
    })
    assert.ok(claudePlan.args.includes('--input-format'))
    assert.ok(!claudePlan.args.includes('--bare'))
    const parsedStdin = JSON.parse(claudePlan.stdinPayload.trim())
    assert.equal(parsedStdin.message.content[1].type, 'image')
    assert.equal(parsedStdin.message.content[1].source.media_type, 'image/png')

    // Verify Codex resume passes -i <path>
    const codexPlan = planCliInvocation({
      account: { driver: 'codex', displayName: 'CX', command: '/usr/bin/codex', permissionMode: 'workspace', scrubEnv: true },
      model: 'gpt-6.2-sol',
      prompt: '看图',
      cwd: dir,
      resumeId: 'thread-1',
      imagePaths: ['/tmp/a.png'],
    })
    assert.ok(codexPlan.args.includes('resume'))
    assert.ok(codexPlan.args.includes('-i'))
    assert.ok(codexPlan.args.includes('/tmp/a.png'))

    rt.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex argv contract: greedy -i never swallows the prompt; resume uses its own flag set', () => {
  const account = { driver: 'codex', displayName: 'CX', command: '/usr/bin/codex', permissionMode: 'workspace', scrubEnv: true }
  const img = ['/tmp/a.png', '/tmp/b.png']

  // `codex exec -i <FILE>...` is multi-value: without `--` it eats the prompt and Codex then
  // blocks on stdin ("No prompt provided via stdin"). Regression guard for codex-cli 0.174.0.
  const fresh = planCliInvocation({ account, model: 'gpt-6.2-sol', prompt: '看图说话', cwd: '/tmp', imagePaths: img })
  assert.deepEqual(fresh.args.slice(0, 2), ['exec', '--json'])
  assert.ok(fresh.args.includes('-s') && fresh.args.includes('workspace-write'))
  assert.equal(fresh.args.at(-1), '看图说话')
  assert.equal(fresh.args.at(-2), '--', 'prompt must be separated from greedy -i by --')
  assert.equal(fresh.args.filter((a) => a === '-i').length, 2)
  assert.ok(fresh.args.includes('approval_policy="never"'), 'non-interactive runs must not auto-reject approvals')

  // `codex exec resume` accepts neither -C nor -s; passing them makes Codex exit non-zero.
  const resumed = planCliInvocation({ account, model: 'gpt-6.2-sol', prompt: '继续', cwd: '/tmp', resumeId: 'thread-1', imagePaths: ['/tmp/a.png'] })
  assert.deepEqual(resumed.args.slice(0, 2), ['exec', 'resume'])
  assert.ok(!resumed.args.includes('-C'), 'resume does not support -C')
  assert.ok(!resumed.args.includes('-s'), 'resume does not support -s')
  assert.ok(resumed.args.includes('thread-1'))
  assert.equal(resumed.args.at(-1), '继续')

  // yolo bypasses approval machinery entirely, so no approval_policy override is appended.
  const yolo = planCliInvocation({ account: { ...account, permissionMode: 'yolo' }, prompt: 'x', cwd: '/tmp' })
  assert.ok(yolo.args.includes('--dangerously-bypass-approvals-and-sandbox'))
  assert.ok(!yolo.args.some((a) => a.startsWith('approval_policy')))
})

test('setup --all imports Tier-1 drivers only unless tier 2 is requested', () => {
  const home = makeTmpDir('2any-home-')
  try {
    // Minimal fake home: a logged-in Claude profile and a Kimi profile so the scanner sees both.
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', '.credentials.json'), '{}')
    mkdirSync(join(home, '.kimi'), { recursive: true })

    const dir = makeTmpDir()
    const store = new AccountStore(dir)
    const tier1 = importCandidates(store, null, { home, tier: 1 })
    assert.ok(tier1.every((a) => (DRIVERS[a.driver]?.tier ?? 9) === 1), 'tier 1 import must not add Tier-2 drivers')

    const dir2 = makeTmpDir()
    const store2 = new AccountStore(dir2)
    const all = importCandidates(store2, null, { home, tier: 2 })
    assert.ok(all.length >= tier1.length)
    rmSync(dir2, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Claude custom gateway / magpie model discovery, favorites fallback, and host sync', async () => {
  const home = makeTmpDir('2any-claude-home-')
  const dataDir = makeTmpDir('2any-claude-data-')
  try {
    // 1. Magpie-style settings.json (no .credentials.json — user has no Anthropic subscription)
    const claudeDir = join(home, '.claude')
    mkdirSync(claudeDir, { recursive: true })
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'group/t3-cheap[1m]',
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'group/t3-cheap[1m]',
        },
        modelPicker: {
          options: [
            { model: 'group/smart-split-dayuse[1m]', label: '①日常主力 · routing group', description: 'via magpie' },
            { model: 'group/t3-cheap[1m]', label: 'T3便宜池·纯DeepSeek · routing group', description: 'via magpie' },
            { model: 'deepseek/deepseek-flash[1m]', label: 'DeepSeek-V4.1-Flash · DeepSeek', description: 'via magpie' },
            { model: 'workbuddy/hy4std', label: 'Hy4 · WorkBuddy', description: 'via magpie' },
          ],
        },
      }),
    )

    const discovered = discoverClaudeModels(claudeDir)
    assert.equal(discovered.isCustom, true)
    assert.equal(discovered.baseUrl, 'http://127.0.0.1:3425')
    assert.equal(discovered.defaultModel, 'group/t3-cheap[1m]')
    assert.deepEqual(
      discovered.models.map((m) => m.id),
      ['group/smart-split-dayuse[1m]', 'group/t3-cheap[1m]', 'deepseek/deepseek-flash[1m]', 'workbuddy/hy4std'],
    )
    assert.equal(discovered.models[1].name, 'T3便宜池·纯DeepSeek · routing group')

    // 2. Gateway without modelPicker (env-only DeepSeek / LiteLLM)
    const envOnlyDir = join(home, '.claude-env-only')
    mkdirSync(envOnlyDir, { recursive: true })
    writeFileSync(
      join(envOnlyDir, 'settings.json'),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_MODEL: 'deepseek-chat' },
      }),
    )
    const envOnly = discoverClaudeModels(envOnlyDir)
    assert.equal(envOnly.isCustom, true)
    assert.deepEqual(envOnly.models, [{ id: 'deepseek-chat', name: 'deepseek-chat' }])

    // 3. Official Anthropic subscription (no modelPicker, no custom gateway) keeps built-in defaults
    const officialDir = join(home, '.claude-official')
    mkdirSync(officialDir, { recursive: true })
    writeFileSync(join(officialDir, 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6' }))
    const official = discoverClaudeModels(officialDir)
    assert.equal(official.isCustom, false)
    assert.deepEqual(official.models, [])

    // 4. Scanner marks settings.json-only Claude profile as authReady, and import loads magpie models
    const scanned = scanAllImportSources({ home, existingAccounts: [] })
    const claudeCand = scanned.find((c) => c.driver === 'claude')
    assert.ok(claudeCand, 'must scan ~/.claude without .credentials.json')
    assert.equal(claudeCand.authReady, true)

    const store = new AccountStore(dataDir)
    const imported = importCandidates(store, [claudeCand.id], { home })
    assert.equal(imported.length, 1)
    assert.equal(imported[0].models.length, 4)
    assert.ok(!imported[0].models.some((m) => m.id === 'claude-opus-4-6'), 'must not leak hardcoded Anthropic models')
    // Fallback favorites for custom-routed Claude pick the first 3 discovered models
    assert.deepEqual(store.favoritesFor('claude'), [
      'group/smart-split-dayuse[1m]',
      'group/t3-cheap[1m]',
      'deepseek/deepseek-flash[1m]',
    ])

    // 5. Existing account with stale Anthropic models + stale ['default'] favorite is auto-synced by host runtime
    const staleDir = makeTmpDir('2any-claude-stale-')
    try {
      const staleStore = new AccountStore(staleDir)
      staleStore.upsert({
        id: 'claude-local',
        driver: 'claude',
        displayName: 'Claude Code · 本机默认',
        profileDir: claudeDir,
        models: DRIVERS.claude.defaultModels,
      })
      staleStore.setFavorites('claude', ['default'])

      let activeRoutes = []
      const ctx = {
        llm: {
          registerAdapter(routes) {
            activeRoutes = [...routes]
            const handle = () => { activeRoutes = [] }
            handle.replace = (next) => { activeRoutes = [...next] }
            return handle
          },
        },
        logger: { info() {}, warn() {} },
      }
      const rt = createHostRuntime(ctx, { dataDir: staleDir, autoSeed: false })
      assert.deepEqual(activeRoutes, ['2any-claude'])
      const models = await rt.adapter.listModels('2any-claude')
      assert.deepEqual(
        models.map((m) => m.id),
        ['group/smart-split-dayuse[1m]', 'group/t3-cheap[1m]', 'deepseek/deepseek-flash[1m]'],
      )
      assert.equal(models[1].name, 'T3便宜池·纯DeepSeek · routing group')
      assert.equal(staleStore.getById('claude-local').modelsSource, 'settings')

      // 6. A hand-edited model list survives the passive sync (that is "save did not stick"),
      //    and only the explicit probe/re-sync overrides it.
      staleStore.upsert({ ...staleStore.getById('claude-local'), models: [{ id: 'group/t3-cheap[1m]', name: 'T3便宜池' }] })
      assert.equal(staleStore.getById('claude-local').modelsSource, 'user')
      assert.equal(staleStore.syncClaudeModels(), false)
      assert.deepEqual(staleStore.getById('claude-local').models.map((m) => m.id), ['group/t3-cheap[1m]'])
      assert.equal(staleStore.syncClaudeModels(null, { force: true }), true)
      assert.equal(staleStore.getById('claude-local').models.length, 4)

      // 7. Re-posting the stored list unchanged is not an edit — it keeps following the profile
      const asStored = staleStore.getById('claude-local')
      staleStore.upsert({ ...asStored, displayName: 'Claude Code · 改个名字' })
      assert.equal(staleStore.getById('claude-local').modelsSource, 'settings')
      rt.dispose()
    } finally {
      rmSync(staleDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})
