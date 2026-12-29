import type { Context } from '@deepseek-ai/cordis'
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { normalizeAuthorPreferences } from '../contracts.ts'
import { promptFingerprint } from './freeze.ts'

export const BOT_SETTINGS_NAMESPACE = 'ui-bot'

export type BotSettings = {
  idleRecapMinutes: number
  cacheTtlMinutes: number
}

export const BOT_SETTINGS_DEFAULTS: BotSettings = {
  idleRecapMinutes: 15,
  cacheTtlMinutes: 60,
}

type SettingsService = { describe(): Array<{ ns: string; value: unknown }> }

/**
 * Safely read an optional Cordis service without throwing when a fiber does
 * not declare it in `inject`, while still supporting plain mock contexts in tests.
 */
export function optionalService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as { get?: (key: string) => unknown }).get
  if (typeof getter === 'function') return getter.call(ctx, name) as T | undefined
  return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
}

/** Decode raw `ui-bot` namespace values; invalid fields fall back to defaults. */
export function decodeBotSettings(value: unknown): BotSettings {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const idle = raw.idleRecapMinutes
  const ttl = raw.cacheTtlMinutes
  return {
    idleRecapMinutes: typeof idle === 'number' && Number.isInteger(idle) && idle >= 0 && idle <= 240
      ? idle
      : BOT_SETTINGS_DEFAULTS.idleRecapMinutes,
    cacheTtlMinutes: typeof ttl === 'number' && Number.isInteger(ttl) && ttl >= 0 && ttl <= 1440
      ? ttl
      : BOT_SETTINGS_DEFAULTS.cacheTtlMinutes,
  }
}

/** Read the host `ui-bot` settings namespace, falling back to defaults. */
export function readBotSettings(ctx: Context): BotSettings {
  const settings = optionalService<SettingsService>(ctx, 'settings')
  const entry = settings?.describe?.().find((item) => item.ns === BOT_SETTINGS_NAMESPACE)
  return decodeBotSettings(entry?.value)
}

/**
 * Whether host-side debounced idle recap should be armed for the configured
 * `ui-bot` timings. `cacheTtlMinutes === 0` represents "never expires".
 */
export function shouldScheduleIdleRecap(settings: BotSettings): boolean {
  if (settings.idleRecapMinutes <= 0) return false
  return settings.cacheTtlMinutes === 0 || settings.idleRecapMinutes < settings.cacheTtlMinutes
}

/** Whether the ui-limit-break namespace is on, read through the settings service. */
export function readLimitBreak(ctx: Context): boolean {
  const settings = optionalService<SettingsService>(ctx, 'settings')
  const entry = settings?.describe?.().find((item) => item.ns === 'ui-limit-break')
  const value = entry?.value
  return Boolean(value && typeof value === 'object' && (value as Record<string, unknown>).limitBreakMode === true)
}

export function readAuthorPreferences(ctx: Context): string {
  const service = optionalService<{ read?(): unknown }>(ctx, 'editorWritingPreferences')
  const raw = service?.read?.()
  const prefs = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).authorPreferences : undefined
  return normalizeAuthorPreferences(prefs)
}

/** Fingerprint for the prompt freeze: author preferences + limit-break flag only. */
export function currentPromptFingerprint(ctx: Context): string {
  return promptFingerprint(readAuthorPreferences(ctx), readLimitBreak(ctx))
}

type RouteLike = { provider?: string; model?: string }
type LlmResolveHost = {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo | undefined>
}
type AgentsLookupHost = {
  get?(id: string): { model?: { current?(): RouteLike | undefined } } | undefined
}

function safeRequestHeaderConfig(session: Pick<Session, 'requestHeader'>): RouteLike | undefined {
  try {
    return session.requestHeader?.()?.config as RouteLike | undefined
  } catch {
    return undefined
  }
}

function safeRequestContext(session: { requestContext?: Session['requestContext'] }): (RouteLike & { systemPromptUpdate?: string }) | undefined {
  try {
    return session.requestContext?.() as (RouteLike & { systemPromptUpdate?: string }) | undefined
  } catch {
    return undefined
  }
}

/** Resolve the active `(provider, model)` route for a live session. */
export function activeModelRoute(
  ctx: Context,
  session: Pick<Session, 'id' | 'requestHeader'> & { requestContext?: Session['requestContext'] },
  explicitSelection?: RouteLike,
): { provider: string; model: string } | undefined {
  const pick = (candidate?: RouteLike) => {
    const provider = candidate?.provider?.trim() ?? ''
    const model = candidate?.model?.trim() ?? ''
    return provider && model ? { provider, model } : undefined
  }
  const explicit = pick(explicitSelection)
  if (explicit) return explicit
  const agents = optionalService<AgentsLookupHost>(ctx, 'agents')
  const agentRoute = pick(agents?.get?.(String(session.id))?.model?.current?.())
  if (agentRoute) return agentRoute
  return pick(safeRequestHeaderConfig(session)) ?? pick(safeRequestContext(session))
}

/**
 * Whether the session's active model supports mid-conversation `'in-history'`
 * system prompt updates without invalidating the leading prompt prefix cache.
 */
export async function supportsInHistorySystemPromptUpdate(
  ctx: Context,
  session: Pick<Session, 'id' | 'requestHeader'> & { requestContext?: Session['requestContext'] },
  explicitSelection?: RouteLike,
  signal?: AbortSignal,
): Promise<boolean> {
  const route = activeModelRoute(ctx, session, explicitSelection)
  if (!route) return false
  const llm = optionalService<LlmResolveHost>(ctx, 'llm')
  if (typeof llm?.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, signal)
      if (info !== undefined) return info.systemPromptUpdate === 'in-history'
    } catch {
      /* fall through to last logged requestContext */
    }
  }
  const reqCtx = safeRequestContext(session)
  if (reqCtx && reqCtx.provider === route.provider && reqCtx.model === route.model) {
    return reqCtx.systemPromptUpdate === 'in-history'
  }
  return false
}
