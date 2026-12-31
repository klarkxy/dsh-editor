import { WebError, type WebSearchRequest, type WebSearchResult, type WebSearchSource } from '@deepseek-ai/dsh-web'
import { cancelBody, requestAndRead, type FetchLike } from './transport.ts'

const DDG_LITE_ENDPOINT = 'https://lite.duckduckgo.com/lite/'
const DDG_USER_AGENT = 'Mozilla/5.0 (compatible; dsh-editor-search/1.0)'
const DDG_TIMEOUT_MS = 15_000
const DDG_MAX_BODY_BYTES = 2 * 1024 * 1024
/** Shown to the model so it knows the answer did not come from the official search. */
export const DDG_FALLBACK_NOTE = '未连接官方 DeepSeek 搜索，以下结果来自 DuckDuckGo 搜索。'
/** The lite page always carries its query form; a page without it is not a result page. */
const LITE_QUERY_INPUT = /<input\b[^>]*\bname\s*=\s*(?:"q"|'q'|q(?=[\s/>]))/i

/**
 * Anchors and table cells are scanned independently because anchors sit inside plain `<td>` cells;
 * their positions then restore document order so each result pairs with the snippet that follows it.
 */
const ANCHOR_TOKEN = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
const CELL_TOKEN = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi
const ATTRIBUTE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const ENTITY = /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
  middot: '·', bull: '•',
}

interface DraftSource {
  readonly url: string | undefined
  readonly title: string
  snippet?: string
}

type ParseEvent =
  | { readonly index: number; readonly kind: 'result'; readonly href: string | undefined; readonly title: string }
  | { readonly index: number; readonly kind: 'snippet'; readonly text: string }

export function ddgSearchUrl(query: string): string {
  return `${DDG_LITE_ENDPOINT}?q=${encodeURIComponent(query)}`
}

/** Parse a DuckDuckGo Lite result page into citeable sources. */
export function parseDuckDuckGoLite(html: string): WebSearchSource[] {
  const events: ParseEvent[] = []
  for (const match of html.matchAll(ANCHOR_TOKEN)) {
    const attrs = parseAttributes(match[1])
    if (!hasClass(attrs.class, 'result-link')) continue
    events.push({ index: match.index ?? 0, kind: 'result', href: attrs.href, title: cleanText(match[2]) })
  }
  for (const match of html.matchAll(CELL_TOKEN)) {
    const attrs = parseAttributes(match[1])
    if (!hasClass(attrs.class, 'result-snippet')) continue
    events.push({ index: match.index ?? 0, kind: 'snippet', text: cleanText(match[2]) })
  }
  events.sort((left, right) => left.index - right.index)
  const drafts: DraftSource[] = []
  for (const event of events) {
    if (event.kind === 'result') {
      drafts.push({ url: resolveResultUrl(event.href), title: event.title })
      continue
    }
    // A result without a snippet row leaves its snippet to the result that follows it.
    for (let index = drafts.length - 1; index >= 0; index -= 1) {
      const draft = drafts[index]
      if (draft === undefined || draft.snippet !== undefined) continue
      draft.snippet = event.text
      break
    }
  }
  const seen = new Set<string>()
  const sources: WebSearchSource[] = []
  for (const draft of drafts) {
    if (draft.url === undefined || seen.has(draft.url)) continue
    seen.add(draft.url)
    const title = draft.title
    const snippet = draft.snippet
    sources.push({
      url: draft.url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
    })
  }
  return sources
}

export async function searchDuckDuckGo(
  deps: { readonly fetch: FetchLike },
  request: WebSearchRequest,
  signal?: AbortSignal,
): Promise<WebSearchResult> {
  const html = await requestAndRead(
    deps.fetch,
    ddgSearchUrl(request.query),
    { accept: 'text/html', 'user-agent': DDG_USER_AGENT },
    signal,
    { timeoutMs: DDG_TIMEOUT_MS, maxBytes: DDG_MAX_BODY_BYTES, label: 'DuckDuckGo 搜索' },
    async (response, readText) => {
      if (response.status === 202) {
        await cancelBody(response)
        throw challengeError()
      }
      if (!response.ok) {
        await cancelBody(response)
        throw new WebError(`DuckDuckGo 搜索返回 HTTP ${response.status}。`, 'WEB_PROVIDER_ERROR')
      }
      const body = await readText()
      if (isChallengePage(body)) throw challengeError()
      return body
    },
  )
  const parsed = parseDuckDuckGoLite(html)
  if (parsed.length === 0 && !LITE_QUERY_INPUT.test(html)) {
    throw new WebError('DuckDuckGo 返回的页面里没有可解析的搜索结果。', 'WEB_PROVIDER_ERROR')
  }
  const sources = request.maxResults === undefined ? parsed : parsed.slice(0, Math.max(0, request.maxResults))
  return { content: DDG_FALLBACK_NOTE, sources, truncated: false }
}

function challengeError(): WebError {
  return new WebError(
    'DuckDuckGo 要求完成人机验证，暂时无法搜索。可以连接官方 DeepSeek 搜索（在设置中配置 DeepSeek 账号或 API Key），或稍后重试。',
    'WEB_PROVIDER_CHALLENGE',
  )
}

function isChallengePage(body: string): boolean {
  return body.includes('anomaly.js') || body.includes('anomaly-modal')
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const match of source.matchAll(ATTRIBUTE)) {
    const key = match[1].toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!(key in attrs)) attrs[key] = value
  }
  return attrs
}

function hasClass(value: string | undefined, name: string): boolean {
  return value !== undefined && value.split(/\s+/).includes(name)
}

function resolveResultUrl(href: string | undefined): string | undefined {
  if (href === undefined) return undefined
  const decoded = decodeHtmlEntities(href).trim()
  if (!decoded) return undefined
  const candidate = decoded.startsWith('//') ? `https:${decoded}` : decoded
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return undefined
  }
  const host = parsed.hostname.toLowerCase()
  if ((host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com'))
    && (parsed.pathname === '/l/' || parsed.pathname === '/l')) {
    const target = parsed.searchParams.get('uddg')
    return target === null ? undefined : httpUrl(target.trim())
  }
  return httpUrl(candidate)
}

function httpUrl(candidate: string): string | undefined {
  try {
    const parsed = new URL(candidate)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? candidate : undefined
  } catch {
    return undefined
  }
}

function cleanText(raw: string): string {
  const stripped = raw
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(?:p|div|li|tr|td)[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
  return decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim()
}

function decodeHtmlEntities(text: string): string {
  return text.replace(ENTITY, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole
      return String.fromCodePoint(code)
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}
