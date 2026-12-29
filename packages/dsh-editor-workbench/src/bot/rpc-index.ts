import type { Context } from '@deepseek-ai/cordis'
import type { WorkbenchHandlers } from '../rpc/types.ts'
import { botHandlers, type BotRpcDeps } from './rpc.ts'
import { createBotRpcDeps } from './deps.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { createIdleRecapRunner, type IdleRecapRunner } from './idle-recap.ts'

let runtime: { ctx: Context; deps: BotRpcDeps; handlers: WorkbenchHandlers; idleRecap: IdleRecapRunner } | undefined

/** Called once from workbench apply(); handlers resolve lazily so the static map stays declarative. */
export function installBotRuntime(ctx: Context): void {
  const baseDeps = createBotRpcDeps(ctx)
  const handoffCoordinator = new HandoffCoordinator()
  const idleRecap = createIdleRecapRunner(ctx, {
    sessionRunning: baseDeps.sessionRunning,
    hasPendingInteractions: baseDeps.hasPendingInteractions,
    workRoot: (sessionId) => baseDeps.workRoot?.(sessionId) ?? Promise.resolve(undefined),
    readEvents: baseDeps.readEvents,
    loadedSession: (sessionId) => baseDeps.loadedSession?.(sessionId),
    coordinator: handoffCoordinator,
  })
  const deps: BotRpcDeps = {
    ...baseDeps,
    handoffCoordinator,
    hasPendingInteractions: (sessionId) => idleRecap.hasPausedWait(sessionId) || Boolean(baseDeps.hasPendingInteractions?.(sessionId)),
    onHandoffPrepared: (sessionId, coversThroughSeq, lastEventSeq) => idleRecap.recordRpcPrepared(sessionId, coversThroughSeq, lastEventSeq),
    onSessionRolledOver: (fromSessionId) => idleRecap.cancel(fromSessionId),
  }
  runtime = { ctx, deps, handlers: botHandlers(ctx, deps), idleRecap }

  const on = (ctx as { on?: (name: string, listener: (...args: any[]) => any) => (() => void) | undefined }).on
  const registerEffect = (ctx as { effect?: (setup: () => (() => void) | void, name?: string) => unknown }).effect
  if (typeof registerEffect === 'function') {
    registerEffect.call(ctx, () => {
      const disposers: Array<() => void> = []
      if (typeof on === 'function') {
        const bind = (event: string, listener: (...args: any[]) => any) => {
          const dispose = on.call(ctx, event, listener)
          if (typeof dispose === 'function') disposers.push(dispose)
        }
        bind('session/event', idleRecap.onSessionEvent)
        bind('agent/disposed', idleRecap.onAgentDisposed)
        bind('session/disposed', idleRecap.onSessionDisposed)
        bind('agent/paused', idleRecap.onAgentPaused)
        bind('agent/resumed', idleRecap.onAgentResumed)
        bind('settings/document-updated', (ns: unknown) => {
          idleRecap.onSettingsUpdated(typeof ns === 'string' ? ns : undefined)
        })
      }
      return () => {
        for (const dispose of disposers) dispose()
        idleRecap.dispose()
        handoffCoordinator.dispose()
        if (runtime?.idleRecap === idleRecap) runtime = undefined
      }
    }, 'dsh-editor-workbench.bot-idle-recap')
  }
}

function endpoint(name: string) {
  return {
    run(request: Parameters<NonNullable<WorkbenchHandlers[string]>['run']>[0]) {
      if (!runtime) throw new Error(`bot runtime not installed for ${name}`)
      return runtime.handlers[name]!.run(request)
    },
  }
}

export const botHandlersForIndex: Record<'bot.state' | 'bot.check' | 'bot.prepareHandoff' | 'bot.attach' | 'bot.history' | 'bot.initialize', WorkbenchHandlers[string]> = {
  'bot.state': endpoint('bot.state'),
  'bot.check': endpoint('bot.check'),
  'bot.prepareHandoff': endpoint('bot.prepareHandoff'),
  'bot.attach': endpoint('bot.attach'),
  'bot.history': endpoint('bot.history'),
  'bot.initialize': { ...endpoint('bot.initialize'), mutation: true },
}
