import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotHistoryRow, BotStateView } from 'dsh-editor-workbench/contracts'
import type { ModelCatalog, SessionFace, SessionId } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'
import { mergeRecap, useBotConversation, type BotConversationState } from './bot-conversation.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useRef: vi.fn(),
  useCallback: vi.fn(),
  useEffect: vi.fn(),
  useSyncExternalStore: vi.fn(),
}))

let slots: unknown[] = []
let cursor = 0
let pendingEffects: Array<{ fn: () => void | (() => void); deps: unknown[] | undefined }> = []
const mountedEffects: Array<{ deps: unknown[] | undefined; cleanup?: () => void } | undefined> = []

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

function wireHooks(): void {
  vi.mocked(useState).mockImplementation(((initial: unknown) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[index], (next: SetStateAction<unknown>) => {
      slots[index] = typeof next === 'function' ? (next as (previous: unknown) => unknown)(slots[index]) : next
    }]
  }) as typeof useState)

  vi.mocked(useRef).mockImplementation(((initial: unknown) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = { current: initial }
    return slots[index]
  }) as typeof useRef)

  vi.mocked(useCallback).mockImplementation(((fn: unknown, deps: unknown[] | undefined) => {
    const index = cursor++
    const slot = slots[index] as { deps: unknown[] | undefined; value: unknown } | undefined
    if (!slot || !depsEqual(slot.deps, deps)) slots[index] = { deps, value: fn }
    return (slots[index] as { value: unknown }).value
  }) as typeof useCallback)

  vi.mocked(useEffect).mockImplementation(((fn: () => void | (() => void), deps?: unknown[]) => {
    pendingEffects.push({ fn, deps })
  }) as typeof useEffect)

  vi.mocked(useSyncExternalStore).mockImplementation(((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as unknown as typeof useSyncExternalStore)
}

function runHook<T>(fn: () => T): T {
  cursor = 0
  pendingEffects = []
  const result = fn()
  const batch = pendingEffects
  for (const [index, eff] of batch.entries()) {
    const previous = mountedEffects[index]
    if (previous !== undefined && depsEqual(previous.deps, eff.deps)) continue
    previous?.cleanup?.()
    const cleanup = eff.fn()
    mountedEffects[index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  }
  mountedEffects.length = batch.length
  return result
}

function unmount(): void {
  for (const entry of mountedEffects.splice(0)) entry?.cleanup?.()
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function makeSession(sessionId: string, modelSelection?: { provider: string; model: string; reasoningEffort?: string }): SessionFace {
  return {
    sessionId,
    projections: {
      faceOf: vi.fn((key: string) => ({
        getSnapshot: () => (key === 'modelSelection' && modelSelection ? { next: modelSelection } : undefined),
        subscribe: () => () => {},
      })),
    },
    getSnapshot: () => ({ sessionId, pendingSubmissions: [], running: false, openState: 'open' as const, promptError: null }),
    subscribe: () => () => {},
    prompt: vi.fn(),
    cancel: vi.fn(),
    loadOlder: vi.fn(),
    rename: vi.fn(),
    command: vi.fn(),
  } as unknown as SessionFace
}

const sampleCatalog: ModelCatalog = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }],
    },
  ],
}

function baseState(over: Partial<BotStateView> = {}): BotStateView {
  return {
    schema: 1,
    initialized: true,
    current: 's-1',
    segments: [{ sessionId: 's-1', startedAt: 1000, reason: 'first' }],
    recaps: [],
    projectEmpty: false,
    ...over,
  }
}

beforeEach(() => {
  slots = []
  cursor = 0
  pendingEffects = []
  mountedEffects.length = 0
  wireHooks()
})

afterEach(() => {
  unmount()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useBotConversation', () => {
  it('preserves live session model on rollover, passes targetModel to bot.attach, and refreshes newId', async () => {
    const rpcCall = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.state') {
        const id = String(body.sessionId)
        return {
          ok: true,
          value: baseState({
            current: id,
            segments: id === 's-2'
              ? [{ sessionId: 's-1', startedAt: 1000, reason: 'first' }, { sessionId: 's-2', startedAt: 2000, reason: 'idle-expired' }]
              : [{ sessionId: 's-1', startedAt: 1000, reason: 'first' }],
          }),
        }
      }
      if (endpoint === 'bot.attach') return { ok: true, value: { handoffMode: 'verbatim' } }
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      return { ok: true, value: {} }
    })
    const catalog = vi.fn(async () => ({ ok: true as const, value: sampleCatalog }))
    const selectModel = vi.fn(async (req: { provider: string; model: string; reasoningEffort?: string }) => ({
      ok: true as const,
      value: { selected: { provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort } },
    }))
    const createSession = vi.fn(async () => 's-2' as SessionId)
    const openSession = vi.fn(async () => {})
    const archiveSession = vi.fn(async () => {})

    const liveSession = makeSession('s-1', { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog }, session: { selectModel } },
      sessions: { binding: vi.fn(() => ({ session: liveSession })) },
      uiWorkspace: { createSession, openSession },
      workspaces: { archiveSession },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session: liveSession,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    let bot = renderState()
    await flush()
    bot = renderState()

    const rolling = bot.rollover('idle-expired')
    const during = bot.onSubmit()
    expect(await rolling).toBe(true)
    expect(await during).toEqual({ rolled: true, sessionId: 's-2' })
    expect(await bot.onSubmit()).toEqual({ rolled: true, sessionId: 's-2' })
    expect(archiveSession).not.toHaveBeenCalled()
    expect(catalog).toHaveBeenCalledTimes(1)
    expect(liveSession.projections.faceOf).toHaveBeenCalledWith('modelSelection')
    expect(selectModel).toHaveBeenCalledWith({
      sessionId: 's-2',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })
    expect(rpcCall).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.attach', {
      sessionId: 's-2',
      fromSessionId: 's-1',
      reason: 'idle-expired',
      targetModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
    })
    expect(openSession).toHaveBeenCalledWith('s-2')
    /* Post-rollover refresh must target newId ('s-2'), not the stale closure 's-1'. */
    const stateCalls = rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.state')
    expect(stateCalls.at(-1)?.[2]).toEqual({ sessionId: 's-2' })

    bot = renderState()
    expect(bot.state?.current).toBe('s-2')
    expect(bot.rollingFailed).toBe(false)
  })

  it('syncs persisted latestRecap on focus, visibilitychange, and post-turn without 60s polling or prepareHandoff', async () => {
    const windowListeners = new Map<string, Set<() => void>>()
    const documentListeners = new Map<string, Set<() => void>>()
    let visibilityState: 'visible' | 'hidden' = 'hidden'
    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set())
        windowListeners.get(event)!.add(fn)
      },
      removeEventListener: (event: string, fn: () => void) => {
        windowListeners.get(event)?.delete(fn)
      },
    })
    vi.stubGlobal('document', {
      get visibilityState() { return visibilityState },
      addEventListener: (event: string, fn: () => void) => {
        if (!documentListeners.has(event)) documentListeners.set(event, new Set())
        documentListeners.get(event)!.add(fn)
      },
      removeEventListener: (event: string, fn: () => void) => {
        documentListeners.get(event)?.delete(fn)
      },
    })
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')

    let recapVersion = 0
    const rpcCall = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.state') {
        const recap = recapVersion > 0
          ? { sessionId: 's-1', afterSeq: 10, text: `回顾 v${recapVersion}`, createdAt: 5000 + recapVersion }
          : undefined
        return {
          ok: true,
          value: baseState({
            recaps: recap ? [recap] : [],
            ...(recap ? { latestRecap: recap } : {}),
          }),
        }
      }
      if (endpoint === 'bot.check') {
        return { ok: true, value: { hasMessages: true, promptChanged: false, wrapUpRequested: false, ratio: 0.2 } }
      }
      return { ok: true, value: {} }
    })

    const session = makeSession('s-1')
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog: vi.fn() }, session: { selectModel: vi.fn() } },
      sessions: { binding: vi.fn(() => ({ session })) },
      uiWorkspace: { createSession: vi.fn(), openSession: vi.fn() },
      workspaces: { archiveSession: vi.fn() },
    } as unknown as ShellContext

    const renderWith = (running: boolean) => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session,
      workspaceIdFor: () => 'ws-1',
      running,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    renderWith(false)
    await flush()
    expect(intervalSpy).not.toHaveBeenCalled()

    /* Focus refresh picks up host-persisted latestRecap at 0ms. */
    recapVersion = 1
    for (const listener of windowListeners.get('focus') ?? []) listener()
    await flush()
    let bot = renderWith(false)
    expect(bot.state?.latestRecap?.text).toBe('回顾 v1')

    /* Hidden visibilitychange does NOT refresh; visible visibilitychange DOES. */
    recapVersion = 2
    visibilityState = 'hidden'
    for (const listener of documentListeners.get('visibilitychange') ?? []) listener()
    await flush()
    bot = renderWith(false)
    expect(bot.state?.latestRecap?.text).toBe('回顾 v1')

    visibilityState = 'visible'
    for (const listener of documentListeners.get('visibilitychange') ?? []) listener()
    await flush()
    bot = renderWith(false)
    expect(bot.state?.latestRecap?.text).toBe('回顾 v2')

    /* Post-turn (running: true -> false) refreshes bot.state even without rollover. */
    recapVersion = 3
    renderWith(true)
    renderWith(false)
    await flush()
    bot = renderWith(false)
    expect(bot.state?.latestRecap?.text).toBe('回顾 v3')

    /* Never invokes client-side bot.prepareHandoff polling. */
    expect(rpcCall.mock.calls.some(([, endpoint]) => endpoint === 'bot.prepareHandoff')).toBe(false)
  })

  it('hands off the live window, viewport and draft, then fills gaps without duplicating the tail', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e']
    const reads: string[] = []
    const call = vi.fn(async (_channel: string, endpoint: string, body: Record<string, string>) => {
      if (endpoint === 'bot.state') return { ok: true, value: baseState({
        current: body.sessionId,
        segments: ids.map((sessionId, startedAt) => ({ sessionId, startedAt, reason: 'context-full' as const })),
      }) }
      if (endpoint === 'bot.history') {
        const id = body.segmentSessionId!
        reads.push(id)
        if (id === 'c') return { ok: true, value: { missing: true, rows: [] } }
        if (id === 'b' && reads.length === 3) throw new Error('read failed')
        const rows = [1, 2].map((seq) => ({ seq, role: 'user', text: id + seq }))
        return { ok: true, value: { rows } }
      }
      return { ok: true, value: {} }
    })
    const ctx = {
      connection: { rpc: { call } },
      remote: {
        models: { catalog: async () => ({ ok: true, value: sampleCatalog }) },
        session: { selectModel: async () => ({ ok: true, value: { selected: sampleCatalog.default } }) },
      },
      uiWorkspace: { createSession: async () => 'e', openSession: vi.fn() },
    } as unknown as ShellContext
    const viewport = { scrollTop: 93, pinned: false, composer: { draft: '还没写完' } }
    const render = (id: string) => runHook(() => useBotConversation({
      ctx, workspaceId: 'work', session: makeSession(id), workspaceIdFor: () => 'work', running: false, pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
      captureView: () => ({ viewport, partial: true, rows: [{ id: 'user:2', role: 'user', text: 'd2', seq: 2 }] }),
    }))
    const original = render('d')
    const checking = original.onSubmit()
    expect(await original.rollover('context-full')).toBe(true)
    expect(await checking).toEqual({ rolled: true, sessionId: 'e' })
    unmount()
    slots = []
    const next = render('e')
    expect(next.initialViewport).toEqual(viewport)
    expect(next.history[0]?.rows[0]?.text).toBe('d2')
    await flush()
    for (let i = 0; i < 3; i++) await render('e').loadEarlier()
    expect(render('e').historyFailed).toBe(true)
    await render('e').loadEarlier()
    await render('e').loadEarlier()
    const result = render('e')
    expect(result.historyFailed).toBe(false)
    expect(result.hasEarlier).toBe(false)
    expect(reads).toEqual(['d', 'c', 'b', 'b', 'a'])
    expect(result.history.flatMap((segment) => segment.rows.map((row) => row.text))).toEqual(['a1', 'a2', 'b1', 'b2', 'd1', 'd2'])
  })

  it('stitches history segments once without re-triggering on history state updates', async () => {
    const historyRows: BotHistoryRow[] = [{ seq: 1, role: 'user', text: '旧段问题', time: 1100 }]
    const rpcCall = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.state') {
        return {
          ok: true,
          value: baseState({
            current: 's-2',
            segments: [
              { sessionId: 's-1', startedAt: 1000, reason: 'first' },
              { sessionId: 's-2', startedAt: 2000, reason: 'context-full' },
            ],
            recaps: [{ sessionId: 's-1', afterSeq: 1, text: '上段回顾', createdAt: 1500 }],
          }),
        }
      }
      if (endpoint === 'bot.history') {
        return { ok: true, value: { rows: historyRows } }
      }
      return { ok: true, value: {} }
    })

    const session = makeSession('s-2')
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog: vi.fn() }, session: { selectModel: vi.fn() } },
      sessions: { binding: vi.fn(() => ({ session })) },
      uiWorkspace: { createSession: vi.fn(), openSession: vi.fn() },
      workspaces: { archiveSession: vi.fn() },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    renderState()
    await flush()
    const before = renderState()
    expect(before.hasEarlier).toBe(true)
    expect(before.history).toEqual([])
    await Promise.all([before.loadEarlier(), before.loadEarlier()])
    const bot = renderState()
    expect(bot.hasEarlier).toBe(false)
    await bot.loadEarlier()
    const historyCalls = rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.history')
    expect(historyCalls).toHaveLength(1)
    expect(bot.history).toHaveLength(1)
    expect(bot.history[0]?.sessionId).toBe('s-1')
    expect(bot.history[0]?.rows).toMatchObject([{ seq: 1, role: 'user', text: '旧段问题' }])
    expect(bot.history[0]).not.toHaveProperty('recapText')
  })

  it('syncs latestRecap from bot.check in onSubmit, refreshes on foreground return after idle gap, and on panel visibility (#2)', async () => {
    const windowListeners = new Map<string, Set<() => void>>()
    const addSpy = vi.fn((event: string, fn: () => void, _opts?: unknown) => {
      if (!windowListeners.has(event)) windowListeners.set(event, new Set())
      windowListeners.get(event)!.add(fn)
    })
    vi.stubGlobal('window', {
      addEventListener: addSpy,
      removeEventListener: (event: string, fn: () => void) => {
        windowListeners.get(event)?.delete(fn)
      },
    })
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    })
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    let stateVersion = 0
    const rpcCall = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.state') {
        stateVersion += 1
        const recap = stateVersion > 1
          ? { sessionId: 's-1', afterSeq: 10 + stateVersion, text: `状态回顾 v${stateVersion}`, createdAt: now }
          : undefined
        return {
          ok: true,
          value: baseState({
            recaps: recap ? [recap] : [],
            ...(recap ? { latestRecap: recap } : {}),
          }),
        }
      }
      if (endpoint === 'bot.check') {
        return {
          ok: true,
          value: {
            hasMessages: true,
            promptChanged: false,
            wrapUpRequested: false,
            ratio: 0.2,
            latestRecap: { sessionId: 's-1', afterSeq: 5, text: '提交检查带回的回顾', createdAt: now },
          },
        }
      }
      return { ok: true, value: {} }
    })

    const session = makeSession('s-1')
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog: vi.fn() }, session: { selectModel: vi.fn() } },
      sessions: { binding: vi.fn(() => ({ session })) },
      uiWorkspace: { createSession: vi.fn(), openSession: vi.fn() },
      workspaces: { archiveSession: vi.fn() },
    } as unknown as ShellContext

    const renderWith = (hidden = false) => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
      hidden,
    }))

    let bot = renderWith(false)
    await flush()
    bot = renderWith(false)
    expect(intervalSpy).not.toHaveBeenCalled()
    expect(addSpy).toHaveBeenCalledWith('pointerdown', expect.any(Function), { passive: true })
    expect(addSpy).toHaveBeenCalledWith('keydown', expect.any(Function), { passive: true })

    /* 1. onSubmit syncs latestRecap from bot.check even when no rollover occurs. */
    const submitOutcome = await bot.onSubmit()
    expect(submitOutcome).toEqual({ rolled: false })
    bot = renderWith(false)
    expect(bot.state?.latestRecap?.text).toBe('提交检查带回的回顾')

    /* 2. Activity before idleRecapMinutes does NOT trigger refresh. */
    const stateCallsBefore = rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.state').length
    now += 10 * 60_000
    for (const listener of windowListeners.get('pointerdown') ?? []) listener()
    await flush()
    expect(rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.state').length).toBe(stateCallsBefore)

    /* 3. Activity after >= idleRecapMinutes triggers ONE refresh (not repeated on immediate next keydown). */
    now += 15 * 60_000
    for (const listener of windowListeners.get('keydown') ?? []) listener()
    now += 200
    for (const listener of windowListeners.get('pointerdown') ?? []) listener()
    await flush()
    expect(rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.state').length).toBe(stateCallsBefore + 1)
    bot = renderWith(false)
    expect(bot.state?.latestRecap?.text).toBe('状态回顾 v2')

    /* 4. Partner panel visibility hidden: true -> false triggers refresh. */
    renderWith(true)
    await flush()
    const callsWhileHidden = rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.state').length
    renderWith(false)
    await flush()
    expect(rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.state').length).toBe(callsWhileHidden + 1)
  })

  it('aborts rollover and archives newId when auto-rollover selectModel fails (#3)', async () => {
    const rpcCall = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.state') return { ok: true, value: baseState() }
      if (endpoint === 'bot.attach') return { ok: true, value: { handoffMode: 'verbatim' } }
      return { ok: true, value: {} }
    })
    const catalog = vi.fn(async () => ({ ok: true as const, value: sampleCatalog }))
    const selectModel = vi.fn(async () => ({ ok: false as const, error: { code: 'unavailable', message: 'model rejected' } }))
    const createSession = vi.fn(async () => 's-2' as SessionId)
    const openSession = vi.fn(async () => {})
    const archiveSession = vi.fn(async () => {})

    const liveSession = makeSession('s-1', { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog }, session: { selectModel } },
      sessions: { binding: vi.fn(() => ({ session: liveSession })) },
      uiWorkspace: { createSession, openSession },
      workspaces: { archiveSession },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session: liveSession,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    let bot = renderState()
    await flush()
    bot = renderState()

    const rolled = await bot.rollover('idle-expired')
    expect(rolled).toBe(false)
    expect(selectModel).toHaveBeenCalledTimes(1)
    expect(rpcCall.mock.calls.some(([, endpoint]) => endpoint === 'bot.attach')).toBe(false)
    expect(openSession).not.toHaveBeenCalled()
    expect(archiveSession).toHaveBeenCalledWith('s-2')

    bot = renderState()
    expect(bot.rollingFailed).toBe(true)
  })

  it('keeps newId unarchived when openSession fails after bot.attach, retries safely, and never stitches current sessionId (#4)', async () => {
    let openShouldFail = true
    const rpcCall = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.state') {
        return {
          ok: true,
          value: baseState({
            current: 's-2',
            segments: [
              { sessionId: 's-0', startedAt: 500, reason: 'first' },
              { sessionId: 's-1', startedAt: 1000, reason: 'idle-expired' },
              { sessionId: 's-2', startedAt: 2000, reason: 'context-full' },
            ],
          }),
        }
      }
      if (endpoint === 'bot.attach') return { ok: true, value: { handoffMode: 'verbatim' } }
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [{ seq: 1, role: 'user', text: '更早消息', time: 600 }] } }
      return { ok: true, value: {} }
    })
    const catalog = vi.fn(async () => ({ ok: true as const, value: sampleCatalog }))
    const selectModel = vi.fn(async (req: { provider: string; model: string; reasoningEffort?: string }) => ({
      ok: true as const,
      value: { selected: { provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort } },
    }))
    const createSession = vi.fn(async () => 's-2' as SessionId)
    const openSession = vi.fn(async () => {
      if (openShouldFail) throw new Error('open failed')
    })
    const archiveSession = vi.fn(async () => {})

    const liveSession = makeSession('s-1')
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog }, session: { selectModel } },
      sessions: { binding: vi.fn(() => ({ session: liveSession })) },
      uiWorkspace: { createSession, openSession },
      workspaces: { archiveSession },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session: liveSession,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    let bot = renderState()
    await flush()
    bot = renderState()
    await flush()
    bot = renderState()

    // The host points at s-2, but s-1 is still displayed. Only s-0 may be prepended.
    await bot.loadEarlier()
    bot = renderState()
    expect(bot.history.map((segment) => segment.sessionId)).toEqual(['s-0'])
    expect(bot.hasEarlier).toBe(false)

    /* Rollover fails at openSession AFTER bot.attach succeeded: must NOT archive 's-2'. */
    const firstAttempt = bot.rollover('context-full')
    const duringFailure = bot.onSubmit()
    expect(await firstAttempt).toBe(false)
    expect(await duringFailure).toEqual({ rolled: false, blocked: true })
    expect(archiveSession).not.toHaveBeenCalled()
    bot = renderState()
    expect(bot.rollingFailed).toBe(true)

    /* Retry reuses the already-attached 's-2' without creating or attaching another segment. */
    openShouldFail = false
    const retryAttempt = await bot.rollover('context-full')
    expect(retryAttempt).toBe(true)
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.attach')).toHaveLength(1)
    expect(openSession).toHaveBeenCalledTimes(2)
    expect(openSession).toHaveBeenLastCalledWith('s-2')
  })

  it('merges recaps monotonically so out-of-order bot.state and bot.check never regress latestRecap (#3)', async () => {
    const r1 = { sessionId: 's-1', afterSeq: 5, text: '回顾 v1', createdAt: 1000 }
    const r2 = { sessionId: 's-1', afterSeq: 10, text: '回顾 v2', createdAt: 2000 }
    const r2Later = { sessionId: 's-1', afterSeq: 10, text: '回顾 v2b', createdAt: 2500 }
    const seg2Recap = { sessionId: 's-2', afterSeq: 1, text: '新段回顾', createdAt: 3000 }

    expect(mergeRecap(undefined, r1)).toBe(r1)
    expect(mergeRecap(r1, undefined)).toBe(r1)
    expect(mergeRecap(r2, r1)).toBe(r2)
    expect(mergeRecap(r1, r2)).toBe(r2)
    expect(mergeRecap(r2, r2Later)).toBe(r2Later)
    expect(mergeRecap(r2Later, r2)).toBe(r2Later)
    expect(mergeRecap(r2, seg2Recap)).toBe(seg2Recap)
    expect(mergeRecap(seg2Recap, r2)).toBe(seg2Recap)

    /* Out-of-order integration: bot.state starts first (with undefined latestRecap),
       bot.check resolves mid-flight with r2, then stale bot.state resolves afterwards —
       latestRecap must NOT regress back to undefined or older r1. */
    let resolveStaleState!: (value: { ok: true; value: BotStateView }) => void
    let stateCallCount = 0
    let checkRecap = r2
    const rpcCall = vi.fn((_channel: string, endpoint: string) => {
      if (endpoint === 'bot.state') {
        stateCallCount += 1
        if (stateCallCount === 1) {
          return Promise.resolve({ ok: true, value: baseState() })
        }
        return new Promise<{ ok: true; value: BotStateView }>((resolve) => {
          resolveStaleState = resolve
        })
      }
      if (endpoint === 'bot.check') {
        return Promise.resolve({
          ok: true,
          value: { hasMessages: true, promptChanged: false, wrapUpRequested: false, latestRecap: checkRecap },
        })
      }
      return Promise.resolve({ ok: true, value: {} })
    })

    const session = makeSession('s-1')
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog: vi.fn() }, session: { selectModel: vi.fn() } },
      sessions: { binding: vi.fn(() => ({ session })) },
      uiWorkspace: { createSession: vi.fn(), openSession: vi.fn() },
      workspaces: { archiveSession: vi.fn() },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    let bot = renderState()
    await flush()
    bot = renderState()

    /* Start a refresh that will resolve late with undefined latestRecap. */
    const staleRefresh = bot.refresh()
    /* Meanwhile onSubmit runs bot.check and populates r2. */
    await bot.onSubmit()
    bot = renderState()
    expect(bot.state?.latestRecap).toEqual(r2)

    /* Stale bot.state resolves with no latestRecap: r2 must be preserved! */
    resolveStaleState({ ok: true, value: baseState() })
    await staleRefresh
    bot = renderState()
    expect(bot.state?.latestRecap).toEqual(r2)
    expect(bot.state?.recaps).toContainEqual(r2)

    /* A subsequent stale bot.check carrying older r1 must NOT regress r2 either. */
    checkRecap = r1
    await bot.onSubmit()
    bot = renderState()
    expect(bot.state?.latestRecap).toEqual(r2)
  })

  it('re-attaches pendingOpenRef segment when retrying rollover with a different targetModel (#5)', async () => {
    let openShouldFail = true
    let attachShouldFail = false
    const rpcCall = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.state') return { ok: true, value: baseState({ current: String(body.sessionId) }) }
      if (endpoint === 'bot.attach') {
        if (attachShouldFail) return { ok: false, error: { code: 'internal', message: 'attach busy' } }
        return { ok: true, value: { handoffMode: 'summarized' } }
      }
      return { ok: true, value: {} }
    })
    const selectModel = vi.fn(async (req: { provider: string; model: string; reasoningEffort?: string }) => ({
      ok: true as const,
      value: { selected: { provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort } },
    }))
    const createSession = vi.fn(async () => 's-2' as SessionId)
    const openSession = vi.fn(async () => {
      if (openShouldFail) throw new Error('open failed')
    })
    const archiveSession = vi.fn(async () => {})

    const liveSession = makeSession('s-1', { provider: 'deepseek', model: 'deepseek-chat' })
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog: vi.fn(async () => ({ ok: true as const, value: sampleCatalog })) }, session: { selectModel } },
      sessions: { binding: vi.fn(() => ({ session: liveSession })) },
      uiWorkspace: { createSession, openSession },
      workspaces: { archiveSession },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session: liveSession,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    let bot = renderState()
    await flush()
    bot = renderState()

    /* First rollover attaches model A, then openSession fails -> pendingOpenRef keeps s-2 + model A. */
    expect(await bot.rollover('model-switch', { provider: 'deepseek', model: 'deepseek-chat' })).toBe(false)
    expect(archiveSession).not.toHaveBeenCalled()

    /* Retry with DIFFERENT model B while bot.attach temporarily fails: must attempt attach and NOT record model B as attached yet. */
    attachShouldFail = true
    openShouldFail = false
    expect(await bot.rollover('model-switch', { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })).toBe(false)
    expect(createSession).toHaveBeenCalledTimes(1)

    /* Retry again with model B once bot.attach succeeds: must re-run selectModel AND bot.attach for model B before opening. */
    attachShouldFail = false
    expect(await bot.rollover('model-switch', { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })).toBe(true)
    expect(createSession).toHaveBeenCalledTimes(1)
    const attachCalls = rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.attach')
    expect(attachCalls).toHaveLength(3)
    expect(attachCalls.at(-1)?.[2]).toEqual({
      sessionId: 's-2',
      fromSessionId: 's-1',
      reason: 'model-switch',
      targetModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
    })
    expect(openSession).toHaveBeenLastCalledWith('s-2')
  })

  it('recovers or blocks onSubmit when pendingOpenRef is set so sends never leak into the old segment (#6)', async () => {
    let openShouldFail = true
    const rpcCall = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.state') return { ok: true, value: baseState({ current: String(body.sessionId) }) }
      if (endpoint === 'bot.attach') return { ok: true, value: { handoffMode: 'verbatim' } }
      if (endpoint === 'bot.check') {
        return {
          ok: true,
          value: { hasMessages: true, promptChanged: true, wrapUpRequested: false },
        }
      }
      return { ok: true, value: {} }
    })
    const selectModel = vi.fn(async (req: { provider: string; model: string }) => ({
      ok: true as const,
      value: { selected: { provider: req.provider, model: req.model } },
    }))
    const createSession = vi.fn(async () => 's-2' as SessionId)
    const openSession = vi.fn(async () => {
      if (openShouldFail) throw new Error('open failed')
    })

    const liveSession = makeSession('s-1', { provider: 'deepseek', model: 'deepseek-chat' })
    const ctx = {
      connection: { rpc: { call: rpcCall } },
      remote: { models: { catalog: vi.fn(async () => ({ ok: true as const, value: sampleCatalog })) }, session: { selectModel } },
      sessions: { binding: vi.fn(() => ({ session: liveSession })) },
      uiWorkspace: { createSession, openSession },
      workspaces: { archiveSession: vi.fn() },
    } as unknown as ShellContext

    const renderState = () => runHook<BotConversationState>(() => useBotConversation({
      ctx,
      workspaceId: 'ws-1',
      session: liveSession,
      workspaceIdFor: () => 'ws-1',
      running: false,
      pendingCount: 0,
      botSettings: { idleRecapMinutes: 15, cacheTtlMinutes: 60 },
    }))

    let bot = renderState()
    await flush()
    bot = renderState()

    /* Trigger rollover on submit: bot.attach commits s-2, openSession fails -> blocked immediately! */
    await expect(bot.onSubmit()).resolves.toEqual({ rolled: false, blocked: true })
    expect(createSession).toHaveBeenCalledTimes(1)

    /* Next submit while openSession still fails: tries pending open first (no extra bot.check or createSession), still blocked! */
    const checkCallsBefore = rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.check').length
    await expect(bot.onSubmit()).resolves.toEqual({ rolled: false, blocked: true })
    expect(rpcCall.mock.calls.filter(([, endpoint]) => endpoint === 'bot.check')).toHaveLength(checkCallsBefore)
    expect(createSession).toHaveBeenCalledTimes(1)

    /* Once openSession recovers, onSubmit opens s-2 and returns { rolled: true, sessionId: 's-2' } so the message targets the new segment! */
    openShouldFail = false
    await expect(bot.onSubmit()).resolves.toEqual({ rolled: true, sessionId: 's-2' })
    expect(openSession).toHaveBeenLastCalledWith('s-2')
  })
})
