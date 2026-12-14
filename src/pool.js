/**
 * Multi-account pool for Amazon Quick.
 *
 * The bridge itself is single-account: it reads one `account.json`. A pool
 * therefore lives in this plugin (its own `accounts.json`), and "switching
 * account" means copying the chosen account into the bridge's `account.json`
 * — the bridge re-reads that file on its next request, so no restart is
 * needed.
 *
 * Each stored account keeps the same oauth fields the bridge writes, so it
 * can be dropped back in verbatim.
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { bridgeHome } from './bridge.js'

/** The pool file, next to the bridge's own config. */
export const poolFile = () => join(bridgeHome(), 'accounts.json')

/** The bridge's single-account file, which the pool swaps. */
export const bridgeAccountFile = () => join(bridgeHome(), 'account.json')

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/** Write a file atomically and readable by its owner only. */
function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  try { renameSync(tmp, path) } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

/** Stable id for an account: its email when it has one. */
export function accountIdOf(auth) {
  return String(auth?.email || auth?.accountId || auth?.actorArn || '').trim()
}

/** A short label for the account list. */
function labelOf(auth) {
  return String(auth?.email || auth?.displayName || auth?.accountId || 'Unknown account').trim()
}

/** The pool as an array, newest last. An absent file is an empty pool. */
export function readPool() {
  const doc = readJson(poolFile())
  if (!doc) return { accounts: [], activeId: '' }
  const accounts = Array.isArray(doc.accounts) ? doc.accounts.filter(a => a && accountIdOf(a)) : []
  return { accounts, activeId: typeof doc.activeId === 'string' ? doc.activeId : '' }
}

function writePool(pool) {
  mkdirSync(bridgeHome(), { recursive: true, mode: 0o700 })
  writeJson(poolFile(), pool)
}

/** The public view of one pooled account: no tokens. */
function view(auth) {
  const id = accountIdOf(auth)
  return {
    id,
    label: labelOf(auth),
    email: auth.email || '',
    accountId: auth.accountId || '',
    provider: auth.quickProvider || 'social',
    region: auth.region || '',
    expiresAt: typeof auth.expires === 'number' ? auth.expires : 0,
  }
}

/** The whole pool, without tokens. */
export function listPool() {
  const { accounts, activeId } = readPool()
  return {
    accounts: accounts.map(auth => ({ ...view(auth), active: accountIdOf(auth) === activeId })),
    activeId,
  }
}

/**
 * Fold a renewed token from the bridge's `account.json` back into the pool.
 *
 * The bridge renews the account it is using by rewriting `account.json`; the
 * pool only holds the copy written when that account was activated. Switching
 * accounts (or restarting DSH) would paste the older token back in, and if the
 * provider rotates refresh tokens the next renewal would fail with "sign in
 * again" for an account that was still fine. The live file is adopted whenever
 * it is at least as fresh as the pooled copy.
 *
 * @returns true when the pool changed and should be written.
 */
function harvest(pool, live) {
  if (!live || live.type !== 'oauth' || typeof live.access !== 'string' || live.access === '') return false
  const id = accountIdOf(live)
  if (!id) return false
  const index = pool.accounts.findIndex(a => accountIdOf(a) === id)
  if (index === -1) return false
  const kept = pool.accounts[index]
  const liveExpires = Number(live.expires) || 0
  const keptExpires = Number(kept.expires) || 0
  if (liveExpires < keptExpires) return false
  if (liveExpires === keptExpires && live.access === kept.access && live.refresh === kept.refresh) return false
  pool.accounts[index] = live
  return true
}

/**
 * Add or refresh one account, and make it active when asked.
 *
 * A sign-in produces the same fields the bridge writes to `account.json`.
 * Re-signing an identity already in the pool replaces it instead of adding a
 * duplicate. The caller decides whether this sign-in becomes the active one;
 * the default is yes, which is what "登录" means to a user.
 */
export function upsertAccount(auth, { activate = true } = {}) {
  const pool = readPool()
  const id = accountIdOf(auth)
  if (!id) throw new Error('the sign-in finished without an account identifier')
  const index = pool.accounts.findIndex(existing => accountIdOf(existing) === id)
  if (index === -1) pool.accounts.push(auth)
  else pool.accounts[index] = auth
  if (activate) pool.activeId = id
  writePool(pool)
  if (activate) syncActiveToBridge(auth)
  return { account: view(auth), activeId: pool.activeId }
}

/**
 * Make one pooled account the active one: the bridge reads `account.json`,
 * so the switch is a copy. The next request picks it up without a restart.
 */
export function activateAccount(id) {
  const pool = readPool()
  // Keep what the bridge renewed for the account we are leaving behind.
  harvest(pool, readJson(bridgeAccountFile()))
  const auth = pool.accounts.find(existing => accountIdOf(existing) === id)
  if (!auth) throw new Error(`no Amazon Quick account with id ${JSON.stringify(id)}`)
  pool.activeId = id
  writePool(pool)
  syncActiveToBridge(auth)
  return view(auth)
}

/**
 * Remove one account from the pool. Removing the active one hands activity to
 * the next remaining account, or clears the bridge account when none is left.
 */
export function removeAccount(id) {
  const pool = readPool()
  harvest(pool, readJson(bridgeAccountFile()))
  const index = pool.accounts.findIndex(existing => accountIdOf(existing) === id)
  if (index === -1) throw new Error(`no Amazon Quick account with id ${JSON.stringify(id)}`)
  pool.accounts.splice(index, 1)
  if (pool.activeId === id) {
    const next = pool.accounts[0]
    pool.activeId = next ? accountIdOf(next) : ''
    if (next) syncActiveToBridge(next)
    else try { rmSync(bridgeAccountFile(), { force: true }) } catch {}
  }
  writePool(pool)
  return listPool()
}

/** Copy one pooled account into the bridge's slot. */
export function syncActiveToBridge(auth) {
  mkdirSync(bridgeHome(), { recursive: true, mode: 0o700 })
  writeJson(bridgeAccountFile(), { ...auth, type: 'oauth' })
}

/**
 * Reconcile the bridge's `account.json` with the pool at startup.
 *
 * A signed-in bridge account that is not yet in the pool becomes a pooled
 * account — this is how an existing single-account install keeps working.
 * The pool's active account then wins and is written back to the bridge.
 */
export function reconcilePoolAtStartup() {
  const current = readJson(bridgeAccountFile())
  const pool = readPool()
  // A token the bridge renewed before this start is newer than the pooled
  // copy: adopt it before anything writes the pooled copy back.
  let dirty = harvest(pool, current)
  if (current?.type === 'oauth' && typeof current.access === 'string' && current.access !== '') {
    const id = accountIdOf(current)
    if (id && !pool.accounts.some(a => accountIdOf(a) === id)) {
      pool.accounts.push(current)
      if (!pool.activeId) pool.activeId = id
      dirty = true
    }
  }
  const active = pool.accounts.find(a => accountIdOf(a) === pool.activeId) ?? pool.accounts[0]
  if (active) {
    if (!pool.activeId) {
      pool.activeId = accountIdOf(active)
      dirty = true
    }
    if (dirty) writePool(pool)
    syncActiveToBridge(active)
  } else if (dirty) {
    writePool(pool)
  }
  return listPool()
}

/**
 * Which account a request should use, and a way to report that it failed.
 *
 * Rotation happens only on a quota failure: an account that is merely
 * erroring is not improved by trying a different one, and switching on every
 * error would drain every account on one broken request.
 */
export function describePool() {
  const { accounts, activeId } = readPool()
  return accounts.map(auth => ({ id: accountIdOf(auth), label: labelOf(auth), active: accountIdOf(auth) === activeId }))
}
