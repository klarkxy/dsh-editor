import { WebError, type WebFetchRequest, type WebFetchResult } from '@deepseek-ai/dsh-web'
import { cancelBody, requestAndRead, type FetchLike } from './transport.ts'

const JINA_READER_ENDPOINT = 'https://r.jina.ai/'
const JINA_TIMEOUT_MS = 20_000
const JINA_MAX_BODY_BYTES = 5 * 1024 * 1024
const JINA_MAX_CONTENT_CHARS = 100_000

const IPV4_LITERAL = /^(?:\d{1,3}\.){3}\d{1,3}$/
const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa', '.lan', '.intranet']

/**
 * Whether a URL may leave the machine for the third-party reader. Non-http(s) URLs, URLs carrying
 * credentials, IP literals, loopback, the reader itself, and intranet-style hosts stay local.
 */
export function isForwardableToReader(rawUrl: string): boolean {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (host === '') return false
  // WHATWG URL normalizes IPv4 literals to dotted form and keeps IPv6 literals bracketed.
  if (host.startsWith('[') || IPV4_LITERAL.test(host)) return false
  if (host === 'localhost' || host === 'r.jina.ai') return false
  return !BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

export function jinaReaderUrl(target: string): string {
  return `${JINA_READER_ENDPOINT}${target}`
}

/**
 * Read one page through the Jina reader. Only HTTP 2xx with `code === 200` and non-empty
 * `data.content` succeeds; every other outcome throws a WebError for the caller to fall back on.
 */
export async function readWithJina(
  deps: { readonly fetch: FetchLike },
  request: WebFetchRequest,
  signal?: AbortSignal,
): Promise<WebFetchResult> {
  const text = await requestAndRead(
    deps.fetch,
    jinaReaderUrl(request.url),
    { accept: 'application/json' },
    signal,
    { timeoutMs: JINA_TIMEOUT_MS, maxBytes: JINA_MAX_BODY_BYTES, label: 'Jina 网页读取' },
    async (response, readText) => {
      if (!response.ok) {
        await cancelBody(response)
        throw new WebError(`Jina 阅读器返回 HTTP ${response.status}。`, 'WEB_PROVIDER_ERROR')
      }
      return await readText()
    },
  )
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch (error) {
    throw new WebError('Jina 阅读器返回了无法解析的内容。', 'WEB_PROVIDER_ERROR', { cause: error })
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new WebError('Jina 阅读器返回了无法解析的内容。', 'WEB_PROVIDER_ERROR')
  }
  const record = payload as { code?: unknown; data?: unknown }
  const rawData = record.data
  const data = rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData)
    ? rawData as { content?: unknown; httpStatus?: unknown }
    : undefined
  const content = record.code === 200 ? data?.content : undefined
  if (typeof content !== 'string' || content.length === 0) {
    throw new WebError('Jina 阅读器没有返回可用的正文。', 'WEB_PROVIDER_ERROR')
  }
  const truncated = content.length > JINA_MAX_CONTENT_CHARS
  return {
    url: request.url,
    statusCode: typeof data?.httpStatus === 'number' ? data.httpStatus : 200,
    body: { kind: 'text', content: truncated ? content.slice(0, JINA_MAX_CONTENT_CHARS) : content },
    truncated,
  }
}
