import type { Context } from '@deepseek-ai/cordis'
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { BotRpcDeps, ContextPressureSnapshot } from './rpc.ts'
import type { BotToolDeps } from './recall.ts'
import type { SessionEventLike } from './transcript.ts'
import { frozenPromptFor } from './freeze.ts'
import { activeModelRoute, currentPromptFingerprint, optionalService, supportsInHistorySystemPromptUpdate } from './prefs.ts'
import { resolveWorkspaceAccess, asHost } from 'dsh-manuscript/host-api'

type AgentsHost = {
  agents?: {
    get?(id: string): {
      readonly status?: 'idle' | 'running'
      readonly model?: { current?(): { provider?: string; model?: string } | undefined }
    } | undefined
  }
  sessions?: {
    get?(sessionId: string): Session | undefined
    retain?(sessionId: string, options?: { source?: string }): { ready: Promise<{ session: Session }>; release(): void }
  }
  sessionQuery?: {
    readSession(sessionId: string): Promise<{ events: SessionEventLike[] }>
  }
  llm?: {
    resolveModelInfo(provider: string, model: string): Promise<LlmResolvedModelInfo & { maxOutputTokens?: number } | undefined>
  }
}

type SessionProjectionsHost = {
  getProjections?(session: Session, keys?: readonly string[]): {
    values?: {
      contextPressure?: ContextPressureSnapshot
      userQuestions?: { active?: readonly unknown[] }
    }
  }
}

/** Full raw-log read via dsh-session-query (live-preferred, detached, no activation). */
async function readEvents(ctx: Context, sessionId: string): Promise<SessionEventLike[]> {
  const host = ctx as Context & AgentsHost
  const query = host.sessionQuery
  if (!query?.readSession) throw new Error('sessionQuery is not mounted; bot reads are unavailable')
  const snapshot = await query.readSession(sessionId)
  return snapshot.events
}

export type HeldSession = { session: Session; release(): void }

/** Retain a live session for the whole operation; caller must release(). */
async function liveSession(ctx: Context, sessionId: string): Promise<HeldSession | undefined> {
  const host = ctx as Context & AgentsHost
  const direct = host.sessions?.get?.(sessionId)
  if (direct) return { session: direct, release: () => undefined }
  const ref = host.sessions?.retain?.(sessionId, { source: 'workspaceOperation' })
  if (!ref) return undefined
  const { session } = await ref.ready
  return { session, release: () => ref.release() }
}

/** Read an already-live session without retaining or activating a cold one. */
function loadedSession(ctx: Context, sessionId: string): Session | undefined {
  const host = ctx as Context & AgentsHost
  return host.sessions?.get?.(sessionId)
}

/** Documented host lookup: ctx.agents.get(sessionId).status ('idle' | 'running'). */
function sessionRunning(ctx: Context, sessionId: string): boolean {
  const host = ctx as Context & AgentsHost
  return host.agents?.get?.(sessionId)?.status === 'running'
}

function readContextPressure(ctx: Context, session: Session): ContextPressureSnapshot | undefined {
  try {
    const projections = optionalService<SessionProjectionsHost>(ctx, 'sessionProjections')
    return projections?.getProjections?.(session, ['contextPressure'])?.values?.contextPressure
  } catch {
    return undefined
  }
}

function hasPendingUserQuestions(ctx: Context, sessionId: string): boolean {
  try {
    const session = loadedSession(ctx, sessionId)
    if (!session) return false
    const projections = optionalService<SessionProjectionsHost>(ctx, 'sessionProjections')
    const active = projections?.getProjections?.(session, ['userQuestions'])?.values?.userQuestions?.active
    return Array.isArray(active) && active.length > 0
  } catch {
    return false
  }
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function subtractOutputReserve(contextWindow: number | undefined, outputCap: number | undefined): number | undefined {
  const window = positiveNumber(contextWindow)
  if (window === undefined) return undefined
  const cap = positiveNumber(outputCap)
  const reserve = cap !== undefined && cap < window ? cap : 0
  const usable = window - reserve
  return usable > 0 ? usable : undefined
}

async function usableWindowForRoute(ctx: Context, provider: string, model: string, explicitOutputCap?: number): Promise<number | undefined> {
  const llm = optionalService<AgentsHost['llm']>(ctx, 'llm')
  if (!llm?.resolveModelInfo || !provider || !model) return undefined
  const info = await llm.resolveModelInfo(provider, model).catch(() => undefined)
  const window = positiveNumber(info?.context?.contextWindow)
  const outputCap = positiveNumber(explicitOutputCap) ?? positiveNumber(info?.maxOutputTokens) ?? positiveNumber(info?.defaultMaxTokens)
  return subtractOutputReserve(window, outputCap)
}

export async function usableWindow(ctx: Context, session: Session, knownContextWindow?: number): Promise<number | undefined> {
  const header = session.requestHeader?.()
  const config = (header?.config ?? {}) as { provider?: string; model?: string; maxTokens?: number; maxOutputTokens?: number }
  const route = activeModelRoute(ctx, session)
  const explicitCap = positiveNumber(config.maxOutputTokens) ?? positiveNumber(config.maxTokens)
  let requestContext: { contextWindow?: number } | undefined
  try {
    requestContext = session.requestContext?.() as { contextWindow?: number } | undefined
  } catch {
    requestContext = undefined
  }
  let window = positiveNumber(knownContextWindow) ?? positiveNumber(requestContext?.contextWindow)
  let defaultMaxTokens: number | undefined
  if ((window === undefined || explicitCap === undefined) && route) {
    const llm = optionalService<AgentsHost['llm']>(ctx, 'llm')
    if (llm?.resolveModelInfo) {
      const info = await llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
      if (window === undefined) window = positiveNumber(info?.context?.contextWindow)
      defaultMaxTokens = positiveNumber(info?.maxOutputTokens) ?? positiveNumber(info?.defaultMaxTokens)
    }
  }
  return subtractOutputReserve(window, explicitCap ?? defaultMaxTokens)
}

async function workRootOf(ctx: Context, sessionId: string): Promise<string | undefined> {
  try {
    const host = asHost(ctx)
    const access = await resolveWorkspaceAccess(host, sessionId)
    return access.workspace.path
  } catch {
    return undefined
  }
}

export function createBotRpcDeps(ctx: Context): BotRpcDeps {
  return {
    readEvents: (sessionId) => readEvents(ctx, sessionId),
    liveSession: (sessionId) => liveSession(ctx, sessionId),
    loadedSession: (sessionId) => loadedSession(ctx, sessionId),
    sessionRunning: (sessionId) => sessionRunning(ctx, sessionId),
    hasPendingInteractions: (sessionId) => hasPendingUserQuestions(ctx, sessionId),
    workRoot: (sessionId) => workRootOf(ctx, sessionId),
    promptFingerprint: (sessionId) => ({ current: currentPromptFingerprint(ctx), stored: frozenPromptFor(sessionId)?.fingerprint }),
    supportsInHistoryPromptUpdate: (session) => supportsInHistorySystemPromptUpdate(ctx, session),
    hasTurns: async (sessionId) => (await readEvents(ctx, sessionId)).some((event) => event.type === 'turn/start' || event.type === 'user/message'),
    contextPressure: (session) => readContextPressure(ctx, session),
    usableWindow: (session) => usableWindow(ctx, session),
    usableWindowForModel: (provider, model) => usableWindowForRoute(ctx, provider, model),
  }
}

export function createBotToolDeps(ctx: Context): BotToolDeps {
  return {
    readEvents: (sessionId) => readEvents(ctx, sessionId),
    workRoot: (sessionId) => workRootOf(ctx, sessionId),
  }
}
