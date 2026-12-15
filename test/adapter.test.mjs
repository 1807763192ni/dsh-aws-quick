import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QuickAdapter, toMessages, toUsage } from '../src/adapter.js'

// Keep the settings file away from the real home so these tests never depend
// on what the local user saved.
const home = mkdtempSync(join(tmpdir(), 'aq-adapter-'))
process.env.AWS_QUICK_BRIDGE_HOME = home

const sse = payload => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`
const delta = (delta, finish = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] })

/** A throwaway HTTP server standing in for the bridge. */
async function serve(handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function adapterFor(base, extra = {}) {
  return new QuickAdapter({
    providerName: 'Amazon Quick',
    getEndpoint: async () => ({ base, key: 'k' }),
    ...extra,
  })
}

const userMessage = options => ({
  model: 'fast',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  tools: [],
  ...options,
})

async function collect(adapter, options) {
  const events = []
  let error = null
  try {
    for await (const chunk of adapter.stream(options)) events.push(chunk)
  } catch (caught) {
    error = caught
  }
  return { events, error }
}

test('streams text, usage and finish, and sends no ignored generation knobs', async () => {
  let seen = null
  const browser = await serve((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      seen = { headers: req.headers, body: JSON.parse(body) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse(delta({ role: 'assistant' })))
      res.write(sse(delta({ content: 'Hel' })))
      res.write(sse(delta({ content: 'lo' })))
      res.write(sse(delta({}, 'stop')))
      res.write(sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }))
      res.write(sse('[DONE]'))
      res.end()
    })
  })
  try {
    const adapter = adapterFor(browser.base)
    const { events, error } = await collect(adapter, userMessage({
      maxTokens: 999,
      temperature: 0.3,
      reasoningEffort: 'low',
      sessionId: 7,
    }))
    assert.equal(error, null)
    assert.deepEqual(events.map(e => e.type), [
      'block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish',
    ])
    assert.deepEqual(events.at(-2), { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } })
    assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } })
    assert.equal(events[3].block.text, 'Hello')

    // The bridge's chat layer (0.3.19) ignores max tokens, temperature and
    // stop, so the adapter must not pretend to send them.
    assert.equal(seen.body.max_completion_tokens, undefined)
    assert.equal(seen.body.temperature, undefined)
    assert.equal(seen.body.reasoning_effort, 'low')
    assert.equal(seen.body.stream_options.include_usage, true)
    assert.equal(seen.headers.authorization, 'Bearer k')
    assert.equal(seen.headers['x-aws-quick-conversation'], '7')
  } finally {
    await browser.close()
  }
})

test('keeps interleaved reasoning and text in separate blocks (CRLF, tiny chunks)', async () => {
  const frames = [
    sse(delta({ reasoning_content: 'think-1 ' })),
    sse(delta({ reasoning_content: 'think-2 ' })),
    sse(delta({ content: 'Hello ' })),
    sse(delta({ content: 'world. ' })),
    sse(delta({ reasoning_content: 'late-thought' })),
    sse(delta({ content: 'Done.' })),
    sse(delta({}, 'stop')),
    sse('[DONE]'),
  ].join('').replace(/\n/g, '\r\n')

  const browser = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let i = 0
    const timer = setInterval(() => {
      if (i >= frames.length) { clearInterval(timer); res.end(); return }
      res.write(frames.slice(i, i + 7))
      i += 7
    }, 1)
  })
  try {
    const adapter = adapterFor(browser.base)
    const { events, error } = await collect(adapter, userMessage())
    assert.equal(error, null)
    const blocks = events.filter(e => e.type === 'block-end').map(e => e.block)
    assert.deepEqual(blocks, [
      { type: 'reasoning', text: 'think-1 think-2 ' },
      { type: 'text', text: 'Hello world. ' },
      { type: 'reasoning', text: 'late-thought' },
      { type: 'text', text: 'Done.' },
    ])
  } finally {
    await browser.close()
  }
})

test('a stream cut off without a finish_reason fails as INCOMPLETE', async () => {
  const browser = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sse(delta({ content: 'Half of an answ' })))
    res.end()
  })
  try {
    const adapter = adapterFor(browser.base)
    const { events, error } = await collect(adapter, userMessage())
    assert.ok(error, 'an error is expected')
    assert.equal(error.name, 'LlmError')
    assert.equal(error.code, 'INCOMPLETE')
    assert.equal(events.some(e => e.type === 'finish'), false)
    assert.equal(events.some(e => e.type === 'block-end'), false)
  } finally {
    await browser.close()
  }
})

test('an error frame after the stream opened is surfaced', async () => {
  const browser = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sse(delta({ role: 'assistant' })))
    res.write(sse({ error: { message: 'upstream died', type: 'upstream_error', code: 'upstream_error' } }))
    res.end()
  })
  try {
    const adapter = adapterFor(browser.base)
    const { error } = await collect(adapter, userMessage())
    assert.ok(error)
    assert.equal(error.code, 'SERVER')
    assert.match(error.message, /upstream died/)
  } finally {
    await browser.close()
  }
})

test('a quota error frame before any output switches account and retries', async () => {
  let active = 'a@example.com'
  let hits = 0
  const rotations = []
  const browser = await serve((_req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (hits === 1) {
      res.write(sse(delta({ role: 'assistant' })))
      res.write(sse({
        error: {
          message: 'it answered "You\'ve reached your usage limit. Check your profile for details."',
          type: 'upstream_error',
          code: 'upstream_error',
        },
      }))
      res.end()
      return
    }
    res.write(sse(delta({ content: 'ok' })))
    res.write(sse(delta({}, 'stop')))
    res.end()
  })
  try {
    const adapter = adapterFor(browser.base, {
      currentAccountId: async () => active,
      rotateOnQuota: async ({ attempted }) => {
        rotations.push([...attempted])
        if (attempted.has('a@example.com')) { active = 'b@example.com'; return true }
        return false
      },
    })
    const { events, error } = await collect(adapter, userMessage())
    assert.equal(error, null)
    assert.equal(hits, 2)
    assert.equal(rotations.length, 1)
    assert.deepEqual(rotations[0], ['a@example.com'])
    const text = events.filter(e => e.type === 'block-end' && e.block.type === 'text').map(e => e.block.text).join('')
    assert.equal(text, 'ok')
  } finally {
    await browser.close()
  }
})

test('a quota error frame after text streamed is not retried', async () => {
  let rotations = 0
  const browser = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sse(delta({ content: 'already shown' })))
    res.write(sse({ error: { message: "usage limit reached", code: 'upstream_error' } }))
    res.end()
  })
  try {
    const adapter = adapterFor(browser.base, {
      currentAccountId: async () => 'a',
      rotateOnQuota: async () => { rotations += 1; return true },
    })
    const { error } = await collect(adapter, userMessage())
    assert.ok(error)
    assert.equal(error.code, 'QUOTA')
    assert.equal(rotations, 0)
  } finally {
    await browser.close()
  }
})

test('repeated HTTP 429 quota answers walk the pool only once', async () => {
  let hits = 0
  let active = 'a@example.com'
  const browser = await serve((_req, res) => {
    hits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: "Amazon Quick's allowance is used up; try again in 5m", type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' } }))
  })
  try {
    const adapter = adapterFor(browser.base, {
      currentAccountId: async () => active,
      rotateOnQuota: async ({ attempted }) => {
        if (attempted.has('b@example.com')) return false
        active = 'b@example.com'
        return true
      },
    })
    const { error } = await collect(adapter, userMessage())
    assert.ok(error)
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(hits, 2, 'one request per account, then give up')
  } finally {
    await browser.close()
  }
})

test('model metadata reports the effective window, not the nominal one', async () => {
  const adapter = adapterFor('http://127.0.0.1:1')
  const models = await adapter.listModels('aws-quick')
  assert.equal(models.length, 3)
  for (const model of models) assert.equal(model.provider, 'aws-quick')
  for (const id of ['smart', 'balanced', 'fast']) {
    const info = await adapter.resolveModel('aws-quick', id)
    assert.equal(info.context.contextWindow, 128000)
    assert.ok(info.defaultMaxTokens < info.context.contextWindow)
    assert.deepEqual(info.reasoning.efforts.map(e => e.id), ['off', 'low', 'medium', 'high'])
  }
})

test('the context window follows the saved setting', async () => {
  const adapter = adapterFor('http://127.0.0.1:1')
  const write = contextWindow => writeFileSync(join(home, 'plugin-settings.json'), JSON.stringify({ contextWindow }))

  write(512000)
  let info = await adapter.resolveModel('aws-quick', 'smart')
  assert.equal(info.context.contextWindow, 512000)
  assert.equal(info.defaultMaxTokens, 16000)

  // A small window caps the output reservation below the window.
  write(32000)
  info = await adapter.resolveModel('aws-quick', 'smart')
  assert.equal(info.context.contextWindow, 32000)
  assert.equal(info.defaultMaxTokens, 8000)

  // A bad value falls back to the default instead of breaking the route.
  write('wide')
  info = await adapter.resolveModel('aws-quick', 'fast')
  assert.equal(info.context.contextWindow, 128000)
})

test('imageRequestTarget carries the limits both DSH generations read', () => {
  const adapter = adapterFor('http://127.0.0.1:1')
  assert.deepEqual(adapter.imageRequestTarget('p', 'm', { width: 100, height: 50, bytes: 1234 }), {
    width: 100, height: 50, maxBytes: 1234, maxImageBytes: 1234, imageTargetBytes: 1234,
  })
})

test('toMessages turns harness blocks into an OpenAI transcript', async () => {
  const readImage = async ref => ref?.attachmentId === 'a1' ? { data: Buffer.from('x') } : null
  const messages = await toMessages({
    system: 'SYS',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'dev' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: { mediaType: 'image/png', attachmentId: 'a1' } },
          { type: 'image', attachment: { mediaType: 'image/png', attachmentId: 'a2' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'think' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: 'c1', name: 'f', arguments: '{"a":1}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'result' }] },
    ],
  }, readImage)

  assert.deepEqual(messages[0], { role: 'system', content: 'SYS' })
  assert.deepEqual(messages[1], { role: 'system', content: 'dev' })
  assert.deepEqual(messages[2], {
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,eA==' } },
      { type: 'text', text: '[image could not be read (a2)]' },
    ],
  })
  assert.deepEqual(messages[3], {
    role: 'assistant',
    content: 'calling',
    reasoning_content: 'think',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
  })
  assert.deepEqual(messages[4], { role: 'tool', tool_call_id: 'c1', content: 'result' })
})

test('toUsage reports cached input separately', () => {
  assert.deepEqual(
    toUsage({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_tokens_details: { cached_tokens: 40 } }),
    { inputTokens: 60, outputTokens: 5, cacheReadTokens: 40, totalTokens: 105 },
  )
  assert.equal(toUsage(undefined), undefined)
})
