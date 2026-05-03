/**
 * Translate a Gemini `:streamGenerateContent?alt=sse` byte stream into the
 * Anthropic `BetaRawMessageStreamEvent` sequence that the Claude Code
 * agent loop expects from `client.beta.messages.create({...stream:true})`.
 *
 * Anthropic event sequence:
 *   message_start
 *   ( content_block_start, content_block_delta*, content_block_stop )+
 *   message_delta            (with stop_reason + final usage)
 *   message_stop
 *
 * We emit one content block per "track":
 *   - text         → block index 0 (created lazily on first text part)
 *   - functionCall → one block per distinct functionCall (synthesized ids)
 *
 * Gemini may emit text and functionCalls in any order across chunks; we
 * keep an open-block ledger and close blocks at message_stop time.
 */

import type {
  BetaRawMessageStreamEvent,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

import {
  mapFinishReason,
  nextMessageId,
  nextToolUseId,
  THOUGHT_SIGNATURES,
  type GeminiGenerateContentResponse,
  type GeminiPart,
} from './translate.js'

interface OpenTextBlock {
  kind: 'text'
  index: number
}
interface OpenToolBlock {
  kind: 'tool_use'
  index: number
  id: string
  name: string
  /** Accumulated args object — emitted as one input_json_delta at close. */
  argsJson: string
}
type OpenBlock = OpenTextBlock | OpenToolBlock

/** Parse one SSE chunk body (the "data: …" payload) into a Gemini response. */
function parseSseLine(line: string): GeminiGenerateContentResponse | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith(':')) return null
  if (!trimmed.startsWith('data:')) return null
  const json = trimmed.slice(5).trim()
  if (!json || json === '[DONE]') return null
  try {
    return JSON.parse(json) as GeminiGenerateContentResponse
  } catch {
    return null
  }
}

/**
 * Read a fetch Response body as an async iterator of decoded text chunks.
 * Splits on '\n\n' (SSE event boundary).
 */
async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string, void, undefined> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n\n')) !== -1) {
        yield buf.slice(0, nl)
        buf = buf.slice(nl + 2)
      }
    }
    buf += decoder.decode()
    if (buf.trim()) yield buf
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* noop */
    }
  }
}

/**
 * Convert a fetch Response (Gemini SSE body) into an async iterator of
 * Anthropic `BetaRawMessageStreamEvent` values.
 */
export async function* translateGeminiStream(
  response: Response,
  model: string,
): AsyncGenerator<BetaRawMessageStreamEvent, void, undefined> {
  if (!response.body) {
    throw new Error('Gemini stream: response has no body')
  }

  const messageId = nextMessageId()
  let textBlock: OpenTextBlock | null = null
  /** functionCall block keyed by call signature (name + JSON args). */
  const toolBlocks: OpenToolBlock[] = []
  let nextBlockIndex = 0
  let finishReason: string | undefined
  let usage: BetaUsage | null = null

  // Anthropic insists on message_start coming first.
  yield {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
        server_tool_use: null,
        service_tier: 'standard',
      } as unknown as BetaUsage,
    },
  } as BetaRawMessageStreamEvent

  for await (const eventBlock of iterateSseEvents(response.body)) {
    // SSE events can have multiple `data:` lines per event; usually one.
    for (const line of eventBlock.split('\n')) {
      const chunk = parseSseLine(line)
      if (!chunk) continue

      if (chunk.usageMetadata) {
        usage = {
          input_tokens: chunk.usageMetadata.promptTokenCount ?? 0,
          output_tokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens:
            chunk.usageMetadata.cachedContentTokenCount ?? 0,
          server_tool_use: null,
          service_tier: 'standard',
        } as unknown as BetaUsage
      }

      const cand = chunk.candidates?.[0]
      if (!cand) continue
      if (cand.finishReason) finishReason = cand.finishReason

      const parts: GeminiPart[] = cand.content?.parts ?? []
      for (const part of parts) {
        // ---- text ----
        if ('text' in part && typeof part.text === 'string') {
          if (!textBlock) {
            textBlock = { kind: 'text', index: nextBlockIndex++ }
            yield {
              type: 'content_block_start',
              index: textBlock.index,
              content_block: { type: 'text', text: '' },
            } as BetaRawMessageStreamEvent
          }
          if (part.text.length > 0) {
            yield {
              type: 'content_block_delta',
              index: textBlock.index,
              delta: { type: 'text_delta', text: part.text },
            } as BetaRawMessageStreamEvent
          }
          continue
        }

        // ---- functionCall ----
        if ('functionCall' in part && part.functionCall) {
          const fc = part.functionCall
          const argsJson = JSON.stringify(fc.args ?? {})
          // Gemini delivers function calls atomically (no streaming args),
          // so each functionCall part = one new tool_use block.
          const block: OpenToolBlock = {
            kind: 'tool_use',
            index: nextBlockIndex++,
            id: nextToolUseId(),
            name: fc.name,
            argsJson,
          }
          // Gemini 3.x preview models attach a `thoughtSignature` to each
          // functionCall part. Stash it under the block id so the next
          // request that round-trips this tool_use can echo it back. Without
          // it, Vertex returns HTTP 400 "missing thought_signature".
          const sig = (part as { thoughtSignature?: string }).thoughtSignature
          if (sig) {
            THOUGHT_SIGNATURES.set(block.id, sig)
          }
          toolBlocks.push(block)
          yield {
            type: 'content_block_start',
            index: block.index,
            content_block: {
              type: 'tool_use',
              id: block.id,
              name: block.name,
              input: {},
            },
          } as BetaRawMessageStreamEvent
          yield {
            type: 'content_block_delta',
            index: block.index,
            delta: {
              type: 'input_json_delta',
              partial_json: argsJson,
            },
          } as BetaRawMessageStreamEvent
          yield {
            type: 'content_block_stop',
            index: block.index,
          } as BetaRawMessageStreamEvent
        }
      }
    }
  }

  // Close the text block if it was opened.
  if (textBlock) {
    yield {
      type: 'content_block_stop',
      index: textBlock.index,
    } as BetaRawMessageStreamEvent
  }

  const stopReason = mapFinishReason(finishReason, toolBlocks.length > 0)

  yield {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: (usage ?? {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: null,
      service_tier: 'standard',
    }) as unknown as BetaUsage,
  } as BetaRawMessageStreamEvent

  yield { type: 'message_stop' } as BetaRawMessageStreamEvent
}

/**
 * For non-streaming callers: drain the translated event stream into a
 * single `BetaMessage`-shaped object.
 */
export async function collectStreamToMessage(
  events: AsyncGenerator<BetaRawMessageStreamEvent, void, undefined>,
  model: string,
): Promise<{
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: Array<
    | { type: 'text'; text: string }
    | {
        type: 'tool_use'
        id: string
        name: string
        input: Record<string, unknown>
      }
  >
  stop_reason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' | null
  stop_sequence: null
  usage: BetaUsage
}> {
  let id = ''
  const blocks: Array<
    | { type: 'text'; text: string }
    | {
        type: 'tool_use'
        id: string
        name: string
        input: Record<string, unknown>
        _argsBuffer: string
      }
  > = []
  let stopReason:
    | 'end_turn'
    | 'max_tokens'
    | 'stop_sequence'
    | 'tool_use'
    | null = null
  let usage: BetaUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    server_tool_use: null,
    service_tier: 'standard',
  } as unknown as BetaUsage

  for await (const ev of events) {
    switch (ev.type) {
      case 'message_start':
        id = ev.message.id
        break
      case 'content_block_start':
        if (ev.content_block.type === 'text') {
          blocks[ev.index] = { type: 'text', text: '' }
        } else if (ev.content_block.type === 'tool_use') {
          blocks[ev.index] = {
            type: 'tool_use',
            id: ev.content_block.id,
            name: ev.content_block.name,
            input: {},
            _argsBuffer: '',
          }
        }
        break
      case 'content_block_delta': {
        const block = blocks[ev.index]
        if (!block) break
        if (
          ev.delta.type === 'text_delta' &&
          block.type === 'text'
        ) {
          block.text += ev.delta.text
        } else if (
          ev.delta.type === 'input_json_delta' &&
          block.type === 'tool_use'
        ) {
          ;(block as { _argsBuffer: string })._argsBuffer +=
            ev.delta.partial_json
        }
        break
      }
      case 'content_block_stop': {
        const block = blocks[ev.index]
        if (block && block.type === 'tool_use') {
          const buf = (block as { _argsBuffer: string })._argsBuffer
          if (buf) {
            try {
              block.input = JSON.parse(buf)
            } catch {
              block.input = {}
            }
          }
          delete (block as Partial<{ _argsBuffer: string }>)._argsBuffer
        }
        break
      }
      case 'message_delta':
        stopReason = (ev.delta.stop_reason ??
          null) as typeof stopReason
        if (ev.usage) usage = ev.usage as BetaUsage
        break
      case 'message_stop':
        break
    }
  }

  return {
    id: id || nextMessageId(),
    type: 'message',
    role: 'assistant',
    model,
    content: blocks.filter(Boolean) as Array<
      | { type: 'text'; text: string }
      | {
          type: 'tool_use'
          id: string
          name: string
          input: Record<string, unknown>
        }
    >,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  }
}
