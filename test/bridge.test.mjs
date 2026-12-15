import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bridgeBase, bridgeKey, bridgePort, waitForBridge } from '../src/bridge.js'

async function serve(handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('a server on the bridge port only counts when it names itself the bridge', async () => {
  const other = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, name: 'some-other-server' }))
  })
  try {
    assert.equal(await waitForBridge(other.base, 400), false)
  } finally {
    await other.close()
  }

  const real = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, name: 'magpie-aws-quick-bridge' }))
  })
  try {
    assert.equal(await waitForBridge(real.base, 2000), true)
  } finally {
    await real.close()
  }
})

test('the bridge address and key come from its config file', () => {
  const home = mkdtempSync(join(tmpdir(), 'aq-bridge-'))
  const saved = process.env.AWS_QUICK_BRIDGE_HOME
  process.env.AWS_QUICK_BRIDGE_HOME = home
  try {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ port: 18123, apiKey: '  sk-test  ' }))
    assert.equal(bridgePort(), 18123)
    assert.equal(bridgeKey(), 'sk-test')
    assert.equal(bridgeBase(), 'http://127.0.0.1:18123')

    writeFileSync(join(home, 'config.json'), JSON.stringify({ port: -1 }))
    assert.equal(bridgePort(), 18765)
    assert.equal(bridgeKey(), '')
  } finally {
    if (saved === undefined) delete process.env.AWS_QUICK_BRIDGE_HOME
    else process.env.AWS_QUICK_BRIDGE_HOME = saved
    rmSync(home, { recursive: true, force: true })
  }
})
