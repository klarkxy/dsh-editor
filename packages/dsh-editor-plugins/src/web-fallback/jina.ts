import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { WebError, type WebFetchRequest, type WebFetchResult } from '@deepseek-ai/dsh-web'
import { cancelBody, requestAndRead, type FetchLike } from './transport.ts'

const JINA_READER_ENDPOINT = 'https://r.jina.ai/'
const JINA_TIMEOUT_MS = 20_000
const JINA_MAX_BODY_BYTES = 5 * 1024 * 1024
const JINA_MAX_CONTENT_CHARS = 100_000

const BLOCKED_HOST_SUFFIXES = [
  '.local', '.internal', '.localhost', '.localdomain', '.home.arpa', '.home', '.lan', '.intranet', '.corp', '.private',
]
/** Query parameters that carry a secret; such URLs never leave the machine. */
const SECRET_QUERY_KEY = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth(?:orization|[_-]?token)?|secret|password|passwd|token|key|credential|client[_-]?secret|sig(?:nature)?|x-amz-signature|x-goog-signature)$/i

/** Resolves one hostname to every address it currently points at. */
export type HostResolver = (host: string) => Promise<readonly string[]>

const systemResolver: HostResolver = async (host) => {
  const rows = await dnsLookup(host, { all: true, verbatim: true })
  return rows.map((row) => row.address)
}

function ipv4Octets(address: string): number[] | undefined {
  const parts = address.split('.')
  if (parts.length !== 4) return undefined
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  return octets.some((octet) => Number.isNaN(octet) || octet > 255) ? undefined : octets
}

/**
 * Loopback, private, link-local, shared-address, documentation, multicast and reserved IPv4.
 * The 198.18.0.0/15 benchmarking range is deliberately absent: local proxies answer every hostname
 * with a fake address from it, so counting it as local would keep every page on the local fetcher.
 */
function isLocalIpv4(octets: number[]): boolean {
  const [a, b] = octets as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && (b === 0 || b === 168)) return true
  if (a === 198 && b === 51) return true
  if (a === 203 && b === 0) return true
  return false
}

function ipv6Bytes(address: string): number[] | undefined {
  let text = address.split('%')[0]!.toLowerCase()
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const embedded = ipv4Octets(tail)
    if (!embedded) return undefined
    const high = ((embedded[0]! << 8) | embedded[1]!).toString(16)
    const low = ((embedded[2]! << 8) | embedded[3]!).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }
  const compressed = text.indexOf('::')
  if (compressed !== text.lastIndexOf('::')) return undefined
  const head = compressed < 0 ? text : text.slice(0, compressed)
  const rest = compressed < 0 ? '' : text.slice(compressed + 2)
  const headGroups = head === '' ? [] : head.split(':')
  const tailGroups = rest === '' ? [] : rest.split(':')
  const filled = 8 - headGroups.length - tailGroups.length
  if (compressed < 0 ? filled !== 0 : filled < 1) return undefined
  const groups = [...headGroups, ...new Array<string>(filled).fill('0'), ...tailGroups]
  const bytes: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined
    const value = Number.parseInt(group, 16)
    bytes.push(value >> 8, value & 0xff)
  }
  return bytes
}

/** Unspecified, loopback, unique-local, link-local and multicast IPv6, including IPv4-mapped and NAT64 forms. */
function isLocalIpv6(bytes: number[]): boolean {
  const leading = bytes.slice(0, 10)
  if (bytes.every((byte) => byte === 0)) return true
  if (leading.every((byte) => byte === 0) && bytes[10] === 0 && bytes[11] === 0 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1) return true
  if ((bytes[0]! & 0xfe) === 0xfc) return true
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true
  if (bytes[0] === 0xff) return true
  const mapped = leading.every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff
  const nat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every((byte) => byte === 0)
  if (mapped || nat64) return isLocalIpv4(bytes.slice(12, 16))
  return false
}

/** Whether an address belongs to this machine or a private network; unparseable addresses count as local. */
export function isLocalAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) {
    const octets = ipv4Octets(address)
    return octets ? isLocalIpv4(octets) : true
  }
  if (family === 6) {
    const bytes = ipv6Bytes(address)
    return bytes ? isLocalIpv6(bytes) : true
  }
  return true
}

/**
 * Whether a URL may leave the machine for the third-party reader. Non-http(s) URLs, URLs carrying
 * credentials or a secret query parameter, IP literals, single-label and intranet-style hosts, and
 * hostnames that resolve to a local or private address stay local. A hostname that cannot be
 * resolved stays local too. A fake address from 198.18.0.0/15 (what local proxies answer with) says
 * nothing about the host, so the hostname-shape rules stay the only gate there.
 */
export async function canForwardToReader(rawUrl: string, resolve: HostResolver = systemResolver): Promise<boolean> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  for (const key of url.searchParams.keys()) {
    if (SECRET_QUERY_KEY.test(key)) return false
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (host === '') return false
  // WHATWG URL normalizes IPv4 literals to dotted form and keeps IPv6 literals bracketed.
  if (host.startsWith('[') || isIP(host) !== 0) return false
  if (host === 'localhost' || host === 'r.jina.ai') return false
  if (!host.includes('.')) return false
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false
  try {
    const addresses = await resolve(host)
    if (addresses.length === 0) return false
    return !addresses.some(isLocalAddress)
  } catch {
    return false
  }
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
