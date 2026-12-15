import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// pool.js reads the bridge home at call time, so the env var can be set before
// the module is first used.
const home = mkdtempSync(join(tmpdir(), 'aq-pool-'))
process.env.AWS_QUICK_BRIDGE_HOME = home

const {
  activateAccount, listPool, readPool, reconcilePoolAtStartup, removeAccount, upsertAccount,
} = await import('../src/pool.js')

const account = (id, expires, access, refresh) => ({
  type: 'oauth', access, refresh, expires, email: id, accountId: id,
})
const write = (name, value) => writeFileSync(join(home, name), JSON.stringify(value))
const read = name => JSON.parse(readFileSync(join(home, name), 'utf8'))

const A1 = account('a@example.com', 1000, 'access-a1', 'refresh-a1')
const A2 = account('a@example.com', 9000, 'access-a2', 'refresh-a2')
const B1 = account('b@example.com', 1000, 'access-b1', 'refresh-b1')
const B2 = account('b@example.com', 9500, 'access-b2', 'refresh-b2')

test('startup reconcile keeps a token the bridge renewed before the restart', () => {
  write('accounts.json', { accounts: [A1, B1], activeId: 'a@example.com' })
  write('account.json', A2)
  reconcilePoolAtStartup()
  const pool = readPool()
  assert.equal(pool.accounts.find(a => a.email === 'a@example.com').access, 'access-a2')
  assert.equal(read('account.json').access, 'access-a2')
})

test('switching away harvests the live token and switching back restores the fresh one', () => {
  write('accounts.json', { accounts: [A2, B1], activeId: 'a@example.com' })
  write('account.json', A2)
  activateAccount('b@example.com')
  assert.equal(read('account.json').email, 'b@example.com')

  // The bridge renews B while it is active, then the user goes back to A.
  write('account.json', B2)
  activateAccount('a@example.com')
  assert.equal(read('account.json').access, 'access-a2')
  const pool = readPool()
  assert.equal(pool.accounts.find(a => a.email === 'b@example.com').access, 'access-b2')
})

test('upserting the same identity replaces it instead of duplicating', () => {
  write('accounts.json', { accounts: [A1], activeId: 'a@example.com' })
  upsertAccount(A2, { activate: true })
  const pool = readPool()
  assert.equal(pool.accounts.length, 1)
  assert.equal(pool.accounts[0].access, 'access-a2')
  assert.equal(pool.activeId, 'a@example.com')
})

test('removing the active account hands activity to the next one', () => {
  write('accounts.json', { accounts: [A1, B1], activeId: 'a@example.com' })
  write('account.json', A1)
  const view = removeAccount('a@example.com')
  assert.equal(view.activeId, 'b@example.com')
  assert.equal(read('account.json').email, 'b@example.com')
  assert.equal(listPool().accounts.length, 1)
})

test('the public list never carries tokens', () => {
  write('accounts.json', { accounts: [A1], activeId: 'a@example.com' })
  const view = listPool()
  assert.equal(view.accounts[0].id, 'a@example.com')
  for (const key of ['access', 'refresh', 'idToken', 'clientSecret']) assert.equal(key in view.accounts[0], false)
})
