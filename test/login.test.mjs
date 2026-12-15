import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// login.js reads the bridge home through bridge.js at call time.
const home = mkdtempSync(join(tmpdir(), 'aq-login-'))
process.env.AWS_QUICK_BRIDGE_HOME = home

const { beginSignIn, errorLineOf, peekSignInUrl, signInUrlOf } = await import('../src/login.js')

const script = (name, source) => {
  const file = join(home, name)
  writeFileSync(file, source)
  return file
}

const ok = script('ok.mjs', [
  "import { writeFileSync } from 'node:fs'",
  "import { join } from 'node:path'",
  "console.log('Sign in to Amazon Quick in the browser:\\n\\n  http://127.0.0.1:18080/start?state=abc\\n')",
  'setTimeout(() => {',
  "  writeFileSync(join(process.env.AWS_QUICK_BRIDGE_HOME, 'account.json'), JSON.stringify({ type: 'oauth', access: 'x', refresh: 'r', email: 'me@example.com', accountId: 'me@example.com' }))",
  "  console.log('Signed in as me@example.com')",
  '  process.exit(0)',
  '}, 50)',
].join('\n'))

const fail = script('fail.mjs',
  "console.error('magpie-aws-quick-bridge: Amazon Quick refused the sign-in')\nprocess.exit(1)\n")

const hang = script('hang.mjs', [
  "console.log('Sign in to Amazon Quick in the browser:\\n\\n  http://127.0.0.1:18080/start?state=hang\\n')",
  'setInterval(() => {}, 1000)',
].join('\n'))

test('parses the sign-in URL and the error line out of the CLI output', () => {
  const out = 'Sign in to Amazon Quick in the browser:\n\n  http://127.0.0.1:18080/start?state=abc\n'
  assert.equal(signInUrlOf(out), 'http://127.0.0.1:18080/start?state=abc')
  assert.equal(signInUrlOf('no url here'), '')
  assert.equal(errorLineOf('first line\nmagpie-aws-quick-bridge: Amazon Quick refused the sign-in\n'), 'Amazon Quick refused the sign-in')
})

test('a successful sign-in returns the account the CLI wrote and the URL it printed', async () => {
  const opened = []
  const result = await beginSignIn({ entry: ok, open: url => opened.push(url) })
  assert.equal(result.ok, true)
  assert.equal(result.email, 'me@example.com')
  assert.equal(result.url, 'http://127.0.0.1:18080/start?state=abc')
  assert.deepEqual(opened, ['http://127.0.0.1:18080/start?state=abc'])
  assert.equal(peekSignInUrl(), '')
})

test('a CLI failure surfaces its last message', async () => {
  await assert.rejects(beginSignIn({ entry: fail, open: () => {} }), /Amazon Quick refused the sign-in/)
})

test('aborting kills the sign-in and reports a cancellation', async () => {
  const controller = new AbortController()
  let url = ''
  const run = beginSignIn({
    entry: hang,
    open: () => {},
    signal: controller.signal,
    onUrl: seen => { url = seen; setTimeout(() => controller.abort(), 20) },
  })
  await assert.rejects(run, error => error.cancelled === true && /cancelled/.test(error.message))
  assert.match(url, /state=hang/)
  assert.equal(peekSignInUrl(), '')
})

test('an ignored sign-in times out and is killed', async () => {
  await assert.rejects(
    beginSignIn({ entry: hang, open: () => {}, timeoutMs: 300 }),
    error => error.cancelled === true && /not completed within/.test(error.message),
  )
})
