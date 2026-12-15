import test from 'node:test'
import assert from 'node:assert/strict'
import { accountToolDefinition } from '../index.js'

/** A fake API surface; each test overrides what it needs. */
function api(overrides = {}) {
  return {
    ensureBridge: async () => {},
    endpoint: () => ({ base: 'http://127.0.0.1:1' }),
    waitForBridge: async () => true,
    hasAccount: () => true,
    accountLabel: () => 'me@example.com',
    settings: { provider: 'aws-quick' },
    signInAndSave: async () => ({ email: 'other@example.com', url: 'http://127.0.0.1:18080/start?state=x' }),
    listPool: () => ({ accounts: [{}, {}], activeId: 'me@example.com' }),
    log: () => {},
    lastError: () => '',
    ...overrides,
  }
}

test('the account tool declares the JSON-Schema/output/render contract DSH registers', () => {
  const tool = accountToolDefinition(api())
  assert.equal(tool.name, 'aws_quick_account')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'sign_in'])

  // ctx.tools.register() throws unless output carries schema + render.
  assert.equal(typeof tool.output, 'object')
  assert.equal(tool.output.schema.type, 'object')
  assert.equal(typeof tool.output.render, 'function')
  const rendered = tool.output.render({ action: 'status' }, { signedIn: true, account: 'me@example.com' })
  assert.deepEqual(rendered, [{ type: 'text', text: '{"signedIn":true,"account":"me@example.com"}' }])
  assert.equal(typeof tool.execute, 'function')
})

test('status returns a plain JSON value without undefined fields', async () => {
  const tool = accountToolDefinition(api())
  const value = await tool.execute({ action: 'status' })
  assert.deepEqual(value, {
    bridgeRunning: true,
    signedIn: true,
    account: 'me@example.com',
    provider: 'aws-quick',
  })
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
})

test('status reports an error when the bridge endpoint is not there yet', async () => {
  const tool = accountToolDefinition(api({
    endpoint: () => { throw new Error('the Amazon Quick bridge is not running yet') },
    hasAccount: () => false,
    accountLabel: () => '',
    lastError: () => '',
  }))
  const value = await tool.execute({ action: 'status' })
  assert.equal(value.bridgeRunning, false)
  assert.equal(value.signedIn, false)
  assert.equal(value.error, 'the Amazon Quick bridge is not running yet')
})

test('sign_in returns the account, the URL and the pool size', async () => {
  const tool = accountToolDefinition(api())
  const value = await tool.execute({ action: 'sign_in' })
  assert.deepEqual(value, {
    signedIn: true,
    account: 'other@example.com',
    accounts: 2,
    signInUrl: 'http://127.0.0.1:18080/start?state=x',
  })
})
