/**
 * Protocol-aware API Base URL normalization and effective endpoint preview.
 * Shared between the Host connection probe (`models.test.connection`) and the
 * settings store/UI so previews, probes, discovery, and saved profiles always
 * agree on the effective request address.
 */

/* 常见兼容网关会把「接口路径」当 Base URL 贴出来；发现与推理请求会再拼这些
   后缀，所以常规录入时把结尾的调用路径剥掉，只留真正的 Base URL。 */
const LISTING_PATH_SUFFIXES = ['/chat/completions', '/completions', '/responses', '/messages', '/models']

/* 已包含版本号段（如 /v1、/v2、/openai/v1、/api/v3、/v1beta/openai）的路径不再自动补 /v1。 */
const VERSIONED_PATH_SEGMENT = /(?:^|\/)v\d+(?:\.\d+)?(?:alpha\d*|beta\d*)?(?:\/|$)/i

const OPENAI_COMPAT_PROTOCOLS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
])

export const CONNECTION_TEST_PROTOCOLS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
])

/**
 * Whether a hostname sits on the local network: `localhost`, `*.localhost`,
 * `*.local`, single-label hosts, the IPv6 loopback and the private IPv4
 * ranges (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16).
 */
export function isLocalNetworkHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host === '' || host === '::1') return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ip !== null) {
    const a = Number(ip[1])
    const b = Number(ip[2])
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  return !host.includes('.')
}

/**
 * Only loopback hosts (`localhost`, `*.localhost`, `127/8`, `::1`) auto-default
 * schemeless inputs to plaintext `http://`. Non-loopback LAN addresses default
 * to `https://` unless the caller explicitly specifies `http://`.
 */
export function isLoopbackHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '0000:0000:0000:0000:0000:0000:0000:0001') return true
  const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ip !== null) {
    const octets = [Number(ip[1]), Number(ip[2]), Number(ip[3]), Number(ip[4])]
    return octets[0] === 127 && octets.every((octet) => octet >= 0 && octet <= 255)
  }
  return false
}

function isValidIpv6Literal(candidate: string): boolean {
  if (!candidate.includes(':')) return false
  try {
    const parsed = new URL(`http://[${candidate}]`)
    return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
  } catch {
    return false
  }
}

/* 没写协议时从输入开头还原主机名并按需为裸 IPv6 补方括号:`host:port/path`、
   `[v6]:port`、`::1/v1` 和 `::1:11434/v1` 都可安全交给 URL 解析与 isLoopbackHost。 */
function parseSchemelessAuthority(url: string): { host: string; authorityWithRest: string } {
  const sep = url.search(/[/?#]/)
  const head = sep === -1 ? url : url.slice(0, sep)
  const rest = sep === -1 ? '' : url.slice(sep)
  if (head.startsWith('[')) {
    const end = head.indexOf(']')
    return { host: end === -1 ? head.slice(1) : head.slice(1, end), authorityWithRest: url }
  }
  const first = head.indexOf(':')
  if (first === -1) return { host: head, authorityWithRest: url }
  const second = head.indexOf(':', first + 1)
  if (second === -1) return { host: head.slice(0, first), authorityWithRest: url }
  const last = head.lastIndexOf(':')
  const addr = head.slice(0, last)
  const port = head.slice(last + 1)
  if (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 && isValidIpv6Literal(addr) && isLoopbackHost(addr)) {
    return { host: addr, authorityWithRest: `[${addr}]:${port}${rest}` }
  }
  if (isValidIpv6Literal(head)) return { host: head, authorityWithRest: `[${head}]${rest}` }
  if (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 && isValidIpv6Literal(addr)) {
    return { host: addr, authorityWithRest: `[${addr}]:${port}${rest}` }
  }
  return { host: head, authorityWithRest: url }
}

/**
 * The Base URL a typed/pasted value denotes.
 *
 * - A trailing `#` opts out of automatic version-path rewriting and suffix
 *   stripping (the `#` itself is removed).
 * - When the scheme is missing, adds `http://` only for loopback hosts
 *   (see {@link isLoopbackHost}) and `https://` otherwise, wrapping schemeless
 *   bare IPv6 literals in brackets.
 * - Drops trailing slashes and (unless `#` is used) repeatedly strips trailing
 *   API call paths (`/v1/chat/completions` -> `/v1`).
 * - For `openai-completions` and `openai-responses`, appends `/v1` when no
 *   version segment is present in the pathname (unless `#` is used).
 * - For `anthropic-messages`, strips trailing `/v1` (unless `#` is used).
 * - For `google-generative-ai`, appends `/v1beta` for bare
 *   `generativelanguage.googleapis.com` (unless `#` is used).
 */
export type BaseUrlNormalizeOptions = {
  /**
   * When true, keep an already-saved base URL verbatim without appending `/v1`,
   * stripping Anthropic `/v1`, appending Gemini `/v1beta`, or stripping trailing
   * endpoint segments (same semantics as a trailing `#`, without requiring `#`).
   */
  preserveBaseURL?: boolean
}

export function normalizeBaseURL(raw: string, protocol?: string, options?: BaseUrlNormalizeOptions): string {
  let url = raw.trim()
  if (url === '') return ''
  let forceOriginal = options?.preserveBaseURL === true
  if (url.endsWith('#')) {
    forceOriginal = true
    url = url.slice(0, -1).trim()
    if (url === '') return ''
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
    if (url.startsWith('/')) return ''
    const { host, authorityWithRest } = parseSchemelessAuthority(url)
    url = `${isLoopbackHost(host) ? 'http' : 'https'}://${authorityWithRest}`
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url.replace(/\/+$/, '')
  }
  if (!parsed.host) return url.replace(/\/+$/, '')
  let pathname = parsed.pathname.replace(/\/+$/, '')
  if (!forceOriginal) {
    for (;;) {
      const lower = pathname.toLowerCase()
      const suffix = LISTING_PATH_SUFFIXES.find((tail) => lower.endsWith(tail))
      if (suffix === undefined) break
      pathname = pathname.slice(0, pathname.length - suffix.length).replace(/\/+$/, '')
    }
    if (protocol === 'anthropic-messages' && pathname.toLowerCase().endsWith('/v1')) {
      pathname = pathname.slice(0, pathname.length - '/v1'.length).replace(/\/+$/, '')
    }
    if (protocol === 'google-generative-ai' && pathname === '' && parsed.hostname.toLowerCase() === 'generativelanguage.googleapis.com') {
      pathname = '/v1beta'
    }
    if (protocol !== undefined && OPENAI_COMPAT_PROTOCOLS.has(protocol) && !VERSIONED_PATH_SEGMENT.test(pathname)) {
      pathname = `${pathname}/v1`
    }
  }
  return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}${parsed.hash}`
}

/**
 * Synchronous endpoint URL validity shared between Connect, Test, and Save so
 * manual model mode cannot submit empty, non-HTTP(S), or hostless URLs.
 */
export function isValidEndpointBaseURL(raw: string, protocol?: string, options?: BaseUrlNormalizeOptions): boolean {
  const normalized = normalizeBaseURL(raw, protocol, options)
  if (normalized === '') return false
  try {
    const parsed = new URL(normalized)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.trim() !== ''
  } catch {
    return false
  }
}

/**
 * Effective wire inference endpoint URL preview for a base URL + protocol.
 * Returns `''` when the input is empty, invalid, or the protocol is unknown.
 */
export function effectiveEndpointPreview(raw: string, protocol?: string, model?: string, options?: BaseUrlNormalizeOptions): string {
  if (!protocol || !CONNECTION_TEST_PROTOCOLS.has(protocol)) return ''
  if (!isValidEndpointBaseURL(raw, protocol, options)) return ''
  const normalized = normalizeBaseURL(raw, protocol, options)
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return ''
  }
  const basePath = parsed.pathname.replace(/\/+$/, '')
  const lower = basePath.toLowerCase()
  let pathWithEndpoint: string
  if (protocol === 'openai-completions') {
    pathWithEndpoint = lower.endsWith('/chat/completions') ? basePath : `${basePath}/chat/completions`
  } else if (protocol === 'openai-responses') {
    pathWithEndpoint = lower.endsWith('/responses') ? basePath : `${basePath}/responses`
  } else if (protocol === 'anthropic-messages') {
    if (lower.endsWith('/messages')) pathWithEndpoint = basePath
    else if (lower.endsWith('/v1')) pathWithEndpoint = `${basePath}/messages`
    else pathWithEndpoint = `${basePath}/v1/messages`
  } else {
    const trimmedModel = typeof model === 'string' && model.trim().length > 0 ? encodeURIComponent(model.trim()) : '{model}'
    pathWithEndpoint = /:(?:stream)?generatecontent$/i.test(basePath)
      ? basePath
      : `${basePath}/models/${trimmedModel}:streamGenerateContent`
  }
  return `${parsed.protocol}//${parsed.host}${pathWithEndpoint}${parsed.search}`
}
