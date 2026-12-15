/**
 * Plugin settings the user can change from the settings page.
 *
 * They live in the bridge's home directory, in a file of the plugin's own:
 * the bridge owns `config.json`, `account.json` and rewrites them, so writing
 * there would be overwritten. For now there is one setting — the effective
 * context window reported to DSH.
 *
 * The window is a compromise between the nominal model capacity (the bridge
 * publishes 1M) and what one Amazon Quick message can carry (the bridge's
 * `maxFrameBytes`, 63,000 bytes by default, after which the conversation is
 * shortened or attached as a file). DSH uses the number to decide when to
 * compact, so this is the knob a user can turn to match their tolerance for
 * losing early turns versus compacting often.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bridgeHome } from './bridge.js'

export const DEFAULT_CONTEXT_WINDOW = 128_000
export const MIN_CONTEXT_WINDOW = 32_000
export const MAX_CONTEXT_WINDOW = 1_000_000

/** The plugin's own settings file, next to the bridge's account files. */
export const settingsFile = () => join(bridgeHome(), 'plugin-settings.json')

function readRaw() {
  try {
    const value = JSON.parse(readFileSync(settingsFile(), 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/**
 * The settings as the plugin actually uses them.
 *
 * A missing file, a broken one, or a value out of bounds all fall back to the
 * default: a bad edit must not take the model route down.
 */
export function readSettings() {
  const raw = readRaw()
  const value = Number(raw.contextWindow)
  const contextWindow = Number.isInteger(value)
    && value >= MIN_CONTEXT_WINDOW
    && value <= MAX_CONTEXT_WINDOW
    ? value
    : DEFAULT_CONTEXT_WINDOW
  return { contextWindow }
}

/** Validate a context window; throws a RangeError with the allowed range. */
export function validateContextWindow(value) {
  if (!Number.isInteger(value)) throw new RangeError('contextWindow must be an integer number of tokens')
  if (value < MIN_CONTEXT_WINDOW || value > MAX_CONTEXT_WINDOW) {
    throw new RangeError(`contextWindow must be between ${MIN_CONTEXT_WINDOW} and ${MAX_CONTEXT_WINDOW}`)
  }
  return value
}

/** Merge a patch into the settings and write it atomically (owner-only). */
export function writeSettings(patch = {}) {
  const next = { ...readSettings() }
  if (patch.contextWindow !== undefined) next.contextWindow = validateContextWindow(patch.contextWindow)
  mkdirSync(bridgeHome(), { recursive: true, mode: 0o700 })
  const file = settingsFile()
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  try {
    renameSync(tmp, file)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw error
  }
  return next
}
