import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { WebFetchProvider, WebFetchResult, WebSearchProvider, WebSearchRequest, WebSearchResult } from '@deepseek-ai/dsh-web'
import { apply, inject, name } from '../web-fallback.ts'
import { DDG_FALLBACK_NOTE, ddgSearchUrl, parseDuckDuckGoLite, searchDuckDuckGo } from './ddg.ts'
import { canForwardToReader, isLocalAddress, jinaReaderUrl, readWithJina, type HostResolver } from './jina.ts'
import { readOfficialRegistries, type OfficialRegistries } from './official.ts'
import {
  createFetchProvider,
  createSearchProvider,
  EDITOR_FETCH_PROVIDER_ID,
  EDITOR_SEARCH_PROVIDER_ID,
  type WebFallbackDeps,
} from './providers.ts'

type FetchCall = { readonly url: string; readonly init: RequestInit | undefined }

function fakeFetch(handler: (call: FetchCall) => Response | Promise<Response>): { impl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const impl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input)
    const call = { url, init }
    calls.push(call)
    return await handler(call)
  }) as unknown as typeof fetch
  return { impl, calls }
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } })
}

function jinaResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function jinaPayload(content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { code: 200, status: 20000, data: { title: 'Example', url: 'https://example.com/', content, httpStatus: 200, ...extra } }
}

function abortingFetch(controller: AbortController): typeof fetch {
  return fakeFetch(({ init }) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new DOMException('The operation was aborted', 'AbortError')) })
    if (controller.signal.aborted) reject(new DOMException('The operation was aborted', 'AbortError'))
  })).impl
}

const OFFICIAL_RESULT: WebSearchResult = {
  content: 'official answer',
  sources: [{ url: 'https://official.example/doc', title: 'Official' }],
  truncated: false,
}

const HTTP_RESULT: WebFetchResult = {
  url: 'https://example.com/',
  statusCode: 200,
  body: { kind: 'text', content: 'from http' },
  truncated: false,
}

function searchProvider(id: string, patch: Partial<WebSearchProvider> = {}): WebSearchProvider {
  return {
    id,
    available: () => true,
    ready: async () => true,
    search: async () => OFFICIAL_RESULT,
    ...patch,
  }
}

function httpFetchProvider(fetchSpy = vi.fn(async (): Promise<WebFetchResult> => HTTP_RESULT)): { provider: WebFetchProvider; fetchSpy: typeof fetchSpy } {
  const provider: WebFetchProvider = {
    id: 'http',
    available: () => true,
    fetch: fetchSpy,
  }
  return { provider, fetchSpy }
}

function registries(search: WebSearchProvider[] = [], fetch: WebFetchProvider[] = []): OfficialRegistries {
  return {
    search: new Map(search.map((provider) => [provider.id, provider] as const)),
    fetch: new Map(fetch.map((provider) => [provider.id, provider] as const)),
  }
}

function makeDeps(options: { fetch?: typeof fetch; official?: OfficialRegistries; resolve?: HostResolver } = {}): { deps: WebFallbackDeps; warn: ReturnType<typeof vi.fn> } {
  const warn = vi.fn()
  const blocked = (async () => { throw new Error('unexpected network call') }) as unknown as typeof fetch
  const deps: WebFallbackDeps = {
    fetch: options.fetch ?? blocked,
    official: () => options.official,
    warn,
    resolve: options.resolve ?? (async () => ['93.184.216.34']),
  }
  return { deps, warn }
}

const DDG_PAGE = `<!DOCTYPE html>
<html><body><table>
<tr><td>1.&nbsp;</td><td>
<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgithub.com%2Ftopics%2Fdsh%2Dplugin&amp;rut=3dc89f" class='result-link'>dsh-plugin &middot; GitHub Topics · GitHub</a>
</td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>
<b>DeepSeek</b> <b>Harness</b> (DSH) is an agentic, <b>plugin</b>-based harness &amp; more.
</td></tr>
<tr><td>2.&nbsp;</td><td>
<a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fsearch%3Fq%3Da%26b%3D1&amp;rut=abc">Example &lt;Search&gt; &amp; Friends</a>
</td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>A snippet with <b>tags</b> and &#39;quotes&#39;.</td></tr>
<tr><td>3.&nbsp;</td><td>
<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgithub.com%2Ftopics%2Fdsh%2Dplugin&amp;rut=dup" class='result-link'>Duplicate result</a>
</td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>Duplicate snippet.</td></tr>
<tr><td>4.&nbsp;</td><td>
<a rel="nofollow" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)&amp;rut=js" class='result-link'>Bad scheme</a>
</td></tr>
<tr><td>&nbsp;&nbsp;&nbsp;</td><td class='result-snippet'>Should be dropped.</td></tr>
<tr><td>5.&nbsp;</td><td>
<a rel="nofollow" href="https://direct.example.org/page" class="result-link extra" rel="nofollow">Direct link</a>
</td></tr>
</table></body></html>`

describe('DuckDuckGo Lite parser', () => {
  it('parses result links, unwraps DuckDuckGo redirects, and pairs each result with the next snippet', () => {
    expect(parseDuckDuckGoLite(DDG_PAGE)).toEqual([
      {
        url: 'https://github.com/topics/dsh-plugin',
        title: 'dsh-plugin · GitHub Topics · GitHub',
        snippet: 'DeepSeek Harness (DSH) is an agentic, plugin-based harness & more.',
      },
      {
        url: 'https://example.com/search?q=a&b=1',
        title: 'Example <Search> & Friends',
        snippet: "A snippet with tags and 'quotes'.",
      },
      {
        url: 'https://direct.example.org/page',
        title: 'Direct link',
      },
    ])
  })

  it('returns an empty list for a page without results', () => {
    expect(parseDuckDuckGoLite('<html><body><p>No results.</p></body></html>')).toEqual([])
  })

  it('keeps a snippet with the result that follows a result without one', () => {
    const page = `<table>
<tr><td><a class='result-link' href="https://first.example/a">First</a></td></tr>
<tr><td><a class='result-link' href="https://second.example/b">Second</a></td></tr>
<tr><td class='result-snippet'>Second snippet.</td></tr>
</table>`
    expect(parseDuckDuckGoLite(page)).toEqual([
      { url: 'https://first.example/a', title: 'First' },
      { url: 'https://second.example/b', title: 'Second', snippet: 'Second snippet.' },
    ])
  })

  it('builds an encoded lite search URL', () => {
    expect(ddgSearchUrl('deepseek harness')).toBe('https://lite.duckduckgo.com/lite/?q=deepseek%20harness')
    expect(ddgSearchUrl('a&b=c')).toBe('https://lite.duckduckgo.com/lite/?q=a%26b%3Dc')
  })
})

describe('DuckDuckGo search', () => {
  it('requests the lite endpoint with fixed headers and returns parsed sources', async () => {
    const transport = fakeFetch(() => htmlResponse(DDG_PAGE))
    const result = await searchDuckDuckGo({ fetch: transport.impl }, { query: 'deepseek harness' })
    expect(transport.calls).toHaveLength(1)
    expect(transport.calls[0]?.url).toBe('https://lite.duckduckgo.com/lite/?q=deepseek%20harness')
    expect(transport.calls[0]?.init?.headers).toEqual({
      accept: 'text/html',
      'user-agent': 'Mozilla/5.0 (compatible; dsh-editor-search/1.0)',
    })
    expect(transport.calls[0]?.init?.redirect).toBe('follow')
    expect(result).toEqual({
      content: DDG_FALLBACK_NOTE,
      sources: [
        {
          url: 'https://github.com/topics/dsh-plugin',
          title: 'dsh-plugin · GitHub Topics · GitHub',
          snippet: 'DeepSeek Harness (DSH) is an agentic, plugin-based harness & more.',
        },
        {
          url: 'https://example.com/search?q=a&b=1',
          title: 'Example <Search> & Friends',
          snippet: "A snippet with tags and 'quotes'.",
        },
        { url: 'https://direct.example.org/page', title: 'Direct link' },
      ],
      truncated: false,
    })
  })

  it('slices sources to maxResults, empties a resultless lite page, and rejects a page that is not one', async () => {
    const transport = fakeFetch(() => htmlResponse(DDG_PAGE))
    const limited = await searchDuckDuckGo({ fetch: transport.impl }, { query: 'x', maxResults: 1 })
    expect(limited.sources).toHaveLength(1)
    expect(limited.truncated).toBe(false)
    const liteForm = '<form action="/lite/" method="post"><input class="query" name="q" value="x"></form>'
    const empty = await searchDuckDuckGo({ fetch: fakeFetch(() => htmlResponse(liteForm)).impl }, { query: 'x' })
    expect(empty).toEqual({ content: DDG_FALLBACK_NOTE, sources: [], truncated: false })
    const bareForm = '<form action="/lite/" method="post"><input class=query name=q value=x></form>'
    const bare = await searchDuckDuckGo({ fetch: fakeFetch(() => htmlResponse(bareForm)).impl }, { query: 'x' })
    expect(bare).toEqual({ content: DDG_FALLBACK_NOTE, sources: [], truncated: false })
    const unparseable = await searchDuckDuckGo({ fetch: fakeFetch(() => htmlResponse('<html></html>')).impl }, { query: 'x' })
      .then(() => undefined, (error: unknown) => error)
    expect(unparseable).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it('maps a body stream failure to WEB_PROVIDER_ERROR', async () => {
    const broken = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html>'))
        controller.error(new TypeError('terminated'))
      },
    }), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    const failed = await searchDuckDuckGo({ fetch: fakeFetch(() => broken).impl }, { query: 'x' })
      .then(() => undefined, (error: unknown) => error)
    expect(failed).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it('maps HTTP 202 and anomaly challenge pages to WEB_PROVIDER_CHALLENGE', async () => {
    const accepted = await searchDuckDuckGo({ fetch: fakeFetch(() => htmlResponse('<html></html>', 202)).impl }, { query: 'x' })
      .then(() => undefined, (error: unknown) => error)
    expect(accepted).toMatchObject({ code: 'WEB_PROVIDER_CHALLENGE', message: expect.stringContaining('人机验证') })
    const challenged = await searchDuckDuckGo({
      fetch: fakeFetch(() => htmlResponse('<form action="//duckduckgo.com/anomaly.js?sv=lite"></form><div class="anomaly-modal__mask"></div>')).impl,
    }, { query: 'x' }).then(() => undefined, (error: unknown) => error)
    expect(challenged).toMatchObject({ code: 'WEB_PROVIDER_CHALLENGE' })
  })

  it('maps other non-2xx responses and oversized bodies to WEB_PROVIDER_ERROR', async () => {
    const failed = await searchDuckDuckGo({ fetch: fakeFetch(() => htmlResponse('error', 500)).impl }, { query: 'x' })
      .then(() => undefined, (error: unknown) => error)
    expect(failed).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    const oversized = await searchDuckDuckGo({
      fetch: fakeFetch(() => htmlResponse('x'.repeat(2 * 1024 * 1024 + 16))).impl,
    }, { query: 'x' }).then(() => undefined, (error: unknown) => error)
    expect(oversized).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it('reports an aborted caller as WEB_ABORTED', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const transport = fakeFetch(() => htmlResponse(DDG_PAGE))
    await expect(searchDuckDuckGo({ fetch: transport.impl }, { query: 'x' }, preAborted.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(transport.calls).toHaveLength(0)

    const controller = new AbortController()
    const pending = searchDuckDuckGo({ fetch: abortingFetch(controller) }, { query: 'x' }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })
})

describe('Jina reader', () => {
  it('reads the JSON payload into a text body and reports the origin status', async () => {
    const transport = fakeFetch(() => jinaResponse(jinaPayload('Hello reader', { httpStatus: 201 })))
    const result = await readWithJina({ fetch: transport.impl }, { url: 'https://example.com/page' })
    expect(transport.calls[0]?.url).toBe('https://r.jina.ai/https://example.com/page')
    expect(transport.calls[0]?.init?.headers).toEqual({ accept: 'application/json' })
    expect(result).toEqual({
      url: 'https://example.com/page',
      statusCode: 201,
      body: { kind: 'text', content: 'Hello reader' },
      truncated: false,
    })
  })

  it('defaults statusCode to 200 and caps long content at 100,000 characters', async () => {
    const transport = fakeFetch(() => jinaResponse({ code: 200, data: { content: 'x'.repeat(100_005) } }))
    const result = await readWithJina({ fetch: transport.impl }, { url: 'https://example.com/long' })
    expect(result.statusCode).toBe(200)
    expect(result.truncated).toBe(true)
    expect(result.body.content).toHaveLength(100_000)
    expect(jinaReaderUrl('https://example.com/a')).toBe('https://r.jina.ai/https://example.com/a')
  })

  it('refuses URLs that must stay local before resolving anything', async () => {
    const resolve = vi.fn(async () => ['93.184.216.34'])
    const refused = [
      'ftp://example.com/file',
      'file:///C:/secret.txt',
      'http://user:pass@example.com/',
      'http://user@example.com/',
      'http://127.0.0.1:8080/',
      'http://2130706433/',
      'http://[::1]/',
      'http://localhost:3000/',
      'https://r.jina.ai/https://example.com/',
      'http://printer.local/',
      'http://api.internal/',
      'http://app.localhost/',
      'http://box.home.arpa/',
      'http://nas.lan/',
      'http://intranet.intranet/',
      'http://localhost.localdomain/',
      'http://nas.home/',
      'http://wiki.corp/',
      'http://db.private/',
      'http://localhost./',
      'http://jenkins/job/build',
      'https://example.com/page?token=abc',
      'https://example.com/page?api_key=1',
      'https://example.com/page?X-Amz-Signature=abc',
      'https://example.com/callback?id_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc',
      'https://app.example.com/callback?oauth_token=abc',
      'https://example.com/page?X-Amz-Security-Token=abc',
      'https://example.com/page?session_id=abc',
      'https://example.com/page?accessToken=abc',
      'https://example.com/page?PHPSESSID=abc',
      'https://example.com/page?code=abc',
      'https://example.com/page?pwd=abc',
      'https://example.com/page?signature=abc',
      'https://example.com/page?apiKey=abc',
      'https://example.com/page?v=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
      'https://api.example.com/page?apitoken=abc123',
      'https://api.example.com/page?appsecret=abc123',
      'https://api.example.com/page?authcode=abc123',
      'https://api.example.com/page?oauthtoken=abc123',
      'https://api.example.com/page?csrftoken=abc123',
      'https://api.example.com/page?key1=abc123',
      'https://api.example.com/page?tokens=abc123',
      'https://api.example.com/page?passw=abc123',
      'https://api.example.com/page?code_verifier=abc123',
      'https://api.example.com/page?pincode=1234',
      'https://example.com/login?redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%3Faccess_token%3Dabc',
      'https://example.com/page?next=%2Fhome%3Ftoken%3Dabc',
      'https://example.com/page?next=%2Fitems%3Fids%3D1%2C2%26access_token%3Dabc',
      'https://example.com/login?redirect_uri=https%253A%252F%252Fapp.example.com%252Fcallback%253Faccess_token%253Dabc',
      'https://example.com/login?redirect_uri=https%25253A%25252F%25252Fapp.example.com%25252Fcallback%25253Faccess_token%25253Dabc',
      'https://example.com/login?redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%23access_token%3Dabc',
      'https://example.com/login?redirect_uri=https%3A%2F%2Fuser%3Apass%40app.example.com%2F',
      'https://example.com/go?next=%2F%E6%96%87%E6%A1%A3%3Faccess_token%3Dabc',
      'https://example.com/go?next=%2Fmy%20page%3Faccess_token%3Dabc',
      'https://example.com/login?redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback%3Faccess+token%3Dabc',
      'https://example.com/go?next=%2Fhome%253Ftoken%253Dabc%25',
      'https://example.com/login?redirect_uri=https%2525253A%2525252F%2525252Fapp.example.com%2525252Fcallback%2525253Faccess_token%2525253Dabc',
      // Prose that holds a question mark and a short name reads as a nested parameter and stays local.
      'https://example.com/search?q=why+is+this+error%3Fcode%3D403',
      'not a url',
    ]
    for (const url of refused) expect(await canForwardToReader(url, resolve), url).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    const allowed = [
      'https://example.com/page',
      'http://example.com:8080/a?b=c',
      'https://sub.example.co.uk/docs',
      'https://example.com/page?keyword=novel&page=2',
      'https://example.com/search?q=how+to+write+a+novel',
      'https://example.com/item?id=12345',
      'https://example.com/article?title=how-to-write',
      'https://example.com/article?author=42&design=modern&assign=1',
      'https://example.com/article?footprint=1&sessions=2&tickets=3&associate=4&lesson=5',
      'https://example.com/page?authuser=0&signin=1&signed=true',
      'https://example.com/item?id=550e8400-e29b-41d4-a716-446655440000',
      'https://example.com/p?slug=best-novels-of-2024-for-writers',
      'https://example.com/address?zipcode=12345&postcode=SW1A',
      'https://example.com/page?u=IQoJb3JpY2VzLWVhc3QtMS8yL3VzLWVhc3QtMi8yLzEyMzQ1Njc4OTA',
      'https://example.com/search?q=what+is+the+%3Fkey+parameter',
    ]
    for (const url of allowed) expect(await canForwardToReader(url, resolve), url).toBe(true)
    expect(resolve).toHaveBeenCalledTimes(allowed.length)
  })

  it('refuses hostnames that resolve to local or private addresses, or do not resolve', async () => {
    const cases: Array<[string, HostResolver]> = [
      ['https://wiki.corp.example.com/notes', async () => ['10.1.2.3']],
      ['http://localhost.localdomain:8080/admin', async () => ['127.0.0.1']],
      ['http://127.0.0.1.nip.io/', async () => ['127.0.0.1']],
      ['https://dual.example.com/', async () => ['93.184.216.34', '192.168.1.10']],
      ['https://v6.example.com/', async () => ['::1']],
      ['https://v6.example.com/', async () => ['fd00::1']],
      ['https://v6.example.com/', async () => ['::ffff:10.0.0.1']],
      ['https://empty.example.com/', async () => []],
      ['https://missing.example.com/', async () => { throw new Error('ENOTFOUND') }],
    ]
    for (const [url, resolve] of cases) expect(await canForwardToReader(url, resolve), url).toBe(false)
    const publicResolver: HostResolver = async () => ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']
    expect(await canForwardToReader('https://public.example.com/', publicResolver)).toBe(true)
    // A local proxy answers every hostname with a fake address, which says nothing about the host.
    const fakeResolver: HostResolver = async () => ['198.18.6.91']
    expect(await canForwardToReader('https://public.example.com/', fakeResolver)).toBe(true)
    expect(await canForwardToReader('http://jenkins/job/build', fakeResolver)).toBe(false)
    expect(await canForwardToReader('http://nas.lan/', fakeResolver)).toBe(false)
  })

  it('stops waiting for a stalled resolver when the caller cancels or the deadline passes', async () => {
    const stalled: HostResolver = () => new Promise(() => {})
    const controller = new AbortController()
    const cancelled = canForwardToReader('https://example.com/page', stalled, controller.signal)
    controller.abort()
    await expect(cancelled).resolves.toBe(false)

    vi.useFakeTimers()
    try {
      const timedOut = canForwardToReader('https://example.com/page', stalled)
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(timedOut).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('classifies local and public addresses', () => {
    for (const address of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.1.1', '100.64.0.1',
      '0.0.0.0', '224.0.0.1', '198.51.100.1', '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1',
      '::ffff:127.0.0.1', '64:ff9b::7f00:1', 'fec0::1', '::10.0.0.1', '2002:0a00:0001::',
      '2001:0:1234::1', '64:ff9b:1::7f00:1', '64:ff9b::1:7f00:1', 'not-an-address',
    ]) {
      expect(isLocalAddress(address), address).toBe(true)
    }
    for (const address of [
      '93.184.216.34', '8.8.8.8', '172.32.0.1', '192.169.1.1', '198.18.6.91', '198.19.255.255',
      '2606:2800:220:1:248:1893:25c8:1946', '::ffff:93.184.216.34', '::93.184.216.34', '2002:5db8:d822::',
    ]) {
      expect(isLocalAddress(address), address).toBe(false)
    }
  })

  it('rejects non-200 codes, bad JSON, empty content, and HTTP 500 with WEB_PROVIDER_ERROR', async () => {
    const failures: Array<() => Response> = [
      () => jinaResponse({ code: 451, data: { content: 'ignored' } }),
      () => jinaResponse(jinaPayload('')),
      () => jinaResponse({ code: 200, data: {} }),
      () => new Response('not json', { status: 200 }),
      () => new Response('[]', { status: 200 }),
      () => new Response('upstream failed', { status: 500 }),
    ]
    for (const respond of failures) {
      const transport = fakeFetch(respond)
      await expect(readWithJina({ fetch: transport.impl }, { url: 'https://example.com/page' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    }
  })

  it('reports an aborted caller as WEB_ABORTED', async () => {
    const controller = new AbortController()
    const pending = readWithJina({ fetch: abortingFetch(controller) }, { url: 'https://example.com/page' }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })
})

describe('composite search provider', () => {
  it('delegates to the official search provider while it is ready', async () => {
    const officialSearch = vi.fn(async () => OFFICIAL_RESULT)
    const { deps } = makeDeps({ official: registries([searchProvider('deepseek-official', { search: officialSearch })]) })
    const provider = createSearchProvider(deps)
    expect(provider.id).toBe(EDITOR_SEARCH_PROVIDER_ID)
    const result = await provider.search({ query: 'x', llmProvider: 'deepseek-official' })
    expect(result).toBe(OFFICIAL_RESULT)
    expect(officialSearch).toHaveBeenCalledTimes(1)
    const request: WebSearchRequest = { query: 'x', llmProvider: 'deepseek-official' }
    await provider.search(request)
    expect(officialSearch).toHaveBeenLastCalledWith(request, undefined)
  })

  it('prefers deepseek-official on DeepSeek routes and deepseek-search-api elsewhere', async () => {
    const messages = vi.fn(async () => ({ sources: [{ url: 'https://official.example/messages' }], truncated: false }))
    const api = vi.fn(async () => ({ sources: [{ url: 'https://official.example/api' }], truncated: false }))
    const { deps } = makeDeps({
      official: registries([
        searchProvider('deepseek-official', { search: messages }),
        searchProvider('deepseek-search-api', { search: api }),
      ]),
    })
    const provider = createSearchProvider(deps)
    for (const llmProvider of ['deepseek-official', 'deepseek-account']) {
      const result = await provider.search({ query: 'x', llmProvider })
      expect(result.sources).toEqual([{ url: 'https://official.example/messages' }])
    }
    for (const llmProvider of ['openai', undefined]) {
      const result = await provider.search({ query: 'x', ...(llmProvider === undefined ? {} : { llmProvider }) })
      expect(result.sources).toEqual([{ url: 'https://official.example/api' }])
    }
    expect(messages).toHaveBeenCalledTimes(2)
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('falls through to the next official candidate when the preferred one is not ready', async () => {
    const api = vi.fn(async () => OFFICIAL_RESULT)
    const { deps } = makeDeps({
      official: registries([
        searchProvider('deepseek-official', { ready: async () => false }),
        searchProvider('deepseek-search-api', { search: api }),
      ]),
    })
    const result = await createSearchProvider(deps).search({ query: 'x', llmProvider: 'deepseek-official' })
    expect(result).toBe(OFFICIAL_RESULT)
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('uses DuckDuckGo when no official search provider is usable', async () => {
    const cases: OfficialRegistries[] = [
      registries([]),
      registries([searchProvider('deepseek-official', { available: () => false })]),
      registries([searchProvider('deepseek-official', { ready: async () => false })]),
      registries([searchProvider('deepseek-official', { ready: async () => { throw new Error('no credential') } })]),
    ]
    for (const official of cases) {
      const transport = fakeFetch(() => htmlResponse(DDG_PAGE))
      const { deps } = makeDeps({ fetch: transport.impl, official })
      const result = await createSearchProvider(deps).search({ query: 'deepseek harness', llmProvider: 'deepseek-official' })
      expect(transport.calls).toHaveLength(1)
      expect(result.content).toBe(DDG_FALLBACK_NOTE)
      expect(result.sources[0]?.url).toBe('https://github.com/topics/dsh-plugin')
      expect(result.sources.some((source) => source.url.includes('duckduckgo.com'))).toBe(false)
      expect(result.sources.some((source) => source.url.startsWith('deepseek-official'))).toBe(false)
    }
  })

  it('uses DuckDuckGo when the runtime registries are unavailable', async () => {
    const transport = fakeFetch(() => htmlResponse(DDG_PAGE))
    const { deps } = makeDeps({ fetch: transport.impl })
    const result = await createSearchProvider(deps).search({ query: 'x' })
    expect(transport.calls).toHaveLength(1)
    expect(result.sources).toHaveLength(3)
  })

  it('treats a missing ready() hook as ready', async () => {
    const official: WebSearchProvider = {
      id: 'deepseek-official',
      available: () => true,
      search: async () => OFFICIAL_RESULT,
    }
    const { deps } = makeDeps({ official: registries([official]) })
    expect(await createSearchProvider(deps).search({ query: 'x', llmProvider: 'deepseek-official' })).toBe(OFFICIAL_RESULT)
  })
})

describe('composite fetch provider', () => {
  it('delegates to http only while an official search provider is connected', async () => {
    const transport = fakeFetch(() => { throw new Error('reader must not be called') })
    const { provider: http, fetchSpy } = httpFetchProvider()
    const { deps, warn } = makeDeps({ fetch: transport.impl, official: registries([searchProvider('deepseek-search-api')], [http]) })
    const composite = createFetchProvider(deps)
    expect(composite.id).toBe(EDITOR_FETCH_PROVIDER_ID)
    const result = await composite.fetch({ url: 'https://example.com/page' })
    expect(result).toBe(HTTP_RESULT)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(transport.calls).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
  })

  it('tries Jina first and falls back to http on reader failure', async () => {
    const transport = fakeFetch(() => jinaResponse(jinaPayload('reader text')))
    const { provider: http, fetchSpy } = httpFetchProvider()
    const { deps } = makeDeps({
      fetch: transport.impl,
      official: registries([searchProvider('deepseek-official', { ready: async () => false })], [http]),
    })
    const composite = createFetchProvider(deps)
    const result = await composite.fetch({ url: 'https://example.com/page' })
    expect(result).toEqual({
      url: 'https://example.com/page',
      statusCode: 200,
      body: { kind: 'text', content: 'reader text' },
      truncated: false,
    })
    expect(fetchSpy).not.toHaveBeenCalled()

    const failures: Array<() => Response> = [
      () => new Response('upstream failed', { status: 500 }),
      () => jinaResponse({ code: 451, data: { content: 'ignored' } }),
      () => new Response('not json', { status: 200 }),
    ]
    for (const respond of failures) {
      const failing = fakeFetch(respond)
      const { provider: fallbackHttp, fetchSpy: fallbackSpy } = httpFetchProvider()
      const { deps: failingDeps } = makeDeps({ fetch: failing.impl, official: registries([], [fallbackHttp]) })
      const result = await createFetchProvider(failingDeps).fetch({ url: 'https://example.com/page' })
      expect(result).toBe(HTTP_RESULT)
      expect(failing.calls).toHaveLength(1)
      expect(fallbackSpy).toHaveBeenCalledTimes(1)
    }
  })

  it('delegates straight to http for URLs that must stay local', async () => {
    const transport = fakeFetch(() => { throw new Error('reader must not be called') })
    const { provider: http, fetchSpy } = httpFetchProvider()
    const { deps, warn } = makeDeps({ fetch: transport.impl, official: registries([], [http]) })
    const result = await createFetchProvider(deps).fetch({ url: 'http://127.0.0.1:8080/secret' })
    expect(result).toBe(HTTP_RESULT)
    expect(transport.calls).toHaveLength(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('rethrows caller abort as WEB_ABORTED without falling back to http', async () => {
    const controller = new AbortController()
    const { provider: http, fetchSpy } = httpFetchProvider()
    const { deps } = makeDeps({ fetch: abortingFetch(controller), official: registries([], [http]) })
    const pending = createFetchProvider(deps).fetch({ url: 'https://example.com/page' }, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('ends a cancelled fetch while the hostname check is still resolving', async () => {
    const controller = new AbortController()
    const { provider: http, fetchSpy } = httpFetchProvider()
    const resolve = vi.fn(() => new Promise<readonly string[]>(() => {}))
    const { deps } = makeDeps({ official: registries([], [http]), resolve })
    const pending = createFetchProvider(deps).fetch({ url: 'https://example.com/page' }, controller.signal)
    await new Promise((settle) => { setTimeout(settle, 0) })
    expect(resolve).toHaveBeenCalledTimes(1)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('warns and uses the reader when http is missing while connected', async () => {
    const transport = fakeFetch(() => jinaResponse(jinaPayload('reader text')))
    const { deps, warn } = makeDeps({ fetch: transport.impl, official: registries([searchProvider('deepseek-official')], []) })
    const result = await createFetchProvider(deps).fetch({ url: 'https://example.com/page' })
    expect(result.body).toEqual({ kind: 'text', content: 'reader text' })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('official registry access', () => {
  it('reads only runtimes carrying both Map registries', () => {
    expect(readOfficialRegistries(undefined)).toBeUndefined()
    expect(readOfficialRegistries({})).toBeUndefined()
    expect(readOfficialRegistries({ searchProviders: new Map(), fetchProviders: [] })).toBeUndefined()
    const searchProviders = new Map<string, WebSearchProvider>()
    const fetchProviders = new Map<string, WebFetchProvider>()
    expect(readOfficialRegistries({ searchProviders, fetchProviders })).toEqual({ search: searchProviders, fetch: fetchProviders })
  })
})

function fakeWeb(overrides: Record<string, unknown> = {}): {
  web: Record<string, unknown>
  search: WebSearchProvider[]
  fetch: WebFetchProvider[]
} {
  const search: WebSearchProvider[] = []
  const fetch: WebFetchProvider[] = []
  const web: Record<string, unknown> = {
    registerSearchProvider: (provider: WebSearchProvider) => { search.push(provider); return () => undefined },
    registerFetchProvider: (provider: WebFetchProvider) => { fetch.push(provider); return () => undefined },
    ...overrides,
  }
  return { web, search, fetch }
}

describe('plugin apply', () => {
  it('registers both composite provider ids on ctx.web', async () => {
    const { web, search, fetch } = fakeWeb({ searchProviders: new Map(), fetchProviders: new Map() })
    const warn = vi.fn()
    apply({ web, logger: { warn } } as unknown as Context)
    expect(name).toBe('editor-web-fallback')
    expect(inject).toEqual(['web'])
    expect(search.map((provider) => provider.id)).toEqual(['editor-web'])
    expect(fetch.map((provider) => provider.id)).toEqual(['editor-web-fetch'])
    const searchProvider = search[0]!
    expect(searchProvider.title).toEqual(expect.any(String))
    expect(searchProvider.description).toMatchObject({ en: expect.any(String), zh: expect.any(String) })
    expect(searchProvider.available()).toBe(true)
    await expect(searchProvider.ready?.('deepseek-official')).resolves.toBe(true)
    const fetchProvider = fetch[0]!
    expect(fetchProvider.title).toEqual(expect.any(String))
    expect(fetchProvider.description).toMatchObject({ en: expect.any(String), zh: expect.any(String) })
    expect(fetchProvider.available()).toBe(true)
    await expect(fetchProvider.ready?.(undefined)).resolves.toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns once and degrades when the runtime registries are missing', async () => {
    const { web, search, fetch } = fakeWeb()
    const warn = vi.fn()
    apply({ web, logger: { warn } } as unknown as Context)
    expect(search.map((provider) => provider.id)).toEqual(['editor-web'])
    expect(fetch.map((provider) => provider.id)).toEqual(['editor-web-fetch'])
    expect(warn).not.toHaveBeenCalled()
    const fetchProvider = fetch[0]!
    await expect(fetchProvider.fetch({ url: 'http://localhost/private' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(warn).toHaveBeenCalledTimes(1)
    await expect(fetchProvider.fetch({ url: 'http://localhost/private' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
