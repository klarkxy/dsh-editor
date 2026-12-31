import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-web'
import { readOfficialRegistries, type OfficialRegistries } from './web-fallback/official.ts'
import { createFetchProvider, createSearchProvider } from './web-fallback/providers.ts'

export const name = 'editor-web-fallback'
export const inject = ['web']

/**
 * Register the editor's composite web providers: official DeepSeek search and fetch while a
 * credential is connected, DuckDuckGo search and r.jina.ai page reading otherwise.
 */
export function apply(ctx: Context): void {
  let warned = false
  const official = (): OfficialRegistries | undefined => {
    const registries = readOfficialRegistries(ctx.web)
    if (registries === undefined && !warned) {
      warned = true
      ctx.logger.warn('editor-web-fallback: ctx.web provider registries are unavailable; treating official DeepSeek web providers as not connected')
    }
    return registries
  }
  const warn = (message: string): void => { ctx.logger.warn(message) }
  const deps = { fetch, official, warn }
  ctx.web.registerSearchProvider(createSearchProvider(deps))
  ctx.web.registerFetchProvider(createFetchProvider(deps))
}
