import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { testProviderConnection } from './connection-test.ts'

const servers: Server[] = []

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<{ baseURL: string; server: Server }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      void Promise.resolve(handler(req, res, body))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return { baseURL: `http://127.0.0.1:${port}`, server }
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })),
  )
})

function mockCtx(options: {
  credentials?: Record<string, string>
  providers?: Record<string, unknown>
} = {}): Context {
  const services: Record<string, unknown> = {
    credentials: {
      resolve: async (ref: string) => {
        const value = options.credentials?.[ref]
        return value === undefined ? undefined : { value }
      },
    },
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers: options.providers ?? {} } }],
    },
  }
  return { get: (name: string) => services[name] } as unknown as Context
}

describe('models.test.connection host probe', () => {
  it('passes immediately on first SSE chunk for openai-completions even if server keeps stream open', async () => {
    let seenUrl = ''
    let seenAuth = ''
    let seenBody: Record<string, unknown> = {}
    const { baseURL } = await startServer((req, res, body) => {
      seenUrl = req.url ?? ''
      seenAuth = String(req.headers['authorization'] ?? '')
      seenBody = JSON.parse(body) as Record<string, unknown>
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('data: {"id":"cmpl-1","choices":[{"delta":{"content":"OK"}}]}\n\n')
      // Intentionally keep connection open to prove first-chunk fast return.
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'custom',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL,
      apiKey: 'sk-draft-secret-123',
    })
    expect(seenUrl).toBe('/v1/chat/completions')
    expect(seenAuth).toBe('Bearer sk-draft-secret-123')
    expect(seenBody).toMatchObject({ model: 'gpt-5', stream: true, max_tokens: 16 })
    expect(result).toMatchObject({
      ok: true,
      value: {
        ok: true,
        mode: 'stream',
        status: 200,
        endpoint: `${baseURL}/v1/chat/completions`,
        reply: 'OK',
      },
    })
  })

  it('supports openai-responses and non-streaming JSON fallback', async () => {
    let seenUrl = ''
    const { baseURL } = await startServer((req, res) => {
      seenUrl = req.url ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'resp-1', output_text: 'OK' }))
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'openai-custom',
      model: 'gpt-5',
      api: 'openai-responses',
      baseURL: `${baseURL}/v2`,
      apiKey: 'sk-resp-key',
    })
    expect(seenUrl).toBe('/v2/responses')
    expect(result).toMatchObject({
      ok: true,
      value: {
        ok: true,
        mode: 'json',
        status: 200,
        endpoint: `${baseURL}/v2/responses`,
        reply: 'OK',
      },
    })
  })

  it('supports anthropic-messages with x-api-key and anthropic-version headers', async () => {
    let seenUrl = ''
    let seenKey = ''
    let seenVersion = ''
    const { baseURL } = await startServer((req, res) => {
      seenUrl = req.url ?? ''
      seenKey = String(req.headers['x-api-key'] ?? '')
      seenVersion = String(req.headers['anthropic-version'] ?? '')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"OK"}}\n\n')
      res.end()
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'anthropic-custom',
      model: 'claude-sonnet-4-5',
      api: 'anthropic-messages',
      baseURL: `${baseURL}/v1`,
      apiKey: 'sk-ant-secret',
    })
    expect(seenUrl).toBe('/v1/messages')
    expect(seenKey).toBe('sk-ant-secret')
    expect(seenVersion).toBe('2023-06-01')
    expect(result).toMatchObject({
      ok: true,
      value: { ok: true, mode: 'stream', status: 200, reply: 'OK' },
    })
  })

  it('supports google-generative-ai using x-goog-api-key header and never puts key in query string', async () => {
    let seenUrl = ''
    let seenGoogKey = ''
    const { baseURL } = await startServer((req, res) => {
      seenUrl = req.url ?? ''
      seenGoogKey = String(req.headers['x-goog-api-key'] ?? '')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}\n\n')
      res.end()
    })

    const result = await testProviderConnection(
      mockCtx({ credentials: { GEMINI_CUSTOM_API_KEY: 'AIza-secret-header-only' } }),
      {
        provider: 'gemini-custom',
        model: 'gemini-4-neon',
        api: 'google-generative-ai',
        baseURL: `${baseURL}/v1beta`,
        credentialRef: 'GEMINI_CUSTOM_API_KEY',
      },
    )
    expect(seenUrl).toBe('/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse')
    expect(seenUrl).not.toContain('key=')
    expect(seenUrl).not.toContain('AIza-secret-header-only')
    expect(seenGoogKey).toBe('AIza-secret-header-only')
    expect(result).toMatchObject({
      ok: true,
      value: { ok: true, mode: 'stream', status: 200, reply: 'OK' },
    })
    expect(JSON.stringify(result)).not.toContain('AIza-secret-header-only')
  })

  it('scrubs API key from HTTP error responses and rejects redirects without following', async () => {
    let followedRedirect = false
    const { baseURL } = await startServer((req, res) => {
      if (req.url === '/redirect-target') {
        followedRedirect = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      if (req.url?.startsWith('/redir')) {
        res.writeHead(302, { location: `${baseURL}/redirect-target` })
        res.end()
        return
      }
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid key sk-very-secret-token-999' } }))
    })

    const errResult = await testProviderConnection(mockCtx(), {
      provider: 'custom',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL,
      apiKey: 'sk-very-secret-token-999',
    })
    expect(errResult).toMatchObject({
      ok: true,
      value: { ok: false, status: 401, mode: 'json' },
    })
    expect(JSON.stringify(errResult)).not.toContain('sk-very-secret-token-999')
    expect((errResult as { ok: true; value: { error?: string } }).value.error).toContain('***')

    const redirResult = await testProviderConnection(mockCtx(), {
      provider: 'custom',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL: `${baseURL}/redir#`,
      apiKey: 'sk-redir-secret',
    })
    expect(followedRedirect).toBe(false)
    expect(redirResult).toMatchObject({
      ok: true,
      value: { ok: false, status: 302 },
    })
  })

  it('honors trailing # for verbatim direct URLs without appending /v1', async () => {
    let seenUrl = ''
    const { baseURL } = await startServer((req, res) => {
      seenUrl = req.url ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }))
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'custom',
      model: 'local-model',
      api: 'openai-completions',
      baseURL: `${baseURL}/custom-gateway#`,
    })
    expect(seenUrl).toBe('/custom-gateway/chat/completions')
    expect(result).toMatchObject({
      ok: true,
      value: { ok: true, mode: 'json', endpoint: `${baseURL}/custom-gateway/chat/completions` },
    })
  })

  it('handles timeout and caller AbortSignal cancellation cleanly', async () => {
    const { baseURL } = await startServer((_req, _res) => {
      // Never respond so timeout and abort paths are exercised deterministically.
    })

    const timedOut = await testProviderConnection(
      mockCtx(),
      { provider: 'slow', model: 'gpt-5', api: 'openai-completions', baseURL },
      undefined,
      { timeoutMs: 80 },
    )
    expect(timedOut).toMatchObject({
      ok: true,
      value: { ok: false, error: expect.stringContaining('超时') },
    })

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)
    const aborted = await testProviderConnection(
      mockCtx(),
      { provider: 'slow', model: 'gpt-5', api: 'openai-completions', baseURL },
      controller.signal,
      { timeoutMs: 5_000 },
    )
    expect(aborted).toMatchObject({
      ok: true,
      value: { ok: false, error: expect.stringContaining('取消') },
    })
  })

  it('honors preserveBaseURL for saved unversioned URLs without appending /v1', async () => {
    let seenUrl = ''
    const { baseURL } = await startServer((req, res) => {
      seenUrl = req.url ?? ''
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }))
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'saved-custom',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL: `${baseURL}/custom-saved`,
      preserveBaseURL: true,
    })
    expect(seenUrl).toBe('/custom-saved/chat/completions')
    expect(result).toMatchObject({
      ok: true,
      value: { ok: true, mode: 'json', endpoint: `${baseURL}/custom-saved/chat/completions`, reply: 'OK' },
    })
  })

  it('rejects empty {} or non-inference HTTP 200 JSON responses instead of false-passing', async () => {
    const { baseURL } = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(req.url?.includes('health') ? JSON.stringify({ status: 'ok' }) : '{}')
    })

    const emptyObj = await testProviderConnection(mockCtx(), {
      provider: 'custom',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL,
    })
    expect(emptyObj).toMatchObject({
      ok: true,
      value: { ok: false, mode: 'json', status: 200, error: expect.stringContaining('可识别的推理响应') },
    })

    const healthObj = await testProviderConnection(mockCtx(), {
      provider: 'custom',
      model: 'claude-sonnet-4-5',
      api: 'anthropic-messages',
      baseURL: `${baseURL}/health#`,
    })
    expect(healthObj).toMatchObject({
      ok: true,
      value: { ok: false, mode: 'json', status: 200, error: expect.stringContaining('可识别的推理响应') },
    })
  })

  it('distinguishes >64 KB non-streaming bodies from empty responses with a clear limit error', async () => {
    const { baseURL } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'A'.repeat(70_000) } }] }))
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'oversized',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL,
    })
    expect(result).toMatchObject({
      ok: true,
      value: { ok: false, mode: 'json', status: 200, error: expect.stringContaining('64 KB') },
    })
    expect((result as { ok: true; value: { error?: string } }).value.error).not.toContain('空响应')
  })

  it('flushes multi-byte UTF-8 SSE bytes cleanly when stream ends without trailing blank line', async () => {
    const payload = Buffer.from('data: {"id":"cmpl-zh","choices":[{"delta":{"content":"你好"}}]}', 'utf8')
    // Split directly inside a 3-byte UTF-8 sequence ("你" = E4 BD A0).
    const splitAt = payload.indexOf(0xE4) + 1
    const { baseURL } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(payload.subarray(0, splitAt))
      res.end(payload.subarray(splitAt))
    })

    const result = await testProviderConnection(mockCtx(), {
      provider: 'utf8-sse',
      model: 'gpt-5',
      api: 'openai-completions',
      baseURL,
    })
    expect(result).toMatchObject({
      ok: true,
      value: { ok: true, mode: 'stream', status: 200, reply: '你好' },
    })
  })
})
