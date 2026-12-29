import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { IdleRecapRunner, isSubagentSession } from './idle-recap.ts'
import { emptyBotState, loadBotState, saveBotState } from './state.ts'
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
      now: () => 123456,
    })

    runner.onSessionEvent(live, turnEndEvent(3, 'completed'))
    expect(runner.hasArmedTimer('s1')).toBe(true)

    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1)
    expect(summarize).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await runner.flushInflight('s1')

    expect(summarize).toHaveBeenCalledTimes(1)
    const saved = await loadBotState(root)
    expect(saved.handoff).toEqual({
      sessionId: 's1',
      coversThroughSeq: 2,
      summary: '继续第三章',
      createdAt: 123456,
      provider: 'anthropic',
      model: 'claude-test',
    })
    expect(saved.recaps).toEqual([
      { sessionId: 's1', afterSeq: 2, text: '完成了大纲修订', createdAt: 123456 },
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
})
