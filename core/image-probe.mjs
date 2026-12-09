/**
 * Live vision self-test for 2AnyCode.
 *
 * Generates a tiny solid-colour PNG in memory, sends it through the account's real
 * transport (agy → ACP `image` block, codex → `-i` temp file, claude → stream-json
 * base64 block) and asks the model what colour it is. This proves the whole image
 * path end-to-end — DSH attachment → plugin → official CLI — instead of trusting a
 * static `supportsImages` flag.
 *
 * Costs one small real turn on the user's own subscription, so it is opt-in.
 */
import { deflateSync } from 'node:zlib'

function crc32(buf) {
  let c = 0xffffffff
  for (let n = 0; n < buf.length; n += 1) {
    let x = (c ^ buf[n]) & 0xff
    for (let k = 0; k < 8; k += 1) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1
    c = x ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** Solid-colour PNG (default: red) as base64, no image library required. */
export function buildTestPng({ width = 160, height = 160, rgb = [220, 30, 30] } = {}) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1)
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      const o = row + 1 + x * 3
      raw[o] = rgb[0]
      raw[o + 1] = rgb[1]
      raw[o + 2] = rgb[2]
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolour
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return png.toString('base64')
}

const PROMPT = '这张图片是什么主色调？只回答颜色名称，最多两个字。'

function looksRed(text) {
  return /红|red|crimson|scarlet/i.test(String(text || ''))
}

/**
 * @param {{ account: object, acpPool: import('./acp-client.mjs').AcpPool, streamCliTurn: Function, timeoutMs?: number }} args
 */
export async function probeVision({ account, acpPool, streamCliTurn, timeoutMs = 120000 }) {
  const image = { data: buildTestPng(), mimeType: 'image/png' }
  const model = account.models?.[0]?.id
  const started = Date.now()
  let text = ''
  let error
  const timer = new AbortController()
  const kill = setTimeout(() => timer.abort(), timeoutMs)
  kill.unref?.()
  try {
    const transport = account.driver === 'agy' || account.driver === 'gemini' || account.driver === 'kimi'
      ? 'acp'
      : 'cli'
    const iterator = transport === 'acp'
      ? acpPool.streamTurn({ account, model, prompt: PROMPT, images: [image], cwd: process.cwd(), signal: timer.signal })
      : streamCliTurn({ account, model, prompt: PROMPT, images: [image], cwd: process.cwd(), signal: timer.signal })
    for await (const ev of iterator) {
      if (ev.kind === 'text') text += ev.text
      if (ev.kind === 'error') error = ev.message
      if (ev.kind === 'finish') break
    }
  } catch (err) {
    error = err?.message || String(err)
  } finally {
    clearTimeout(kill)
  }
  const answer = text.trim().slice(0, 60)
  return {
    ok: !error && looksRed(answer),
    answer,
    latencyMs: Date.now() - started,
    ...(error ? { error } : {}),
  }
}
