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
/**
 * Words that mark a secret wherever they appear in a query parameter name; a URL carrying one never
 * leaves the machine. Matching whole segments would miss all-lowercase spellings such as `apitoken`
 * or `authcode`, so every segment is searched for these words.
 */
const SECRET_NAME_WORDS = /token|secret|passw|pwd|auth|session|sessid|sign|credential|jwt|bearer|otp|ticket|sso|verifier|csrf|xsrf|apikey|appkey|accesskey|privatekey|pincode/
/** Parameter name words that only look like a secret word; a URL carrying one still reaches the reader. */
const BENIGN_NAME_WORDS = new Set([
  'author', 'authors', 'authority', 'authorship', 'authuser', 'design', 'designs', 'designer', 'assign',
  'assigned', 'assignment', 'signin', 'signup', 'signout', 'signed', 'footprint', 'hotplug', 'sessions',
  'tickets', 'tokenizer', 'secretary', 'associate', 'association', 'lesson', 'lessons',
])
/** Whole words that are secrets on their own, such as an API key or an OAuth code. */
const SECRET_SHORT_NAMES = new Set(['key', 'sig', 'code', 'sid', 'pin', 'hash', 'salt', 'seed', 'nonce', 'pass', 'pw'])
/** A JSON Web Token anywhere in a value, whatever the parameter is called. */
const JWT_IN_TEXT = /(?:^|[^A-Za-z0-9_-])eyJ[\w-]+\.[\w-]+\.[\w-]*(?![A-Za-z0-9_-])/
/** A parameter name followed by `=`, at the start of a value or after a query, fragment or matrix delimiter. */
const PARAMETER_IN_TEXT = /(?:^|[?&#;])([A-Za-z0-9_.+ -]+)=/g
/** An address authority that ends at `@`; it carries user information when it also holds a colon. */
const AUTHORITY_IN_TEXT = /\/\/[^/?#\s@]*@/g
/** How many times a percent-encoded value is decoded and searched again. */
const MAX_DECODE_PASSES = 3

/** Split a parameter name into its lowercased words; separators, camelCase and acronym boundaries all break. */
function nameSegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase())
}

/** Whether one parameter name names a secret. */
function nameCarriesSecret(key: string): boolean {
  for (const segment of nameSegments(key)) {
    const word = segment.replace(/\d+$/, '')
    if (BENIGN_NAME_WORDS.has(word)) continue
    if (SECRET_SHORT_NAMES.has(word) || SECRET_NAME_WORDS.test(word)) return true
  }
  return false
}

/** Decode one layer of percent-encoding; a stray percent sign stays the character it is. */
function decodeOnce(text: string): string | undefined {
  try {
    return decodeURIComponent(text)
  } catch {
    try {
      return decodeURIComponent(text.replace(/%(?![0-9A-Fa-f]{2})/g, '%25'))
    } catch {
      return undefined
    }
  }
}

/** Whether one text holds a JWT, an address with user information, or a parameter whose name marks a secret. */
function textCarriesSecret(text: string): boolean {
  if (JWT_IN_TEXT.test(text)) return true
  for (const match of text.matchAll(AUTHORITY_IN_TEXT)) {
    if (match[0].includes(':')) return true
  }
  for (const match of text.matchAll(PARAMETER_IN_TEXT)) {
    if (nameCarriesSecret(match[1]!)) return true
  }
  return false
}

/**
 * Whether one parameter value carries a secret: a JWT, an address with user information, or a
 * parameter whose name marks a secret behind a query, fragment or matrix delimiter. A value that is
 * itself a URL or a path with a query string is covered without parsing its structure, and a value
 * encoded more than once is decoded and searched again. Prose that holds `?code=403` reads as such a
 * parameter and stays on the local fetcher.
 */
function valueCarriesSecret(value: string): boolean {
  let text = value
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass += 1) {
    if (textCarriesSecret(text)) return true
    if (pass === MAX_DECODE_PASSES) return false
    const decoded = decodeOnce(text)
    if (decoded === undefined || decoded === text) return false
    text = decoded
  }
  return false
}

/** Whether one query string carries something that must not reach a third party. */
function carriesSecret(params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (nameCarriesSecret(key) || valueCarriesSecret(value)) return true
  }
  return false
}

/** How long the forwarding check waits for the resolver before the URL stays on the local fetcher. */
const RESOLVE_TIMEOUT_MS = 5_000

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

/**
 * Unspecified, loopback, unique-local, link-local, site-local, multicast and Teredo IPv6, plus the
 * IPv4-mapped, IPv4-compatible, NAT64 and 6to4 forms whose embedded IPv4 address is local.
 */
function isLocalIpv6(bytes: number[]): boolean {
  const leading = bytes.slice(0, 10)
  if (bytes.every((byte) => byte === 0)) return true
  if (leading.every((byte) => byte === 0) && bytes[10] === 0 && bytes[11] === 0 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1) return true
  if ((bytes[0]! & 0xfe) === 0xfc) return true
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true
  // fec0::/10, the deprecated site-local range.
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return true
  if (bytes[0] === 0xff) return true
  // Teredo 2001::/32 is a NAT traversal address for clients, so it counts as local.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true
  // 6to4 2002::/16 carries the IPv4 address in bytes 2 to 5.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return isLocalIpv4(bytes.slice(2, 6))
  const zeroPrefix = leading.every((byte) => byte === 0)
  const mapped = zeroPrefix && bytes[10] === 0xff && bytes[11] === 0xff
  const compatible = zeroPrefix && bytes[10] === 0 && bytes[11] === 0
  if (mapped || compatible) return isLocalIpv4(bytes.slice(12, 16))
  // The NAT64 prefixes 64:ff9b::/96 and 64:ff9b:1::/48 embed the IPv4 address in the last four bytes;
  // any other shape under 64:ff9b::/32 leaves the reserved bytes non-zero and counts as local.
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    const wellKnown = bytes.slice(4, 12).every((byte) => byte === 0)
    const localUse = bytes[4] === 0x00 && bytes[5] === 0x01 && bytes.slice(6, 12).every((byte) => byte === 0)
    return wellKnown || localUse ? isLocalIpv4(bytes.slice(12, 16)) : true
  }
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
 * Resolve one hostname under the caller's cancellation and an own deadline. A cancelled or timed
 * out wait answers undefined so the URL stays local instead of hanging on the resolver.
 */
async function resolveWithin(
  resolve: HostResolver,
  host: string,
  signal: AbortSignal | undefined,
): Promise<readonly string[] | undefined> {
  const deadline = new AbortController()
  const timer = setTimeout(() => { deadline.abort() }, RESOLVE_TIMEOUT_MS)
  const onCallerAbort = (): void => { deadline.abort() }
  if (signal?.aborted === true) deadline.abort()
  else signal?.addEventListener('abort', onCallerAbort, { once: true })
  const ended = new Promise<undefined>((settle) => {
    if (deadline.signal.aborted) {
      settle(undefined)
      return
    }
    deadline.signal.addEventListener('abort', () => { settle(undefined) }, { once: true })
  })
  try {
    return await Promise.race([resolve(host), ended])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * Whether a URL may leave the machine for the third-party reader. Non-http(s) URLs, URLs carrying
 * credentials or a secret query parameter, IP literals, single-label and intranet-style hosts, and
 * hostnames that resolve to a local or private address stay local. A hostname that does not
 * resolve within the deadline, or whose resolution the caller cancels, stays local too. A fake
 * address from 198.18.0.0/15 (what local proxies answer with) says nothing about the host, so the
 * hostname-shape rules stay the only gate there.
 */
export async function canForwardToReader(
  rawUrl: string,
  resolve: HostResolver = systemResolver,
  signal?: AbortSignal,
): Promise<boolean> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  if (carriesSecret(url.searchParams)) return false
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  if (host === '') return false
  // WHATWG URL normalizes IPv4 literals to dotted form and keeps IPv6 literals bracketed.
  if (host.startsWith('[') || isIP(host) !== 0) return false
  if (host === 'localhost' || host === 'r.jina.ai') return false
  if (!host.includes('.')) return false
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false
  if (signal?.aborted === true) return false
  try {
    const addresses = await resolveWithin(resolve, host, signal)
    if (addresses === undefined || addresses.length === 0) return false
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
