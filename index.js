/**
 * dsh-aws-quick — your own Amazon Quick subscription as a model provider.
 *
 * One Host plugin does three things, in this order:
 *   1. starts the local Quick bridge (a child process, from the dependency)
 *   2. registers a provider route against it through ctx.llm
 *   3. offers a tool so the user can sign in, and reports status
 *
 * No `@deepseek-ai/*` import appears anywhere in this package: a profile's
 * `node_modules` does not contain the harness packages, so such an import
 * fails at load time. See src/adapter.js for the same reasoning on the
 * adapter, which duck-types what the LLM registry calls.
 *
 * Nothing here writes the profile's configuration. Registering the route
 * through the pi-ai provider list would mean rewriting the user's other
 * routes; registering an adapter is additive and owns only its own route.
 */

import { QuickAdapter } from './src/adapter.js'
import { accountLabel, bridgeBase, bridgeKey, hasAccount, start, waitForBridge } from './src/bridge.js'
import { listPool, readPool, reconcilePoolAtStartup, activateAccount, accountIdOf } from './src/pool.js'
import { registerPoolRoutes, signInAndSave } from './src/routes.js'

export const name = 'dsh-aws-quick'
export const inject = ['llm']

const PROVIDER = 'aws-quick'
const LOG_PREFIX = '[aws-quick]'

/** Accepted settings, validated in `apply` (a StandardSchema is not required). */
const DEFAULTS = {
  provider: PROVIDER,
  displayName: 'Amazon Quick',
  manageBridge: true,
  baseURL: '',
  apiKey: '',
}

/**
 * The model-facing account tool.
 *
 * Exported separately from `apply` so tests can exercise it without starting a
 * bridge. The shape is what DSH's `ctx.tools.register()` accepts: schema plus
 * `execute`, and — since 0.2.2 at least — a mandatory `output` declaration
 * whose `schema` the returned JSON value must satisfy and whose `render` turns
 * that value into the content blocks the model sees. Registering a bare
 * { name, description, parameters, execute } throws "tool ... must declare
 * output { schema, render, presentationMeta? }" and leaves the tool absent
 * from the model's tool list, which is what happened before this was added.
 */
export function accountToolDefinition(api) {
  const { ensureBridge, endpoint, waitForBridge, hasAccount, accountLabel, settings, signInAndSave, listPool, log, lastError } = api
  return {
    name: 'aws_quick_account',
    description:
      'Check or start the Amazon Quick account sign-in for this machine. '
      + 'Call with action "status" to see whether an account is signed in and whether the bridge is running; '
      + 'call with action "sign_in" to open the Amazon Quick sign-in page in the browser. '
      + 'The sign-in call blocks until the user finishes in the browser, and returns the email it ended with. '
      + 'Use this when the user asks about their Quick account, or when a Quick model fails with a not-signed-in error.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'sign_in'],
          description: 'status reports the account; sign_in opens the browser sign-in and waits for it to finish.',
        },
        region: {
          type: 'string',
          description: 'AWS region of an IAM Identity Center tenant, for an organization account.',
        },
        enterprise: {
          type: 'boolean',
          description: 'Sign in against an IAM Identity Center tenant instead of a personal account.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          bridgeRunning: { type: 'boolean' },
          signedIn: { type: 'boolean' },
          account: { type: 'string' },
          provider: { type: 'string' },
          error: { type: 'string' },
          signInUrl: { type: 'string' },
          accounts: { type: 'number' },
        },
      },
      // The model reads the same JSON the tool returns, as one text block.
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(input) {
      if (input.action === 'status') {
        // A bridge that is still booting is not a failure: this is the call a
        // user makes precisely when something looks wrong, so give the boot
        // a moment (and start it if nothing did) before reporting.
        try { await Promise.race([ensureBridge(), new Promise(resolve => setTimeout(resolve, 1500))]) } catch {}
        // Report a bridge that never started instead of failing: this is the
        // call a user makes precisely when something looks wrong.
        let base
        try {
          base = endpoint().base
        } catch (error) {
          return {
            bridgeRunning: false,
            signedIn: hasAccount(),
            account: accountLabel(),
            provider: settings.provider,
            error: lastError() || error.message,
          }
        }
        const up = await waitForBridge(base, 1000)
        const status = {
          bridgeRunning: up,
          signedIn: hasAccount(),
          account: accountLabel(),
          provider: settings.provider,
        }
        const failure = lastError()
        if (failure) status.error = failure
        return status
      }
      // Sign-in needs a running bridge to complete against.
      await ensureBridge()
      // The sign-in flow and its single-flight guard live in routes.js, so
      // the settings page and this tool can never start two flows at once
      // (the bridge cancels the older one).
      try {
        const result = await signInAndSave({
          enterprise: input.enterprise === true,
          region: typeof input.region === 'string' ? input.region : '',
          log,
        })
        const signedIn = {
          signedIn: true,
          account: result.email || result.accountId || '',
          accounts: listPool().accounts.length,
        }
        if (typeof result.url === 'string' && result.url !== '') signedIn.signInUrl = result.url
        return signedIn
      } catch (error) {
        if (/another sign-in/i.test(String(error?.message ?? ''))) {
          throw new Error('a sign-in is already in progress; finish it in the settings page or wait for it to end, then try again')
        }
        throw error
      }
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] !== undefined) settings[key] = config[key]
  }
  if (typeof settings.provider !== 'string' || settings.provider === '') settings.provider = PROVIDER

  /** Resolved once the bridge is up; shared by concurrent turns. */
  let booting
  /** The child this plugin owns, when it started one. */
  let bridge
  /** The last boot failure, cleared by a successful start. */
  let lastError = ''

  const log = (text) => {
    const line = String(text ?? '').trimEnd()
    if (line) ctx.logger?.info?.(`${LOG_PREFIX} ${line}`)
  }

  function endpoint() {
    if (!settings.manageBridge) {
      const base = settings.baseURL || bridgeBase()
      return { base: base.replace(/\/+$/, ''), key: settings.apiKey || bridgeKey() }
    }
    if (!bridge) throw new Error('the Amazon Quick bridge is not running yet')
    return { base: bridge.base, key: bridgeKey() }
  }

  async function ensureBridge() {
    if (!settings.manageBridge) return
    // A handle whose child has died must not be reused: its port is gone, and
    // a cached promise would keep serving a dead bridge for the rest of the
    // process's life.
    if (bridge !== undefined && !bridge.alive()) {
      log('the bridge process died; starting a new one')
      try { bridge.stop?.() } catch {}
      bridge = undefined
      booting = undefined
    }
    booting ??= (async () => {
      try {
        bridge = await start({ ctx, log })
        lastError = ''
        ctx.logger?.info?.(`${LOG_PREFIX} bridge ready on ${bridge.base}`)
      } catch (error) {
        lastError = error.message
        bridge = undefined
        // A failed boot must be retried on the next request, not cached.
        booting = undefined
        throw error
      }
    })()
    return booting
  }

  // The bridge belongs to this plugin's lifetime: dispose stops the child.
  ctx.effect(() => () => { try { bridge?.stop() } catch {} })

  // Fold a hand-signed-in bridge account into the pool, so an install that
  // predates the pool keeps working without re-signing in.
  try { reconcilePoolAtStartup() } catch (error) { log(`pool reconcile failed: ${error.message}`) }

  /**
   * Current active account id, for the adapter's rotation bookkeeping: it
   * adds the account that just failed to its tried set.
   */
  function currentAccountId() {
    return readPool().activeId
  }

  /**
   * Switch to the next pooled account after a quota failure.
   *
   * `attempted` holds the ids already tried for this turn. The walk stops
   * once every account has been tried: a pool whose accounts are all out of
   * allowance must fail the turn instead of rotating forever.
   *
   * @returns true when a new account took over and the turn should retry.
   */
  async function rotateOnQuota({ attempted } = {}) {
    const pool = readPool()
    if (pool.accounts.length < 2) return false
    const tried = attempted ?? new Set()
    const currentId = pool.activeId
    const startIndex = pool.accounts.findIndex(a => accountIdOf(a) === currentId)
    for (let offset = 1; offset <= pool.accounts.length; offset++) {
      const candidate = pool.accounts[(startIndex + offset + pool.accounts.length) % pool.accounts.length]
      const id = accountIdOf(candidate)
      if (tried.has(id)) continue
      if (id === currentId) return false
      activateAccount(id)
      log(`quota reached on ${currentId || 'the active account'}; switched to ${id}`)
      return true
    }
    log('quota reached and every pooled account has been tried; leaving the failure to the user')
    return false
  }

  const adapter = new QuickAdapter({
    providerName: settings.displayName,
    getEndpoint: async () => {
      await ensureBridge()
      const resolved = endpoint()
      if (!resolved.key) throw new Error('the Amazon Quick bridge has no API key yet; open the bridge once')
      return resolved
    },
    currentAccountId,
    rotateOnQuota,
    // The attachment service owns the bytes an image block only points at.
    // Read lazily per stream; a missing service simply means no bytes yet.
    readImage: async (ref) => {
      const attachments = ctx.get?.('attachments')
      if (!attachments?.readImage) return null
      try {
        return await attachments.readImage(ref)
      } catch (error) {
        ctx.logger?.warn?.(`${LOG_PREFIX} could not read an image: ${error.message}`)
        return null
      }
    },
  })

  ctx.llm.registerAdapter([settings.provider], adapter)
  ctx.logger?.info?.(`${LOG_PREFIX} registered provider "${settings.provider}"`)

  // Boot eagerly so a first turn does not pay for the spawn.
  void ensureBridge().catch(error => {
    ctx.logger?.warn?.(`${LOG_PREFIX} bridge did not start: ${error.message}`)
  })

  // Settings page routes, when this host has a web server to mount them on.
  //
  // Waiting for the service instead of probing it once matters: at boot the
  // host plugin is applied before the HTTP server is necessarily up, so
  // `ctx.get('webServer')` there is empty and the routes never register — the
  // settings page then shows "HTTP 404" until someone disables and re-enables
  // the plugin. `ctx.inject` runs the mount as soon as the service exists (and
  // again if it is replaced), and stays silent on a host that has none.
  ctx.inject(['webServer'], (webCtx) => {
    try {
      const disposers = registerPoolRoutes(webCtx, { ensureBridge })
      if (Array.isArray(disposers)) {
        webCtx.effect(() => () => {
          for (const dispose of disposers) { try { dispose?.() } catch {} }
        })
        log('settings routes registered')
      }
    } catch (error) {
      log(`settings routes failed (host provider unaffected): ${error.message}`)
    }
  })

  // ---- the model-facing tool -------------------------------------------------

  ctx.inject(['tools'], (child) => {
    child.tools.register(accountToolDefinition({
      ensureBridge,
      endpoint,
      waitForBridge,
      hasAccount,
      accountLabel,
      settings,
      signInAndSave,
      listPool,
      log,
      lastError: () => lastError,
    }))
  })
}