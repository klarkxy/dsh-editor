import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { createMemoryContext } from '../test-helpers.ts'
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

  it('bot.initialize does not poison initialized=true before confirm:true and is idempotent on retry or sentinel', async () => {
    const files = createMemoryContext({ '正文/001.md': '# 第一章\n开篇内容' })
    let sessionEvents: SessionEventLike[] = []
    const deps: BotRpcDeps = {
      readEvents: async () => sessionEvents,
      liveSession: async () => undefined,
      sessionRunning: () => false,
      promptFingerprint: () => ({ current: 'x' }),
      hasTurns: () => false,
    }
    const handlers = botHandlers({} as Context, deps)

    // First call returns prompt but keeps initialized=false
    const first = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: boolean; prompt?: string }
    expect(first.empty).toBe(false)
    expect(first.prompt).toContain(BOT_INIT_SENTINEL)
    expect((await loadBotState(root)).initialized).toBe(false)

    // Transient client failure -> second call still returns prompt (not poisoned!)
    const retry = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1' },
      access: { workspace: { path: root } },
      files,
    } as never) as { empty: boolean; prompt?: string }
    expect(retry.empty).toBe(false)
    expect(retry.prompt).toContain(BOT_INIT_SENTINEL)

    // Confirm after prompt admission -> sets initialized=true
    const confirmed = await handlers['bot.initialize']!.run({
      body: { sessionId: 's1', confirm: true },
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
})
