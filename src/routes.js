/**
 * Host-side HTTP routes for the settings page.
 *
 * The page is a browser document, so it cannot call the host's Cordis
 * services; these routes are the only bridge between them. Everything is
 * loopback-only: a browser on this machine reaches them, a page on another
 * origin cannot (checked below), and nothing binds beyond 127.0.0.1.
 *
 *   GET  /plugins/dsh-aws-quick/pool           the account list and bridge state
 *   POST /plugins/dsh-aws-quick/pool/login     begin a browser sign-in
 *   POST /plugins/dsh-aws-quick/pool/activate  make one pooled account active
 *   POST /plugins/dsh-aws-quick/pool/remove    drop one pooled account
 */

import { isIP } from 'node:net'
import { bridgeBase, bridgeKey, waitForBridge } from './bridge.js'
import {
  activateAccount, listPool, removeAccount, upsertAccount,
} from './pool.js'
import {
  DEFAULT_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW, readSettings, writeSettings,
} from './settings.js'

/** Base path all of this plugin's routes share. */
export const ROUTE_PREFIX = '/plugins/dsh-aws-quick'

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** Read a small JSON body; an absent body is an empty object. */
async function readBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('the request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  const value = JSON.parse(raw)
  return value && typeof value === 'object' ? value : {}
}

/** Whether this socket names a loopback peer. */
function peerIsLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  if (address === '::1') return true
  if (address.startsWith('::ffff:')) return isIP(address.slice(7)) === 4 && address.slice(7).startsWith('127.')
  return isIP(address) === 4 && address.startsWith('127.')
}

/**
 * Reject a request that is not from this machine, or that a browser carried
 * from another origin. Both checks matter: the socket check refuses a
 * remote peer, and the Origin check refuses a page served elsewhere that
 * makes the local browser issue the request (DNS rebinding / CSRF).
 *
 * The Origin check compares the whole authority (host and port) with the Host
 * header, not just the hostname: a page served from another local port is a
 * different origin, and being on 127.0.0.1 does not make it this settings page.
 * A request with no Origin header (curl, a same-origin navigation) passes the
 * first check and is allowed as the user's own tooling.
 */
function guard(req, res) {
  if (!peerIsLoopback(req)) {
    json(res, 403, { error: 'only a request from this machine is allowed' })
    return false
  }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '') {
    let same = false
    try {
      same = new URL(origin).host.toLowerCase() === String(req.headers.host ?? '').toLowerCase()
    } catch {}
    if (!same) {
      json(res, 403, { error: 'cross-origin requests are not allowed' })
      return false
    }
  }
  return true
}

/**
 * The one pending sign-in, or null.
 *
 * `{ promise, abort, url }`. The flow listens on a loopback URL and a browser
 * callback, so it can outlive the user's attention; the page must be able to
 * abandon it (closing the browser tab is a normal way to give up), and
 * starting a new one replaces the old flow instead of stacking behind it.
 */
let pending = null
/** The last sign-in failure, surfaced to the page until the next attempt. */
let lastSignInError = ''

/** Start a sign-in in the background; returns the URL to open. */
function startSignIn({ enterprise, region, log }) {
  // A second press means "try again", not "join the old attempt": the old
  // flow may be stuck on a callback that will never come.
  if (pending) pending.abort()
  // Starting over clears the previous attempt's message.
  lastSignInError = ''
  const controller = new AbortController()
  const job = (async () => {
    // A fresh module import each time keeps the sign-in helpers out of the
    // top-level import graph, so a missing bridge dependency does not take
    // the whole plugin down at load.
    const login = await import('./login.js')
    const result = await login.beginSignIn({
      enterprise: enterprise === true,
      region: typeof region === 'string' ? region : '',
      onUrl: url => log(`sign-in URL: ${url}`),
      signal: controller.signal,
    })
    // The bridge CLI wrote account.json; the pool keeps its own copy of the
    // same account fields.
    const { ok: _ok, url: _url, ...account } = result
    upsertAccount(account, { activate: true })
    lastSignInError = ''
    log(`signed in as ${account.email || account.accountId || 'unknown'}`)
    return result
  })()
  const entry = { promise: job, abort: () => controller.abort(), url: '' }
  pending = entry
  job.finally(() => { if (pending === entry) pending = null })
    .catch(error => {
      // An abort is the user's own cancel: not an error worth showing.
      if (!controller.signal.aborted) {
        lastSignInError = error?.message ?? String(error)
        log(`sign-in failed: ${lastSignInError}`)
      }
    })
  return job
}

/** Cancel whatever sign-in is in flight (loopback server closes). */
function cancelSignIn() {
  if (pending) pending.abort()
  pending = null
  lastSignInError = ''
}

/**
 * Start (or restart) a sign-in and save the result into the pool.
 *
 * This is the single sign-in entry point for the whole plugin: the settings
 * page route and the model-facing tool both call it, so the bridge's
 * one-flow-at-a-time rule is respected in one place — starting another
 * cancels the previous one rather than both fighting over the callback port.
 *
 * @returns a promise of the sign-in fields, resolving once the account is
 *   stored and active.
 */
export function signInAndSave({ enterprise = false, region = '', log = () => {} } = {}) {
  return startSignIn({ enterprise, region, log })
}

/**
 * Register the routes on the host web server.
 *
 * Rows are registered with `ctx.webServer.register`, so they disappear with
 * the plugin (the disposer is handed to `ctx.effect` by the caller).
 * @param ctx - the plugin context, used for `webServer` and logging.
 * @returns a disposer, or undefined when this host has no web server (a
 *   terminal-only deployment).
 */
export function registerPoolRoutes(ctx, hooks = {}) {
  // `ctx.webServer` is the service handed to an `inject(['webServer'], ...)`
  // child; `ctx.get` still works for a plain context.
  const webServer = ctx.webServer ?? ctx.get?.('webServer')
  if (!webServer) return undefined
  const log = message => ctx.logger?.info?.(`[aws-quick] ${message}`)

  const route = (path, methods) => {
    const dispose = webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/${path}`,
      handler: async (req, res) => {
        if (!guard(req, res)) return
        if (!methods.includes(req.method)) {
          json(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          await handle(path, req, res, log, hooks)
        } catch (error) {
          json(res, 500, { error: String(error?.message ?? error) })
        }
      },
    })
    return dispose
  }

  return [
    route('pool', ['GET']),
    route('pool/login', ['POST']),
    route('pool/cancel', ['POST']),
    route('pool/activate', ['POST']),
    route('pool/remove', ['POST']),
    route('settings', ['GET', 'POST']),
  ]
}

/** One route body. */
async function handle(name, req, res, log, hooks = {}) {
  if (name === 'pool') {
    // The page polls this route, so this is also where a dead bridge gets
    // revived: waiting for the plugin to notice on its next model request
    // would leave the settings page saying "not running" indefinitely.
    if (hooks.ensureBridge) {
      try {
        await Promise.race([hooks.ensureBridge(), new Promise(resolve => setTimeout(resolve, 1500))])
      } catch {}
    }
    const running = await waitForBridge(bridgeBase(), 1500)
    // The URL of a running sign-in, so a page that started polling before the
    // browser handoff finished still gets the link to show. The login route
    // only waits a few seconds for it; this covers the slower case.
    let signInUrl = ''
    if (pending !== null) {
      try {
        const login = await import('./login.js')
        signInUrl = login.peekSignInUrl()
      } catch {}
    }
    json(res, 200, {
      ...listPool(),
      bridgeRunning: running,
      bridge: { base: bridgeBase(), keyPresent: bridgeKey() !== '' },
      signInPending: pending !== null,
      signInUrl: signInUrl || undefined,
      signInError: lastSignInError || undefined,
    })
    return
  }

  if (name === 'settings') {
    const limits = {
      defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
      minContextWindow: MIN_CONTEXT_WINDOW,
      maxContextWindow: MAX_CONTEXT_WINDOW,
    }
    if (req.method === 'GET') {
      json(res, 200, { ...readSettings(), ...limits })
      return
    }
    const body = await readBody(req)
    if (body.contextWindow === undefined) return json(res, 400, { error: 'missing contextWindow' })
    try {
      const next = writeSettings({ contextWindow: Number(body.contextWindow) })
      log(`context window set to ${next.contextWindow}`)
      json(res, 200, { ...next, ...limits })
    } catch (error) {
      // An out-of-range value is the user's typo, not a fault of the host.
      json(res, 400, { error: String(error?.message ?? error) })
    }
    return
  }

  if (name === 'pool/cancel') {
    cancelSignIn()
    json(res, 200, { cancelled: true })
    return
  }

  if (name === 'pool/login') {
    const body = await readBody(req)
    const enterprise = body.enterprise === true
    const region = typeof body.region === 'string' ? body.region : ''
    // Launch, then answer as soon as the URL exists: a sign-in is interactive
    // and can take a minute, so the page learns about it by polling `pool`.
    const job = startSignIn({ enterprise, region, log })
    job.catch(() => {})
    const login = await import('./login.js')
    let url = ''
    for (let i = 0; i < 40 && url === ''; i++) {
      url = login.peekSignInUrl()
      if (url === '') await new Promise(resolve => setTimeout(resolve, 100))
    }
    json(res, 200, { started: true, url })
    return
  }

  if (name === 'pool/activate') {
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id : ''
    if (!id) return json(res, 400, { error: 'missing id' })
    // activateAccount already copies the chosen account into account.json.
    let account
    try {
      account = activateAccount(id)
    } catch (error) {
      // An id that is not in the pool is a stale page, not a server fault.
      return json(res, 404, { error: String(error?.message ?? error) })
    }
    json(res, 200, { ...listPool(), account })
    return
  }

  if (name === 'pool/remove') {
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id : ''
    if (!id) return json(res, 400, { error: 'missing id' })
    try {
      json(res, 200, removeAccount(id))
    } catch (error) {
      return json(res, 404, { error: String(error?.message ?? error) })
    }
    return
  }

  json(res, 404, { error: `no such route: ${name}` })
}
