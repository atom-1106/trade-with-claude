/**
 * GeminiClient — an Anthropic-SDK-compatible facade backed by Vertex AI's
 * Gemini `generateContent` / `streamGenerateContent` endpoints.
 *
 * Public surface (matches the slice of `Anthropic` that `claude.ts` uses):
 *
 *   client.beta.messages.create(params)                  → Promise<BetaMessage>
 *   client.beta.messages.create({...params, stream:true})
 *                                                        → Promise<Stream<BetaRawMessageStreamEvent>>
 *   client.beta.messages.create(...).withResponse()      → Promise<{ data, request_id, response }>
 *   client.beta.messages.countTokens({model,messages,...})
 *                                                        → Promise<{ input_tokens: number }>
 *
 * Anything else on the `Anthropic` type intentionally throws so we surface
 * unsupported call sites loudly rather than corrupting agent state.
 */

import type {
  BetaMessage,
  BetaMessageStreamParams,
  BetaRawMessageStreamEvent,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { Stream } from '@anthropic-ai/sdk/streaming.mjs'

import {
  buildStreamUrl,
  buildGenerateUrl,
  getGeminiGoogleAuth,
  resolveGeminiProjectId,
  resolveGeminiRegion,
} from './auth.js'
import { buildGeminiRequest } from './translate.js'
import {
  collectStreamToMessage,
  translateGeminiStream,
} from './stream.js'

// ----------------------- options & errors -----------------------

export interface GeminiClientOptions {
  /** Override — otherwise resolved from env. */
  projectId?: string
  /** Override — otherwise resolved from env (default "global"). */
  region?: string
  /** Default model id to use if a request omits one. Gemini-style id, e.g. "gemini-3-pro-preview". */
  defaultModel?: string
  /** Per-request fetch timeout (ms). 0 / undefined = no timeout. */
  timeoutMs?: number
  /** Optional fetch implementation override (tests). */
  fetchImpl?: typeof fetch
}

export class GeminiAPIError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: string,
  ) {
    super(message)
    this.name = 'GeminiAPIError'
  }
}

// ----------------------- request options -----------------------

interface RequestOptions {
  signal?: AbortSignal
  // The Anthropic SDK accepts `headers` and `timeout` on options; we accept
  // them for shape compatibility but only honour `signal`/`timeout`.
  headers?: Record<string, string>
  timeout?: number
}

// ----------------------- the client -----------------------

export function createGeminiClient(opts: GeminiClientOptions = {}): GeminiClient {
  return new GeminiClient(opts)
}

export class GeminiClient {
  private readonly fetchImpl: typeof fetch
  private readonly defaultTimeoutMs: number
  private readonly explicitProjectId?: string
  private readonly explicitRegion?: string
  /** Public so the agent loop can read it like the real Anthropic client.  */
  public readonly beta: { messages: GeminiMessagesAPI }

  constructor(opts: GeminiClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.defaultTimeoutMs = opts.timeoutMs ?? 0
    this.explicitProjectId = opts.projectId
    this.explicitRegion = opts.region
    this.beta = { messages: new GeminiMessagesAPI(this) }
  }

  /** @internal */
  async _resolveProjectId(): Promise<string> {
    if (this.explicitProjectId) return this.explicitProjectId
    return resolveGeminiProjectId()
  }

  /** @internal */
  _resolveRegion(): string {
    return this.explicitRegion ?? resolveGeminiRegion()
  }

  /** @internal */
  async _authHeader(): Promise<string> {
    const auth = await getGeminiGoogleAuth()
    // GoogleAuth#getAccessToken returns a string token in v9+.
    const token =
      (typeof auth.getAccessToken === 'function'
        ? await auth.getAccessToken()
        : null) ?? null
    if (!token) {
      // Fallback via the underlying client.
      const client = await auth.getClient()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tok = await (client as any).getAccessToken?.()
      const v = typeof tok === 'string' ? tok : tok?.token
      if (!v) {
        throw new Error(
          'Gemini provider: failed to obtain Google access token. ' +
            'Ensure ADC is configured (gcloud auth application-default login).',
        )
      }
      return `Bearer ${v}`
    }
    return `Bearer ${token}`
  }

  /** @internal */
  _doFetch(
    url: string,
    init: RequestInit,
    reqOpts?: RequestOptions,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(reqOpts?.headers ?? {}),
      ...((init.headers as Record<string, string>) ?? {}),
    }

    const ctrl = new AbortController()
    const onUserAbort = () => ctrl.abort()
    if (reqOpts?.signal) reqOpts.signal.addEventListener('abort', onUserAbort)

    const timeoutMs = reqOpts?.timeout ?? this.defaultTimeoutMs
    const timer =
      timeoutMs > 0
        ? setTimeout(() => ctrl.abort(new Error('gemini-request-timeout')), timeoutMs)
        : null

    return this.fetchImpl(url, {
      ...init,
      headers,
      signal: ctrl.signal,
    }).finally(() => {
      if (timer) clearTimeout(timer)
      if (reqOpts?.signal)
        reqOpts.signal.removeEventListener('abort', onUserAbort)
    })
  }
}

// ----------------------- messages api -----------------------

/**
 * Anthropic-compatible `Stream<T>`. The real SDK exposes a class with an
 * async iterator + a `controller` and `toReadableStream()`; we only need
 * the async-iterator surface that the agent loop consumes.
 */
class GeminiStream<T> implements AsyncIterable<T> {
  constructor(private readonly source: AsyncGenerator<T, void, undefined>) {}
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this.source
  }
}

class GeminiMessagesAPI {
  constructor(private readonly client: GeminiClient) {}

  /**
   * Mirror of `anthropic.beta.messages.create()`.
   *
   * - When `params.stream === true`, returns a thenable that resolves to a
   *   `Stream<BetaRawMessageStreamEvent>`. The returned promise also exposes
   *   `.withResponse()` (matching Anthropic's `APIPromise`).
   * - Otherwise, returns a promise of `BetaMessage`.
   */
  create(
    params: BetaMessageStreamParams & { stream?: boolean },
    options?: RequestOptions,
  ): GeminiCreatePromise {
    const isStreaming = params.stream === true
    const inner = this._invoke(params, options, isStreaming)
    return wrapAsCreatePromise(inner, isStreaming)
  }

  /**
   * Lightweight token counter — Gemini exposes `:countTokens` but the
   * agent loop only ever asks for an upper bound. We approximate with
   * a 4-chars-per-token heuristic over the serialised request, which is
   * within ~15 % of the real value for English chat. Replace with the
   * real endpoint if precision becomes important.
   */
  async countTokens(params: {
    model?: string
    messages: BetaMessageStreamParams['messages']
    system?: BetaMessageStreamParams['system']
    tools?: BetaMessageStreamParams['tools']
  }): Promise<{ input_tokens: number }> {
    const req = buildGeminiRequest({
      model: params.model ?? 'gemini-pro',
      max_tokens: 1,
      messages: params.messages,
      system: params.system,
      tools: params.tools,
    } as BetaMessageStreamParams)
    const chars = JSON.stringify(req).length
    return { input_tokens: Math.max(1, Math.ceil(chars / 4)) }
  }

  /** @internal — handles both streaming and non-streaming. */
  private async _invoke(
    params: BetaMessageStreamParams & { stream?: boolean },
    options: RequestOptions | undefined,
    streaming: boolean,
  ): Promise<{
    data: BetaMessage | Stream<BetaRawMessageStreamEvent>
    response: Response
    request_id: string
  }> {
    const projectId = await this.client._resolveProjectId()
    const region = this.client._resolveRegion()
    const model = params.model
    if (!model || typeof model !== 'string') {
      throw new GeminiAPIError(400, 'Gemini provider: params.model is required')
    }
    const body = JSON.stringify(buildGeminiRequest(params))

    const url = streaming
      ? buildStreamUrl(projectId, region, model)
      : buildGenerateUrl(projectId, region, model)

    const auth = await this.client._authHeader()

    const response = await this.client._doFetch(
      url,
      {
        method: 'POST',
        body,
        headers: {
          Authorization: auth,
          // Vertex requires explicit accept for SSE.
          ...(streaming ? { Accept: 'text/event-stream' } : {}),
        },
      },
      options,
    )

    if (!response.ok) {
      const errBody = await safeReadText(response)
      throw new GeminiAPIError(
        response.status,
        `Gemini ${streaming ? 'stream' : 'generate'} failed (${response.status}): ${errBody.slice(0, 500)}`,
        errBody,
      )
    }

    const requestId =
      response.headers.get('x-request-id') ??
      response.headers.get('x-vertex-request-id') ??
      `gemini_${Date.now().toString(36)}`

    if (streaming) {
      const stream = new GeminiStream<BetaRawMessageStreamEvent>(
        translateGeminiStream(response, model),
      )
      return {
        data: stream as unknown as Stream<BetaRawMessageStreamEvent>,
        response,
        request_id: requestId,
      }
    }

    // Non-streaming: Vertex still returns the same shape as a single chunk.
    const json = (await response.json()) as Parameters<
      typeof translateGeminiStream
    >[0] extends never
      ? never
      : unknown

    // Fake a one-element stream from the JSON body so we can re-use the
    // streaming translator without duplicating event-emission logic.
    const fakeBody = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(json)}\n\n`),
        )
        ctrl.close()
      },
    })
    const fakeResp = new Response(fakeBody, { status: 200 })
    const message = await collectStreamToMessage(
      translateGeminiStream(fakeResp, model),
      model,
    )
    return {
      data: hydrateMessage(message),
      response,
      request_id: requestId,
    }
  }
}

// ----------------------- helpers -----------------------

/**
 * Anthropic's APIPromise resolves to T but also exposes `.withResponse()`
 * which resolves to `{ data, response, request_id }`. We replicate just
 * enough of that shape for `claude.ts` to work.
 */
export interface GeminiCreatePromise
  extends Promise<BetaMessage | Stream<BetaRawMessageStreamEvent>> {
  withResponse(): Promise<{
    data: BetaMessage | Stream<BetaRawMessageStreamEvent>
    response: Response
    request_id: string
  }>
}

function wrapAsCreatePromise(
  inner: Promise<{
    data: BetaMessage | Stream<BetaRawMessageStreamEvent>
    response: Response
    request_id: string
  }>,
  _isStreaming: boolean,
): GeminiCreatePromise {
  // We resolve the visible promise with `data`, but also stash the full
  // envelope so `withResponse()` can return it without a second request.
  const dataPromise = inner.then(r => r.data)
  const decorated = dataPromise as GeminiCreatePromise
  decorated.withResponse = () => inner
  return decorated
}

async function safeReadText(r: Response): Promise<string> {
  try {
    return await r.text()
  } catch {
    return ''
  }
}

/**
 * `collectStreamToMessage` returns a structurally-compatible BetaMessage
 * but the SDK's nominal type has more fields. Pad it out with sensible
 * defaults so a strict consumer never sees `undefined`.
 */
function hydrateMessage(
  m: Awaited<ReturnType<typeof collectStreamToMessage>>,
): BetaMessage {
  return {
    id: m.id,
    type: 'message',
    role: 'assistant',
    model: m.model,
    content: m.content as unknown as BetaMessage['content'],
    stop_reason: m.stop_reason as BetaMessage['stop_reason'],
    stop_sequence: m.stop_sequence,
    usage:
      m.usage ??
      ({
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        server_tool_use: null,
        service_tier: 'standard',
      } as unknown as BetaUsage),
  } as unknown as BetaMessage
}
