/**
 * dsh-2anycode (2AnyCode / 2Any) — DSH Host Plugin.
 *
 * Duck-typed against DSH's `LlmAdapter` & `connection.fetch` contracts (zero
 * `@deepseek-ai/*` imports, preventing duplicate cordis identity).
 *
 * Features:
 *   - Multi-account instance pool (N × agy, N × codex, claude, kimi, cursor, gemini, pi, opencode, omp, custom ACP)
 *   - Live hot-reload via `registration.replace(nextRoutes)` (add/edit/remove accounts with ZERO DSH restart)
 *   - Cross-Provider Delta Handoff ledger (resumes original native thread + feeds only missing delta turns)
 *   - First-strike 429/403 circuit breaker (never auto-rotates accounts into TOS bans)
 *   - Optional Reverse MCP bridge for `agy acp` (preserves DSH native tools & approval cards)
 *   - REST API under /api/plugins/dsh-2anycode/* backing the Web Settings UI
 */
import { existsSync, readFileSync } from 'node:fs'
import {
  AccountStore,
  AcpPool,
  DEFAULT_DATA_DIR,
  DRIVERS,
  HandoffLedger,
  PERMISSION_MODES,
  PKG_VERSION,
  ReverseMcpBridge,
  checkAccountStatus,
  discoverClaudeModels,
  expandHome,
  extractCwdFromMessages,
  getDriver,
  importCandidates,
  isCommandAvailable,
  scanAllImportSources,
  streamCliTurn,
} from '../../core/index.mjs'

export const name = 'dsh-2anycode'
export const inject = ['llm']

const API_BASE = '/api/plugins/dsh-2anycode'

export function createHostRuntime(ctx, config = {}) {
  const dataDir = config.dataDir ? expandHome(config.dataDir) : DEFAULT_DATA_DIR
  const store = new AccountStore(dataDir)
  const ledger = new HandoffLedger(dataDir)
  const acpPool = new AcpPool({ idleMs: Number(config.idleMs) > 0 ? Number(config.idleMs) : 45 * 60 * 1000 })
  const activeBridges = new Map() // dshSessionKey -> { bridge, pendingTurn }
  // Never touch `ctx.attachments` unguarded: cordis throws
  // `cannot get property "attachments" without inject` at load time, which kills
  // the whole host runtime before its REST routes register. Probe, else resolve lazily.
  let attachmentsService = null
  try { attachmentsService = ctx.attachments ?? null } catch {}
  try {
    ctx.inject?.(['attachments'], (scope) => {
      attachmentsService = scope.attachments
    })
  } catch {}
  // `ctx.attachments` may not exist yet when this plugin loads (service ordering), so the
  // store is resolved lazily at call time — the same pattern `dsh-llm-pi-ai` uses
  // (`ctx.get('attachments')`). Without this, image turns fail with "无法读取图片附件".
  const resolveAttachmentsStore = () => {
    if (attachmentsService) return attachmentsService
    try {
      const live = ctx.get?.('attachments')
      if (live) {
        attachmentsService = live
        return live
      }
    } catch {}
    try { return ctx.attachments ?? null } catch { return null }
  }

  // First-run convenience: if user has never configured 2AnyCode yet, auto-import
  // verified T3 Code / local Tier-1 ready accounts (agy & codex) without duplicating agy-local when T3 already has agy.
  // Never let a disk/permission error here abort the host runtime: the REST routes and model
  // registration below must still mount (a failed seed is recoverable via the settings page).
  if (store.list().length === 0 && config.autoSeed !== false) {
    try {
      const scanned = scanAllImportSources({ existingAccounts: [] })
      const hasT3Agy = scanned.some((c) => c.source === 't3code' && c.driver === 'agy' && c.authReady)
      const seedIds = scanned
        .filter((c) => {
          if (!c.authReady || !c.cliAvailable) return false
          if (c.source === 't3code') return true
          if (c.source === 'local' && c.driver === 'codex') return true
          if (c.source === 'local' && c.driver === 'agy' && !hasT3Agy) return true
          return false
        })
        .map((c) => c.id)
      if (seedIds.length > 0) {
        importCandidates(store, seedIds)
        ctx.logger?.info?.(`dsh-2anycode: auto-seeded ${seedIds.length} local account(s): ${seedIds.join(', ')}`)
      }
    } catch (err) {
      try { ctx.logger?.warn?.(`dsh-2anycode: auto-seed skipped: ${err?.message || err}`) } catch {}
    }
  }

  async function resolveCwd(options) {
    if (config.cwd) return expandHome(config.cwd)
    const sessionId = options.sessionId
    try {
      // `agents` / `workingDirectory` are not declared in `inject`; a bare `ctx.agents` access
      // throws in cordis. Resolve through ctx.get like the attachments service.
      const agents = ctx.get?.('agents')
      const agent = sessionId ? agents?.get?.(sessionId) : undefined
      if (agent) {
        const workingDirectory = ctx.get?.('workingDirectory')
        const cwd = await workingDirectory?.ensure?.(agent, options.signal)
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      }
    } catch {}
    const hinted = extractCwdFromMessages(options.messages)
    if (hinted) return hinted
    return process.env.DSH_2ANYCODE_CWD || process.cwd()
  }

  async function resolveImageBlocks(imageBlocks, signal) {
    const blocks = []
    const attSvc = resolveAttachmentsStore()
    for (const block of imageBlocks) {
      if (!block || typeof block !== 'object') continue
      if (block.offloaded === true) continue

      // Direct inline base64 (unit tests or raw callers)
      if (typeof block.data === 'string' && block.data.length > 0 && block.mimeType) {
        blocks.push({ data: block.data, mimeType: block.mimeType, hostPath: block.hostPath })
        continue
      }

      // Real DSH ImageBlock shape: { type: 'image', attachment: ImageAttachmentRef }
      const ref = block.attachment && typeof block.attachment === 'object' ? block.attachment : block
      let data = ''
      let mimeType = ref.mediaType || ref.mimeType || ''
      let hostPath

      if (attSvc) {
        try {
          hostPath = await attSvc.imageHostPath?.(ref)
        } catch {}

        if (typeof attSvc.readImageRequest === 'function') {
          const target = {
            width: Number(ref.width) || undefined,
            height: Number(ref.height) || undefined,
            maxBytes: Number(ref.bytes) || undefined,
          }
          const version = await attSvc.readImageRequest(ref, target, signal)
          if (version?.data) {
            data = Buffer.from(version.data).toString('base64')
            mimeType = version.mediaType || mimeType || 'image/png'
          }
        } else if (typeof attSvc.readImage === 'function') {
          const loaded = await attSvc.readImage(ref, signal)
          if (loaded?.data) {
            data = Buffer.from(loaded.data).toString('base64')
            mimeType = loaded.ref?.mediaType || mimeType || 'image/png'
          }
        }
      }

      if (!data && hostPath && existsSync(hostPath)) {
        data = readFileSync(hostPath).toString('base64')
        mimeType = mimeType || guessMime(hostPath)
      }

      if (!data) {
        throw new Error(`2AnyCode: 无法读取图片附件 (${ref.attachmentId || ref.name || 'unknown'})，请确认 DSH attachments 服务可用`)
      }
      blocks.push({ data, mimeType: mimeType || 'image/png', hostPath })
    }
    return blocks
  }

  // The DSH picker renders `model.name` and, if present, a badge tag repeating the account on
  // every row. One route now spans all accounts of a driver, so the badge was pure noise —
  // the provider group header already says which account is active.
  const modelInfo = (routeId, account, model) => {
    const mObj = typeof model === 'string' ? { id: model, name: model } : model
    const driver = getDriver(account.driver)
    return {
      provider: routeId,
      id: mObj.id,
      name: mObj.name && mObj.name !== mObj.id ? mObj.name : `${mObj.id} · ${driver?.shortLabel || account.driver}`,
      inputModalities: driver?.supportsImages ? ['text', 'image'] : ['text'],
    }
  }

  const resolvedInfo = (routeId, account, modelId) => {
    const found = store.effectiveModels(account).find((m) => m.id === modelId) || { id: modelId, name: modelId }
    return {
      ...modelInfo(routeId, account, found),
      context: { contextWindow: Number(account.contextWindow) || 200_000 },
    }
  }

  // "2Any · agy1" when the driver has several accounts (so you can tell which one is live),
  // otherwise just the CLI family: "2Any · Codex".
  const deriveShortName = (account) => {
    if (account.shortName) return account.shortName
    const dn = String(account.displayName || '')
    const m = /^[A-Za-z]+\s?\d+/.exec(dn)
    if (m) return m[0]
    if (dn.includes('本机')) return '本机'
    return getDriver(account.driver)?.shortLabel || account.driver
  }

  const providerLabel = (account) => {
    const sameDriver = store.enabled().filter((a) => a.driver === account.driver)
    const base = sameDriver.length > 1 ? deriveShortName(account) : (getDriver(account.driver)?.shortLabel || account.driver)
    return `2Any · ${base}`
  }

  const adapter = {
    providerInfo(routeId) {
      const account = store.resolveRoute(routeId)
      const label = account ? providerLabel(account) : routeId
      return {
        id: routeId,
        name: label,
        displayName: label,
        settingsNs: 'dsh-2anycode',
        settingsPath: ['accounts', account?.id || routeId],
        declared: true,
      }
    },

    providerRetryPolicy() {
      // Let DSH apply its own validated RetryPolicy; our terminal codes (circuit-429/403, cli) are non-retryable.
      return undefined
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_provider, _model, image) {
      return {
        width: image?.width,
        height: image?.height,
        maxBytes: image?.bytes,
      }
    },

    async listModels(routeId) {
      const account = store.resolveRoute(routeId)
      if (!account) return []
      return store.effectiveModels(account).map((m) => modelInfo(routeId, account, m))
    },

    async resolveModel(routeId, modelId) {
      const account = store.resolveRoute(routeId)
      if (!account) throw new Error(`2AnyCode: unknown provider route "${routeId}"`)
      return resolvedInfo(routeId, account, modelId)
    },

    async prepareCall(routeId, modelId) {
      const account = store.resolveRoute(routeId)
      if (!account) throw new Error(`2AnyCode: unknown provider route "${routeId}"`)
      return {
        model: resolvedInfo(routeId, account, modelId),
        stream: (options) => this.stream(options),
      }
    },

    async *stream(options) {
      const routeId = options.provider
      const modelId = options.model
      const account = store.resolveRoute(routeId, options.accountId)
      if (!account) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: `2AnyCode: 找不到账号路由 ${routeId}`, code: 'not-found' } } }
        return
      }

      // 1. First-strike circuit breaker gate (never silently rotates accounts!)
      const gate = store.checkCircuit(account)
      if (!gate.allowed) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: gate.message, code: gate.code } } }
        return
      }

      const driver = getDriver(account.driver)
      const cwd = await resolveCwd(options)
      const messages = Array.isArray(options.messages) ? options.messages : []
      const dshSessionId = options.sessionId || 'default'
      const isAuxPurpose =
        typeof options.purpose === 'string' &&
        options.purpose.length > 0 &&
        options.purpose !== 'chat' &&
        options.purpose !== 'agent'

      const plan = ledger.planTurn({
        dshSessionId,
        routeId,
        accountId: account.id,
        cwd,
        messages,
        preamble: config.preamble,
        allowResume: !isAuxPurpose,
      })

      let imageBlocks = []
      try {
        imageBlocks = await resolveImageBlocks(plan.currentImages, options.signal)
      } catch (imgErr) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: String(imgErr?.message || imgErr), code: 'image-read' } },
        }
        return
      }
      let reasoningIndex = -1
      let textIndex = -1
      let nextBlockIndex = 0

      const emitReasoning = (text) => {
        if (!text) return null
        if (reasoningIndex === -1) reasoningIndex = nextBlockIndex++
        return { type: 'reasoning-delta', index: reasoningIndex, text }
      }
      const emitText = (text) => {
        if (!text) return null
        if (textIndex === -1) textIndex = nextBlockIndex++
        return { type: 'text-delta', index: textIndex, text }
      }

      const bridgeKey = `${dshSessionId}::${routeId}::${account.id}`
      const suspended = activeBridges.get(bridgeKey)
      const incomingToolResults = extractToolResultsFromMessages(messages)

      // Check if we are resuming a live Reverse MCP Bridge turn after DSH executed approved tools!
      const isResumingBridge =
        Boolean(suspended) &&
        suspended.pendingCallIds.length > 0 &&
        suspended.pendingCallIds.some((id) => incomingToolResults.has(id))

      if (suspended && !isResumingBridge) {
        // User started a new prompt or switched away — clean up stale bridge cleanly.
        activeBridges.delete(bridgeKey)
        await suspended.cleanup().catch(() => {})
      }

      let nativeSessionId = isResumingBridge ? suspended.nativeSessionId : plan.resumeId
      let usage
      let errEvt = null
      let textSeen = false

      if (isResumingBridge || (account.reverseMcp && driver?.supportsReverseMcp && Array.isArray(options.tools) && options.tools.length > 0)) {
        // --- Reverse MCP Bridge Mode (preserves DSH native tools & approval cards!) ---
        let state = isResumingBridge ? suspended : null
        if (state) {
          for (const callId of state.pendingCallIds) {
            const res = incomingToolResults.get(callId)
            state.bridge.resolveToolCall(
              callId,
              res ? { content: res.content, isError: res.isError } : { content: '[2AnyCode] 未收到工具结果', isError: true },
            )
          }
          state.pendingCallIds = []
        } else {
          if (plan.mode === 'delta-handoff') {
            yield emitReasoning(`[2AnyCode · 跨家增量接力] 已恢复 ${account.displayName} 原生会话，仅补发缺席期间增量上下文。\n`)
          } else if (plan.mode === 'full-handoff') {
            yield emitReasoning(`[2AnyCode · 跨家交接] 首次切入 ${account.displayName}，已自动同步前序对话与 Git 基线。\n`)
          }

          const mcpQueue = []
          let mcpWake = null
          const bridge = new ReverseMcpBridge({
            serverName: 'dsh',
            tools: options.tools,
            onToolCall: (call) => {
              mcpQueue.push(call)
              if (mcpWake) { const fn = mcpWake; mcpWake = null; fn() }
            },
          })
          const ep = await (async () => {
            try {
              return await bridge.start()
            } catch (err) {
              return { error: err }
            }
          })()
          if (ep?.error) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: { message: `2AnyCode: 反向 MCP 审批桥启动失败：${ep.error?.message || ep.error}`, code: 'mcp-bridge' },
              },
            }
            await bridge.close().catch(() => {})
            return
          }
          yield emitReasoning(`[2AnyCode · 反向 MCP 审批桥] 已挂载本地鉴权桥 (${ep.url})，工具与审批回到 DSH 原生卡片。\n`)

          const iterator = acpPool.streamTurn({
            account,
            model: modelId,
            prompt: plan.prompt,
            fallbackFullPrompt: plan.fallbackFullPrompt,
            images: imageBlocks,
            cwd,
            resumeId: plan.resumeId,
            mcpServers: [ep],
            signal: options.signal,
          })[Symbol.asyncIterator]()

          state = {
            bridge,
            iterator,
            mcpQueue,
            waitMcp: () => new Promise((r) => { mcpWake = r }),
            nextAcpPromise: null,
            pendingCallIds: [],
            nativeSessionId,
            plan,
            cwd,
            cleanup: async () => {
              await bridge.close().catch(() => {})
              try { await iterator.return?.() } catch {}
            },
          }
        }

        let pausedForTools = false
        try {
          while (true) {
            if (state.mcpQueue.length > 0) {
              // 25ms micro-batch window to collect parallel tool calls into one DSH turn.
              await new Promise((r) => setTimeout(r, 25))
              const batch = state.mcpQueue.splice(0, state.mcpQueue.length)
              state.pendingCallIds = batch.map((c) => c.id)
              for (const call of batch) {
                const idx = nextBlockIndex++
                const argJson = JSON.stringify(call.arguments ?? {})
                yield { type: 'block-start', index: idx, blockType: 'tool-call' }
                yield { type: 'tool-call-delta', index: idx, id: call.id, name: call.name, arguments: argJson }
                yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: call.id, name: call.name, input: call.arguments ?? {} } }
              }
              state.nativeSessionId = nativeSessionId
              activeBridges.set(bridgeKey, state)
              pausedForTools = true
              yield {
                type: 'finish',
                reason: { kind: 'tool-calls' },
                replayState: {
                  response: {
                    provider: routeId,
                    model: modelId,
                    accountId: account.id,
                    sessionId: nativeSessionId || null,
                    handoffMode: state.plan.mode,
                  },
                },
              }
              return
            }

            if (!state.nextAcpPromise) {
              state.nextAcpPromise = state.iterator.next()
            }
            const winner = await Promise.race([
              state.nextAcpPromise.then((r) => ({ src: 'acp', r })),
              state.waitMcp().then(() => ({ src: 'mcp' })),
            ])
            if (winner.src === 'mcp') continue

            state.nextAcpPromise = null
            if (winner.r.done) break
            const event = winner.r.value
            if (event.kind === 'session' && event.sessionId) nativeSessionId = event.sessionId
            else if (event.kind === 'reasoning' && event.text) yield emitReasoning(event.text)
            else if (event.kind === 'text' && event.text) { textSeen = true; yield emitText(event.text) }
            else if (event.kind === 'usage' && event.usage) usage = event.usage
            else if (event.kind === 'hazard') {
              try { store.tripCircuit(account.id, { kind: event.hazardKind, reason: event.reason }) } catch {}
              errEvt = {
                code: `circuit-${event.hazardKind}`,
                message: `账号 "${account.displayName}" 触发 ${event.hazardKind} 首轮熔断保护（${event.reason}），已立刻中止以防封号。`,
              }
            } else if (event.kind === 'error') {
              errEvt = event
            }
          }
        } finally {
          if (!pausedForTools) {
            activeBridges.delete(bridgeKey)
            await state.cleanup().catch(() => {})
          }
        }
      } else {
        // --- Direct Official CLI Mode (fast, zero approval popups, CLI sandbox) ---
        if (plan.mode === 'delta-handoff') {
          yield emitReasoning(`[2AnyCode · 跨家增量接力] 已恢复 ${account.displayName} 原生会话，仅补发缺席期间增量上下文。\n`)
        } else if (plan.mode === 'full-handoff') {
          yield emitReasoning(`[2AnyCode · 跨家交接] 首次切入 ${account.displayName}，已自动同步前序对话与 Git 基线。\n`)
        }

        const stream =
          driver?.transport === 'acp'
            ? acpPool.streamTurn({
                account,
                model: modelId,
                prompt: plan.prompt,
                fallbackFullPrompt: plan.fallbackFullPrompt,
                images: imageBlocks,
                cwd,
                resumeId: plan.resumeId,
                mcpServers: [],
                signal: options.signal,
              })
            : streamCliTurn({
                account,
                model: modelId,
                prompt: plan.prompt,
                cwd,
                resumeId: plan.resumeId,
                images: imageBlocks,
                imagePaths: imageBlocks.map((b) => b.hostPath).filter(Boolean),
                signal: options.signal,
              })

        try {
          for await (const event of stream) {
            if (event.kind === 'session' && event.sessionId) {
              nativeSessionId = event.sessionId
            } else if (event.kind === 'reasoning' && event.text) {
              yield emitReasoning(event.text)
            } else if (event.kind === 'text' && event.text) {
              textSeen = true
              yield emitText(event.text)
            } else if (event.kind === 'usage' && event.usage) {
              usage = event.usage
            } else if (event.kind === 'hazard') {
              try { store.tripCircuit(account.id, { kind: event.hazardKind, reason: event.reason }) } catch {}
              errEvt = {
                code: `circuit-${event.hazardKind}`,
                message: `账号 "${account.displayName}" 触发 ${event.hazardKind} 首轮熔断保护（${event.reason}），已立刻中止以防封号。`,
              }
            } else if (event.kind === 'error') {
              errEvt = event
            }
          }
        } catch (streamErr) {
          errEvt = { code: 'stream-failed', message: `2AnyCode: ${streamErr?.message || streamErr}` }
        }
      }

      if (usage) yield { type: 'usage', usage }

      // Terminal error/hazard/abort ALWAYS takes precedence over partial textSeen; never commit cursor!
      if (errEvt) {
        yield {
          type: 'finish',
          reason: {
            kind: errEvt.code === 'aborted' ? 'aborted' : 'error',
            failure: { message: String(errEvt.message || errEvt.code || 'CLI error'), code: String(errEvt.code || 'cli') },
          },
        }
        return
      }

      if (!textSeen) {
        yield {
          type: 'finish',
          reason: { kind: 'error', failure: { message: 'CLI 未输出任何文本回复', code: 'empty' } },
        }
        return
      }

      // Advance Delta Handoff cursor ONLY after a successful turn. A cursor write failure must
      // not turn a delivered answer into a failed turn — log it and let the next turn re-sync.
      if (!isAuxPurpose && nativeSessionId) {
        try {
          ledger.commit(dshSessionId, routeId, account.id, cwd, {
            nativeSessionId,
            consumedCount: plan.nextConsumedCount,
            model: modelId,
          })
        } catch (err) {
          try { ctx.logger?.warn?.(`dsh-2anycode: handoff cursor write failed: ${err?.message || err}`) } catch {}
        }
      }

      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: {
          response: {
            provider: routeId,
            model: modelId,
            accountId: account.id,
            sessionId: nativeSessionId || null,
            handoffMode: plan.mode,
          },
        },
      }
    },
  }

  // Hot-sync adapter routes with DSH's LLM registry (zero restart!).
  let registration = null
  let registeredRoutes = []
  let registeredSignature = ''
  function syncRegistrations() {
    const driverRoutes = store.driverRoutes()
    const nextRoutes = driverRoutes.map((r) => r.routeId)
    // A route id stays stable across account switches and preset changes, but the group name
    // and the model list behind it do not — so replace() must fire on those too, otherwise the
    // picker keeps showing the previous account until DSH restarts.
    const signature = driverRoutes
      .map((r) => `${r.routeId}:${r.account.id}:${store.effectiveModels(r.account).map((m) => m.id).join(',')}`)
      .join('|')
    const sameRoutes =
      nextRoutes.length === registeredRoutes.length &&
      nextRoutes.every((r, i) => r === registeredRoutes[i])
    if (sameRoutes && signature === registeredSignature) return

    try {
      if (nextRoutes.length === 0) {
        if (registration) {
          registration()
          registration = null
        }
      } else if (!registration) {
        registration = ctx.llm.registerAdapter(nextRoutes, adapter)
      } else if (typeof registration.replace === 'function') {
        registration.replace(nextRoutes)
      } else {
        registration()
        registration = ctx.llm.registerAdapter(nextRoutes, adapter)
      }
      registeredRoutes = nextRoutes
      registeredSignature = signature
      ctx.logger?.info?.(`dsh-2anycode: synced routes [${nextRoutes.join(', ')}]`)
    } catch (err) {
      ctx.logger?.warn?.(`dsh-2anycode: route sync failed: ${err?.message || err}`)
    }
  }

  // Optional one-click subagent tool sync (`2any_<id>`) for accounts with `registerSubagent: true`.
  const subagentDisposers = new Map()
  let toolsService = null
  function syncSubagentTools() {
    if (!toolsService || typeof toolsService.register !== 'function') return
    const wanted = new Map(
      store
        .enabled()
        .filter((a) => a.registerSubagent)
        .map((a) => [`2any_${a.id.replace(/[^a-z0-9_]/gi, '_')}`, a]),
    )
    for (const [toolName, disposeTool] of subagentDisposers.entries()) {
      if (!wanted.has(toolName)) {
        try { disposeTool() } catch {}
        subagentDisposers.delete(toolName)
      }
    }
    for (const [toolName, acct] of wanted.entries()) {
      if (subagentDisposers.has(toolName)) continue
      try {
        const d = toolsService.register({
          name: toolName,
          description: `将任务委派给 2AnyCode 原生订阅账号「${acct.displayName}」(${acct.driver}) 执行并返回结果。`,
          inputSchema: {
            type: 'object',
            properties: {
              prompt: { type: 'string', description: '要交给该订阅 CLI 完成的具体任务说明' },
              model: { type: 'string', description: '可选模型 ID，留空使用该账号默认模型' },
            },
            required: ['prompt'],
          },
          execute: async (args, exec) => {
            const targetModel = args?.model || store.effectiveModels(acct)[0]?.id || acct.models[0]?.id || 'default'
            let out = ''
            let fail = ''
            for await (const chunk of adapter.stream({
              provider: acct.routeId,
              accountId: acct.id, // target THIS account even when it is not the driver's active one
              model: targetModel,
              sessionId: exec?.agent?.session?.id ? `${exec.agent.session.id}::sub::${acct.id}` : `sub::${acct.id}`,
              messages: [{ role: 'user', content: String(args?.prompt || '') }],
              signal: exec?.signal,
            })) {
              if (chunk.type === 'text-delta') out += chunk.text
              if (chunk.type === 'finish' && chunk.reason?.kind !== 'stop') {
                fail = chunk.reason?.failure?.message || chunk.reason?.kind || 'failed'
              }
            }
            if (fail && !out) return { ok: false, error: fail }
            return { ok: true, account: acct.displayName, output: out }
          },
        })
        if (typeof d === 'function') subagentDisposers.set(toolName, d)
      } catch (err) {
        ctx.logger?.warn?.(`dsh-2anycode: register tool ${toolName} failed: ${err?.message || err}`)
      }
    }
  }

  try {
    ctx.inject?.(['tools'], (scope) => {
      try {
        toolsService = scope.tools
        syncSubagentTools()
        scope.effect?.(() => () => {
          for (const disposeTool of subagentDisposers.values()) {
            try { disposeTool() } catch {}
          }
          subagentDisposers.clear()
          toolsService = null
        })
      } catch (err) {
        try { ctx.logger?.warn?.(`dsh-2anycode: tools service sync failed: ${err?.message || err}`) } catch {}
        toolsService = null
      }
    })
  } catch {}

  try { store.syncClaudeModels() } catch {}

  const unsubStore = store.onChange(() => {
    syncRegistrations()
    syncSubagentTools()
  })
  syncRegistrations()

  async function handleApiRequest(request) {
    const headers = { 'cache-control': 'no-store' }

    const readBody = async () => {
      try { return await request.json() } catch { return {} }
    }

    try {
      const url = new URL(request.url, 'http://127.0.0.1')
      const sub = url.pathname.slice(API_BASE.length) || '/'

      if (request.method === 'GET' && (sub === '/state' || sub === '/')) {
        try { store.syncClaudeModels() } catch {}
        const accounts = store.publicList()
        const drivers = Object.values(DRIVERS).map((d) => ({
          ...d,
          available: isCommandAvailable(d.id),
        }))
        return Response.json(
          {
            ok: true,
            version: PKG_VERSION,
            dataDir,
            accounts,
            active: store.activeMap(),
            favorites: store.favoritesMap(),
            drivers,
            permissionModes: PERMISSION_MODES,
            scanPreview: scanAllImportSources({ existingAccounts: accounts }),
          },
          { status: 200, headers },
        )
      }

      if (request.method === 'POST' && sub === '/accounts') {
        const body = await readBody()
        let saved = store.upsert(body)
        if (saved.driver === 'claude' && (!Array.isArray(body?.models) || body.models.length === 0)) {
          try { store.syncClaudeModels(saved.id) } catch {}
          saved = store.getById(saved.id) || saved
        }
        return Response.json(
          { ok: true, account: AccountStore.publicAccount(saved), accounts: store.publicList() },
          { status: 200, headers },
        )
      }

      if (request.method === 'POST' && sub === '/accounts/favorites') {
        const body = await readBody()
        const driver = String(body?.driver || '')
        if (!DRIVERS[driver]) return Response.json({ ok: false, message: '未知的 driver' }, { status: 400, headers })
        const favorites = store.setFavorites(driver, body?.ids)
        return Response.json(
          { ok: true, driver, favorites: store.favoritesMap(), accounts: store.publicList() },
          { status: 200, headers },
        )
      }

      if (request.method === 'POST' && sub === '/accounts/activate') {
        const body = await readBody()
        const activated = store.setActive(body?.id || body?.routeId)
        return Response.json(
          { ok: Boolean(activated), active: store.activeMap(), accounts: store.publicList() },
          { status: activated ? 200 : 404, headers },
        )
      }

      if (request.method === 'POST' && sub === '/accounts/delete') {
        const body = await readBody()
        const removed = store.remove(body?.id || body?.routeId)
        return Response.json({ ok: removed, accounts: store.publicList() }, { status: removed ? 200 : 404, headers })
      }

      if (request.method === 'POST' && sub === '/accounts/reset-circuit') {
        const body = await readBody()
        const ok = store.resetCircuit(body?.id || body?.routeId)
        return Response.json({ ok, accounts: store.publicList() }, { status: ok ? 200 : 404, headers })
      }

      if (request.method === 'POST' && sub === '/accounts/probe') {
        const body = await readBody()
        const account = store.getById(body?.id) || store.getByRouteId(body?.routeId)
        if (!account) return Response.json({ ok: false, message: '找不到该账号' }, { status: 404, headers })
        const driver = getDriver(account.driver)
        if (driver?.transport === 'acp') {
          const probe = await acpPool.probeAccount(account)
          if (probe.models.length > 0) {
            store.upsert({ ...account, models: probe.models })
          }
          return Response.json({ ok: true, probe, accounts: store.publicList() }, { status: 200, headers })
        }
        if (account.driver === 'claude') {
          const available = isCommandAvailable(account.driver, account.command)
          const discovered = discoverClaudeModels(account.profileDir)
          if (discovered.isCustom && discovered.models.length > 0) {
            // Probe is the explicit "re-sync from settings.json" action, so it overrides a
            // hand-edited model list (unlike the passive sync on /state).
            store.syncClaudeModels(account.id, { force: true })
          }
          const latest = store.getById(account.id) || account
          const message = !available
            ? '未找到 CLI 可执行文件'
            : discovered.isCustom
              ? `已从 settings.json 同步 ${latest.models.length} 个模型${discovered.baseUrl ? `（网关：${discovered.baseUrl}）` : ''}`
              : 'CLI 可执行文件已就绪'
          return Response.json(
            {
              ok: available,
              probe: { ok: available, models: latest.models, baseUrl: discovered.baseUrl || '', message },
              accounts: store.publicList(),
              favorites: store.favoritesMap(),
            },
            { status: 200, headers },
          )
        }
        const available = isCommandAvailable(account.driver, account.command)
        return Response.json(
          {
            ok: available,
            probe: { ok: available, models: account.models, message: available ? 'CLI 可执行文件已就绪' : '未找到 CLI 可执行文件' },
            accounts: store.publicList(),
          },
          { status: 200, headers },
        )
      }

      if (request.method === 'POST' && sub === '/accounts/status') {
        const body = await readBody()
        const account = store.getById(body?.id) || store.getByRouteId(body?.routeId)
        if (!account) return Response.json({ ok: false, message: '找不到该账号' }, { status: 404, headers })
        const status = await checkAccountStatus(account)
        return Response.json({ ok: true, status }, { status: 200, headers })
      }

      if (request.method === 'POST' && sub === '/import/scan') {
        const scanPreview = scanAllImportSources({ existingAccounts: store.list() })
        return Response.json({ ok: true, scanPreview }, { status: 200, headers })
      }

      if (request.method === 'POST' && sub === '/import/apply') {
        const body = await readBody()
        const imported = importCandidates(store, body?.ids)
        return Response.json(
          {
            ok: true,
            imported,
            accounts: store.publicList(),
            scanPreview: scanAllImportSources({ existingAccounts: store.list() }),
          },
          { status: 200, headers },
        )
      }

      return Response.json({ ok: false, message: `unknown route: ${request.method} ${sub}` }, { status: 404, headers })
    } catch (err) {
      return Response.json({ ok: false, message: String(err?.message || err) }, { status: 500, headers })
    }
  }

  // Register REST routes if DSH exposes `connection.fetch`
  try {
    ctx.inject?.(['connection'], (scope) => {
      // This callback runs when the service becomes available, outside the try around it —
      // an API rename/removal in a future DSH must degrade to "no settings API", never to
      // an uncaught exception that marks the whole plugin as Problem.
      try {
        const register = scope.connection?.fetch?.register
        if (typeof register !== 'function') {
          try { ctx.logger?.warn?.(`dsh-2anycode: connection.fetch.register unavailable; settings API disabled`) } catch {}
          return
        }
        const routes = [
          { path: `${API_BASE}/state`, methods: ['GET'] },
          { path: `${API_BASE}/accounts`, methods: ['POST'] },
          { path: `${API_BASE}/accounts/activate`, methods: ['POST'] },
          { path: `${API_BASE}/accounts/favorites`, methods: ['POST'] },
          { path: `${API_BASE}/accounts/delete`, methods: ['POST'] },
          { path: `${API_BASE}/accounts/reset-circuit`, methods: ['POST'] },
          { path: `${API_BASE}/accounts/probe`, methods: ['POST'] },
          { path: `${API_BASE}/accounts/status`, methods: ['POST'] },
          { path: `${API_BASE}/import/scan`, methods: ['POST'] },
          { path: `${API_BASE}/import/apply`, methods: ['POST'] },
        ]
        for (const r of routes) {
          const disposer = () =>
            register.call(scope.connection.fetch, {
              path: r.path,
              methods: r.methods,
              requestBody: 'buffered',
              fetch: (request) => handleApiRequest(request),
            })
          if (typeof scope.effect === 'function') scope.effect(disposer)
          else disposer()
        }
      } catch (err) {
        try { ctx.logger?.warn?.(`dsh-2anycode: could not register HTTP routes: ${err?.message || err}`) } catch {}
      }
    })
  } catch (err) {
    try { ctx.logger?.warn?.(`dsh-2anycode: could not register HTTP routes: ${err?.message || err}`) } catch {}
  }

  const dispose = () => {
    unsubStore()
    if (registration) {
      try { registration() } catch {}
      registration = null
    }
    acpPool.disposeAll()
    for (const s of activeBridges.values()) s.cleanup?.().catch(() => {})
    activeBridges.clear()
    for (const disposeTool of subagentDisposers.values()) {
      try { disposeTool() } catch {}
    }
    subagentDisposers.clear()
  }

  ctx.effect?.(() => dispose)

  return { store, ledger, acpPool, adapter, syncRegistrations, handleApiRequest, dispose }
}

export function apply(ctx, config = {}) {
  return createHostRuntime(ctx, config)
}

function extractToolResultsFromMessages(messages) {
  const map = new Map()
  if (!Array.isArray(messages)) return map
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    if (m.role === 'tool' && typeof m.toolCallId === 'string') {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      map.set(m.toolCallId, { content, isError: Boolean(m.isError) })
    }
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'tool-result' || b.type === 'tool_result') {
          const id = b.toolCallId || b.tool_use_id || b.id
          if (typeof id === 'string') {
            const raw = b.result ?? b.output ?? b.content ?? ''
            const content = typeof raw === 'string' ? raw : JSON.stringify(raw)
            map.set(id, { content, isError: Boolean(b.isError || b.is_error) })
          }
        }
      }
    }
  }
  return map
}

function guessMime(filePath) {
  const lower = String(filePath).toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return 'image/png'
}
