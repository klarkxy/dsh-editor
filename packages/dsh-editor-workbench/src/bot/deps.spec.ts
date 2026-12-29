import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createBotRpcDeps, createBotToolDeps, usableWindow } from './deps.ts'
import { inject as workbenchInject } from '../index.ts'
import { inject as toolsInject } from '../tools/tools.ts'
import type { BotRpcDeps } from './rpc.ts'
import type { SessionEventLike } from './transcript.ts'

function user(seq: number, text: string): SessionEventLike {
  return { seq, type: 'user/message', time: seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

describe('bot runtime deps', () => {
  it('reads conversation services through the real Cordis workbench and tool scopes', async () => {
    const root = new Context()
    const implemented = new Set(['sessionQuery', 'agents', 'settings', 'editorWritingPreferences', 'llm'])
    for (const key of new Set([...workbenchInject, ...toolsInject])) {
      if (!implemented.has(key)) root.provide(key, {})
    }
    root.provide('sessionQuery', { readSession: async () => ({ events: [user(0, '原文')] }) })
    root.provide('agents', { get: () => ({ status: 'running' }) })
    root.provide('settings', { describe: () => [] })
    root.provide('editorWritingPreferences', { read: () => ({ authorPreferences: '保留人物动机' }) })
    root.provide('llm', { resolveModelInfo: async () => ({ context: { contextWindow: 1000 } }) })
    let deps!: BotRpcDeps
    const workbench = root.plugin({ inject: [...workbenchInject], apply(ctx) { deps = createBotRpcDeps(ctx) } })
    await workbench
    const tools = root.plugin({
      inject: [...toolsInject],
      apply(ctx) { ctx.provide('testConversationRead', createBotToolDeps(ctx).readEvents) },
    })
    await tools
    try {
      expect(await deps.readEvents('s1')).toEqual([user(0, '原文')])
      expect(await deps.hasTurns('s1')).toBe(true)
      expect(await deps.sessionRunning('s1')).toBe(true)
      expect(deps.promptFingerprint('s1').current).toBeTruthy()
      expect(await deps.usableWindow!({ requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 100 } }) } as never)).toBe(900)
      const recall = root.get('testConversationRead') as (id: string) => Promise<SessionEventLike[]>
      expect(await recall('s1')).toEqual([user(0, '原文')])
    } finally {
      await tools.dispose()
      await workbench.dispose()
    }
  })

  it('reads raw events from sessionQuery.readSession (SessionLogSnapshot.events)', async () => {
    const ctx = {
      sessionQuery: {
        readSession: async (id: string) => ({ session: { id }, inheritedEventCount: 0, events: [user(0, '原文'), { seq: 1, type: 'turn/end', time: 1, data: {} }] }),
      },
    } as unknown as Context
    const deps = createBotRpcDeps(ctx)
    const events = await deps.readEvents('s1')
    expect(events.map((event) => event.seq)).toEqual([0, 1])
  })

  it('fails loudly when sessionQuery is absent', async () => {
    const deps = createBotRpcDeps({} as Context)
    await expect(deps.readEvents('s1')).rejects.toThrow('sessionQuery')
  })

  it('detects running via ctx.agents.get(sessionId).status', async () => {
    const agents = { get: (id: string) => (id === 'busy' ? { status: 'running' as const } : { status: 'idle' as const }) }
    const deps = createBotRpcDeps({ agents } as unknown as Context)
    expect(await deps.sessionRunning('busy')).toBe(true)
    expect(await deps.sessionRunning('calm')).toBe(false)
    const none = createBotRpcDeps({} as Context)
    expect(await none.sessionRunning('busy')).toBe(false)
  })

  it('hasTurns means a turn/start or user/message event, not any event', async () => {
    const ctx = {
      sessionQuery: { readSession: async () => ({ events: [{ seq: 0, type: 'session/created', data: {} }] }) },
    } as unknown as Context
    const deps = createBotRpcDeps(ctx)
    expect(await deps.hasTurns('s1')).toBe(false)
    const withTurn = {
      sessionQuery: { readSession: async () => ({ events: [{ seq: 0, type: 'turn/start', data: {} }] }) },
    } as unknown as Context
    expect(await createBotRpcDeps(withTurn).hasTurns('s1')).toBe(true)
    const withMsg = {
      sessionQuery: { readSession: async () => ({ events: [user(0, 'hi')] }) },
    } as unknown as Context
    expect(await createBotRpcDeps(withMsg).hasTurns('s1')).toBe(true)
  })

  it('keeps the retained session held until release() after use', async () => {
    let released = false
    const fake = { id: 's1' }
    const ctx = {
      sessions: { retain: () => ({ ready: Promise.resolve({ session: fake }), release: () => { released = true } }) },
    } as unknown as Context
    const held = await createBotRpcDeps(ctx).liveSession('s1')
    expect(held?.session).toBe(fake)
    expect(released).toBe(false)
    held?.release()
    expect(released).toBe(true)
  })

  it('reads contextPressure, pending userQuestions, in-history support, and agent-selected usableWindow', async () => {
    const fakeSession = {
      id: 's-new',
      requestHeader: () => undefined,
      requestContext: () => undefined,
    } as never
    const ctx = {
      sessions: { get: (id: string) => (id === 's-new' ? fakeSession : undefined) },
      agents: { get: () => ({ status: 'idle', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }) },
      sessionProjections: {
        getProjections: (_session: unknown, keys?: readonly string[]) => ({
          values: keys?.includes('contextPressure')
            ? { contextPressure: { projectedTokens: 40_000, contextWindow: 128_000 } }
            : { userQuestions: { active: [{ callId: 'q1' }] } },
        }),
      },
      llm: {
        resolveModelInfo: async () => ({
          provider: 'deepseek',
          id: 'deepseek-chat',
          name: 'DeepSeek',
          context: { contextWindow: 64_000 },
          defaultMaxTokens: 8_000,
          systemPromptUpdate: 'in-history',
        }),
      },
    } as unknown as Context
    const deps = createBotRpcDeps(ctx)
    expect(deps.contextPressure!(fakeSession)).toEqual({ projectedTokens: 40_000, contextWindow: 128_000 })
    expect(deps.hasPendingInteractions!('s-new')).toBe(true)
    expect(await deps.supportsInHistoryPromptUpdate!(fakeSession)).toBe(true)
    expect(await deps.usableWindow!(fakeSession)).toBe(56_000)
    expect(await deps.usableWindowForModel!('deepseek', 'deepseek-chat')).toBe(56_000)
  })

  it('resolves model default output reserve even when requestContext already supplies contextWindow', async () => {
    const resolveModelInfo = vi.fn(async () => ({
      provider: 'anthropic',
      id: 'claude-test',
      name: 'Claude',
      context: { contextWindow: 64_000 },
      defaultMaxTokens: 8_192,
    }))
    const ctx = { llm: { resolveModelInfo } } as unknown as Context
    const session = {
      id: 's-ctx-only',
      requestHeader: () => ({ config: { provider: 'anthropic', model: 'claude-test' } }),
      requestContext: () => ({ contextWindow: 128_000 }),
    } as never

    // Keeps requestContext.contextWindow (128_000) while deducting resolved defaultMaxTokens (8_192).
    expect(await usableWindow(ctx, session)).toBe(119_808)
    expect(resolveModelInfo).toHaveBeenCalledTimes(1)

    // Deducts output reserve from an explicit knownContextWindow (e.g. contextPressure.contextWindow).
    expect(await usableWindow(ctx, session, 100_000)).toBe(91_808)
    expect(resolveModelInfo).toHaveBeenCalledTimes(2)

    // Skips resolveModelInfo when both contextWindow and explicit maxTokens are already known.
    const sessionWithCap = {
      id: 's-both',
      requestHeader: () => ({ config: { provider: 'anthropic', model: 'claude-test', maxTokens: 4_096 } }),
      requestContext: () => ({ contextWindow: 128_000 }),
    } as never
    expect(await usableWindow(ctx, sessionWithCap)).toBe(123_904)
    expect(resolveModelInfo).toHaveBeenCalledTimes(2)
  })
})
