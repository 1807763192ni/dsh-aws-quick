import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A fake bridge on a free port, and a temp bridge home that names it.
const bridge = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, name: 'magpie-aws-quick-bridge' }))
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve))
const bridgePort = bridge.address().port

const home = mkdtempSync(join(tmpdir(), 'aq-routes-'))
process.env.AWS_QUICK_BRIDGE_HOME = home
writeFileSync(join(home, 'config.json'), JSON.stringify({ port: bridgePort, apiKey: 'k' }))
writeFileSync(join(home, 'accounts.json'), JSON.stringify({
  accounts: [{ type: 'oauth', access: 'a', refresh: 'r', expires: 1, email: 'a@example.com', accountId: 'a@example.com' }],
  activeId: 'a@example.com',
}))

const { registerPoolRoutes } = await import('../src/routes.js')

const routes = new Map()
const registrations = []
const ctx = {
  logger: { info: () => {} },
  get: name => name === 'webServer' ? {
    register: ({ path, handler }) => {
      routes.set(path, handler)
      registrations.push(path)
      return () => routes.delete(path)
    },
  } : undefined,
}
let ensureBridgeCalls = 0
const disposers = registerPoolRoutes(ctx, { ensureBridge: async () => { ensureBridgeCalls += 1 } })
const prefix = '/plugins/dsh-aws-quick/'

async function call(route, { method = 'GET', body, headers = {}, peer = '127.0.0.1' } = {}) {
  const handler = routes.get(prefix + route)
  let status = 0
  let text = ''
  const request = {
    method,
    headers: { host: '127.0.0.1:64946', ...headers },
    socket: { remoteAddress: peer },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  const response = {
    writeHead: code => { status = code },
    end: chunk => { text = chunk ?? '' },
  }
  await handler(request, response)
  return { status, body: text ? JSON.parse(text) : null }
}

test('the settings routes are registered under the plugin prefix', () => {
  assert.deepEqual(registrations.sort(), [
    '/plugins/dsh-aws-quick/pool',
    '/plugins/dsh-aws-quick/pool/activate',
    '/plugins/dsh-aws-quick/pool/cancel',
    '/plugins/dsh-aws-quick/pool/login',
    '/plugins/dsh-aws-quick/pool/remove',
    '/plugins/dsh-aws-quick/settings',
  ].sort())
})

test('GET pool reports the account and revives the bridge hook', async () => {
  const before = ensureBridgeCalls
  const { status, body } = await call('pool')
  assert.equal(status, 200)
  assert.equal(body.accounts.length, 1)
  assert.equal(body.activeId, 'a@example.com')
  assert.equal(body.bridgeRunning, true)
  assert.equal(ensureBridgeCalls, before + 1)
})

test('a same-origin page is accepted; another local port is not', async () => {
  assert.equal((await call('pool', { headers: { origin: 'http://127.0.0.1:64946' } })).status, 200)

  const otherPort = await call('pool', { headers: { origin: 'http://127.0.0.1:64947' } })
  assert.equal(otherPort.status, 403)
  assert.match(otherPort.body.error, /cross-origin/)

  const remotePage = await call('pool', { headers: { origin: 'http://evil.example' } })
  assert.equal(remotePage.status, 403)
})

test('a non-loopback peer is refused', async () => {
  const { status } = await call('pool', { peer: '192.168.1.20' })
  assert.equal(status, 403)
})

test('wrong methods and unknown ids are answered cleanly', async () => {
  assert.equal((await call('pool', { method: 'POST' })).status, 405)
  assert.equal((await call('pool/activate', { method: 'POST', body: {} })).status, 400)

  const unknownActivate = await call('pool/activate', { method: 'POST', body: { id: 'nobody@example.com' } })
  assert.equal(unknownActivate.status, 404)

  const unknownRemove = await call('pool/remove', { method: 'POST', body: { id: 'nobody@example.com' } })
  assert.equal(unknownRemove.status, 404)
})

test('the context window setting can be read, written and validated', async () => {
  const initial = await call('settings')
  assert.equal(initial.status, 200)
  assert.equal(initial.body.contextWindow, 128000)
  assert.deepEqual({
    default: initial.body.defaultContextWindow,
    min: initial.body.minContextWindow,
    max: initial.body.maxContextWindow,
  }, { default: 128000, min: 32000, max: 1000000 })

  const saved = await call('settings', { method: 'POST', body: { contextWindow: 64000 } })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.contextWindow, 64000)
  assert.equal((await call('settings')).body.contextWindow, 64000)

  assert.equal((await call('settings', { method: 'POST', body: { contextWindow: 1000 } })).status, 400)
  const notNumber = await call('settings', { method: 'POST', body: { contextWindow: 'lots' } })
  assert.equal(notNumber.status, 400)
  assert.equal((await call('settings', { method: 'POST', body: {} })).status, 400)

  // Put the file back so the rest of the suite sees the default.
  assert.equal((await call('settings', { method: 'POST', body: { contextWindow: 128000 } })).status, 200)
})

test('disposing removes every route', () => {
  for (const dispose of disposers) dispose?.()
  assert.equal(routes.size, 0)
  bridge.close()
})
