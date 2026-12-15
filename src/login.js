/**
 * Browser sign-in for the bridge, driven from DSH.
 *
 * The bridge's own `login` command already performs the whole OAuth exchange
 * and writes `account.json`. This starts that command as a child process and
 * reads what it prints, instead of importing the bridge's modules:
 *
 *   - the bridge is GPL-3.0 and this plugin is MIT. Running its documented CLI
 *     as a separate program keeps the two apart. Earlier versions imported
 *     `plugin/login.mjs` and `gateway/store.mjs` straight into this process,
 *     which made the "separate process, not linked" claim in the README false.
 *   - those modules are not part of the bridge's published `exports`; they are
 *     internal files that may be renamed between minor versions.
 *
 * The CLI is invoked with `--no-open` so this process decides when to open the
 * browser, and with piped stdio so its interactive "browser on another
 * computer?" prompt stays off.
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bridgeEntry, bridgeHome, nodeBinary } from './bridge.js'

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

/** The first URL the CLI prints is the sign-in page. */
export function signInUrlOf(text) {
  const match = /https?:\/\/[^\s"'<>]+/.exec(String(text ?? ''))
  return match ? match[0] : ''
}

/** The last non-empty line of the CLI's output, without its program prefix. */
export function errorLineOf(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ''
  return last.replace(/^magpie-aws-quick-bridge:\s*/, '')
}

/** The URL of a sign-in in flight, for a caller that wants to show it now. */
let lastSignInUrl = ''
export const peekSignInUrl = () => lastSignInUrl

/** The account the CLI just wrote. */
function readAccount() {
  const file = join(bridgeHome(), 'account.json')
  try {
    const account = JSON.parse(readFileSync(file, 'utf8'))
    if (account && typeof account === 'object' && account.access) return account
  } catch {}
  throw new Error(`the sign-in finished but ${file} could not be read`)
}

/**
 * Begin a sign-in by running the bridge CLI, and open the URL for the user.
 *
 * @param options.enterprise - sign in against an IAM Identity Center tenant.
 * @param options.region - that tenant's AWS region.
 * @param options.onUrl - called with the sign-in page URL, to show the user.
 * @param options.open - opens a URL in a browser; defaults to the OS opener.
 * @param options.signal - aborts the sign-in: the child is killed, which
 *   closes its loopback callback server and settles as a cancellation.
 * @param options.timeoutMs - how long to wait for the browser before killing
 *   the child; the CLI's own default is 30 minutes.
 * @param options.entry - the CLI file to run; tests point this elsewhere.
 * @returns the account fields the CLI wrote, plus the URL that was opened.
 */
export async function beginSignIn({
  enterprise = false,
  region = '',
  onUrl = () => {},
  open = openInBrowser,
  signal,
  timeoutMs = 10 * 60_000,
  entry = bridgeEntry(),
} = {}) {
  const cancelled = () => {
    const error = new Error('sign-in cancelled')
    error.cancelled = true
    return error
  }
  if (signal?.aborted) throw cancelled()

  const args = [entry, 'login', '--no-open']
  if (enterprise) args.push('--enterprise')
  if (region) args.push('--region', region)

  let child
  try {
    child = spawn(nodeBinary(), args, {
      cwd: dirname(entry),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // The bridge is a Node program; under the desktop build this process is
      // Electron, and the child needs the same Node mode the bridge server got.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
  } catch (error) {
    throw new Error(`cannot start the bridge sign-in: ${error.message}`)
  }

  let out = ''
  let url = ''
  let killed = false
  let timedOut = false

  const kill = () => {
    killed = true
    try { child.kill() } catch {}
  }
  const onAbort = () => kill()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)

  const feed = (chunk) => {
    out += chunk
    if (url !== '') return
    const found = signInUrlOf(out)
    if (found === '') return
    url = found
    lastSignInUrl = found
    onUrl(found)
    try { open?.(found) } catch {}
  }
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', feed)
  child.stderr?.on('data', feed)

  const exit = await new Promise((resolve) => {
    child.once('error', error => resolve({ error }))
    // `close` rather than `exit`: it fires once the pipes have drained, so the
    // last line (the error message, or "Signed in as ...") is already in `out`.
    child.once('close', (code, signalName) => resolve({ code, signalName }))
  })
  clearTimeout(timer)
  signal?.removeEventListener('abort', onAbort)
  lastSignInUrl = ''

  if (timedOut) {
    const minutes = timeoutMs / 60_000
    const span = minutes >= 1 ? `${Math.round(minutes)} minutes` : `${Math.max(1, Math.round(timeoutMs / 1000))} seconds`
    const error = new Error(`the sign-in was not completed within ${span}`)
    error.cancelled = true
    throw error
  }
  if (exit.error) throw new Error(`cannot start the bridge sign-in: ${exit.error.message}`)
  // A sign-in that completed just as the user pressed cancel is still a
  // success: the child wrote the account and exited 0.
  if (exit.code !== 0) {
    if (signal?.aborted || killed) throw cancelled()
    throw new Error(errorLineOf(out) || `the sign-in failed (exit ${exit.code ?? exit.signalName})`)
  }

  const account = readAccount()
  return { ok: true, url, ...account }
}
