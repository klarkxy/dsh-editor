import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { createMemoryContext } from '../test-helpers.ts'
import { discardFrozenPrompt, freezePrompt, frozenPromptFor } from './freeze.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { botHandlers, type BotRpcDeps } from './rpc.ts'
import { emptyBotState, loadBotState, saveBotState } from './state.ts'
import { estimateTokens, type SessionEventLike } from './transcript.ts'

function userEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'user/message', time: seq * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

function assistantEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'assistant/message', time: seq * 1000, data: { content: [{ type: 'text', text }] } }
}

function liveSessionStub(id: string, messages?: Message[]): Session {
  return {
    id: id as SessionId,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    deriveMessages: () => messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as Message],
  } as unknown as Session
}

describe('bot RPC upgrades (contextPressure, in-history, prepareHandoff, targetUsableWindow, initialize)', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-bot-rpc-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('bot.check uses O(1) contextPressure fast path and falls back to tokenMeter.measure when projectedTokens is absent', async () => {
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    state.handoff = { sessionId: 's1', coversThroughSeq: 2, summary: '交接', createdAt: 100, provider: 'p', model: 'm' }
    state.recaps.push({ sessionId: 's1', afterSeq: 2, text: '回顾卡', createdAt: 100 })
    await saveBotState(root, state)

    const measure = vi.fn(() => ({ totalTokens: 6000 }))
    const ctx = { tokenMeter: { measure } } as unknown as Context
    const session = liveSessionStub('s1')
    let pressure: { projectedTokens?: number; contextWindow?: number } | undefined = {
      projectedTokens: 70_000,
      contextWindow: 100_000,
    }
    const deps: BotRpcDeps = {
      readEvents: async () => [userEvent(1, '写第一章'), assistantEvent(2, '好的')],
      liveSession: async () => ({ session, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'fp1', stored: 'fp1' }),
      hasTurns: () => true,
      contextPressure: () => pressure,
      usableWindow: async () => 10_000,
    }

    const handlers = botHandlers(ctx, deps)
    const fast = await handlers['bot.check']!.run({ body: { sessionId: 's1' }, access: { workspace: { path: root } } } as never) as Record<string, unknown>
    expect(fast.ratio).toBeCloseTo(0.7)
    expect(measure).not.toHaveBeenCalled()
    expect(fast.latestRecap).toEqual({ sessionId: 's1', afterSeq: 2, text: '回顾卡', createdAt: 100 })
    expect(fast.handoffCoversThroughSeq).toBe(2)

    // Fallback to tokenMeter.measure when projectedTokens is undefined
    pressure = { contextWindow: 100_000 }
    const fallback = await handlers['bot.check']!.run({ body: { sessionId: 's1' }, access: { workspace: { path: root } } } as never) as Record<string, unknown>
    expect(fallback.ratio).toBeCloseTo(0.6)
    expect(measure).toHaveBeenCalledTimes(1)

    // bot.state exposes latestRecap too (0ms persisted read)
    const files = createMemoryContext({ '正文/001.md': '正文' })
    const stateView = await handlers['bot.state']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as Record<string, unknown>
    expect(stateView.latestRecap).toEqual({ sessionId: 's1', afterSeq: 2, text: '回顾卡', createdAt: 100 })
  })

  it('bot.check suppresses promptChanged when the active model supports systemPromptUpdate in-history', async () => {
    const session = liveSessionStub('s1')
    let inHistory = true
    const deps: BotRpcDeps = {
      readEvents: async () => [userEvent(1, 'hello')],
      liveSession: async () => ({ session, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'fp-new', stored: 'fp-old' }),
      supportsInHistoryPromptUpdate: async () => inHistory,
      hasTurns: () => true,
    }
    const handlers = botHandlers({} as Context, deps)
    const resInHistory = await handlers['bot.check']!.run({ body: { sessionId: 's1' }, access: { workspace: { path: root } } } as never) as { promptChanged: boolean }
    expect(resInHistory.promptChanged).toBe(false)

    inHistory = false
    const resFrozen = await handlers['bot.check']!.run({ body: { sessionId: 's1' }, access: { workspace: { path: root } } } as never) as { promptChanged: boolean }
    expect(resFrozen.promptChanged).toBe(true)
  })

  it('bot.prepareHandoff guards unanswered tool calls and re-checks running state after readEvents', async () => {
    let running = false
    let messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] } as Message,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1' as ToolCallId, name: 'read', arguments: '{}' }] } as Message,
    ]
    const stream = vi.fn()
    const ctx = { llm: { stream } } as unknown as Context
    const deps: BotRpcDeps = {
      readEvents: async () => [userEvent(1, 'hi')],
      liveSession: async () => ({ session: liveSessionStub('s1', messages), release: () => undefined }),
      sessionRunning: () => running,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => true,
    }
    const handlers = botHandlers(ctx, deps)
    const unanswered = await handlers['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(unanswered).toEqual({ skipped: 'busy' })
    expect(stream).not.toHaveBeenCalled()

    // Session transitions to running while readEvents is in flight
    messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as Message]
    deps.readEvents = async () => {
      running = true
      return [userEvent(1, 'hi')]
    }
    const raced = await handlers['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(raced).toEqual({ skipped: 'busy' })
    expect(stream).not.toHaveBeenCalled()
  })

  it('bot.attach passes targetUsableWindow to buildHandoff so small-window target models cap tail fallback', async () => {
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, state)

    // Large transcript (> 16384 tokens) with failed summarize -> falls back to tail
    const bigEvents: SessionEventLike[] = []
    for (let i = 0; i < 40; i++) {
      bigEvents.push(userEvent(i * 2, `第${i}轮作者消息：` + '甲'.repeat(600)))
      bigEvents.push(assistantEvent(i * 2 + 1, `第${i}轮搭档回复：` + '乙'.repeat(600)))
    }
    const targetSession = liveSessionStub('s2')
    const deps: BotRpcDeps = {
      readEvents: async (id) => (id === 's1' ? bigEvents : []),
      liveSession: async (id) => (id === 's2' ? { session: targetSession, release: () => undefined } : undefined),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      usableWindow: async (session) => (session.id === 's2' ? 4000 : undefined),
    }

    const handlers = botHandlers({} as Context, deps)
    const attached = await handlers['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'model-switch' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(attached).toEqual({ handoffMode: 'tail' })

    const updated = await loadBotState(root)
    const seg = updated.segments.find((item) => item.sessionId === 's2')
    expect(seg?.handoffText).toBeTruthy()
    // 4000 * 0.3 = 1200 tokens tail budget (+ small template preamble << 16384 default)
    expect(estimateTokens(seg!.handoffText!)).toBeLessThan(1500)
  })

  it('bot.check deducts output reserve when contextPressure supplies contextWindow', async () => {
    const resolveModelInfo = vi.fn(async () => ({
      provider: 'p',
      id: 'm',
      name: 'M',
      context: { contextWindow: 100_000 },
      defaultMaxTokens: 20_000,
    }))
    const ctx = { llm: { resolveModelInfo } } as unknown as Context
    const sessionDefaultCap = liveSessionStub('s1')
    const deps: BotRpcDeps = {
      readEvents: async () => [userEvent(1, 'hello')],
      liveSession: async () => ({ session: sessionDefaultCap, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'fp', stored: 'fp' }),
      hasTurns: () => true,
      contextPressure: () => ({ projectedTokens: 60_000, contextWindow: 100_000 }),
    }
    const handlers = botHandlers(ctx, deps)
    const fromModelDefault = await handlers['bot.check']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
    } as never) as { ratio?: number }
    // 60_000 / (100_000 - 20_000) = 0.75 (not raw 0.6)
    expect(fromModelDefault.ratio).toBeCloseTo(0.75)
    expect(resolveModelInfo).toHaveBeenCalledTimes(1)

    const sessionExplicitCap = {
      id: 's1' as SessionId,
      requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 25_000 } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as Message],
    } as unknown as Session
    deps.liveSession = async () => ({ session: sessionExplicitCap, release: () => undefined })
    const fromExplicit = await handlers['bot.check']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
    } as never) as { ratio?: number }
    // 60_000 / (100_000 - 25_000) = 0.8
    expect(fromExplicit.ratio).toBeCloseTo(0.8)
  })

  it('bot.prepareHandoff rejects stale segments and post-summary busy transitions without overwriting newer handoffs', async () => {
    const initial = emptyBotState()
    initial.current = 's2'
    initial.segments.push(
      { sessionId: 's1', startedAt: 1, reason: 'first' },
      { sessionId: 's2', startedAt: 2, reason: 'context-full' },
    )
    initial.handoff = { sessionId: 's2', coversThroughSeq: 10, summary: '新段交接', createdAt: 200, provider: 'p', model: 'm' }
    await saveBotState(root, initial)

    const stream = vi.fn()
    const deps: BotRpcDeps = {
      readEvents: async () => [userEvent(1, '旧段消息'), assistantEvent(2, '旧段回复')],
      liveSession: async () => ({ session: liveSessionStub('s1'), release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => true,
    }
    const handlers = botHandlers({ llm: { stream } } as unknown as Context, deps)
    const stalePrecheck = await handlers['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(stalePrecheck).toEqual({ skipped: 'no-new-content' })
    expect(stream).not.toHaveBeenCalled()
    expect((await loadBotState(root)).handoff?.summary).toBe('新段交接')

    // Mid-flight rollover race: s1 is current at start, but s2 becomes current while summary runs
    const s1State = emptyBotState()
    s1State.current = 's1'
    s1State.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, s1State)

    const racingCtx = {
      llm: {
        stream: () => ({
          [Symbol.asyncIterator]() {
            let step = 0
            return {
              async next() {
                if (step === 0) {
                  step++
                  // Roll over to s2 with its own handoff while s1 is summarizing
                  const newer = emptyBotState()
                  newer.current = 's2'
                  newer.segments.push(
                    { sessionId: 's1', startedAt: 1, reason: 'first' },
                    { sessionId: 's2', startedAt: 2, reason: 'model-switch' },
                  )
                  newer.handoff = { sessionId: 's2', coversThroughSeq: 4, summary: '新段交接不可覆盖', createdAt: 500, provider: 'p', model: 'm' }
                  await saveBotState(root, newer)
                  return { value: { type: 'text-delta', index: 0, text: '<recap>旧回顾</recap><handoff>旧交接</handoff>' }, done: false }
                }
                if (step === 1) {
                  step++
                  return { value: { type: 'finish', reason: { kind: 'stop' } }, done: false }
                }
                return { value: undefined, done: true }
              },
            }
          },
        }),
      },
    } as unknown as Context
    const racingHandlers = botHandlers(racingCtx, deps)
    const staleMidFlight = await racingHandlers['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(staleMidFlight).toEqual({ skipped: 'no-new-content' })
    const afterRace = await loadBotState(root)
    expect(afterRace.handoff?.sessionId).toBe('s2')
    expect(afterRace.handoff?.summary).toBe('新段交接不可覆盖')
    expect(afterRace.recaps).toEqual([])

    // Post-summary busy race: session becomes running during LLM summary
    await saveBotState(root, s1State)
    let running = false
    const busyDeps: BotRpcDeps = {
      ...deps,
      sessionRunning: () => running,
    }
    const busyCtx = {
      llm: {
        stream: () => ({
          [Symbol.asyncIterator]() {
            let step = 0
            return {
              async next() {
                if (step === 0) {
                  step++
                  running = true
                  return { value: { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' }, done: false }
                }
                if (step === 1) {
                  step++
                  return { value: { type: 'finish', reason: { kind: 'stop' } }, done: false }
                }
                return { value: undefined, done: true }
              },
            }
          },
        }),
      },
    } as unknown as Context
    const busyResult = await botHandlers(busyCtx, busyDeps)['bot.prepareHandoff']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(busyResult).toEqual({ skipped: 'busy' })
    expect((await loadBotState(root)).handoff).toBeUndefined()
  })

  it('bot.attach only cancels source idle recap after the new segment commit succeeds', async () => {
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, state)

    const onSessionRolledOver = vi.fn()
    let failRead = true
    const deps: BotRpcDeps = {
      readEvents: async () => {
        if (failRead) throw new Error('transient read error')
        return [userEvent(1, 'hello'), assistantEvent(2, 'world')]
      },
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      onSessionRolledOver,
    }
    const handlers = botHandlers({} as Context, deps)

    // Attach fails before commit -> source idle recap must NOT be cancelled
    await expect(handlers['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'context-full' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)).rejects.toThrow('transient read error')
    expect(onSessionRolledOver).not.toHaveBeenCalled()

    // Attach succeeds -> source idle recap IS cancelled after commit
    failRead = false
    await handlers['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'context-full' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(onSessionRolledOver).toHaveBeenCalledTimes(1)
    expect(onSessionRolledOver).toHaveBeenCalledWith('s1')
    expect((await loadBotState(root)).current).toBe('s2')
  })

  it('bot.initialize coordinates per-work claims with claimToken, release, 60s expiry, confirm, and sentinel self-healing', async () => {
    const files = createMemoryContext({ '正文/001.md': '# 第一章\n开篇内容' })
    let sessionEvents: SessionEventLike[] = []
    let clock = 10_000
    const deps: BotRpcDeps = {
      readEvents: async () => sessionEvents,
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      now: () => clock,
    }
    const handlers = botHandlers({} as Context, deps)

    // Step 1: returns prompt + claimToken and keeps initialized=false
    const first = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: boolean; prompt?: string; claimToken?: string }
    expect(first.empty).toBe(false)
    expect(first.prompt).toContain(BOT_INIT_SENTINEL)
    expect(typeof first.claimToken).toBe('string')
    expect(first.claimToken!.length).toBeGreaterThan(0)
    expect((await loadBotState(root)).initialized).toBe(false)

    // Concurrent second window while claim is active -> receives empty:true (no duplicate prompt!)
    const concurrent = await handlers['bot.initialize']!.run({
      body: { sessionId: 's2' },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(concurrent).toEqual({ empty: true })

    // Release with wrong claimToken must NOT release the active claim
    const wrongRelease = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', release: true, claimToken: 'wrong-token' },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(wrongRelease).toEqual({ empty: false, released: true })
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: true })

    // Confirm with wrong claimToken must NOT confirm or clear active claim
    const wrongConfirm = await handlers['bot.initialize']!.run({
      body: { sessionId: 's2', confirm: true, claimToken: 'wrong-token' },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(wrongConfirm).toEqual({ empty: true })
    expect((await loadBotState(root)).initialized).toBe(false)

    // Release with matching claimToken frees the work for clean retry
    const released = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', release: true, claimToken: first.claimToken },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(released).toEqual({ empty: false, released: true })

    const retry = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: boolean; prompt?: string; claimToken?: string }
    expect(retry.empty).toBe(false)
    expect(retry.prompt).toContain(BOT_INIT_SENTINEL)
    expect(retry.claimToken).toBeTruthy()
    expect(retry.claimToken).not.toBe(first.claimToken)

    // After 60s TTL expiry, stale claim expires and a new attempt can claim
    clock += 60_000
    const afterExpiry = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: boolean; prompt?: string; claimToken?: string }
    expect(afterExpiry.empty).toBe(false)
    expect(afterExpiry.claimToken).toBeTruthy()
    expect(afterExpiry.claimToken).not.toBe(retry.claimToken)

    // Confirm with matching claimToken marks initialized=true and clears claim
    const confirmed = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', confirm: true, claimToken: afterExpiry.claimToken },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(confirmed).toEqual({ empty: false, confirmed: true })
    expect((await loadBotState(root)).initialized).toBe(true)

    // Subsequent call returns empty:true (already initialized)
    const afterConfirm = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(afterConfirm).toEqual({ empty: true })

    // Sentinel self-healing: if state.initialized is false but session log already has sentinel
    await saveBotState(root, emptyBotState())
    sessionEvents = [userEvent(1, `${BOT_INIT_SENTINEL}\n已发送`)]
    const healed = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never)
    expect(healed).toEqual({ empty: true })
    expect((await loadBotState(root)).initialized).toBe(true)
  })

  it('bot.initialize supports atomic claim renewal (renew: true) and rejects expired confirm tokens (#10 & #16)', async () => {
    const files = createMemoryContext({ '正文/001.md': '# 第一章\n开篇内容' })
    let sessionEvents: SessionEventLike[] = []
    let clock = 100_000
    const deps: BotRpcDeps = {
      readEvents: async () => sessionEvents,
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      now: () => clock,
    }
    const handlers = botHandlers({} as Context, deps)

    const claimed = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: false; prompt: string; claimToken: string }
    expect(claimed.empty).toBe(false)

    // Wrong token cannot renew
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', renew: true, claimToken: 'wrong-token' },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: true })

    // Advance 50s (< 60s), renew extends TTL by another +60s
    clock += 50_000
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', renew: true, claimToken: claimed.claimToken },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: false, renewed: true })

    // Advance another 50s (100s since original claim, 50s since renew -> still active!)
    clock += 50_000
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's2' },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: true })

    // If sentinel appears in session events, renew returns empty:true and marks initialized
    sessionEvents = [userEvent(1, `${BOT_INIT_SENTINEL}\n已注入`)]
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', renew: true, claimToken: claimed.claimToken },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: true })
    expect((await loadBotState(root)).initialized).toBe(true)

    // Reset state to test expired claim on both renew and confirm (#16)
    await saveBotState(root, emptyBotState())
    sessionEvents = []
    const second = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: false; prompt: string; claimToken: string }

    clock += 60_000
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', renew: true, claimToken: second.claimToken },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: true })
    expect(await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', confirm: true, claimToken: second.claimToken },
      access: { workspace: { path: root } },
      files,
    } as never)).toEqual({ empty: true })
    expect((await loadBotState(root)).initialized).toBe(false)
  })

  it('bot.attach recalculates handoff for a new targetModel on blank retry without duplicating segments (#5)', async () => {
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, state)

    const bigEvents: SessionEventLike[] = []
    for (let i = 0; i < 40; i++) {
      bigEvents.push(userEvent(i * 2, `第${i}轮作者消息：` + '甲'.repeat(600)))
      bigEvents.push(assistantEvent(i * 2 + 1, `第${i}轮搭档回复：` + '乙'.repeat(600)))
    }
    let s2HasTurns = false
    const deps: BotRpcDeps = {
      readEvents: async (id) => (id === 's1' ? bigEvents : []),
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: (id) => (id === 's2' ? s2HasTurns : true),
      usableWindowForModel: async (_provider, model) => (model === 'big-model' ? 100_000 : 4_000),
    }
    const handlers = botHandlers({} as Context, deps)

    // Initial attach with large-window model
    const first = await handlers['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'model-switch', targetModel: { provider: 'p', model: 'big-model' } },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(first).toEqual({ handoffMode: 'tail' })
    const afterFirst = await loadBotState(root)
    const bigTokens = estimateTokens(afterFirst.segments.find((s) => s.sessionId === 's2')!.handoffText!)
    expect(bigTokens).toBeGreaterThan(5000)

    // Simulate a frozen prompt captured before retry
    freezePrompt('s2', { system: [], messages: [] } as never, 'fp')

    // Retry attach with a smaller-window targetModel while s2 is still blank -> recalculates handoff
    const retried = await handlers['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'model-switch', targetModel: { provider: 'p', model: 'small-model' } },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(retried).toEqual({ handoffMode: 'tail' })
    expect(frozenPromptFor('s2')).toBeUndefined()
    const afterRetry = await loadBotState(root)
    expect(afterRetry.segments.map((s) => s.sessionId)).toEqual(['s1', 's2'])
    const smallText = afterRetry.segments.find((s) => s.sessionId === 's2')!.handoffText!
    expect(estimateTokens(smallText)).toBeLessThan(1500)

    // Once s2 has user turns, retrying must NOT overwrite its handoff
    s2HasTurns = true
    const afterTurns = await handlers['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'model-switch', targetModel: { provider: 'p', model: 'big-model' } },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(afterTurns).toEqual({ handoffMode: 'tail' })
    expect((await loadBotState(root)).segments.find((s) => s.sessionId === 's2')!.handoffText).toBe(smallText)
    discardFrozenPrompt('s2')
  })

  it('bot.attach re-checks running/new events after shared handoff skips, blocks concurrent rollovers, and reuses just-finished handoffs (#15 & #41)', async () => {
    const bigEvents: SessionEventLike[] = []
    for (let i = 0; i < 40; i++) {
      bigEvents.push(userEvent(i * 2 + 1, `第${i}轮：` + '甲'.repeat(600)))
      bigEvents.push(assistantEvent(i * 2 + 2, `回复${i}：` + '乙'.repeat(600)))
    }

    // 1. Shared handoff returns skipped:busy because source resumed running -> abort rollover without calling summarizeSession
    const s1Init = emptyBotState()
    s1Init.current = 's1'
    s1Init.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, s1Init)

    const coord1 = new HandoffCoordinator()
    let releaseSummary1!: (value: undefined) => void
    let markSummary1!: () => void
    const summary1Started = new Promise<void>((resolve) => { markSummary1 = resolve })
    let running1 = false
    const stream1 = vi.fn()
    const live1 = liveSessionStub('s1')

    const inflight1 = coord1.prepare({
      sessionId: 's1',
      root,
      acquireSession: async () => ({ session: live1, release: () => undefined }),
      sessionRunning: () => running1,
      readEvents: async () => bigEvents,
      summarize: async () => {
        markSummary1()
        return await new Promise<undefined>((resolve) => { releaseSummary1 = resolve })
      },
    })
    await summary1Started

    const handlers1 = botHandlers({ llm: { stream: stream1 } } as unknown as Context, {
      readEvents: async () => bigEvents,
      liveSession: async () => ({ session: live1, release: () => undefined }),
      sessionRunning: () => running1,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      handoffCoordinator: coord1,
    })

    const attachBusy = handlers1['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'context-full' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    // Source resumes running while attach is waiting on the shared handoff
    running1 = true
    releaseSummary1(undefined)
    await inflight1

    await expect(attachBusy).rejects.toThrow(/busy/)
    expect(stream1).not.toHaveBeenCalled()
    expect((await loadBotState(root)).current).toBe('s1')

    // 2. Shared handoff is cancelled after source gained new messages -> re-reads fresh events & rebuilds handoff
    await saveBotState(root, s1Init)
    const coord2 = new HandoffCoordinator()
    let currentEvents = [...bigEvents]
    let markSummary2!: () => void
    const summary2Started = new Promise<void>((resolve) => { markSummary2 = resolve })
    let releaseSummary2!: (value: undefined) => void

    const inflight2 = coord2.prepare({
      sessionId: 's1',
      root,
      acquireSession: async () => ({ session: live1, release: () => undefined }),
      sessionRunning: () => false,
      readEvents: async () => currentEvents,
      summarize: async () => {
        markSummary2()
        return await new Promise<undefined>((resolve) => { releaseSummary2 = resolve })
      },
    })
    await summary2Started

    const handlers2 = botHandlers({} as Context, {
      readEvents: async () => currentEvents,
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      handoffCoordinator: coord2,
    })

    const attachFresh = handlers2['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'context-full' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    await Promise.resolve()
    await Promise.resolve()

    // New exchange arrives on s1 and cancels the stale shared handoff
    currentEvents = [
      ...bigEvents,
      userEvent(201, '最新新增的关键设定：主角改名林知秋'),
      assistantEvent(202, '好的，已记住主角改名林知秋。'),
    ]
    coord2.cancel('s1')
    releaseSummary2(undefined)
    await inflight2

    const freshResult = await attachFresh
    expect(freshResult).toEqual({ handoffMode: 'tail' })
    const savedFresh = await loadBotState(root)
    expect(savedFresh.segments.find((s) => s.sessionId === 's2')?.handoffText).toContain('林知秋')

    // 3. Concurrent rollover moves state.current from s1 to s3 while s1 -> s2 is preparing -> commit lock rejects s2!
    await saveBotState(root, s1Init)
    let markRead3!: () => void
    const read3Started = new Promise<void>((resolve) => { markRead3 = resolve })
    let releaseRead3!: () => void
    const handlers3 = botHandlers({} as Context, {
      readEvents: async () => {
        markRead3()
        await new Promise<void>((resolve) => { releaseRead3 = resolve })
        return [userEvent(1, 'hello'), assistantEvent(2, 'world')]
      },
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
    })

    const slowAttach = handlers3['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'context-full' },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    await read3Started

    // Concurrent rollover commits s1 -> s3 first
    const moved = emptyBotState()
    moved.current = 's3'
    moved.segments.push(
      { sessionId: 's1', startedAt: 1, reason: 'first' },
      { sessionId: 's3', startedAt: 2, reason: 'model-switch' },
    )
    await saveBotState(root, moved)
    releaseRead3()

    await expect(slowAttach).rejects.toThrow(/no longer current/)
    const afterConcurrent = await loadBotState(root)
    expect(afterConcurrent.current).toBe('s3')
    expect(afterConcurrent.segments.map((s) => s.sessionId)).toEqual(['s1', 's3'])

    // 4. Just-finished idle recap committed between initial loadBotState and summarize() -> reused without calling llm.stream (#41)
    await saveBotState(root, s1Init)
    const stream4 = vi.fn()
    const handlers4 = botHandlers({ llm: { stream: stream4 } } as unknown as Context, {
      readEvents: async () => bigEvents,
      liveSession: async () => ({ session: live1, release: () => undefined }),
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
      usableWindowForModel: async () => {
        // Simulate idle recap finishing and persisting handoff right after bot.attach's initial loadBotState
        const withHandoff = await loadBotState(root)
        withHandoff.handoff = {
          sessionId: 's1',
          coversThroughSeq: 80,
          summary: '刚刚完成的空闲回顾交接',
          createdAt: 999,
          provider: 'p',
          model: 'm',
        }
        await saveBotState(root, withHandoff)
        return 100_000
      },
    })

    const reusedResult = await handlers4['bot.attach']!.run({
      body: { sessionId: 's2', fromSessionId: 's1', reason: 'context-full', targetModel: { provider: 'p', model: 'm' } },
      access: { workspace: { path: root } },
      signal: new AbortController().signal,
    } as never)
    expect(reusedResult).toEqual({ handoffMode: 'summarized' })
    expect(stream4).not.toHaveBeenCalled()
    expect((await loadBotState(root)).segments.find((s) => s.sessionId === 's2')?.handoffText).toContain('刚刚完成的空闲回顾交接')
  })
})
