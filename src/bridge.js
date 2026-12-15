/**
 * Owns the Amazon Quick bridge as a child process.
 *
 * The bridge (magpie-aws-quick-bridge) is a dependency of this package, not a
 * copy of it: it is GPL-3.0 while this plugin is MIT, so it is executed in its
 * own process over its documented HTTP interface and never linked in.
 *
 * Everything outside `start()` is pure bookkeeping: where the bridge lives,
 * which port it listens on, how to reach it. `start()` is the only thing that
 * spawns, and it resolves once the bridge answers on /health.
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

/** Where the bridge keeps its own account and settings. */
export const bridgeHome = () => process.env.AWS_QUICK_BRIDGE_HOME || join(homedir(), '.aws-quick-bridge')

/**
 * The bridge package directory.
 *
 * Found by walking `node_modules` up from this package rather than assuming
 * `<plugin>/node_modules`: a profile hoists dependencies (`nodeLinker:
 * hoisted`), so the bridge usually lands beside the plugin, not inside it.
 * The bare-specifier resolve is tried first and fails only when the bridge's
 * `exports` map is consulted, so the candidate walk is the real answer.
 */
export function bridgeDir() {
  const candidates = [join(PACKAGE_ROOT, '..', 'node_modules', 'magpie-aws-quick-bridge')]
  try {
    // A resolvable subpath would be ideal; the bridge exports only its entry,
    // so this throws and the walk below decides.
    candidates.push(dirname(require.resolve('magpie-aws-quick-bridge')))
  } catch {}
  let dir = PACKAGE_ROOT
  for (let i = 0; i < 6; i++) {
    candidates.push(join(dir, 'node_modules', 'magpie-aws-quick-bridge'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'bin', 'cli.mjs'))) return candidate
  }
  throw new Error('the magpie-aws-quick-bridge dependency is not installed next to this plugin')
}

/** The CLI entry of the installed bridge dependency. */
export function bridgeEntry() {
  return join(bridgeDir(), 'bin', 'cli.mjs')
}

/**
 * The node that runs the bridge.
 *
 * DSH ships as an Electron app, so `process.execPath` is the Harness binary
 * running in Node mode — already on every machine that has DSH and needing no
 * separate install. ELECTRON_RUN_AS_NODE is what makes that mode work, and it
 * is already set in the Harness process; a child inherits it.
 */
export function nodeBinary(ctx) {
  return process.env.DSH_NODE_EXECUTABLE || process.execPath
}

/** The port the bridge listens on, read from the bridge's own config file. */
export function bridgePort() {
  try {
    const cfg = JSON.parse(readFileSync(join(bridgeHome(), 'config.json'), 'utf8'))
    if (Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536) return cfg.port
  } catch {}
  return 18765
}

/** The API key the bridge requires, or '' when it has not made one yet. */
export function bridgeKey() {
  try {
    const cfg = JSON.parse(readFileSync(join(bridgeHome(), 'config.json'), 'utf8'))
    if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim()) return cfg.apiKey.trim()
  } catch {}
  return ''
}

export const bridgeBase = () => `http://127.0.0.1:${bridgePort()}`

/** Whether a bridge account file holds a usable signed-in account. */
export function hasAccount() {
  try {
    const auth = JSON.parse(readFileSync(join(bridgeHome(), 'account.json'), 'utf8'))
    return auth?.type === 'oauth' && typeof auth.access === 'string' && auth.access !== ''
  } catch {
    return false
  }
}

/** A short description of who is signed in, for diagnostics. */
export function accountLabel() {
  try {
    const auth = JSON.parse(readFileSync(join(bridgeHome(), 'account.json'), 'utf8'))
    return auth?.email || auth?.accountId || ''
  } catch {
    return ''
  }
}

/**
 * One readiness check.
 *
 * The body has to name the bridge. A plain 200 is not enough: any other
 * program that happens to hold the port — a dev server, another app's proxy —
 * would otherwise be taken for the bridge and then fail every request with
 * unhelpful 404s. `/health` is unauthenticated, so this stays a single GET.
 */
async function healthy(base, signal) {
  try {
    const response = await fetch(`${base}/health`, { signal })
    if (!response.ok) return false
    const body = await response.json().catch(() => null)
    return body?.ok === true && body?.name === 'magpie-aws-quick-bridge'
  } catch {
    return false
  }
}

/**
 * Wait until `base` answers /health, or give up.
 * @returns true when the bridge is up.
 */
export async function waitForBridge(base, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return false
    if (await healthy(base, AbortSignal.any([AbortSignal.timeout(2000), ...(signal ? [signal] : [])]))) return true
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return false
}

/**
 * Spawn the bridge and wait for it to listen.
 *
 * The bridge is a foreground server: it stays up until killed. Its own
 * supervisor is deliberately NOT used here — DSH owns this child, restarts it
 * when it dies, and kills it on plugin unload, which is what a plugin-managed
 * process should do.
 *
 * @param options.log - sink for the bridge's stderr lines.
 * @returns a handle whose `stop()` ends the child.
 */
export async function start({ ctx, log = () => {}, signal } = {}) {
  const entry = bridgeEntry()
  if (!existsSync(entry)) throw new Error(`Amazon Quick bridge is not installed: ${entry}`)
  const base = bridgeBase()
  if (await healthy(base, AbortSignal.timeout(1500))) {
    // A bridge from a previous run is still listening. Reuse it rather than
    // fighting over the port; the caller's dispose does not own it then.
    log(`reusing the bridge already listening on ${base}`)
    // A reused bridge has no child to watch, so watch its port instead. The
    // caller checks `alive()` before every request and starts a fresh bridge
    // when it says no: without this probe a reused bridge that later died
    // would look alive forever, and every request would fail on transport
    // with nothing ever replacing it.
    let up = true
    const probe = setInterval(async () => {
      if (await healthy(base, AbortSignal.timeout(1500))) return
      up = false
      clearInterval(probe)
    }, 2500)
    probe.unref?.()
    return { base, owned: false, alive: () => up, stop: () => { clearInterval(probe) } }
  }
  const node = nodeBinary(ctx)
  const child = spawn(node, [entry, 'serve'], {
    cwd: dirname(entry),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', text => log(text))
  child.stderr?.on('data', text => log(text))
  let exited = false
  const exitedPromise = new Promise(resolve => child.once('exit', (code) => { exited = true; resolve(code) }))
  child.once('error', error => log(`bridge spawn failed: ${error.message}`))

  const up = await waitForBridge(base, 20000, signal)
  if (!up) {
    child.kill()
    const code = await Promise.race([exitedPromise, new Promise(resolve => setTimeout(() => resolve('timeout'), 3000))])
    throw new Error(`the Amazon Quick bridge did not start on ${base} (exit: ${code})`)
  }
  return {
    base,
    owned: true,
    /** Whether the child this handle owns is still running. */
    alive: () => !exited,
    stop: () => { try { child.kill() } catch {} },
  }
}
