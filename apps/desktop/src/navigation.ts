import { isAllowedNavigation } from './dsh-url.js'

const EXTERNAL_HOSTS = new Set([
  'developer.zhihu.com', 'zhida.zhihu.com', 'www.zhihu.com', 'zhuanlan.zhihu.com', 'github.com',
  'platform.deepseek.com', 'dashboard.exa.ai', 'api.search.brave.com', 'open.bochaai.com',
  'serper.dev', 'www.firecrawl.dev', 'app.tavily.com',
  // 官方连接器的浏览器授权页：与各自 MCP 服务同源（见 dsh-notion / dsh-tencent-docs / dsh-linear 的 OAuth 元数据）。
  'mcp.notion.com', 'mcp.linear.app', 'docs.qq.com',
])

export function isAllowedExternalUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !EXTERNAL_HOSTS.has(url.hostname)) return false
    return url.hostname !== 'github.com' || /^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+(?:\/|$)/.test(url.pathname)
  } catch {
    return false
  }
}

export interface RestrictedWebContents {
  on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): unknown
  setWindowOpenHandler(handler: () => { action: 'deny' }): unknown
  session: {
    setPermissionRequestHandler(handler: (_contents: unknown, _permission: string, callback: (allowed: boolean) => void) => void): unknown
    webRequest?: {
      onHeadersReceived(handler: (details: { responseHeaders?: Record<string, string[]> }, callback: (response: { responseHeaders: Record<string, string[]> }) => void) => void): unknown
    }
  }
}

export interface NavigationPolicy {
  setExpected(expected: URL): void
}

/** Renderer CSP. `frame-src blob:` / `object-src blob:` are only for official Office/PDF preview iframes; http(s) and wildcard frames stay blocked. */
export const APP_CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'self'; object-src blob:; frame-src blob:; frame-ancestors 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; worker-src 'self' blob:"

export function installNavigationPolicy(contents: RestrictedWebContents, expected: URL): NavigationPolicy {
  let allowed = expected
  contents.on('will-navigate', (event, candidate) => {
    if (!isAllowedNavigation(candidate, allowed)) event.preventDefault()
  })
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  contents.session.webRequest?.onHeadersReceived((details, callback) => callback({
    responseHeaders: {
      ...(details.responseHeaders ?? {}),
      'Content-Security-Policy': [APP_CONTENT_SECURITY_POLICY],
    },
  }))
  return { setExpected(expectedUrl) { allowed = expectedUrl } }
}
