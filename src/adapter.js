/**
 * The model adapter: one provider route backed by the local Quick bridge.
 *
 * Deliberately free of `@deepseek-ai/*` imports.
 *
 * A profile installs a bundle into its own `node_modules`, and that directory
 * holds none of the harness packages: those resolve inside the dsh
 * installation, which a plugin's own files never sit under. A checked-in
 * import of `@deepseek-ai/dsh-llm` therefore fails at import time with
 * ERR_MODULE_NOT_FOUND — the same wall the shipped bundles avoid by bundling.
 * This adapter duck-types the two members the registry actually calls
 * (`providerInfo`, `listModels`, `resolveModel`, `stream`) instead.
 *
 * `LlmError` is likewise duck-typed: the registry reads `name`, `code` and
 * `message`, and `code` is what maps a failure onto a retry decision.
 */

import { readSettings } from './settings.js'

/** An error shaped the way the harness reads provider failures. */
export function llmError(message, code) {
  const error = new Error(message)
  error.name = 'LlmError'
  error.code = code
  return error
}

/** What each Quick mode is, in the selector. */
const MODELS = [
  {
    id: 'smart',
    name: 'Quick Smart',
    description: 'Strongest mode. On most accounts Claude Opus.',
    maxTokens: 16000,
  },
  {
    id: 'balanced',
    name: 'Quick Balanced',
    description: 'Middle mode.',
    maxTokens: 8000,
  },
  {
    id: 'fast',
    name: 'Quick Fast',
    description: 'Smallest and quickest mode, for light turns.',
    maxTokens: 8000,
  },
]

const MODEL_BY_ID = new Map(MODELS.map(model => [model.id, model]))

/** Reasoning levels the bridge understands; anything else it turns into high. */
const REASONING_EFFORTS = [
  { id: 'off', name: 'Off' },
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
]

export class QuickAdapter {
  /**
   * @param options.getEndpoint - resolves `{ base, key }`; throws when the
   *   bridge is down or nobody is signed in.
   * @param options.providerName - the label shown in the selector.
   */
  constructor(options) {
    this.options = options
  }

  providerInfo(provider) {
    return { id: provider, name: this.options.providerName ?? 'Amazon Quick' }
  }

  /**
   * The registry calls this for every route it registers and reads a resolved
   * policy or undefined; undefined means "use the normal defaults".
   */
  providerRetryPolicy() {
    return undefined
  }

  /** Declares no image pricing, so the token meter uses its neutral estimate. */
  imageRequestPricing() {
    return undefined
  }

  /**
   * Resolve the image dimensions one route sends for one attachment.
   *
   * The base class default passes the reference through unchanged; this is
   * that same answer, written out because a duck-typed adapter has to supply
   * it explicitly — the registry calls it for every image-bearing request.
   *
   * 0.2.2-rc.x reads `maxBytes`; 0.3.0-rc.2 reads `maxImageBytes` and
   * `imageTargetBytes`. All three carry the same value (the whole image), so
   * one object works on both: the bridge does its own resizing and the file
   * size is only a constraint the harness needs to honour.
   */
  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  /**
   * Bind model metadata and the stream entry point for one call.
   *
   * The registry calls `adapter.prepareCall(provider, model, signal)` for
   * every conversation step, not `adapter.stream()` directly. A duck-typed
   * adapter that omits it fails at the first turn with
   * "registration.adapter.prepareCall is not a function".
   *
   * The metadata and the stream closure come from the same call, so they
   * describe one generation of this adapter.
   */
  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: options => this.stream(options),
    }
  }

  async listModels(provider) {
    // Every entry must carry `provider` equal to the route id: the registry
    // checks it (`model.provider === provider`) and rejects the whole catalog
    // with INVALID_CATALOG when it is missing. This is the same contract
    // `resolveModel` already satisfies.
    return MODELS.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      description: model.description,
      inputModalities: ['text', 'image'],
    }))
  }

  async resolveModel(provider, model) {
    const entry = MODEL_BY_ID.get(model)
    if (!entry) throw llmError(`Amazon Quick has no model "${model}"`, 'UNKNOWN_MODEL')
    // Read per call, not cached: a change on the settings page applies to the
    // next request the harness resolves, without restarting DSH.
    const contextWindow = readSettings().contextWindow
    return {
      provider,
      id: entry.id,
      name: entry.name,
      // Field names follow LlmResolvedModelInfo exactly: `context`,
      // `defaultMaxTokens` and `reasoning` — not the `callDefaults` spelling a
      // hand-built object suggests. A wrong name is silently dropped, which
      // leaves the route with no output cap and no reasoning levels.
      context: { contextWindow },
      // The output reservation has to stay below the window, or the harness's
      // compaction cannot compute a message budget for it.
      defaultMaxTokens: Math.min(entry.maxTokens, Math.max(1000, Math.floor(contextWindow / 4))),
      reasoning: { efforts: REASONING_EFFORTS },
      inputModalities: ['text', 'image'],
    }
  }

  /**
   * Stream one turn. The bridge speaks SSE of OpenAI chunks; deltas map onto
   * harness chunks, and tool calls are collected until complete because the
   * harness wants whole calls, not fragments.
   *
   * A quota failure is the one case this adapter retries by itself: when the
   * pool has another account, switching to it and asking again is the whole
   * point of a pool. Every other failure is left to the harness, which owns
   * retry policy.
   */
  async * stream(options) {
    try {
      yield* this.streamAttempt(options, null)
    } catch (error) {
      if (error?.name === 'LlmError') throw error
      if (options.signal?.aborted) throw llmError('Amazon Quick request aborted', 'ABORTED')
      // An error thrown by the body reader is a dropped connection, not a
      // finished answer: report it as incomplete so the turn is not recorded
      // as a success with whatever had streamed so far.
      throw llmError(`Amazon Quick stream was interrupted: ${error?.message ?? error}`, 'INCOMPLETE')
    }
  }

  /**
   * Ask the pool for another account after a quota failure.
   *
   * The account that just failed is recorded in `attempted` — shared with the
   * retry — so the pool skips it and the walk stays bounded. Reports whether
   * the active account actually changed.
   *
   * @returns true when a different account took over.
   */
  async rotateAfterQuota(attempted) {
    if (!this.options.rotateOnQuota) return false
    const failedId = await this.options.currentAccountId?.()
    if (failedId) attempted.add(failedId)
    const next = await this.options.rotateOnQuota({ attempted })
    if (!next) return false
    const nextId = await this.options.currentAccountId?.()
    return !nextId || nextId !== failedId
  }

  /**
   * One attempt, with the account it already tried (or null on the first).
   *
   * Rotating on quota must be bounded: a pool where every account is out of
   * allowance would otherwise switch and retry forever, one request per
   * account, for as long as the turn runs. This walks at most one full pass
   * over the pool, then lets the quota failure reach the user.
   *
   * @param triedIds - ids of accounts already tried for this turn.
   */
  async * streamAttempt(options, triedIds) {
    const attempted = new Set(triedIds ?? [])
    const { base, key } = await this.options.getEndpoint()
    const model = MODEL_BY_ID.get(options.model) ?? MODEL_BY_ID.get('smart')
    // Image blocks reach the adapter as attachment references with no bytes.
    // The attachment service owns the bytes, so they are read here, once per
    // stream, before the message is serialized.
    const messages = await toMessages(options, this.options.readImage)
    // `max_completion_tokens`, `temperature` and `stop` are deliberately absent:
    // the bridge's chat layer (0.3.19) does not parse them, so sending them
    // would only make DSH settings look effective when they are not. The
    // upstream Quick agent decides output length itself.
    const body = {
      model: model.id,
      stream: true,
      stream_options: { include_usage: true },
      messages,
    }
    const tools = toTools(options.tools)
    if (tools) body.tools = tools
    const effort = toEffort(options.reasoningEffort)
    if (effort) body.reasoning_effort = effort

    const headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${key}`,
    }
    if (options.sessionId !== undefined) headers['x-aws-quick-conversation'] = String(options.sessionId)

    let response
    try {
      response = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw llmError('Amazon Quick request aborted', 'ABORTED')
      throw llmError(`cannot reach the Amazon Quick bridge: ${error.message}`, 'TRANSPORT')
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const code = classify(response.status)
      // A pool is for exactly this: an account that ran out of quota is
      // replaced by another one, and the turn is asked again. Only when no
      // untried account is left does the quota failure reach the user.
      if (isQuotaFailure(response.status, text) && await this.rotateAfterQuota(attempted)) {
        yield* this.streamAttempt(options, attempted)
        return
      }
      throw llmError(
        `Amazon Quick bridge answered HTTP ${response.status}: ${summarize(text)}`,
        code,
      )
    }
    if (response.body === null) throw llmError('the Amazon Quick bridge returned no body', 'EMPTY_RESPONSE')

    const decoder = new TextDecoder()
    let buffer = ''
    // One open block at a time. `blockType` is null between blocks, and
    // `blockText` accumulates the whole block because `block-end` carries the
    // authoritative final text: the harness assembler freezes the partial with
    // it, so an empty `text` there would erase everything the deltas streamed
    // and the answer would vanish when the turn settles.
    //
    // A model may switch between reasoning and text more than once (some
    // gateways interleave them). Each switch closes the open block and starts
    // the next one at a fresh index: reusing the index would fold one kind of
    // text into the other's block, and writing deltas to an already closed
    // index is ignored by the assembler.
    let index = 0
    let blockType = null
    let blockText = ''
    const calls = new Map()
    let usage
    let finish
    // Whether anything has been handed to the harness already. A quota error
    // reported inside the stream is only retryable while nothing has.
    let emitted = false

    for await (const bytes of response.body) {
      buffer += decoder.decode(bytes, { stream: true })
      // SSE allows CRLF, and a chunk boundary can split a "\r\n": the "carriage
      // return" stays at the end of the buffer and is paired once its "\n"
      // arrives, so normalizing the whole buffer each round is safe.
      buffer = buffer.replace(/\r\n/g, '\n')
      let cut
      while ((cut = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '' || payload === '[DONE]') continue
          let chunk
          try { chunk = JSON.parse(payload) } catch { continue }
          // The bridge reports a failure that happened after the stream
          // opened as an `error` frame, not as a non-2xx response. Looking
          // only at `choices` would drop it and end the turn as a silent
          // success. Surface it instead; the harness turns a thrown adapter
          // error into the turn's failure.
          if (chunk.error) {
            const message = summarize(JSON.stringify(chunk.error))
            const codeName = typeof chunk.error.code === 'string' ? chunk.error.code : ''
            const quota = /quota|usage.?limit|allowance is used up/i.test(`${codeName} ${message}`)
            // A quota failure can arrive after the stream opened: the bridge
            // answers the request first and only then reads the account's
            // allowance. While nothing has been handed to the harness yet it is
            // the same situation as a 429 before the stream — switch the
            // account and ask again. Once text has streamed, switching would
            // duplicate or truncate an answer already on screen, so the error
            // stands.
            if (quota && !emitted && await this.rotateAfterQuota(attempted)) {
              yield* this.streamAttempt(options, attempted)
              return
            }
            throw llmError(`Amazon Quick stream failed: ${message}`, quota ? 'QUOTA' : 'SERVER')
          }
          if (chunk.usage) usage = chunk.usage
          const choice = chunk.choices?.[0]
          if (!choice) continue
          const delta = choice.delta ?? {}

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
            if (blockType !== 'reasoning') {
              if (blockType !== null) {
                yield { type: 'block-end', index, block: { type: blockType, text: blockText } }
                index += 1
                blockText = ''
              }
              yield { type: 'block-start', index, blockType: 'reasoning' }
              blockType = 'reasoning'
              emitted = true
            }
            blockText += delta.reasoning_content
            yield { type: 'reasoning-delta', index, text: delta.reasoning_content }
          }
          if (typeof delta.content === 'string' && delta.content !== '') {
            if (blockType !== 'text') {
              if (blockType !== null) {
                yield { type: 'block-end', index, block: { type: blockType, text: blockText } }
                index += 1
                blockText = ''
              }
              yield { type: 'block-start', index, blockType: 'text' }
              blockType = 'text'
              emitted = true
            }
            blockText += delta.content
            yield { type: 'text-delta', index, text: delta.content }
          }
          for (const call of delta.tool_calls ?? []) {
            const slot = calls.get(call.index ?? 0) ?? { id: '', name: '', arguments: '' }
            if (call.id) slot.id = call.id
            if (call.function?.name) slot.name += call.function.name
            if (call.function?.arguments) slot.arguments += call.function.arguments
            calls.set(call.index ?? 0, slot)
          }
          if (choice.finish_reason) finish = choice.finish_reason
        }
      }
    }

    // A stream that ends without a finish_reason was cut off (connection
    // dropped, bridge died, upstream cancelled): never present half an answer
    // as a complete one. The bridge always sends a finish_reason on a normal
    // turn, including one that ends in tool calls.
    if (finish === undefined) {
      throw llmError('Amazon Quick stream ended before the reply was complete', 'INCOMPLETE')
    }

    if (blockType !== null) {
      yield { type: 'block-end', index, block: { type: blockType, text: blockText } }
      index += 1
      blockText = ''
      blockType = null
    }
    for (const slot of [...calls.values()]) {
      if (!slot.name) continue
      const id = slot.id || `call_${index}`
      yield { type: 'tool-call-delta', index, id, name: slot.name, argumentsDelta: slot.arguments }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id, name: slot.name, arguments: slot.arguments || '{}' },
      }
      index += 1
    }
    const tokens = toUsage(usage)
    if (tokens) yield { type: 'usage', usage: tokens }
    yield { type: 'finish', reason: finishReason(finish, calls.size > 0) }
  }
}

// ---- translation -----------------------------------------------------------

const textOf = blocks => blocks.filter(b => b.type === 'text').map(b => b.text).join('')
const reasoningOf = blocks => blocks.filter(b => b.type === 'reasoning').map(b => b.text).join('')
const toolCallsOf = blocks => blocks.filter(b => b.type === 'tool-call')

/**
 * One OpenAI content value: a plain string when the message holds only text,
 * otherwise the array form carrying `image_url` parts for each image.
 *
 * `readImage(ref)` returns `{ data: Uint8Array, ref }` from the attachment
 * service, or null when no bytes are available. An image whose bytes cannot
 * be read becomes a marker rather than being dropped silently: the model
 * should know a picture was there and not visible, not answer as if the
 * message were text only.
 */
async function contentOf(blocks, readImage) {
  const text = textOf(blocks)
  const images = blocks.filter(b => b.type === 'image')
  if (images.length === 0) return text
  const parts = []
  if (text) parts.push({ type: 'text', text })
  for (const block of images) {
    const data = readImage ? await readImage(block.attachment) : null
    if (data?.data) {
      const mimeType = block.attachment?.mediaType || 'image/png'
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mimeType};base64,${Buffer.from(data.data).toString('base64')}` },
      })
    } else {
      parts.push({ type: 'text', text: `[image could not be read (${block.attachment?.attachmentId ?? 'unknown'})]` })
    }
  }
  return parts
}

/** Build the OpenAI `messages` array for one harness request. */
export async function toMessages(options, readImage) {
  const messages = []
  if (typeof options.system === 'string' && options.system !== '') {
    messages.push({ role: 'system', content: options.system })
  }
  for (const message of options.messages) {
    const blocks = message.content ?? []
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(blocks)
        if (text) messages.push({ role: 'system', content: text })
        break
      }
      case 'user':
        messages.push({ role: 'user', content: await contentOf(blocks, readImage) })
        break
      case 'assistant': {
        const calls = toolCallsOf(blocks)
        const text = textOf(blocks)
        const reasoning = reasoningOf(blocks)
        if (text === '' && calls.length === 0) break
        const entry = { role: 'assistant', content: text || null }
        if (reasoning) entry.reasoning_content = reasoning
        if (calls.length) {
          entry.tool_calls = calls.map(call => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments || '{}' },
          }))
        }
        messages.push(entry)
        break
      }
      case 'tool':
        messages.push({
          role: 'tool',
          tool_call_id: message.toolCallId ?? message.source?.callId ?? '',
          content: textOf(blocks),
        })
        break
      default:
        messages.push({ role: 'user', content: textOf(blocks) })
    }
  }
  return messages
}

/** The OpenAI `tools` array for one harness request, or undefined. */
export function toTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }))
}

const EFFORTS = { off: 'off', low: 'low', medium: 'medium', high: 'high' }

export function toEffort(effort) {
  if (typeof effort !== 'string') return undefined
  return EFFORTS[effort.toLowerCase()]
}

/** Split an OpenAI `finish_reason` into a harness finish reason. */
export function finishReason(raw, sawToolCall) {
  if (sawToolCall) return { kind: 'tool-calls' }
  return raw === 'length' ? { kind: 'max-tokens' } : { kind: 'stop' }
}

/**
 * Harness token accounting wants disjoint counts; the bridge folds cache hits
 * into `prompt_tokens`, so cached input is subtracted back out.
 */
export function toUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? 0) || 0
  const prompt = Number(usage.prompt_tokens ?? 0) || 0
  const output = Number(usage.completion_tokens ?? 0) || 0
  const result = { inputTokens: Math.max(0, prompt - cached), outputTokens: output }
  if (cached > 0) result.cacheReadTokens = cached
  const total = Number(usage.total_tokens ?? 0)
  if (total > 0) result.totalTokens = total
  return result
}

/** A short single-line excerpt of an error body for a diagnostic. */
function summarize(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat === '') return 'no detail'
  try {
    const parsed = JSON.parse(flat)
    const message = parsed?.error?.message ?? parsed?.message
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 300)
  } catch {}
  return flat.slice(0, 300)
}

/** Map a bridge HTTP status onto a harness failure code. */
function classify(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 402) return 'QUOTA'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return 'TRANSPORT'
}

/**
 * Whether a failure means "this account is out of allowance" rather than
 * "this request was rate limited for a moment".
 *
 * The bridge reports both as HTTP 429 with a `rate_limit_exceeded` code, so
 * the status alone cannot tell them apart. Its quota wording is specific:
 * the message says an allowance "is used up", and the code carries
 * `retry-after` for the reset. A transient throttle does not.
 */
function isQuotaFailure(status, text) {
  if (status === 402) return true
  if (status !== 429) return false
  const flat = String(text ?? '').toLowerCase()
  return /usage limit|allowance is used up|quota|credits? (?:exhausted|depleted)|out of credits/.test(flat)
}
