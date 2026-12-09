/**
 * Regression tests for the DSH browser half (`adapters/dsh-plugin/client.js`).
 *
 * Why these exist: the settings page is registered through host-declared slots, and a wrong
 * slot name / key produces NO error anywhere — the plugin just never appears, which reads to
 * users as "it isn't installed". Host contract (0.2.2-rc.5,
 * @deepseek-ai/dsh-client-ui-plugin-manager/lib/types/client/slot-contract.d.ts):
 *   plugins.item          -> list, official plugin settings pages only (OCCUPIED)
 *   plugins.bundle.config -> keyed by the bundle's npm package name
 *   plugins.row.config    -> keyed by "<package name>#<row id>" as declared in cordis.patch.yml
 *
 * The client bundle is plain CJS-in-a-factory (window.__ModuleLoader__.load), so it is executed
 * here inside a vm context with a stubbed React and a recording slots registry.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const clientSrc = readFileSync(join(repo, 'adapters/dsh-plugin/client.js'), 'utf8')
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
const patchYml = readFileSync(join(repo, 'adapters/dsh-plugin/cordis.patch.yml'), 'utf8')

const ReactStub = {
  createElement: (tag, props, ...children) => ({ tag, props, children }),
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
  useMemo: (f) => f(),
  useCallback: (f) => f,
  Fragment: 'Fragment',
}

/** Materialize the client bundle exactly like the host module loader does. */
function loadClient() {
  let captured = null
  const warnings = []
  const sandbox = {
    window: { __ModuleLoader__: { load: (o) => { captured = o } } },
    console: { warn: (...a) => warnings.push(a.join(' ')) },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(clientSrc, sandbox)
  assert.ok(captured, 'client bundle must call window.__ModuleLoader__.load({ id, factory })')
  const mod = captured.factory((spec) => {
    if (spec === 'react') return ReactStub
    throw new Error(`unexpected require: ${spec}`)
  })
  assert.equal(typeof mod.apply, 'function', 'client bundle must export apply(ctx)')
  return { id: captured.id, mod, warnings }
}

/** A recording stand-in for the host's slots service. */
function makeHost({ throwOnInjectTimes = 0, noSlots = false } = {}) {
  const registrations = []
  const state = { injectCalls: 0 }
  const ctx = {
    inject(deps, cb) {
      state.injectCalls++
      const throwing = state.injectCalls <= throwOnInjectTimes
      const scope = {
        slots: noSlots ? null : {
          inject(name, factory) {
            if (throwing) throw new Error('slot not ready')
            return factory()
          },
          register(spec, component) {
            registrations.push({ spec, component })
            return () => {}
          },
        },
        effect(fn) {
          return fn()
        },
      }
      cb(scope)
    },
  }
  return { ctx, registrations, state }
}

test('client bundle id matches the package name (host boot graph keys on it)', () => {
  const { id } = loadClient()
  assert.equal(id, pkg.name)
})

test('settings UI mounts into the keyed bundle slot, not the official plugins.item slot', () => {
  const { mod } = loadClient()
  const host = makeHost()
  mod.apply(host.ctx)
  const names = host.registrations.map((r) => r.spec.name)
  assert.ok(!names.includes('plugins.item'), 'plugins.item is reserved for official plugin pages')
  assert.ok(names.includes('plugins.bundle.config'), 'bundle config must register plugins.bundle.config')
})

test('every registration is keyed exactly as the host contract requires', () => {
  const { mod } = loadClient()
  const host = makeHost()
  mod.apply(host.ctx)
  const bundle = host.registrations.find((r) => r.spec.name === 'plugins.bundle.config')
  assert.equal(bundle.spec.key, pkg.name, 'bundle slot key must be the npm package name')

  const rowId = patchYml.match(/-\s*insert:\s*\n\s*-\s*id:\s*(\S+)/)?.[1]
  assert.ok(rowId, 'cordis.patch.yml must declare an insert row id')
  const row = host.registrations.find((r) => r.spec.name === 'plugins.row.config')
  assert.equal(row.spec.key, `${pkg.name}#${rowId}`, 'row slot key must be <package>#<row id>')
  for (const r of host.registrations) assert.equal(typeof r.component, 'function')
})

test('client declares the package that declares those slots', () => {
  const inject = pkg.dsh?.client?.inject || []
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.ok(
    inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'),
    'slots are declared by dsh-client-ui-plugin-manager; without it the mount waits forever',
  )
})

test('a failed mount can retry on the same ctx instead of staying dark forever', () => {
  const { mod, warnings } = loadClient()
  const host = makeHost({ throwOnInjectTimes: 1 })
  mod.apply(host.ctx)
  assert.equal(host.registrations.length, 0)
  assert.ok(warnings.some((w) => w.includes('[2anycode] slot mount failed')), 'failure must be visible in console')
  mod.apply(host.ctx)
  assert.equal(host.registrations.length, 2, 'second attempt on the same ctx must mount')
})

test('missing slots service fails loudly-lite and leaves retry open', () => {
  const { mod } = loadClient()
  const host = makeHost({ noSlots: true })
  mod.apply(host.ctx)
  assert.equal(host.registrations.length, 0)
  const healthy = makeHost()
  mod.apply(healthy.ctx)
  assert.equal(healthy.registrations.length, 2)
})
