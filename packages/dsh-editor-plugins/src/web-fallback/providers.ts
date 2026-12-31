import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from '@deepseek-ai/dsh-web'
import { searchDuckDuckGo } from './ddg.ts'
import { canForwardToReader, readWithJina, type HostResolver } from './jina.ts'
import { DEEPSEEK_MODEL_ROUTES, HTTP_FETCH_ID, OFFICIAL_SEARCH_IDS, type OfficialRegistries } from './official.ts'
import type { FetchLike } from './transport.ts'

export const EDITOR_SEARCH_PROVIDER_ID = 'editor-web'
export const EDITOR_FETCH_PROVIDER_ID = 'editor-web-fetch'

export interface WebFallbackDeps {
  readonly fetch: FetchLike
  /** Official provider registries, or undefined when the runtime shape is unexpected. */
  readonly official: () => OfficialRegistries | undefined
  readonly warn: (message: string) => void
  /** Hostname resolver for the reader forwarding check; defaults to the system resolver. */
  readonly resolve?: HostResolver
}

type ReadyCapable = { readonly ready?: (llmProvider: string | undefined) => Promise<boolean> }

async function readyFor(provider: ReadyCapable, llmProvider: string | undefined): Promise<boolean> {
  if (typeof provider.ready !== 'function') return true
  try {
    return (await provider.ready(llmProvider)) !== false
  } catch {
    return false
  }
}

async function pickOfficialSearch(
  official: OfficialRegistries | undefined,
  llmProvider: string | undefined,
): Promise<WebSearchProvider | undefined> {
  if (official === undefined) return undefined
  const deepSeekRoute = llmProvider !== undefined && DEEPSEEK_MODEL_ROUTES.has(llmProvider)
  const order = deepSeekRoute
    ? ['deepseek-official', 'deepseek-search-api'] as const
    : ['deepseek-search-api', 'deepseek-official'] as const
  for (const id of order) {
    const provider = official.search.get(id)
    if (provider === undefined || !provider.available()) continue
    if (await readyFor(provider, llmProvider)) return provider
  }
  return undefined
}

/** Any registered official search provider that can authenticate outside a model request. */
async function officialSearchConnected(official: OfficialRegistries | undefined): Promise<boolean> {
  if (official === undefined) return false
  for (const id of OFFICIAL_SEARCH_IDS) {
    const provider = official.search.get(id)
    if (provider === undefined || !provider.available()) continue
    if (await readyFor(provider, undefined)) return true
  }
  return false
}

export function createSearchProvider(deps: WebFallbackDeps): WebSearchProvider {
  return {
    id: EDITOR_SEARCH_PROVIDER_ID,
    title: '智能搜索',
    description: {
      en: 'Uses the official DeepSeek search while a DeepSeek credential is connected; otherwise falls back to DuckDuckGo search, which needs no API key.',
      zh: '已连接 DeepSeek 凭据时使用官方 DeepSeek 搜索；未连接时改用无需 API Key 的 DuckDuckGo 搜索。',
    },
    available: () => true,
    ready: async () => true,
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const official = deps.official()
      const provider = await pickOfficialSearch(official, request.llmProvider)
      if (provider !== undefined) return await provider.search(request, signal)
      return await searchDuckDuckGo({ fetch: deps.fetch }, request, signal)
    },
  }
}

export function createFetchProvider(deps: WebFallbackDeps): WebFetchProvider {
  return {
    id: EDITOR_FETCH_PROVIDER_ID,
    title: '智能网页读取',
    description: {
      en: 'Keeps the official local HTTP fetcher while a DeepSeek credential is connected; otherwise reads pages through r.jina.ai and falls back to the local HTTP fetcher.',
      zh: '已连接 DeepSeek 凭据时沿用官方的本地 HTTP 读取；未连接时先通过 r.jina.ai 读取网页，失败后回退到本地 HTTP 读取。',
    },
    available: () => true,
    ready: async () => true,
    async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
      const cancelled = (cause?: unknown): WebError => new WebError(
        '网页读取已取消。',
        'WEB_ABORTED',
        cause === undefined ? undefined : { cause },
      )
      if (signal?.aborted) throw cancelled()
      const official = deps.official()
      const http = official?.fetch.get(HTTP_FETCH_ID)
      const connected = await officialSearchConnected(official)
      if (signal?.aborted) throw cancelled()
      if (connected && http !== undefined) return await http.fetch(request, signal)
      if (connected) deps.warn('editor-web-fallback: 官方 http 读取提供者未注册，改用 r.jina.ai 回退读取。')
      if (await canForwardToReader(request.url, deps.resolve, signal)) {
        try {
          return await readWithJina({ fetch: deps.fetch }, request, signal)
        } catch (error) {
          if (signal?.aborted) throw cancelled(error)
        }
      }
      if (signal?.aborted) throw cancelled()
      if (http !== undefined) return await http.fetch(request, signal)
      throw new WebError('没有可用的网页读取服务：官方读取未连接，本地 http 读取提供者也没有注册。', 'WEB_PROVIDER_ERROR')
    },
  }
}
