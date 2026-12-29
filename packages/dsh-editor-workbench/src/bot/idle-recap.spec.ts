import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { IdleRecapRunner, isEligibleWritingSession, isSubagentSession } from './idle-recap.ts'
import { installBotRuntime } from './rpc-index.ts'
import { botHandlers, type BotRpcDeps } from './rpc.ts'
import { emptyBotState, loadBotState, saveBotState, updateBotState } from './state.ts'
import type { SessionEventLike } from './transcript.ts'

function userEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'user/message', time: seq * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

function assistantEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'assistant/message', time: seq * 1000, data: { content: [{ type: 'text', text }] } }
}

function turnEndEvent(seq: number, kind: string): SessionEventLike {
  return { seq, type: 'turn/end', time: seq * 1000, data: { reason: { kind } } }
}

function makeLiveSession(id: string, messages?: Message[], header?: Record<string, unknown>): Session {
  return {
    id: id as SessionId,
    header: { agentPreset: 'dsh-editor-writing', ...header },
    deriveMessages: () => messages ?? [{ role: 'user', content: [{ type: 'text', text: '写一段' }] } as Message],
  } as unknown as Session
}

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

describe('IdleRecapRunner', () => {
  let root = ''

  beforeEach(async () => {
    vi.useFakeTimers()
    root = await mkdtemp(join(tmpdir(), 'dsh-idle-recap-'))
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, state)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(root, { recursive: true, force: true })
  })

  it('arms one debounced timer on turn/end (completed/max-tokens) and persists recap + handoff to bot.json', async () => {
    vi.setSystemTime(1_000_000)
    const summarize = vi.fn(async () => ({
      recap: '完成了大纲修订',
      handoff: '继续第三章',
      provider: 'anthropic',
      model: 'claude-test',
    }))
    const events: SessionEventLike[] = [userEvent(1, '改大纲'), assistantEvent(2, '已改好'), turnEndEvent(3, 'completed')]
    const live = makeLiveSession('s1')
    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 15, cacheTtlMinutes: 60 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize,
    })

    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)

    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1)
    expect(summarize).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await runner.flushInflight('s1')

    expect(summarize).toHaveBeenCalledTimes(1)
    const expectedCreatedAt = 1_000_000 + 15 * 60_000
    const saved = await loadBotState(root)
    expect(saved.handoff).toEqual({
      sessionId: 's1',
      coversThroughSeq: 2,
      summary: '继续第三章',
      createdAt: expectedCreatedAt,
      provider: 'anthropic',
      model: 'claude-test',
    })
    expect(saved.recaps).toEqual([
      { sessionId: 's1', afterSeq: 2, text: '完成了大纲修订', createdAt: expectedCreatedAt },
    ])

    // Monotonic guard: duplicate turn/end at same seq does not re-arm
    runner.onSessionEvent(live, turnEndEvent(3, 'max-tokens'))
    expect(runner.hasArmedTimer('s1')).toBe(false)
    runner.dispose()
  })

  it('ignores subagent sessions and invalid idleRecapMinutes/cacheTtlMinutes settings', async () => {
    const summarize = vi.fn()
    const subagent = makeLiveSession('sub-1', undefined, { origin: 'subagent' })
    let settings = { idleRecapMinutes: 15, cacheTtlMinutes: 10 }
    const runner = new IdleRecapRunner({
      readSettings: () => settings,
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => [userEvent(1, 'a')],
      loadedSession: () => subagent,
      summarize,
    })

    runner.onSessionEvent(subagent, turnEndEvent(2, 'completed'))
    expect(runner.hasArmedTimer('sub-1')).toBe(false)

    // idle >= ttl (> 0) must not arm
    const human = makeLiveSession('s1')
    runner.onSessionEvent(human, turnEndEvent(2, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(false)

    // idle = 0 must not arm
    settings = { idleRecapMinutes: 0, cacheTtlMinutes: 60 }
    runner.onSessionEvent(human, turnEndEvent(3, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(false)

    // cacheTtlMinutes = 0 ("never expires") allows idle recap
    settings = { idleRecapMinutes: 5, cacheTtlMinutes: 0 }
    runner.onSessionEvent(human, turnEndEvent(4, 'max-tokens'))
    expect(runner.hasArmedTimer('s1')).toBe(true)
    runner.dispose()
  })

  it('cancels armed timers and aborts in-flight recaps on turn/start, user/message, agent/disposed, or dispose', async () => {
    let observedSignal: AbortSignal | undefined
    let resolveSummary!: (value: undefined) => void
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    const summarize = vi.fn((_session: Session, signal: AbortSignal) => {
      observedSignal = signal
      markStarted()
      return new Promise<undefined>((resolve) => { resolveSummary = resolve })
    })
    const live = makeLiveSession('s1')
    const events = [userEvent(1, 'hi'), assistantEvent(2, 'ok'), turnEndEvent(3, 'completed')]
    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 1, cacheTtlMinutes: 60 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize,
    })

    // 1. Cancelled before timer fires by user/message
    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)
    runner.onSessionEvent(live, userEvent(4, '新消息'))
    expect(runner.hasArmedTimer('s1')).toBe(false)

    // 2. Aborted in-flight by turn/start
    runner.onSessionEvent(live, turnEndEvent(5, 'completed'))
    await vi.advanceTimersByTimeAsync(60_000)
    await started
    expect(summarize).toHaveBeenCalledTimes(1)
    expect(observedSignal?.aborted).toBe(false)
    runner.onSessionEvent(live, { seq: 6, type: 'turn/start', data: {} })
    expect(observedSignal?.aborted).toBe(true)
    resolveSummary(undefined)
    await runner.flushInflight('s1')

    // 3. Cancelled by agent/disposed
    runner.onSessionEvent(live, turnEndEvent(7, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)
    runner.onAgentDisposed({ agent: { id: 's1' } })
    expect(runner.hasArmedTimer('s1')).toBe(false)

    // 4. Cancelled by plugin dispose
    runner.onSessionEvent(live, turnEndEvent(8, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)
    runner.dispose()
    expect(runner.hasArmedTimer('s1')).toBe(false)
  })

  it('skips firing when session is running, paused on interaction, or has an unanswered tool call', async () => {
    const summarize = vi.fn()
    let running = true
    let messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as Message]
    const live = makeLiveSession('s1', messages)
    live.deriveMessages = () => messages
    const events = [userEvent(1, 'hi'), assistantEvent(2, 'ok'), turnEndEvent(3, 'completed')]
    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 1, cacheTtlMinutes: 60 }),
      sessionRunning: () => running,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize,
    })

    // Running at fire time -> skipped
    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    await vi.advanceTimersByTimeAsync(60_000)
    await runner.flushInflight('s1')
    expect(summarize).not.toHaveBeenCalled()

    // Paused interaction -> skipped
    running = false
    runner.onAgentPaused({ agent: { id: 's1' }, id: 'pause-1' })
    runner.onSessionEvent(live, turnEndEvent(4, 'completed'))
    await vi.advanceTimersByTimeAsync(60_000)
    await runner.flushInflight('s1')
    expect(summarize).not.toHaveBeenCalled()

    // Resume interaction, but unanswered tool call -> skipped
    runner.onAgentResumed({ agent: { id: 's1' }, id: 'pause-1' })
    messages = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] } as Message,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1' as ToolCallId, name: 'read', arguments: '{}' }] } as Message,
    ]
    runner.onSessionEvent(live, turnEndEvent(5, 'completed'))
    await vi.advanceTimersByTimeAsync(60_000)
    await runner.flushInflight('s1')
    expect(summarize).not.toHaveBeenCalled()
    runner.dispose()
  })

  it('auto-marks bot.json initialized when BOT_INIT_SENTINEL user/message is committed', async () => {
    const live = makeLiveSession('s1')
    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 15, cacheTtlMinutes: 60 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => [],
      loadedSession: () => live,
      summarize: async () => undefined,
    })
    runner.onSessionEvent(live, userEvent(1, `${BOT_INIT_SENTINEL}\n目录摘要`))
    await vi.waitFor(async () => {
      const state = await loadBotState(root)
      expect(state.initialized).toBe(true)
    })
    runner.dispose()
  })

  it('requires an explicit writing agentPreset and skips missing, undefined, or non-string presets', () => {
    expect(isEligibleWritingSession({ id: 's1' })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: {} })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: { agentPreset: undefined } })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: { agentPreset: null } })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: { agentPreset: 42 } })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: { agentPreset: '' } })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: { agentPreset: 'other-preset' } })).toBe(false)
    expect(isEligibleWritingSession({ id: 's1', header: { agentPreset: 'dsh-editor-writing' } })).toBe(true)

    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 15, cacheTtlMinutes: 60 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => [],
      loadedSession: () => undefined,
      summarize: async () => undefined,
    })
    runner.onSessionEvent({ id: 's-no-header' }, turnEndEvent(1, 'completed'))
    runner.onSessionEvent({ id: 's-undef-preset', header: {} }, turnEndEvent(2, 'completed'))
    runner.onSessionEvent({ id: 's-num-preset', header: { agentPreset: 123 } }, turnEndEvent(3, 'completed'))
    expect(runner.hasArmedTimer('s-no-header')).toBe(false)
    expect(runner.hasArmedTimer('s-undef-preset')).toBe(false)
    expect(runner.hasArmedTimer('s-num-preset')).toBe(false)
    runner.dispose()
  })

  it('reschedules pending timers on ui-bot settings update and skips when cache TTL expired before LLM', async () => {
    vi.setSystemTime(1_000_000)
    let settings = { idleRecapMinutes: 15, cacheTtlMinutes: 60 }
    const summarize = vi.fn(async () => ({
      recap: '回顾',
      handoff: '交接',
      provider: 'p',
      model: 'm',
    }))
    const events: SessionEventLike[] = [userEvent(1, '写一章'), assistantEvent(2, '完成'), turnEndEvent(3, 'completed')]
    const live = makeLiveSession('s1')
    const runner = new IdleRecapRunner({
      readSettings: () => settings,
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize,
    })

    // Arm at t=0 for 15 min
    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // Unrelated namespace update must not alter the armed timer
    runner.onSettingsUpdated('ui-limit-break')
    expect(runner.hasArmedTimer('s1')).toBe(true)

    // Raise idleRecapMinutes to 20 -> remaining delay is 15 min from t=5m (fires at t=20m)
    settings = { idleRecapMinutes: 20, cacheTtlMinutes: 60 }
    runner.onSettingsUpdated('ui-bot')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(summarize).not.toHaveBeenCalled()

    // Shorten idleRecapMinutes to 10 at t=15m -> elapsed(15m) >= 10m and < 60m -> fires immediately on next tick
    settings = { idleRecapMinutes: 10, cacheTtlMinutes: 60 }
    runner.onSettingsUpdated('ui-bot')
    await vi.advanceTimersByTimeAsync(0)
    await runner.flushInflight('s1')
    expect(summarize).toHaveBeenCalledTimes(1)

    // Next turn: simulate clock jump past cacheTtlMinutes before firing -> must skip cold LLM call
    let clock = 5_000_000
    const expiredRunner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 10, cacheTtlMinutes: 30 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => [userEvent(4, '新轮'), assistantEvent(5, '回复'), turnEndEvent(6, 'completed')],
      loadedSession: () => live,
      summarize,
      now: () => clock,
    })
    expiredRunner.onSessionEvent(live, turnEndEvent(6, 'completed'))
    // Jump clock 35 minutes (> 30m TTL) while timer fires at 10m
    clock += 35 * 60_000
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await expiredRunner.flushInflight('s1')
    expect(summarize).toHaveBeenCalledTimes(1)

    // Disable idle recap via settings update -> cancels pending timer
    settings = { idleRecapMinutes: 10, cacheTtlMinutes: 60 }
    runner.onSessionEvent(live, turnEndEvent(7, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)
    settings = { idleRecapMinutes: 30, cacheTtlMinutes: 30 }
    runner.onSettingsUpdated('ui-bot')
    expect(runner.hasArmedTimer('s1')).toBe(false)

    runner.dispose()
    expiredRunner.dispose()
  })

  it('deduplicates overlapping IdleRecapRunner and bot.prepareHandoff calls via shared HandoffCoordinator', async () => {
    vi.setSystemTime(2_000_000)
    let resolveLlm!: () => void
    const llmStarted = new Promise<void>((resolve) => {
      resolveLlm = resolve
    })
    let releaseLlm!: (value: { recap: string; handoff: string; provider: string; model: string }) => void
    const llmGate = new Promise<{ recap: string; handoff: string; provider: string; model: string }>((resolve) => {
      releaseLlm = resolve
    })

    const llmCalls = vi.fn()
    const stream = vi.fn(() => {
      llmCalls()
      resolveLlm()
      return {
        [Symbol.asyncIterator]() {
          let step = 0
          return {
            async next() {
              if (step === 0) {
                step++
                const res = await llmGate
                return { value: { type: 'text-delta', index: 0, text: `<recap>${res.recap}</recap><handoff>${res.handoff}</handoff>` }, done: false }
              }
              if (step === 1) {
                step++
                return { value: { type: 'finish', reason: { kind: 'stop' } }, done: false }
              }
              return { value: undefined, done: true }
            },
          }
        },
      }
    })

    const coordinator = new HandoffCoordinator()
    const events: SessionEventLike[] = [userEvent(1, '写第二章'), assistantEvent(2, '写好了'), turnEndEvent(5, 'completed')]
    const live = {
      id: 's1' as SessionId,
      header: { agentPreset: 'dsh-editor-writing' },
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '写第二章' }] } as Message],
    } as unknown as Session

    const ctx = { llm: { stream } } as unknown as Context
    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 1, cacheTtlMinutes: 60 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize: async () => {
        llmCalls()
        resolveLlm()
        return await llmGate
      },
      coordinator,
    })

    const deps: BotRpcDeps = {
      readEvents: async () => events,
      liveSession: async () => ({ session: live, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'fp' }),
      hasTurns: () => true,
      handoffCoordinator: coordinator,
      onHandoffPrepared: (id, msgSeq, evSeq) => runner.recordRpcPrepared(id, msgSeq, evSeq),
    }
    const handlers = botHandlers(ctx, deps)

    // Start idle recap first
    runner.onSessionEvent(live, turnEndEvent(5, 'completed'))
    await vi.advanceTimersByTimeAsync(60_000)
    await llmStarted
    expect(llmCalls).toHaveBeenCalledTimes(1)

    // Overlapping bot.prepareHandoff joins the exact same in-flight LLM call
    const rpcPromise = handlers['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)

    releaseLlm({ recap: '共享回顾', handoff: '共享交接', provider: 'p', model: 'm' })
    const [rpcResult] = await Promise.all([rpcPromise, runner.flushInflight('s1')])

    expect(llmCalls).toHaveBeenCalledTimes(1)
    expect(stream).not.toHaveBeenCalled()
    expect(rpcResult).toMatchObject({ recap: { sessionId: 's1', afterSeq: 2, text: '共享回顾' } })

    const saved = await loadBotState(root)
    // coversThroughSeq & afterSeq stay at lastMessageSeq (2), distinct from turnEnd.seq (5)
    expect(saved.handoff?.coversThroughSeq).toBe(2)
    expect(saved.recaps).toHaveLength(1)
    expect(saved.recaps[0]?.afterSeq).toBe(2)
    runner.dispose()
  })

  it('re-checks disposed/aborted inside updateBotState lock and skips recordPrepared when aborted before commit', async () => {
    vi.setSystemTime(3_000_000)
    let releaseSummary!: (value: { recap: string; handoff: string; provider: string; model: string }) => void
    let summaryEntered!: () => void
    const summaryStarted = new Promise<void>((resolve) => { summaryEntered = resolve })
    const summarize = vi.fn(() => {
      summaryEntered()
      return new Promise<{ recap: string; handoff: string; provider: string; model: string }>((resolve) => {
        releaseSummary = resolve
      })
    })
    const events: SessionEventLike[] = [userEvent(1, '写一段'), assistantEvent(2, '好'), turnEndEvent(3, 'completed')]
    const live = makeLiveSession('s1')
    const runner = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 1, cacheTtlMinutes: 60 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize,
    })

    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    await vi.advanceTimersByTimeAsync(60_000)
    await summaryStarted

    // Hold the bot.json mutex before the summary resolves so executeIdleRecap blocks waiting for updateBotState
    let releaseLock!: () => void
    let lockAcquired!: () => void
    const lockHeld = new Promise<void>((resolve) => { lockAcquired = resolve })
    const lockTask = updateBotState(root, async () => {
      lockAcquired()
      await new Promise<void>((resolve) => { releaseLock = resolve })
    })
    await lockHeld

    // Summary finishes and queues on updateBotState
    releaseSummary({ recap: '不应写入', handoff: '不应写入', provider: 'p', model: 'm' })
    await Promise.resolve()
    await Promise.resolve()

    // Cancel while waiting for the updateBotState lock
    runner.cancel('s1')
    releaseLock()
    await lockTask
    await runner.flushInflight('s1')
    // Drain the state lock queue so the aborted callback has settled before assertions
    await updateBotState(root, () => undefined)

    // State must NOT have been mutated
    const saved = await loadBotState(root)
    expect(saved.handoff).toBeUndefined()
    expect(saved.recaps).toEqual([])

    // recordPrepared was NOT called, so re-arming with the same turn/end seq (3) still works!
    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)
    runner.dispose()
  })

  it('installBotRuntime subscribes to settings/document-updated to reschedule pending idle recaps', async () => {
    vi.setSystemTime(4_000_000)
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const cleanups: Array<() => void> = []
    let botSettings = { idleRecapMinutes: 15, cacheTtlMinutes: 60 }
    const stream = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        let step = 0
        return {
          async next() {
            if (step === 0) {
              step++
              return { value: { type: 'text-delta', index: 0, text: '<recap>热更新回顾</recap><handoff>热更新交接</handoff>' }, done: false }
            }
            if (step === 1) {
              step++
              return { value: { type: 'finish', reason: { kind: 'stop' } }, done: false }
            }
            return { value: undefined, done: true }
          },
        }
      },
    }))
    const events: SessionEventLike[] = [userEvent(1, '正文'), assistantEvent(2, '回复'), turnEndEvent(3, 'completed')]
    const live = {
      id: 's1' as SessionId,
      header: { cwd: root, agentPreset: 'dsh-editor-writing' },
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '正文' }] } as Message],
    } as unknown as Session
    const ctx = {
      settings: { describe: () => [{ ns: 'ui-bot', value: botSettings }] },
      agents: { get: () => ({ status: 'idle' }) },
      sessions: { get: (id: string) => (id === 's1' ? live : undefined) },
      sessionQuery: { readSession: async () => ({ events }) },
      workspaceRegistry: {
        resolveByPath: async () => ({ path: root, sessionIds: ['s1'] }),
      },
      sandboxPolicy: {
        resolve: () => ({ mode: 'workspace-write', workspaceRoot: root, sessionId: 's1' }),
      },
      fs: {
        resolve: async () => ({ targetKey: root, displayPath: root }),
        contains: () => true,
        stat: async () => ({ type: 'directory', version: 'v1' }),
      },
      llm: { stream },
      on(name: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {
          const current = listeners.get(name)
          if (current) listeners.set(name, current.filter((item) => item !== fn))
        }
      },
      effect(setup: () => (() => void) | void) {
        const dispose = setup()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
    } as unknown as Context

    installBotRuntime(ctx)
    try {
      expect(listeners.has('settings/document-updated')).toBe(true)
      for (const fn of listeners.get('session/event') ?? []) {
        fn(live, turnEndEvent(3, 'completed'))
      }
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(stream).not.toHaveBeenCalled()

      // Raise idleRecapMinutes to 20 -> remaining delay extends so t=15m does NOT fire
      botSettings = { idleRecapMinutes: 20, cacheTtlMinutes: 60 }
      for (const fn of listeners.get('settings/document-updated') ?? []) {
        fn('ui-bot', 2)
      }
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(stream).not.toHaveBeenCalled()

      // Lower idleRecapMinutes to 10 -> elapsed(15m) >= 10m and < 60m -> fires on next tick
      botSettings = { idleRecapMinutes: 10, cacheTtlMinutes: 60 }
      for (const fn of listeners.get('settings/document-updated') ?? []) {
        fn('ui-bot', 3)
      }
      await vi.advanceTimersByTimeAsync(0)
      await vi.waitFor(async () => {
        expect(stream).toHaveBeenCalledTimes(1)
        const saved = await loadBotState(root)
        expect(saved.handoff?.summary).toBe('热更新交接')
        expect(saved.recaps[0]?.text).toBe('热更新回顾')
      })
    } finally {
      for (const dispose of cleanups) dispose()
    }
  })

  it('re-checks idle window and cache TTL right before llm.stream after resolveModelInfo without cancelling explicit callers (#14)', async () => {
    const events: SessionEventLike[] = [userEvent(1, '正文'), assistantEvent(2, '回复'), turnEndEvent(3, 'completed')]
    const live = {
      id: 's1' as SessionId,
      header: { agentPreset: 'dsh-editor-writing' },
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '正文' }] } as Message],
    } as unknown as Session

    const { summarizeSession } = await import('./summary.ts')

    // Case 1: cache TTL expires while resolveModelInfo is in flight -> skip llm.stream, do not reschedule
    let clock = 10_000_000
    let resolveInfo1!: () => void
    let markInfo1!: () => void
    const info1Started = new Promise<void>((resolve) => { markInfo1 = resolve })
    const stream1 = vi.fn()
    const ctx1 = {
      llm: {
        resolveModelInfo: vi.fn(async () => {
          markInfo1()
          await new Promise<void>((resolve) => { resolveInfo1 = resolve })
          return { provider: 'p', id: 'm', name: 'M', context: { contextWindow: 128_000 } }
        }),
        stream: stream1,
      },
    } as unknown as Context

    const runner1 = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 10, cacheTtlMinutes: 30 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize: (session, signal, options) => summarizeSession(ctx1, session, signal, options),
      now: () => clock,
    })

    runner1.onSessionEvent(live, turnEndEvent(3, 'completed'))
    clock += 10 * 60_000
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await info1Started
    // Cache expires while resolveModelInfo is awaiting
    clock += 25 * 60_000
    resolveInfo1()
    await runner1.flushInflight('s1')
    expect(stream1).not.toHaveBeenCalled()
    expect(runner1.hasArmedTimer('s1')).toBe(false)
    runner1.dispose()

    // Case 2: idleRecapMinutes is lengthened while resolveModelInfo is in flight -> skip llm.stream & reschedule remaining delay
    clock = 20_000_000
    let settings2 = { idleRecapMinutes: 10, cacheTtlMinutes: 60 }
    let info2Call = 0
    let resolveInfo2!: () => void
    let markInfo2!: () => void
    const info2Started = new Promise<void>((resolve) => { markInfo2 = resolve })
    const stream2 = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        let step = 0
        return {
          async next() {
            if (step === 0) {
              step++
              return { value: { type: 'text-delta', index: 0, text: '<recap>延迟回顾</recap><handoff>延迟交接</handoff>' }, done: false }
            }
            if (step === 1) {
              step++
              return { value: { type: 'finish', reason: { kind: 'stop' } }, done: false }
            }
            return { value: undefined, done: true }
          },
        }
      },
    }))
    const ctx2 = {
      llm: {
        resolveModelInfo: vi.fn(async () => {
          info2Call++
          if (info2Call === 1) {
            markInfo2()
            await new Promise<void>((resolve) => { resolveInfo2 = resolve })
          }
          return { provider: 'p', id: 'm', name: 'M', context: { contextWindow: 128_000 } }
        }),
        stream: stream2,
      },
    } as unknown as Context

    const runner2 = new IdleRecapRunner({
      readSettings: () => settings2,
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize: (session, signal, options) => summarizeSession(ctx2, session, signal, options),
      now: () => clock,
    })

    runner2.onSessionEvent(live, turnEndEvent(3, 'completed'))
    clock += 10 * 60_000
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await info2Started
    // Lengthen idleRecapMinutes to 20 while resolveModelInfo is in flight
    settings2 = { idleRecapMinutes: 20, cacheTtlMinutes: 60 }
    resolveInfo2()
    await runner2.flushInflight('s1')
    expect(stream2).not.toHaveBeenCalled()
    expect(runner2.hasArmedTimer('s1')).toBe(true)

    // Remaining 10 minutes elapse -> rescheduled timer fires and completes llm.stream
    clock += 10 * 60_000
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await runner2.flushInflight('s1')
    expect(stream2).toHaveBeenCalledTimes(1)
    expect((await loadBotState(root)).handoff?.summary).toBe('延迟交接')
    runner2.dispose()

    // Case 3: explicit bot.prepareHandoff shares the in-flight job; idle timer cache expiry must NOT cancel explicit caller
    await saveBotState(root, { schema: 1, initialized: true, current: 's1', segments: [{ sessionId: 's1', startedAt: 1, reason: 'first' }], recaps: [] })
    clock = 30_000_000
    let resolveInfo3!: () => void
    let markInfo3!: () => void
    const info3Started = new Promise<void>((resolve) => { markInfo3 = resolve })
    const stream3 = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        let step = 0
        return {
          async next() {
            if (step === 0) {
              step++
              return { value: { type: 'text-delta', index: 0, text: '<recap>显式回顾</recap><handoff>显式交接</handoff>' }, done: false }
            }
            if (step === 1) {
              step++
              return { value: { type: 'finish', reason: { kind: 'stop' } }, done: false }
            }
            return { value: undefined, done: true }
          },
        }
      },
    }))
    const ctx3 = {
      llm: {
        resolveModelInfo: vi.fn(async () => {
          markInfo3()
          await new Promise<void>((resolve) => { resolveInfo3 = resolve })
          return { provider: 'p', id: 'm', name: 'M', context: { contextWindow: 128_000 } }
        }),
        stream: stream3,
      },
    } as unknown as Context
    const sharedCoordinator = new HandoffCoordinator()
    const runner3 = new IdleRecapRunner({
      readSettings: () => ({ idleRecapMinutes: 10, cacheTtlMinutes: 30 }),
      sessionRunning: () => false,
      workRoot: async () => root,
      readEvents: async () => events,
      loadedSession: () => live,
      summarize: (session, signal, options) => summarizeSession(ctx3, session, signal, options),
      coordinator: sharedCoordinator,
      now: () => clock,
    })
    const handlers3 = botHandlers(ctx3, {
      readEvents: async () => events,
      liveSession: async () => ({ session: live, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'fp' }),
      hasTurns: () => true,
      handoffCoordinator: sharedCoordinator,
      now: () => clock,
    })

    runner3.onSessionEvent(live, turnEndEvent(3, 'completed'))
    clock += 10 * 60_000
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await info3Started

    // Explicit bot.prepareHandoff attaches to the in-flight job
    const explicitPromise = handlers3['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    // Wait a tick for explicit caller to attach to the shared job
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    // Idle timer's cache window expires before resolveModelInfo finishes
    clock += 25 * 60_000
    resolveInfo3()
    const [explicitResult] = await Promise.all([explicitPromise, runner3.flushInflight('s1')])
    expect(stream3).toHaveBeenCalledTimes(1)
    expect(explicitResult).toMatchObject({ recap: { sessionId: 's1', afterSeq: 2, text: '显式回顾' } })
    expect((await loadBotState(root)).handoff?.summary).toBe('显式交接')
    runner3.dispose()
  })
})
