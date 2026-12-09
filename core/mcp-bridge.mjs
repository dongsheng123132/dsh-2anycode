/**
 * Optional Reverse MCP Bridge for 2AnyCode.
 *
 * Spins up an ephemeral loopback-only (127.0.0.1:0) Streamable-HTTP MCP server
 * protected by a 192-bit random bearer token. When attached to `agy acp` (with
 * `enabledTools: []` and `eagerMcpServers: ['dsh']`), DSH's own tools become
 * first-class tools inside the native CLI — so DSH's native approval cards,
 * file diffs, and tool history remain intact while inference stays 100% on the
 * official signed CLI binary.
 */
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { PKG_VERSION } from './version.mjs'

export class ReverseMcpBridge {
  constructor({ serverName = 'dsh', tools = [], onToolCall } = {}) {
    this.serverName = serverName
    this.token = randomBytes(24).toString('hex')
    this.tools = normalizeMcpTools(tools)
    this.onToolCall = onToolCall
    this.pending = new Map() // callId -> { resolve, reject, timer }
    this.server = null
    this.port = 0
  }

  updateTools(tools) {
    this.tools = normalizeMcpTools(tools)
  }

  async start() {
    if (this.server) return this.endpointConfig()
    this.server = createServer((req, res) => this.#handleHttp(req, res))
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject)
        resolve()
      })
    })
    const addr = this.server.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return this.endpointConfig()
  }

  endpointConfig() {
    return {
      name: this.serverName,
      type: 'http',
      url: `http://127.0.0.1:${this.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }],
    }
  }

  /** Deliver a DSH tool execution result back to the waiting CLI MCP request. */
  resolveToolCall(callId, { content, isError = false }) {
    const entry = this.pending.get(callId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.pending.delete(callId)
    const text = typeof content === 'string' ? content : JSON.stringify(content ?? '')
    entry.resolve({
      content: [{ type: 'text', text }],
      isError: Boolean(isError),
    })
    return true
  }

  rejectAll(reason = 'bridge closed') {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.resolve({
        content: [{ type: 'text', text: `[2AnyCode] ${reason}` }],
        isError: true,
      })
      this.pending.delete(id)
    }
  }

  async close() {
    this.rejectAll('session ended')
    if (!this.server) return
    const srv = this.server
    this.server = null
    await new Promise((resolve) => srv.close(() => resolve()))
  }

  async #handleHttp(req, res) {
    const auth = req.headers.authorization || ''
    if (auth !== `Bearer ${this.token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.method !== 'POST' || !String(req.url || '').startsWith('/mcp')) {
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'method not allowed' }))
      return
    }

    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let msg
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }))
      return
    }

    const reply = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }

    if (msg.method === 'initialize') {
      return reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: '2anycode-dsh-bridge', version: PKG_VERSION },
        },
      })
    }

    if (msg.method === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }

    if (msg.method === 'tools/list') {
      return reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: this.tools },
      })
    }

    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name || '')
      const rawArgs = msg.params?.arguments && typeof msg.params.arguments === 'object' ? { ...msg.params.arguments } : {}
      // Strip agy's synthetic `toolSummary` field for strict DSH schemas.
      delete rawArgs.toolSummary
      const callId = `2any_mcp_${randomUUID().slice(0, 12)}`

      if (typeof this.onToolCall !== 'function') {
        return reply({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: '[2AnyCode] DSH tool handler not attached' }], isError: true },
        })
      }

      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(callId)
          resolve({ content: [{ type: 'text', text: '[2AnyCode] DSH tool approval timed out' }], isError: true })
        }, 15 * 60 * 1000)
        timer.unref?.()
        this.pending.set(callId, { resolve, timer })
        this.onToolCall({ id: callId, name, arguments: rawArgs })
      })

      return reply({ jsonrpc: '2.0', id: msg.id, result })
    }

    return reply({
      jsonrpc: '2.0',
      id: msg.id ?? null,
      error: { code: -32601, message: `unsupported method: ${msg.method}` },
    })
  }
}

function normalizeMcpTools(dshTools) {
  if (!Array.isArray(dshTools)) return []
  return dshTools
    .filter((t) => t && typeof t.name === 'string' && t.name.length > 0)
    .map((t) => ({
      name: t.name,
      description: String(t.description || ''),
      inputSchema:
        t.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema
          : t.parameters && typeof t.parameters === 'object'
            ? t.parameters
            : { type: 'object', properties: {} },
    }))
}
