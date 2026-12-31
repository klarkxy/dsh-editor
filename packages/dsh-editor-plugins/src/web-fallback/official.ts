import type { WebFetchProvider, WebSearchProvider } from '@deepseek-ai/dsh-web'

/** Search provider ids registered by the official DSH web packages. */
export const OFFICIAL_SEARCH_IDS = ['deepseek-official', 'deepseek-search-api'] as const

/** Fetch provider id of the official local HTTP fetcher. */
export const HTTP_FETCH_ID = 'http'

/** Model routes that DeepSeek serves itself and where the Messages search provider is preferred. */
export const DEEPSEEK_MODEL_ROUTES: ReadonlySet<string> = new Set(['deepseek-official', 'deepseek-account'])

/** Provider registries of one `ctx.web` runtime, keyed by provider id. */
export interface OfficialRegistries {
  readonly search: ReadonlyMap<string, WebSearchProvider>
  readonly fetch: ReadonlyMap<string, WebFetchProvider>
}

/**
 * Read the provider registries that `WebRuntime` keeps in private fields (the seam has no public
 * accessor). Any other runtime shape yields undefined so callers degrade to the fallback providers.
 */
export function readOfficialRegistries(web: unknown): OfficialRegistries | undefined {
  if (web === null || typeof web !== 'object') return undefined
  const fields = web as { searchProviders?: unknown; fetchProviders?: unknown }
  if (!(fields.searchProviders instanceof Map) || !(fields.fetchProviders instanceof Map)) return undefined
  return {
    search: fields.searchProviders as ReadonlyMap<string, WebSearchProvider>,
    fetch: fields.fetchProviders as ReadonlyMap<string, WebFetchProvider>,
  }
}
