import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'aq-settings-'))
process.env.AWS_QUICK_BRIDGE_HOME = home

const {
  DEFAULT_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW, readSettings, settingsFile, writeSettings,
} = await import('../src/settings.js')

test('defaults to 128k when nothing was saved', () => {
  assert.deepEqual(readSettings(), { contextWindow: 128000 })
  assert.equal(DEFAULT_CONTEXT_WINDOW, 128000)
  assert.ok(MIN_CONTEXT_WINDOW < DEFAULT_CONTEXT_WINDOW && DEFAULT_CONTEXT_WINDOW < MAX_CONTEXT_WINDOW)
})

test('a saved window is read back from the plugin settings file', () => {
  writeSettings({ contextWindow: 96000 })
  assert.deepEqual(readSettings(), { contextWindow: 96000 })
  assert.equal(JSON.parse(readFileSync(settingsFile(), 'utf8')).contextWindow, 96000)
})

test('out-of-range and non-integer values are rejected without touching the file', () => {
  assert.throws(() => writeSettings({ contextWindow: 1000 }), RangeError)
  assert.throws(() => writeSettings({ contextWindow: MAX_CONTEXT_WINDOW + 1 }), RangeError)
  assert.throws(() => writeSettings({ contextWindow: 64000.5 }), RangeError)
  assert.deepEqual(readSettings(), { contextWindow: 96000 })
})

test('a corrupt file falls back to the default', () => {
  writeFileSync(settingsFile(), '{not json')
  assert.deepEqual(readSettings(), { contextWindow: 128000 })
  assert.equal(writeSettings({}).contextWindow, 128000)
})
