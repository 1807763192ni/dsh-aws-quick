/**
 * Browser sign-in for the bridge, run from DSH.
 *
 * The bridge's own `login` command is an interactive foreground command. This
 * runs the same OAuth step non-interactively: it starts the bridge's sign-in,
 * hands the URL to the user, and waits for the loopback callback. Pasting a
 * localhost address from a browser on another machine is not supported here —
 * that flow needs a terminal, and the plugin says so instead of half-doing it.
 *
 * Implemented over the bridge package's own modules so the device code, PKCE
 * and token exchange stay in one place instead of being reimplemented here.
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bridgeDir } from './bridge.js'

/**
 * Open a URL in the desktop's default browser.
 *
 * `cmd /c start` needs an empty title argument, or it treats a quoted URL as
 * the window title and opens nothing. Detached and unreffed so the browser
 * outlives this process and the sign-in does not hold it open.
 */
export function openInBrowser(url) {
  const [command, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]]
  try {
    spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
      .on('error', () => {})
      .unref()
  } catch {}
}

/**
 * Import one module out of the bridge package.
 *
 * By file URL rather than by bare specifier: the bridge's `exports` map
 * publishes only its plugin entry, so its internal modules are reachable
 * only as files. The directory comes from bridge.js, which walks
 * `node_modules` because a profile hoists the dependency.
 */
function bridgeModule(...segments) {
  return import(pathToFileURL(join(bridgeDir(), ...segments)).href)
}

/**
 * Begin a sign-in and open the URL for the user.
 *
 * @param options.enterprise - sign in against an IAM Identity Center tenant.
 * @param options.region - that tenant's AWS region.
 * @param options.onUrl - called with the sign-in page URL, to show the user.
 * @param options.open - opens a URL in a browser; defaults to the OS opener.
 * @param options.signal - aborts the sign-in: its loopback server closes and
 *   the wait settles as a failure, so a closed browser tab does not leave the
 *   flow hanging for the rest of the timeout.
 * @returns the sign-in outcome plus the URL that was opened.
 */
export async function beginSignIn({ enterprise = false, region = '', onUrl = () => {}, open = openInBrowser, signal } = {}) {
  const connect = await bridgeModule('plugin', 'login.mjs')
  const settingsModule = await bridgeModule('plugin', 'settings.mjs')

  const provider = enterprise ? 'enterprise' : 'social'
  const started = await connect.browserSignIn({ provider, region }, settingsModule.settings({ login_timeout: '10m' }), { signal })
  if (started.type === 'failed') throw new Error(started.error)

  // Publish the URL before waiting: a caller that only wants to show it (the
  // settings page) reads this, while the sign-in runs on.
  lastSignInUrl = started.url
  onUrl(started.url)
  open?.(started.url)

  const alive = setInterval(() => {}, 60_000)
  try {
    const result = await started.callback(undefined, { signal })
    if (signal?.aborted) {
      // The bridge's own abort message ("another sign-in was started") is
      // misleading for a user who just pressed cancel; report the real cause.
      const cancelled = new Error('sign-in cancelled')
      cancelled.cancelled = true
      throw cancelled
    }
    if (result?.type !== 'success') throw new Error(result?.error ?? 'the sign-in failed')
    const { type: _type, ...fields } = result
    return { ok: true, url: started.url, ...fields }
  } finally {
    clearInterval(alive)
    lastSignInUrl = ''
  }
}

/** The URL of a sign-in in flight, for a caller that wants to show it now. */
let lastSignInUrl = ''
export const peekSignInUrl = () => lastSignInUrl

/**
 * Persist what `beginSignIn()` returned, the way the bridge's own CLI does,
 * keeping the device id an existing account already had.
 *
 * Returns the account object that was written (the pool stores that shape),
 * not the path.
 */
export async function saveSignIn(fields) {
  const store = await bridgeModule('gateway', 'store.mjs')
  store.signedIn(fields)
  const written = JSON.parse(readFileSync(store.accountFile(), 'utf8'))
  return written
}
