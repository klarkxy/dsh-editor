import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { listDir, readTextFile, type WorkspaceFileContext } from 'dsh-manuscript/host-api'
import type { WorkbenchHandlers } from '../rpc/types.ts'
import { str } from '../rpc/types.ts'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { loadBotState, segmentOf, updateBotState, type BotRecap, type BotSegment, type BotState } from './state.ts'
import { transcriptDisplayRows, transcriptRows, type SessionEventLike } from './transcript.ts'
import { buildHandoff } from './pipeline.ts'
import { buildInitDigest, buildInitPrompt } from './digest.ts'
import { hasUnansweredToolCall, summarizeSession } from './summary.ts'
import { discardFrozenPrompt } from './freeze.ts'
import { optionalService } from './prefs.ts'

export type ContextPressureSnapshot = {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

export type BotRpcDeps = {
  /** Cold-read all events of a session (all surfaces incl. shadowed). Never activates it. */
  readEvents(sessionId: string): Promise<SessionEventLike[]>
  /** Live Session for same-prefix requests and token metering; undefined when unavailable.
   *  Caller must release() when done so the retained reference is not leaked. */
  liveSession(sessionId: string): Promise<{ session: Session; release(): void } | undefined>
  /** Already-loaded live session without activating a cold one. */
  loadedSession?(sessionId: string): Session | undefined
  sessionRunning(sessionId: string): Promise<boolean> | boolean
  /** True when the session has pending approvals or unanswered user questions. */
  hasPendingInteractions?(sessionId: string): boolean
  /** Resolve the work root for a session; undefined when outside a work. */
  workRoot?(sessionId: string): Promise<string | undefined>
  /** Current fingerprint (preferences + limit-break) vs the frozen snapshot's. */
  promptFingerprint(sessionId: string): { current: string; stored?: string }
  /** Whether the session's active model supports `'in-history'` system prompt updates. */
  supportsInHistoryPromptUpdate?(session: Session): Promise<boolean> | boolean
  /** Whether the target session already produced turns. */
  hasTurns(sessionId: string): Promise<boolean> | boolean
  /** O(1) `contextPressure` projection snapshot when mounted and populated. */
  contextPressure?(session: Session): ContextPressureSnapshot | undefined
  /** Usable window (contextWindow - maxOutputTokens) for the session's model; undefined when unknown. */
  usableWindow?(session: Session): Promise<number | undefined>
  /** Usable window for an explicit `(provider, model)` route when known. */
  usableWindowForModel?(provider: string, model: string): Promise<number | undefined>
  /** Coordination hooks for the host-side debounced idle recap runner. */
  onHandoffPrepared?(sessionId: string, seq: number): void
  onSessionRolledOver?(fromSessionId: string): void
}

async function listVisiblePaths(files: WorkspaceFileContext): Promise<string[]> {
  const out: string[] = []
  const skip = new Set(['.dsh-editor', '.git', 'node_modules'])
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (out.length > 400) return
    let entries: Awaited<ReturnType<typeof listDir>>
    try {
      entries = await listDir(files, dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const name = entry.name
      if (skip.has(name) || name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${name}` : name
      if (entry.type === 'directory' || (entry as { isDirectory?: () => boolean }).isDirectory?.()) await walk(rel, rel)
      else out.push(rel)
    }
  }
  await walk('.', '')
  return out
}

function isMissingSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not found|no such|missing|ENOENT/i.test(message)
}

function lastActivityOf(events: readonly SessionEventLike[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'user/message' || event.type === 'turn/end') {
      const time = (event as { time?: unknown }).time
      return typeof time === 'number' ? time : undefined
    }
  }
  return undefined
}

function hasInitSentinelEvent(events: readonly SessionEventLike[]): boolean {
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const content = (event.data as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((block) => block && typeof block === 'object' && (block as { type?: string }).type === 'text')
      .map((block) => String((block as { text?: unknown }).text ?? ''))
      .join('')
    if (text.startsWith(BOT_INIT_SENTINEL)) return true
  }
  return false
}

function latestRecapFor(state: BotState, sessionId?: string): BotRecap | undefined {
  const target = sessionId || state.current
  for (let index = state.recaps.length - 1; index >= 0; index--) {
    const recap = state.recaps[index]!
    if (!target || recap.sessionId === target) return recap
  }
  return undefined
}

async function measureRatio(ctx: Context, deps: BotRpcDeps, session: Session): Promise<number | undefined> {
  try {
    const pressure = deps.contextPressure?.(session)
    if (typeof pressure?.projectedTokens === 'number' && Number.isFinite(pressure.projectedTokens)) {
      const window = typeof pressure.contextWindow === 'number' && pressure.contextWindow > 0
        ? pressure.contextWindow
        : await deps.usableWindow?.(session)
      if (window && window > 0) return pressure.projectedTokens / window
    }
    const meter = optionalService<{ measure(session: Session): Promise<{ totalTokens: number }> | { totalTokens: number } }>(ctx, 'tokenMeter')
    if (!meter || !deps.usableWindow) return undefined
    const window = await deps.usableWindow(session)
    if (!window || window <= 0) return undefined
    return (await meter.measure(session)).totalTokens / window
  } catch {
    return undefined
  }
}

function publicState(state: BotState, sessionId?: string) {
  const latestRecap = latestRecapFor(state, sessionId)
  return {
    ...state,
    segments: state.segments.map(({ handoffText: _drop, ...rest }) => rest),
    ...(state.handoff ? { handoff: { ...state.handoff, summary: '' } } : {}),
    ...(latestRecap ? { latestRecap } : {}),
  }
}

function parseTargetModel(raw: unknown): { provider: string; model: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  return provider && model ? { provider, model } : undefined
}

export function botHandlers(ctx: Context, deps: BotRpcDeps): WorkbenchHandlers {
  const visible = (files: WorkspaceFileContext) => listVisiblePaths(files)
  return {
    'bot.state': {
      async run({ body, access, files }) {
        const sessionId = str(body, 'sessionId') || undefined
        const state = await loadBotState(access.workspace.path)
        const paths = await visible(files)
        const projectEmpty = !paths.some((path) => /\.(md|txt)$/i.test(path) && !/^(?:.+\/)?AGENTS\.md$/i.test(path))
        return { ...publicState(state, state.current || sessionId), projectEmpty }
      },
    },
    'bot.check': {
      async run({ body, access }) {
        const sessionId = str(body, 'sessionId')
        const state = await loadBotState(access.workspace.path)
        const events = await deps.readEvents(sessionId)
        const rows = transcriptRows(events)
        const fingerprint = deps.promptFingerprint(sessionId)
        const rawPromptChanged = fingerprint.stored !== undefined && fingerprint.stored !== fingerprint.current
        const held = await deps.liveSession(sessionId)
        let ratio: number | undefined
        let promptChanged = rawPromptChanged
        try {
          if (held) {
            ratio = await measureRatio(ctx, deps, held.session)
            if (rawPromptChanged && deps.supportsInHistoryPromptUpdate) {
              if (await deps.supportsInHistoryPromptUpdate(held.session)) {
                promptChanged = false
              }
            }
          }
        } finally {
          held?.release()
        }
        const latestRecap = latestRecapFor(state, sessionId)
        const handoffCoversThroughSeq = state.handoff?.sessionId === sessionId
          ? state.handoff.coversThroughSeq
          : undefined
        return {
          hasMessages: rows.length > 0,
          ...(rows.length ? { lastMessageSeq: rows.at(-1)!.seq } : {}),
          ...(lastActivityOf(events) !== undefined ? { lastActivityAt: lastActivityOf(events)! } : {}),
          ...(ratio !== undefined ? { ratio } : {}),
          promptChanged,
          wrapUpRequested: state.wrapUpRequested === sessionId,
          ...(latestRecap ? { latestRecap } : {}),
          ...(handoffCoversThroughSeq !== undefined ? { handoffCoversThroughSeq } : {}),
        }
      },
    },
    'bot.prepareHandoff': {
      /* Not a workspace mutation: the LLM summary must not hold the work write lock.
       * The short bot-state update re-checks the precondition inside the mutex. */
      async run({ body, access, signal }) {
        const sessionId = str(body, 'sessionId')
        const root = access.workspace.path
        if (await deps.sessionRunning(sessionId) || deps.hasPendingInteractions?.(sessionId)) {
          return { skipped: 'busy' as const }
        }
        const rows = transcriptRows(await deps.readEvents(sessionId))
        if (await deps.sessionRunning(sessionId) || deps.hasPendingInteractions?.(sessionId)) {
          return { skipped: 'busy' as const }
        }
        const lastSeq = rows.at(-1)?.seq
        const prior = await loadBotState(root)
        if (lastSeq === undefined || (prior.handoff && prior.handoff.sessionId === sessionId && prior.handoff.coversThroughSeq >= lastSeq)) {
          return { skipped: 'no-new-content' as const }
        }
        const held = await deps.liveSession(sessionId)
        if (!held) return { skipped: 'failed' as const }
        let summary: Awaited<ReturnType<typeof summarizeSession>>
        try {
          if (await deps.sessionRunning(sessionId) || deps.hasPendingInteractions?.(sessionId)) {
            return { skipped: 'busy' as const }
          }
          let messages: ReturnType<Session['deriveMessages']>
          try {
            messages = held.session.deriveMessages()
          } catch {
            return { skipped: 'failed' as const }
          }
          if (!Array.isArray(messages) || messages.length === 0) return { skipped: 'failed' as const }
          if (hasUnansweredToolCall(messages)) return { skipped: 'busy' as const }
          summary = await summarizeSession(ctx, held.session, signal)
        } finally {
          held.release()
        }
        if (!summary) return { skipped: 'failed' as const }
        const recap: BotRecap = { sessionId, afterSeq: lastSeq, text: summary.recap, createdAt: Date.now() }
        const committed = await updateBotState(root, (state) => {
          if (state.handoff && state.handoff.sessionId === sessionId && state.handoff.coversThroughSeq >= lastSeq) {
            return { skipped: 'no-new-content' as const }
          }
          state.handoff = { sessionId, coversThroughSeq: lastSeq, summary: summary.handoff, createdAt: recap.createdAt, provider: summary.provider, model: summary.model }
          state.recaps = [...state.recaps, recap].slice(-50)
          return { recap }
        })
        if (committed && typeof committed === 'object' && 'recap' in committed) {
          deps.onHandoffPrepared?.(sessionId, lastSeq)
        }
        return committed
      },
    },
    'bot.attach': {
      /* Not a workspace mutation: the handoff pipeline may call the model. */
      async run({ body, access, signal }) {
        const sessionId = str(body, 'sessionId')
        const fromSessionId = str(body, 'fromSessionId') || undefined
        const reasonRaw = str(body, 'reason')
        const targetModel = parseTargetModel(body.targetModel)
        const root = access.workspace.path
        const REASONS: ReadonlySet<string> = new Set(['idle-expired', 'model-switch', 'prompt-changed', 'context-full', 'wrap-up', 'tools-changed'])
        if (fromSessionId && !REASONS.has(reasonRaw)) throw new Error(`bot.attach: unknown rollover reason '${reasonRaw}'`)
        if (!fromSessionId) {
          return await updateBotState(root, async (state) => {
            if (state.current === sessionId && segmentOf(state, sessionId)) return { handoffMode: undefined }
            /* A dead or empty prior segment (e.g. a blank session that never
               persisted) must not linger as an unreadable stitched segment.
               Prune it only when its log is unreadable or has no rows — never
               drop a segment that carries transcript content. */
            const prior = state.current
            if (prior && prior !== sessionId && segmentOf(state, prior)) {
              let keep = false
              try {
                keep = transcriptRows(await deps.readEvents(prior)).length > 0
              } catch (error) {
                keep = !isMissingSessionError(error)
              }
              if (!keep) {
                state.segments = state.segments.filter((segment) => segment.sessionId !== prior)
                state.recaps = state.recaps.filter((recap) => recap.sessionId !== prior)
              }
            }
            if (!segmentOf(state, sessionId)) state.segments.push({ sessionId, startedAt: Date.now(), reason: 'first' })
            state.current = sessionId
            return { handoffMode: undefined }
          })
        }
        deps.onSessionRolledOver?.(fromSessionId)
        const reason = reasonRaw as BotSegment['reason']
        const prior = await loadBotState(root)
        const rows = transcriptRows(await deps.readEvents(fromSessionId))

        let targetUsableWindow: number | undefined
        if (deps.usableWindow) {
          const targetHeld = await deps.liveSession(sessionId).catch(() => undefined)
          try {
            if (targetHeld) targetUsableWindow = await deps.usableWindow(targetHeld.session)
          } finally {
            targetHeld?.release()
          }
        }
        if (targetUsableWindow === undefined && targetModel && deps.usableWindowForModel) {
          targetUsableWindow = await deps.usableWindowForModel(targetModel.provider, targetModel.model)
        }

        const built = await buildHandoff({
          transcript: rows,
          storedHandoff: prior.handoff,
          sourceSessionId: fromSessionId,
          state: prior,
          targetUsableWindow,
          summarize: async () => {
            const held = await deps.liveSession(fromSessionId)
            if (!held) return undefined
            try {
              return (await summarizeSession(ctx, held.session, signal))?.handoff
            } finally {
              held.release()
            }
          },
        })
        /* A frozen prompt snapshot taken before the attach must not shadow the handoff. */
        if (!(await deps.hasTurns(sessionId))) discardFrozenPrompt(sessionId)
        return await updateBotState(root, (state) => {
          /* Another attach already moved past this source — don't append twice. */
          if (state.current === sessionId && segmentOf(state, sessionId)) {
            return { handoffMode: segmentOf(state, sessionId)?.handoffMode }
          }
          state.segments.push({
            sessionId,
            startedAt: Date.now(),
            reason,
            handoffMode: built.mode,
            ...(built.text ? { handoffText: built.text } : {}),
          })
          state.current = sessionId
          delete state.wrapUpRequested
          if (state.handoff?.sessionId === fromSessionId) delete state.handoff
          return { handoffMode: built.mode }
        })
      },
    },
    'bot.history': {
      async run({ body, access }) {
        const segmentSessionId = str(body, 'segmentSessionId')
        const root = access.workspace.path
        const state = await loadBotState(root)
        if (!segmentOf(state, segmentSessionId)) throw new Error(`bot.history: ${segmentSessionId} is not a segment of this work`)
        try {
          const rows = transcriptDisplayRows(await deps.readEvents(segmentSessionId))
          return { rows: rows.slice(-400) }
        } catch (error) {
          if (isMissingSessionError(error)) return { rows: [], missing: true }
          throw error
        }
      },
    },
    'bot.initialize': {
      mutation: true,
      async run({ body, access, files }) {
        const root = access.workspace.path
        const sessionId = str(body, 'sessionId')
        const confirm = body.confirm === true
        if (confirm) {
          await updateBotState(root, (state) => {
            state.initialized = true
          })
          return { empty: false as const, confirmed: true as const }
        }
        const state = await loadBotState(root)
        if (state.initialized) return { empty: true as const }

        /* Idempotency guard: if the init sentinel prompt already reached the session log
           (e.g. crash/disconnect after prompt admission before confirm), mark initialized. */
        if (sessionId) {
          try {
            const events = await deps.readEvents(sessionId)
            if (hasInitSentinelEvent(events)) {
              await updateBotState(root, (current) => {
                current.initialized = true
              })
              return { empty: true as const }
            }
          } catch {
            /* unreadable/new session: proceed with directory inspection */
          }
        }

        const paths = await visible(files)
        const docs = paths.filter((path) => /\.(md|txt)$/i.test(path) && !/^(?:.+\/)?AGENTS\.md$/i.test(path))
        if (!docs.length) {
          await updateBotState(root, (current) => {
            current.initialized = true
          })
          return { empty: true as const }
        }
        /* Do NOT persist initialized = true yet: the caller must confirm via
           `bot.initialize({ sessionId, confirm: true })` once `face.prompt(...)`
           succeeds (or host observes the BOT_INIT_SENTINEL user/message event). */
        const digest = await buildInitDigest({ readText: async (path) => (await readTextFile(files, path)).text }, paths)
        return { empty: false as const, prompt: buildInitPrompt(digest) }
      },
    },
  }
}
