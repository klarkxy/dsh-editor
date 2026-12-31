import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { IdleRecapRunner, isEligibleWritingSession, isSubagentSession, type IdleRecapRunnerDeps } from './idle-recap.ts'
import { installBotRuntime } from './rpc-index.ts'
import { botHandlers } from './rpc.ts'
import { emptyBotState, loadBotState, saveBotState, updateBotState } from './state.ts'
import { summarizeSession } from './summary.ts'
import type { SessionEventLike } from './transcript.ts'

function userEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'user/message', time: seq * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

function assistantEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'assistant/message', time: seq * 1000, data: { message: { content: [{ type: 'text', text }] } } }
}

function turnEndEvent(seq: number, kind = 'completed'): SessionEventLike {
  return { seq, type: 'turn/end', time: seq * 1000, data: { reason: { kind } } }
}

function makeLiveSession(id: string, header?: Record<string, unknown>): Session {
  return {
    id: id as SessionId,
    header: { agentPreset: 'dsh-editor-writing', ...header },
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '写一段' }] } as Message],
  } as unknown as Session
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}

const summary = { recap: '完成了大纲修订', handoff: '继续第三章', provider: 'p', model: 'm' }

describe('isSubagentSession', () => {
  it('identifies delegated child sessions while allowing human sessions and human forks', () => {
    expect(isSubagentSession({ header: {} })).toBe(false)
    expect(isSubagentSession({ header: { origin: 'subagent' } })).toBe(true)
    expect(isSubagentSession({ header: { delegationDepth: 1 } })).toBe(true)
    expect(isSubagentSession({ header: { parentSession: 'parent-1' } })).toBe(true)
    expect(isSubagentSession({ header: { parentSession: 'parent-1', isSeeded: true } })).toBe(false)
    expect(isSubagentSession({ header: { parentSession: 'parent-1', isSeeded: true, delegationDepth: 0 } })).toBe(false)
    expect(isSubagentSession({ header: { parentSession: 'parent-1', isSeeded: true, origin: 'subagent' } })).toBe(true)
  })
})

describe('IdleRecapRunner post-turn preparation', () => {
  let root: string
  let live: Session
  let events: SessionEventLike[]
  let runner: IdleRecapRunner

  function setup(overrides: Partial<IdleRecapRunnerDeps> = {}) {
    const summarize = vi.fn(async () => summary)
    runner = new IdleRecapRunner({
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      now: () => 1000,
      summarize,
      ...overrides,
    })
    return summarize
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-post-turn-'))
    live = makeLiveSession('s1', { cwd: root })
    events = [userEvent(1, '改'), assistantEvent(2, '好'), turnEndEvent(3)]
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, state)
  })

  afterEach(async () => {
    runner?.dispose()
    await rm(root, { recursive: true, force: true })
  })

  it('registers before workspace lookup and prepares each short turn once without blocking the DSH loop', async () => {
    let running = true
    const workRoot = vi.fn(async () => {
      expect(runner.isInflight('s1')).toBe(true)
      return root
    })
    const summarize = setup({ workRoot, sessionRunning: () => running })
    expect(runner.onSessionEvent(live, turnEndEvent(3))).toBeUndefined()
    expect(runner.isInflight('s1')).toBe(true)
    expect(workRoot).not.toHaveBeenCalled()
    const pending = runner.flushInflight('s1')
    expect(pending).toBeInstanceOf(Promise)
    runner.onSessionEvent(live, turnEndEvent(3))
    expect(runner.flushInflight('s1')).toBe(pending)
    // DSH publishes idle in the continuation of the just-finished turn.
    await Promise.resolve()
    running = false
    await runner.flushInflight('s1')
    expect(workRoot).toHaveBeenCalledTimes(1)
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(runner.isInflight('s1')).toBe(false)
    expect(runner.flushInflight('s1')).toBeUndefined()
    const first = await loadBotState(root)
    expect(first.recaps).toEqual([{ sessionId: 's1', afterSeq: 2, text: summary.recap, createdAt: 1000 }])
    expect(first.handoff).toEqual({
      sessionId: 's1', coversThroughSeq: 2, summary: summary.handoff, createdAt: 1000, provider: 'p', model: 'm',
    })
    runner.onSessionEvent(live, turnEndEvent(3))
    expect(runner.isInflight('s1')).toBe(false)
    events.push(userEvent(4, '继续'), assistantEvent(5, '好'), turnEndEvent(6, 'max-tokens'))
    runner.onSessionEvent(live, events[5]!)
    runner.onSessionEvent(live, turnEndEvent(3))
    await runner.flushInflight('s1')
    expect(summarize).toHaveBeenCalledTimes(2)
    const saved = await loadBotState(root)
    expect(saved.handoff?.coversThroughSeq).toBe(5)
    expect(saved.recaps).toEqual([{ sessionId: 's1', afterSeq: 5, text: summary.recap, createdAt: 1000 }])
  })

  it('requires a top-level writing session and an eligible completion', () => {
    const workRoot = vi.fn()
    setup({ workRoot })
    expect(isEligibleWritingSession(live)).toBe(true)
    for (const header of [undefined, {}, { agentPreset: null }, { agentPreset: 42 }, { agentPreset: '' }, { agentPreset: 'other' }, { agentPreset: 'dsh-editor-writing', origin: 'subagent' }]) {
      expect(isEligibleWritingSession({ header })).toBe(false)
      runner.onSessionEvent({ id: 's1', header }, turnEndEvent(1))
      expect(runner.isInflight('s1')).toBe(false)
    }
    for (const [seq, kind] of ['aborted', 'error', 'cancelled'].entries()) {
      runner.onSessionEvent(live, turnEndEvent(seq + 2, kind))
      expect(runner.isInflight('s1')).toBe(false)
    }
    expect(workRoot).not.toHaveBeenCalled()
  })

  it('discards a superseded workspace lookup and leaves the newer job joinable', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    const summarize = setup({ workRoot: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise) })
    runner.onSessionEvent(live, turnEndEvent(3))
    const old = runner.flushInflight('s1')
    await Promise.resolve()
    events.push(userEvent(4, '继续'), assistantEvent(5, '好'), turnEndEvent(6))
    runner.onSessionEvent(live, turnEndEvent(6))
    first.resolve(root)
    await old
    expect(summarize).not.toHaveBeenCalled()
    expect(runner.isInflight('s1')).toBe(true)
    second.resolve(root)
    await runner.flushInflight('s1')
    expect(summarize).toHaveBeenCalledTimes(1)
    expect((await loadBotState(root)).handoff?.coversThroughSeq).toBe(5)
  })

  it.each(['turn/start', 'user/message', 'turn/error', 'agent/disposed', 'session/disposed', 'dispose'])('aborts on %s and rejects late results', async reason => {
    const started = deferred<AbortSignal>()
    const result = deferred<typeof summary>()
    const coordinator = new HandoffCoordinator()
    setup({ coordinator, summarize: async (_, signal) => {
      started.resolve(signal)
      return result.promise
    } })
    runner.onSessionEvent(live, turnEndEvent(3))
    const signal = await started.promise
    const pending = coordinator.pendingFor('s1', root, 2)!
    expect(signal.aborted).toBe(false)
    if (reason === 'agent/disposed') runner.onAgentDisposed({ agent: { session: live } })
    else if (reason === 'session/disposed') runner.onSessionDisposed({ sessionId: 's1' })
    else if (reason === 'dispose') runner.dispose()
    else if (reason === 'turn/error') runner.onSessionEvent(live, turnEndEvent(4, 'error'))
    else runner.onSessionEvent(live, { type: reason, seq: 4, data: {} })
    expect(signal.aborted).toBe(true)
    expect(runner.isInflight('s1')).toBe(false)
    result.resolve(summary)
    await pending
    expect((await loadBotState(root)).recaps).toEqual([])
    runner.onSessionEvent(live, turnEndEvent(3))
    expect(runner.isInflight('s1')).toBe(false)
  })

  it('skips running, paused, pending, cold and unpaired tool-call sessions', async () => {
    let running = true
    let pending = false
    let loaded: Session | undefined = live
    const summarize = setup({ sessionRunning: () => running, hasPendingInteractions: () => pending, loadedSession: () => loaded })
    const check = async (seq: number) => {
      events[2] = turnEndEvent(seq)
      runner.onSessionEvent(live, events[2]!)
      await runner.flushInflight('s1')
      expect(summarize).not.toHaveBeenCalled()
    }
    await check(3)
    running = false
    runner.onAgentPaused({ agent: { id: 's1' }, id: 'pause-1' })
    await check(4)
    runner.onAgentResumed({ agent: { id: 's1' }, id: 'pause-1' })
    pending = true
    await check(5)
    pending = false
    loaded = undefined
    await check(6)
    loaded = live
    live.deriveMessages = () => [{ role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1' as ToolCallId, name: 'read', arguments: '{}' }] } as Message]
    await check(7)
  })

  it('auto-marks bot.json initialized when the init sentinel is committed', async () => {
    setup()
    runner.onSessionEvent(live, userEvent(1, `${BOT_INIT_SENTINEL}\n目录摘要`))
    await vi.waitFor(async () => expect((await loadBotState(root)).initialized).toBe(true))
  })

  it('joins an overlapping explicit handoff through the coordinator', async () => {
    const started = deferred<void>()
    const result = deferred<typeof summary>()
    const coordinator = new HandoffCoordinator()
    const summarize = vi.fn(() => {
      started.resolve()
      return result.promise
    })
    setup({ coordinator, summarize })
    const stream = vi.fn()
    const handlers = botHandlers({ llm: { stream } } as unknown as Context, {
      readEvents: async () => events,
      liveSession: async () => ({ session: live, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'fp' }),
      hasTurns: () => true,
      handoffCoordinator: coordinator,
      onHandoffPrepared: (id, msgSeq, evSeq) => runner.recordRpcPrepared(id, msgSeq, evSeq),
    })
    runner.onSessionEvent(live, turnEndEvent(3))
    await started.promise
    const rpc = handlers['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' }, access: { workspace: { path: root } }, signal: new AbortController().signal,
    } as never)
    result.resolve(summary)
    const [out] = await Promise.all([rpc, runner.flushInflight('s1')])
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(stream).not.toHaveBeenCalled()
    expect(out).toMatchObject({ recap: { sessionId: 's1', afterSeq: 2, text: summary.recap } })
    expect((await loadBotState(root)).recaps).toHaveLength(1)
  })

  it('discards a stale result queued behind the bot.json lock', async () => {
    const started = deferred<void>()
    const result = deferred<typeof summary>()
    const coordinator = new HandoffCoordinator()
    setup({ coordinator, summarize: () => {
      started.resolve()
      return result.promise
    } })
    runner.onSessionEvent(live, turnEndEvent(3))
    await started.promise
    const pending = coordinator.pendingFor('s1', root, 2)!
    const locked = deferred<void>()
    const unlock = deferred<void>()
    const lock = updateBotState(root, async () => {
      locked.resolve()
      await unlock.promise
    })
    await locked.promise
    result.resolve(summary)
    await new Promise<void>(resolve => setImmediate(resolve))
    runner.onSessionEvent(live, { type: 'turn/start', seq: 4, data: {} })
    unlock.resolve()
    await Promise.all([lock, pending])
    const saved = await loadBotState(root)
    expect(saved.handoff).toBeUndefined()
    expect(saved.recaps).toEqual([])
  })

  it('rechecks pending interactions before streaming after model lookup', async () => {
    const started = deferred<void>()
    const release = deferred<void>()
    const stream = vi.fn()
    const ctx = { llm: { stream, resolveModelInfo: async () => {
      started.resolve()
      await release.promise
    } } } as unknown as Context
    setup({ summarize: (session, signal, options) => summarizeSession(ctx, session, signal, options) })
    runner.onSessionEvent(live, turnEndEvent(3))
    await started.promise
    runner.onAgentPaused({ agent: { id: 's1' }, id: 'approval' })
    release.resolve()
    await runner.flushInflight('s1')
    expect(stream).not.toHaveBeenCalled()
  })

  it('installs a nonblocking session listener and streams immediately without timing settings', async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const cleanups: Array<() => void> = []
    const stream = vi.fn(async function* () {
      yield { type: 'text-delta', index: 0, text: '<recap>回顾</recap><handoff>交接</handoff>' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const ctx = {
      agents: { get: () => ({ status: 'idle' }) },
      sessions: { get: (id: string) => id === 's1' ? live : undefined },
      sessionQuery: { readSession: async () => ({ events }) },
      workspaceRegistry: { resolveByPath: async () => ({ path: root, sessionIds: ['s1'] }) },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root, sessionId: 's1' }) },
      fs: {
        resolve: async () => ({ targetKey: root, displayPath: root }),
        contains: () => true,
        stat: async () => ({ type: 'directory', version: 'v1' }),
      },
      llm: { stream },
      on(name: string, fn: (...args: unknown[]) => void) {
        listeners.set(name, fn)
        return () => listeners.delete(name)
      },
      effect(setup: () => () => void) { cleanups.push(setup()) },
    } as unknown as Context
    installBotRuntime(ctx)
    try {
      expect(listeners.has('settings/document-updated')).toBe(false)
      expect(listeners.get('session/event')!(live, turnEndEvent(3))).toBeUndefined()
      await vi.waitFor(async () => {
        expect(stream).toHaveBeenCalledTimes(1)
        const saved = await loadBotState(root)
        expect(saved.handoff?.summary).toBe('交接')
        expect(saved.recaps[0]?.text).toBe('回顾')
      })
    } finally {
      for (const dispose of cleanups) dispose()
    }
    expect(listeners.size).toBe(0)
  })
})
