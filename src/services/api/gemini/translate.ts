/**
 * Anthropic Messages API ↔ Gemini generateContent translation.
 *
 * All functions are pure: they take Anthropic-shaped data and return
 * Gemini-shaped data (or vice-versa). The thin GeminiClient in
 * `./index.ts` is responsible for transport; the translator owns the
 * wire-format mapping.
 *
 * Mapping reference:
 *   Anthropic                          Gemini
 *   ---------                          ------
 *   messages[].role: user|assistant    contents[].role: user|model
 *   system: string|TextBlock[]         systemInstruction: { parts:[{text}] }
 *   content: string                    parts: [{ text }]
 *   content: TextBlock                 parts: [{ text }]
 *   content: ToolUseBlock              parts: [{ functionCall: { name, args } }]
 *   content: ToolResultBlock           parts: [{ functionResponse: { name, response } }]
 *   content: ImageBlock (base64)       parts: [{ inlineData: { mimeType, data } }]
 *   tools[].input_schema (JSON Schema) tools[0].functionDeclarations[].parameters
 *   max_tokens                         generationConfig.maxOutputTokens
 *   temperature / top_p / top_k        generationConfig.{temperature,topP,topK}
 *   stop_sequences                     generationConfig.stopSequences
 *
 * Tool-result correlation: Anthropic uses `tool_use_id` (a string id)
 * to link tool_result back to the originating tool_use block. Gemini uses
 * the *function name* on `functionResponse`. We carry the name through by
 * looking up the matching tool_use within the same message history when
 * translating tool_result blocks.
 */

import type {
  BetaMessageParam,
  BetaContentBlockParam,
  BetaTextBlockParam,
  BetaImageBlockParam,
  BetaToolUseBlockParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
  BetaMessageStreamParams,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

// ---------- Gemini wire types (subset we use) ----------

export type GeminiRole = 'user' | 'model'

export interface GeminiTextPart {
  text: string
}
export interface GeminiInlineDataPart {
  inlineData: { mimeType: string; data: string }
}
export interface GeminiFunctionCallPart {
  functionCall: { name: string; args: Record<string, unknown> }
  /**
   * Gemini 3.x preview models (e.g. gemini-3-pro-preview) emit a
   * `thoughtSignature` alongside each `functionCall` part. The signature
   * MUST be echoed back verbatim on the next request that references this
   * tool call, otherwise the API rejects with HTTP 400 "missing
   * thought_signature". See:
   * https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures
   */
  thoughtSignature?: string
}
export interface GeminiThoughtPart {
  text: string
  thought: true
  thoughtSignature?: string
}
export interface GeminiFunctionResponsePart {
  functionResponse: {
    name: string
    response: Record<string, unknown>
  }
}
export type GeminiPart =
  | GeminiTextPart
  | GeminiInlineDataPart
  | GeminiFunctionCallPart
  | GeminiFunctionResponsePart
  | GeminiThoughtPart

/**
 * Process-wide cache mapping our synthesized tool_use_id (e.g.
 * "toolu_g_42") to the `thoughtSignature` Gemini originally returned with
 * that functionCall. Populated by the stream parser; consumed by the
 * request translator on the next turn.
 *
 * Keyed by tool_use_id rather than (name, argsJson) because the agent loop
 * stores tool_use blocks verbatim and round-trips them by id; arg JSON may
 * be normalized by the SDK between turns.
 */
export const THOUGHT_SIGNATURES = new Map<string, string>()

export interface GeminiContent {
  role: GeminiRole
  parts: GeminiPart[]
}

export interface GeminiFunctionDeclaration {
  name: string
  description?: string
  parameters?: Record<string, unknown>
}

export interface GeminiTool {
  functionDeclarations: GeminiFunctionDeclaration[]
}

export interface GeminiGenerationConfig {
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  stopSequences?: string[]
}

export interface GeminiGenerateContentRequest {
  contents: GeminiContent[]
  systemInstruction?: { parts: GeminiTextPart[] }
  tools?: GeminiTool[]
  toolConfig?: {
    functionCallingConfig?: {
      mode?: 'AUTO' | 'ANY' | 'NONE'
      allowedFunctionNames?: string[]
    }
  }
  generationConfig?: GeminiGenerationConfig
}

// ---------- request translation (Anthropic → Gemini) ----------

/** Build the {tool_use_id → tool_name} index used to translate tool_results. */
function indexToolUseNames(messages: BetaMessageParam[]): Map<string, string> {
  const idx = new Map<string, string>()
  for (const m of messages) {
    if (typeof m.content === 'string') continue
    for (const block of m.content) {
      if (block.type === 'tool_use') {
        idx.set(block.id, block.name)
      }
    }
  }
  return idx
}

/** Translate a single Anthropic content block to one Gemini part.  */
function blockToPart(
  block: BetaContentBlockParam,
  toolUseNames: Map<string, string>,
): GeminiPart | null {
  switch (block.type) {
    case 'text':
      return { text: (block as BetaTextBlockParam).text }

    case 'image': {
      const img = block as BetaImageBlockParam
      // Anthropic supports base64 image source; Gemini expects inlineData.
      if (img.source.type === 'base64') {
        return {
          inlineData: {
            mimeType: img.source.media_type,
            data: img.source.data,
          },
        }
      }
      // URL-based images are not supported by Vertex generateContent inline.
      return null
    }

    case 'tool_use': {
      const tu = block as BetaToolUseBlockParam
      const part: GeminiFunctionCallPart = {
        functionCall: {
          name: tu.name,
          args: (tu.input ?? {}) as Record<string, unknown>,
        },
      }
      const sig = THOUGHT_SIGNATURES.get(tu.id)
      if (sig) {
        part.thoughtSignature = sig
      }
      return part
    }

    case 'tool_result': {
      const tr = block as BetaToolResultBlockParam
      const name = toolUseNames.get(tr.tool_use_id) ?? tr.tool_use_id
      // Anthropic tool_result content can be string OR an array of blocks.
      let responseText: string
      if (typeof tr.content === 'string') {
        responseText = tr.content
      } else if (Array.isArray(tr.content)) {
        responseText = tr.content
          .map(c => (c.type === 'text' ? c.text : ''))
          .join('')
      } else {
        responseText = ''
      }
      return {
        functionResponse: {
          name,
          response: tr.is_error
            ? { error: responseText }
            : { content: responseText },
        },
      }
    }

    default:
      return null
  }
}

/** Translate the messages[] array to Gemini contents[].  */
export function messagesToContents(messages: BetaMessageParam[]): GeminiContent[] {
  const toolUseNames = indexToolUseNames(messages)
  const out: GeminiContent[] = []

  for (const m of messages) {
    const role: GeminiRole = m.role === 'assistant' ? 'model' : 'user'
    const parts: GeminiPart[] = []

    if (typeof m.content === 'string') {
      parts.push({ text: m.content })
    } else {
      for (const block of m.content as BetaContentBlockParam[]) {
        const p = blockToPart(block, toolUseNames)
        if (p) parts.push(p)
      }
    }

    // Gemini rejects empty parts arrays; drop the message if nothing maps.
    if (parts.length === 0) continue

    // Coalesce consecutive same-role messages (Gemini prefers alternating).
    const last = out[out.length - 1]
    if (last && last.role === role) {
      last.parts.push(...parts)
    } else {
      out.push({ role, parts })
    }
  }

  return out
}

/**
 * Anthropic tool input_schema is JSON Schema. Gemini accepts an OpenAPI
 * 3.0 schema *subset*. We strip the fields Gemini rejects and pass the
 * rest through. This is intentionally conservative — most tool schemas
 * authored against Anthropic are accepted as-is.
 */
function sanitizeJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return { type: 'object' }
  const s = schema as Record<string, unknown>

  // Fields Gemini's schema validator rejects.
  const drop = new Set([
    '$schema',
    '$id',
    'additionalProperties',
    'definitions',
    '$defs',
    'patternProperties',
    'unevaluatedProperties',
    'const',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'contentEncoding',
    'contentMediaType',
    'contentSchema',
    'oneOf',
    'allOf',
    'not',
    'if',
    'then',
    'else',
    'dependencies',
    'dependentRequired',
    'dependentSchemas',
    'propertyNames',
    'uniqueItems',
    'minContains',
    'maxContains',
    'examples',
    'default',
    'readOnly',
    'writeOnly',
    'deprecated',
  ])

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(s)) {
    if (drop.has(k)) continue
    if (k === 'properties' && v && typeof v === 'object') {
      const props: Record<string, unknown> = {}
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = sanitizeJsonSchema(pv)
      }
      out[k] = props
    } else if (k === 'items' && v && typeof v === 'object') {
      out[k] = sanitizeJsonSchema(v)
    } else if (k === 'anyOf' && Array.isArray(v)) {
      out[k] = v.map(m => sanitizeJsonSchema(m))
    } else if (k === 'format' && typeof v === 'string') {
      // Gemini only accepts a small whitelist of format values.
      const allowed = new Set(['enum', 'date-time', 'int32', 'int64', 'float', 'double'])
      if (allowed.has(v)) out[k] = v
    } else {
      out[k] = v
    }
  }

  // Gemini requires `type` on object/array schemas.
  if (!out.type && !out.anyOf) out.type = 'object'
  return out
}

export function toolsToGeminiTools(
  tools?: BetaToolUnion[],
): GeminiTool[] | undefined {
  if (!tools || tools.length === 0) return undefined
  // Only translate function-style tools; built-in tools (computer/bash/etc.)
  // are skipped because Gemini doesn't have analogues.
  const fnTools = tools.filter(
    (t): t is Extract<BetaToolUnion, { input_schema: unknown }> =>
      'input_schema' in t && 'name' in t,
  )
  if (fnTools.length === 0) return undefined
  return [
    {
      functionDeclarations: fnTools.map(t => ({
        name: t.name,
        description: (t as { description?: string }).description,
        parameters: sanitizeJsonSchema(t.input_schema),
      })),
    },
  ]
}

/** Anthropic system can be a string or an array of TextBlock-like objects. */
export function systemToInstruction(
  system: BetaMessageStreamParams['system'],
): GeminiGenerateContentRequest['systemInstruction'] | undefined {
  if (!system) return undefined
  if (typeof system === 'string') {
    if (!system.trim()) return undefined
    return { parts: [{ text: system }] }
  }
  if (Array.isArray(system)) {
    const text = system
      .map(b => (typeof b === 'string' ? b : b.type === 'text' ? b.text : ''))
      .join('')
    if (!text.trim()) return undefined
    return { parts: [{ text }] }
  }
  return undefined
}

export function buildGeminiRequest(
  params: BetaMessageStreamParams,
): GeminiGenerateContentRequest {
  const req: GeminiGenerateContentRequest = {
    contents: messagesToContents(params.messages as BetaMessageParam[]),
  }

  const sys = systemToInstruction(params.system)
  if (sys) req.systemInstruction = sys

  const tools = toolsToGeminiTools(params.tools as BetaToolUnion[] | undefined)
  if (tools) req.tools = tools

  const gen: GeminiGenerationConfig = {}
  if (params.max_tokens) gen.maxOutputTokens = params.max_tokens
  if (params.temperature !== undefined) gen.temperature = params.temperature
  if (params.top_p !== undefined) gen.topP = params.top_p
  if (params.top_k !== undefined) gen.topK = params.top_k
  if (params.stop_sequences && params.stop_sequences.length > 0) {
    gen.stopSequences = params.stop_sequences
  }
  if (Object.keys(gen).length > 0) req.generationConfig = gen

  return req
}

// ---------- response translation (Gemini → Anthropic) ----------

export interface GeminiUsageMetadata {
  promptTokenCount?: number
  candidatesTokenCount?: number
  totalTokenCount?: number
  cachedContentTokenCount?: number
}

export interface GeminiCandidate {
  content?: { role?: string; parts?: GeminiPart[] }
  finishReason?: string
  safetyRatings?: unknown[]
}

export interface GeminiGenerateContentResponse {
  candidates?: GeminiCandidate[]
  usageMetadata?: GeminiUsageMetadata
  promptFeedback?: unknown
}

/**
 * Anthropic stop_reason vocabulary:
 *   "end_turn" | "max_tokens" | "stop_sequence" | "tool_use"
 * Gemini finishReason vocabulary:
 *   "STOP" | "MAX_TOKENS" | "SAFETY" | "RECITATION" | "OTHER" | "FINISH_REASON_UNSPECIFIED"
 */
export function mapFinishReason(
  finish: string | undefined,
  hasToolCall: boolean,
): 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' | null {
  if (hasToolCall) return 'tool_use'
  switch (finish) {
    case 'MAX_TOKENS':
      return 'max_tokens'
    case 'STOP':
    case undefined:
      return 'end_turn'
    default:
      // SAFETY / RECITATION / OTHER → end_turn (Anthropic has no equivalent).
      return 'end_turn'
  }
}

let messageIdCounter = 0
export function nextMessageId(): string {
  messageIdCounter = (messageIdCounter + 1) >>> 0
  return `msg_gemini_${Date.now().toString(36)}_${messageIdCounter.toString(36)}`
}

let toolUseIdCounter = 0
export function nextToolUseId(): string {
  toolUseIdCounter = (toolUseIdCounter + 1) >>> 0
  return `toolu_gemini_${Date.now().toString(36)}_${toolUseIdCounter.toString(36)}`
}
