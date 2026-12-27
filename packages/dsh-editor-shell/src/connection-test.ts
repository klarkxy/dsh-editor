/**
 * Host RPC `models.test.connection`: runs a minimal streaming inference probe
 * across OpenAI Completions, OpenAI Responses, Anthropic Messages, and Google
 * Generative AI (Gemini). Passes as soon as the first valid SSE chunk arrives
 * (with non-streaming JSON fallback), rejects redirects, and scrubs API keys
 * from returned errors and endpoints.
 */
import type { Context } from '@deepseek-ai/cordis'
import { CONNECTION_TEST_PROTOCOLS, effectiveEndpointPreview, isValidEndpointBaseURL } from './provider-endpoint.ts'

export const CONNECTION_TEST_TIMEOUT_MS = 180_000
const CONNECTION_TEST_BODY_LIMIT = 65_536

export type ConnectionTestPayload = {
  provider?: unknown
  model?: unknown
  api?: unknown
  baseURL?: unknown
  preserveBaseURL?: unknown
  apiKey?: unknown
  credentialRef?: unknown
}

export type ConnectionTestValue = {
  ok: boolean
  latencyMs: number
  endpoint: string
  mode: 'stream' | 'json'
  status?: number
  reply?: string
  error?: string
}

export type ConnectionTestRpcResult =
  | { ok: true; value: ConnectionTestValue }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }

export type ConnectionTestDeps = {
  fetcher?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

type ProviderProfileLike = {
  apiKeyEnv?: unknown
  headers?: unknown
}

type CredentialServiceLike = {
  resolve(ref: string): Promise<{ value?: unknown } | undefined>
}

type SettingsServiceLike = {
  describe(): Array<{ ns?: string; value?: { providers?: Record<string, unknown> }; user?: { providers?: Record<string, unknown> } }>
}

function derivedCredentialRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

function readProviderProfile(ctx: Context, provider: string): ProviderProfileLike | undefined {
  try {
    const settings = ctx.get('settings') as SettingsServiceLike | undefined
    if (!settings || typeof settings.describe !== 'function') return undefined
    const namespace = settings.describe().find((entry) => entry.ns === 'llm-pi-ai')
    const providers = namespace?.value?.providers ?? namespace?.user?.providers
    const profile = providers?.[provider]
    return profile && typeof profile === 'object' ? (profile as ProviderProfileLike) : undefined
  } catch {
    return undefined
  }
}

async function resolveConnectionKey(
  ctx: Context,
  provider: string,
  payload: ConnectionTestPayload,
  profile: ProviderProfileLike | undefined,
): Promise<string | undefined> {
  if (typeof payload.apiKey === 'string' && payload.apiKey.trim().length > 0) {
    return payload.apiKey.trim()
  }
  const explicitRef = typeof payload.credentialRef === 'string' && payload.credentialRef.trim().length > 0
    ? payload.credentialRef.trim()
    : undefined
  const profileRef = typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv.trim().length > 0
    ? profile.apiKeyEnv.trim()
    : undefined
  const ref = explicitRef ?? profileRef ?? derivedCredentialRef(provider)
  const credentials = ctx.get('credentials') as CredentialServiceLike | undefined
  if (!credentials || typeof credentials.resolve !== 'function') return undefined
  try {
    const hit = await credentials.resolve(ref)
    return typeof hit?.value === 'string' && hit.value.trim().length > 0 ? hit.value.trim() : undefined
  } catch {
    return undefined
  }
}

function scrubSecret(text: string, apiKey: string | undefined): string {
  let out = text
  if (apiKey && apiKey.length > 0) {
    out = out.split(apiKey).join('***')
    const encoded = encodeURIComponent(apiKey)
    if (encoded !== apiKey) out = out.split(encoded).join('***')
  }
  return out
}

function sanitizeEndpointForDisplay(endpoint: string, apiKey: string | undefined): string {
  try {
    const parsed = new URL(endpoint)
    parsed.username = ''
    parsed.password = ''
    if (parsed.searchParams.has('key')) parsed.searchParams.delete('key')
    return scrubSecret(parsed.toString(), apiKey)
  } catch {
    return scrubSecret(endpoint, apiKey)
  }
}

async function boundedText(response: Response): Promise<{ text: string; truncated: boolean }> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > CONNECTION_TEST_BODY_LIMIT) {
    await response.body?.cancel().catch(() => undefined)
    return { text: '', truncated: true }
  }
  if (response.body === null) return { text: '', truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.byteLength > CONNECTION_TEST_BODY_LIMIT) {
        const room = CONNECTION_TEST_BODY_LIMIT - total
        if (room > 0) chunks.push(value.subarray(0, room))
        total = CONNECTION_TEST_BODY_LIMIT
        truncated = true
        break
      }
      total += value.byteLength
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(body), truncated }
}

function extractErrorMessage(text: string, apiKey: string | undefined): string {
  let detail = text
  try {
    const parsed = JSON.parse(text) as unknown
    const item = Array.isArray(parsed) ? parsed[0] : parsed
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const error = record['error']
      if (typeof error === 'string') detail = error
      else if (error && typeof error === 'object' && typeof (error as Record<string, unknown>)['message'] === 'string') {
        detail = (error as Record<string, unknown>)['message'] as string
      } else if (typeof record['message'] === 'string') {
        detail = record['message']
      }
    }
  } catch { /* keep raw text */ }
  return scrubSecret(detail, apiKey).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400)
}

function extractReplyText(api: string, body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  const record = body as Record<string, unknown>
  if (api === 'openai-completions') {
    const choices = record['choices']
    const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined
    const message = first?.['message'] as Record<string, unknown> | undefined
    const delta = first?.['delta'] as Record<string, unknown> | undefined
    const content = message?.['content'] ?? delta?.['content']
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content.map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string'
        ? ((part as Record<string, unknown>)['text'] as string)
        : '')).join('')
    }
  }
  if (api === 'openai-responses') {
    if (record['type'] === 'response.output_text.delta' && typeof record['delta'] === 'string') {
      return record['delta']
    }
    if (typeof record['output_text'] === 'string') return record['output_text']
    const output = record['output']
    if (Array.isArray(output)) {
      for (const item of output) {
        if (!item || typeof item !== 'object') continue
        const content = (item as Record<string, unknown>)['content']
        if (!Array.isArray(content)) continue
        const text = content.map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string'
          ? ((part as Record<string, unknown>)['text'] as string)
          : '')).join('')
        if (text.length > 0) return text
      }
    }
  }
  if (api === 'anthropic-messages') {
    if (Array.isArray(record['content'])) {
      return record['content'].map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string'
        ? ((part as Record<string, unknown>)['text'] as string)
        : '')).join('')
    }
    const delta = record['delta'] as Record<string, unknown> | undefined
    if (record['type'] === 'content_block_delta' && typeof delta?.['text'] === 'string') {
      return delta['text']
    }
  }
  if (api === 'google-generative-ai') {
    const candidates = record['candidates']
    const first = Array.isArray(candidates) ? (candidates[0] as Record<string, unknown> | undefined) : undefined
    const content = first?.['content'] as Record<string, unknown> | undefined
    const parts = content?.['parts']
    if (Array.isArray(parts)) {
      return parts.map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>)['text'] === 'string'
        ? ((part as Record<string, unknown>)['text'] as string)
        : '')).join('')
    }
  }
  return ''
}

function isRecognizedInferenceResponse(api: string, body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  if (api === 'openai-completions') {
    return Array.isArray(record['choices']) && record['choices'].length > 0
  }
  if (api === 'openai-responses') {
    if (typeof record['output_text'] === 'string') return true
    if (Array.isArray(record['output']) && record['output'].length > 0) return true
    if (typeof record['id'] === 'string' && record['object'] === 'response') return true
    return false
  }
  if (api === 'anthropic-messages') {
    if (Array.isArray(record['content']) && record['content'].length > 0) return true
    if (record['type'] === 'message') return true
    return false
  }
  if (api === 'google-generative-ai') {
    return Array.isArray(record['candidates']) && record['candidates'].length > 0
  }
  return false
}

function interpretStreamData(
  api: string,
  data: string,
  apiKey: string | undefined,
): { ok: true; reply?: string } | { ok: false; error: string } | undefined {
  const trimmed = data.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed === '[DONE]') return { ok: false, error: '服务结束了流式响应，但未返回任何推理分片。' }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>
  const nestedResponse = record['response'] as Record<string, unknown> | undefined
  const reported = record['error'] ?? nestedResponse?.['error']
  if (reported !== undefined || record['type'] === 'error' || record['type'] === 'response.failed') {
    const detail = reported !== undefined
      ? extractErrorMessage(JSON.stringify({ error: reported }), apiKey)
      : extractErrorMessage(trimmed, apiKey)
    return { ok: false, error: `接口报告错误${detail ? `：${detail}` : ''}` }
  }
  const reply = scrubSecret(extractReplyText(api, parsed), apiKey).replace(/\s+/g, ' ').trim().slice(0, 120)
  return { ok: true, ...(reply.length > 0 ? { reply } : {}) }
}

async function readFirstStreamEvent(
  response: Response,
  api: string,
  apiKey: string | undefined,
): Promise<{ ok: true; reply?: string } | { ok: false; error: string }> {
  const reader = response.body?.getReader()
  if (reader === undefined) return { ok: false, error: '服务返回了空的流式响应。' }
  const decoder = new TextDecoder()
  let buffer = ''
  let total = 0
  const inspectBlock = (block: string) => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    return interpretStreamData(api, data, apiKey)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        buffer += decoder.decode()
        for (;;) {
          const separator = /\r?\n\r?\n/.exec(buffer)
          if (separator === null) break
          const outcome = inspectBlock(buffer.slice(0, separator.index))
          buffer = buffer.slice(separator.index + separator[0].length)
          if (outcome !== undefined) return outcome
        }
        if (buffer.trim().length === 0) return { ok: false, error: '服务返回了空的流式响应。' }
        break
      }
      total += value.byteLength
      if (total > CONNECTION_TEST_BODY_LIMIT) return { ok: false, error: '流式响应超出测试读取上限。' }
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const separator = /\r?\n\r?\n/.exec(buffer)
        if (separator === null) break
        const outcome = inspectBlock(buffer.slice(0, separator.index))
        buffer = buffer.slice(separator.index + separator[0].length)
        if (outcome !== undefined) return outcome
      }
    }
    const trailing = inspectBlock(buffer)
    return trailing ?? { ok: false, error: '服务返回的流式响应中没有可识别的推理分片。' }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function badRequest(message: string): ConnectionTestRpcResult {
  return { ok: false, error: { code: 'bad-request', message, details: {} } }
}

export async function testProviderConnection(
  ctx: Context,
  rawPayload: unknown,
  signal?: AbortSignal,
  deps: ConnectionTestDeps = {},
): Promise<ConnectionTestRpcResult> {
  const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
    ? (rawPayload as ConnectionTestPayload)
    : {}
  const provider = typeof payload.provider === 'string' ? payload.provider.trim() : ''
  const model = typeof payload.model === 'string' ? payload.model.trim() : ''
  const api = typeof payload.api === 'string' ? payload.api.trim() : ''
  const rawBaseURL = typeof payload.baseURL === 'string' ? payload.baseURL.trim() : ''
  const preserveBaseURL = payload.preserveBaseURL === true

  if (provider.length === 0) return badRequest('请先填写提供方标识。')
  if (model.length === 0) return badRequest('请先添加至少一个模型，再测试连接。')
  if (!CONNECTION_TEST_PROTOCOLS.has(api)) return badRequest(`暂不支持测试协议“${api}”。`)
  if (rawBaseURL.length === 0 || !isValidEndpointBaseURL(rawBaseURL, api, { preserveBaseURL })) {
    return badRequest('API 地址必须是有效的 http:// 或 https:// 地址。')
  }

  const baseEndpoint = effectiveEndpointPreview(rawBaseURL, api, model, { preserveBaseURL })
  let parsedEndpoint: URL
  try {
    parsedEndpoint = new URL(baseEndpoint)
    if (parsedEndpoint.protocol !== 'http:' && parsedEndpoint.protocol !== 'https:') throw new Error('invalid protocol')
  } catch {
    return badRequest('API 地址必须是有效的 http:// 或 https:// 地址。')
  }

  const profile = readProviderProfile(ctx, provider)
  const apiKey = await resolveConnectionKey(ctx, provider, payload, profile)
  const headers = new Headers()
  if (profile?.headers && typeof profile.headers === 'object' && !Array.isArray(profile.headers)) {
    for (const [name, value] of Object.entries(profile.headers as Record<string, unknown>)) {
      if (typeof name === 'string' && typeof value === 'string') headers.set(name, value)
    }
  }

  let requestUrl = parsedEndpoint.toString()
  let body: Record<string, unknown>
  if (api === 'openai-completions') {
    if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
    body = {
      model,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      stream: true,
      max_tokens: 16,
    }
  } else if (api === 'openai-responses') {
    if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
    body = {
      model,
      input: 'Reply with OK.',
      stream: true,
      max_output_tokens: 16,
    }
  } else if (api === 'anthropic-messages') {
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
    headers.set('anthropic-version', '2023-06-01')
    body = {
      model,
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    }
  } else {
    /* Gemini 必须通过 x-goog-api-key 请求头传密钥，严禁把 key 拼入查询串。 */
    const geminiUrl = new URL(requestUrl)
    geminiUrl.searchParams.delete('key')
    if (!geminiUrl.searchParams.has('alt')) geminiUrl.searchParams.set('alt', 'sse')
    requestUrl = geminiUrl.toString()
    if (apiKey !== undefined) headers.set('x-goog-api-key', apiKey)
    body = {
      contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
      generationConfig: { maxOutputTokens: 16 },
    }
  }

  headers.set('content-type', 'application/json')
  headers.set('accept', 'text/event-stream, application/json')

  const safeEndpoint = sanitizeEndpointForDisplay(requestUrl, apiKey)
  const fetcher = deps.fetcher ?? globalThis.fetch
  const timeoutMs = deps.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS
  const now = deps.now ?? Date.now
  const timeout = AbortSignal.timeout(timeoutMs)
  const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const started = now()

  let response: Response
  try {
    response = await fetcher(requestUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: requestSignal,
    })
  } catch (error) {
    const latencyMs = Math.max(0, now() - started)
    const rawReason = error instanceof Error ? error.message : String(error)
    const message = timeout.aborted
      ? `连接超时（${Math.round(timeoutMs / 1000)} 秒）。请检查网络、代理或 API 地址。`
      : signal?.aborted
        ? '测试已取消。'
        : `无法连接到 ${parsedEndpoint.origin}：${scrubSecret(rawReason, apiKey)}`
    return { ok: true, value: { ok: false, latencyMs, endpoint: safeEndpoint, mode: 'stream', error: message } }
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined)
    const latencyMs = Math.max(0, now() - started)
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs,
        endpoint: safeEndpoint,
        mode: 'stream',
        status: response.status,
        error: `服务返回重定向（HTTP ${response.status}）。请把 API 地址直接填写为最终地址。`,
      },
    }
  }

  if (!response.ok) {
    let text = ''
    try { text = (await boundedText(response)).text } catch { /* ignore */ }
    const latencyMs = Math.max(0, now() - started)
    const detail = extractErrorMessage(text, apiKey)
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const mode: 'stream' | 'json' = contentType.includes('text/event-stream') ? 'stream' : 'json'
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs,
        endpoint: safeEndpoint,
        mode,
        status: response.status,
        error: `服务返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`,
      },
    }
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('text/event-stream')) {
    try {
      const outcome = await readFirstStreamEvent(response, api, apiKey)
      const latencyMs = Math.max(0, now() - started)
      if (!outcome.ok) {
        return { ok: true, value: { ok: false, latencyMs, endpoint: safeEndpoint, mode: 'stream', status: response.status, error: outcome.error } }
      }
      return {
        ok: true,
        value: {
          ok: true,
          latencyMs,
          endpoint: safeEndpoint,
          mode: 'stream',
          status: response.status,
          ...(outcome.reply ? { reply: outcome.reply } : {}),
        },
      }
    } catch (error) {
      const latencyMs = Math.max(0, now() - started)
      const rawReason = error instanceof Error ? error.message : String(error)
      const message = timeout.aborted
        ? `连接超时（${Math.round(timeoutMs / 1000)} 秒）。请检查网络、代理或 API 地址。`
        : signal?.aborted
          ? '测试已取消。'
          : `读取流式响应失败：${scrubSecret(rawReason, apiKey)}`
      return { ok: true, value: { ok: false, latencyMs, endpoint: safeEndpoint, mode: 'stream', status: response.status, error: message } }
    }
  }

  let bounded: { text: string; truncated: boolean }
  try {
    bounded = await boundedText(response)
  } catch (error) {
    const rawReason = error instanceof Error ? error.message : String(error)
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs: Math.max(0, now() - started),
        endpoint: safeEndpoint,
        mode: 'json',
        status: response.status,
        error: `读取响应失败：${scrubSecret(rawReason, apiKey)}`,
      },
    }
  }
  const latencyMs = Math.max(0, now() - started)
  if (bounded.truncated) {
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs,
        endpoint: safeEndpoint,
        mode: 'json',
        status: response.status,
        error: '服务响应超出 64 KB 测试读取上限，未能验证为兼容的推理接口响应。',
      },
    }
  }
  const text = bounded.text
  if (text.trim().length === 0) {
    return {
      ok: true,
      value: { ok: false, latencyMs, endpoint: safeEndpoint, mode: 'json', status: response.status, error: '服务返回了空响应，这个地址可能不是推理接口。' },
    }
  }
  let parsedBody: unknown
  try {
    parsedBody = JSON.parse(text)
  } catch {
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs,
        endpoint: safeEndpoint,
        mode: 'json',
        status: response.status,
        error: '接口返回的不是 JSON。请检查 API 地址、协议类型，或确认该地址是否是兼容的推理接口。',
      },
    }
  }
  const firstEntry = Array.isArray(parsedBody) ? parsedBody[0] : parsedBody
  if (firstEntry && typeof firstEntry === 'object' && (firstEntry as Record<string, unknown>)['error']) {
    const detail = extractErrorMessage(text, apiKey)
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs,
        endpoint: safeEndpoint,
        mode: 'json',
        status: response.status,
        error: `接口报告错误${detail ? `：${detail}` : ''}`,
      },
    }
  }
  if (!isRecognizedInferenceResponse(api, firstEntry)) {
    return {
      ok: true,
      value: {
        ok: false,
        latencyMs,
        endpoint: safeEndpoint,
        mode: 'json',
        status: response.status,
        error: '接口返回了 JSON，但未包含可识别的推理响应字段。请检查 API 地址和协议类型。',
      },
    }
  }
  const reply = scrubSecret(extractReplyText(api, firstEntry), apiKey).replace(/\s+/g, ' ').trim().slice(0, 120)
  return {
    ok: true,
    value: {
      ok: true,
      latencyMs,
      endpoint: safeEndpoint,
      mode: 'json',
      status: response.status,
      ...(reply.length > 0 ? { reply } : {}),
    },
  }
}
