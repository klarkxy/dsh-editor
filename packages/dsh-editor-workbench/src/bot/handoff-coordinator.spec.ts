import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { emptyBotState, loadBotState, saveBotState } from './state.ts'
import type { SessionEventLike } from './transcript.ts'

function userEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'user/message', time: seq * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

function assistantEvent(seq: number, text: string): SessionEventLike {
  return { seq, type: 'assistant/message', time: seq * 1000, data: { content: [{ type: 'text', text }] } }
}

function makeLiveSession(id: string): Session {
  return {
    id: id as SessionId,
    header: { agentPreset: 'dsh-editor-writing' },
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '写第一章' }] } as Message],
  } as unknown as Session
}

describe('HandoffCoordinator concurrency, cancellation, and disposal guards', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-handoff-coord-'))
    const state = emptyBotState()
    state.current = 's1'
    state.segments.push({ sessionId: 's1', startedAt: 1, reason: 'first' })
    await saveBotState(root, state)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('replaces prior recaps for the segment and rejects results overtaken by a completed turn', async () => {
    const coordinator = new HandoffCoordinator()
    const events = [userEvent(1, '第一轮')]
    const prepare = (text: string, resume = false) => coordinator.prepare({
      root, sessionId: 's1', sessionRunning: () => false,
      acquireSession: async () => ({ session: makeLiveSession('s1'), release() {} }),
      readEvents: async () => events,
      summarize: async () => {
        if (resume) events.push(userEvent(4, '新要求'), assistantEvent(5, '新回复'))
        return { recap: text, handoff: text, provider: 'p', model: 'm' }
      },
    })
    await prepare('第一轮')
    events.push(userEvent(2, '第二轮'))
    await prepare('第二轮')
    events.push(userEvent(3, '第三轮'))
    expect(await prepare('过时', true)).toEqual({ status: 'skipped', reason: 'busy' })
    const state = await loadBotState(root)
    expect(state.recaps).toEqual([expect.objectContaining({ afterSeq: 2, text: '第二轮' })])
    expect(state.handoff).toMatchObject({ coversThroughSeq: 2, summary: '第二轮' })
  })

  it('prevents pre-flight prepare() from starting a job or writing state after dispose() or cancel(sessionId) (#12)', async () => {
    const coordinator = new HandoffCoordinator()
    const events = [userEvent(1, '写一段'), assistantEvent(2, '写好了')]
    const live = makeLiveSession('s1')

    // 1. cancel(sessionId) while prepare() is suspended inside readEvents()
    let releaseRead1!: (value: SessionEventLike[]) => void
    let markRead1!: () => void
    const waitRead1 = new Promise<void>((resolve) => { markRead1 = resolve })
    const acquire1 = vi.fn(async () => ({ session: live, release: () => undefined }))
    const summarize1 = vi.fn(async () => ({ recap: 'r', handoff: 'h', provider: 'p', model: 'm' }))

    const pendingCancel = coordinator.prepare({
      sessionId: 's1',
      root,
      acquireSession: acquire1,
      sessionRunning: () => false,
      readEvents: async () => {
        markRead1()
        return await new Promise<SessionEventLike[]>((resolve) => { releaseRead1 = resolve })
      },
      summarize: summarize1,
    })

    await waitRead1
    coordinator.cancel('s1')
    releaseRead1(events)

    expect(await pendingCancel).toEqual({ status: 'skipped', reason: 'aborted' })
    expect(acquire1).not.toHaveBeenCalled()
    expect(summarize1).not.toHaveBeenCalled()
    expect(coordinator.isInflight('s1')).toBe(false)
    expect((await loadBotState(root)).handoff).toBeUndefined()

    // A new prepare() started AFTER cancel('s1') must still work on the new generation
    const afterCancel = await coordinator.prepare({
      sessionId: 's1',
      root,
      acquireSession: async () => ({ session: live, release: () => undefined }),
      sessionRunning: () => false,
      readEvents: async () => events,
      summarize: async () => ({ recap: '新回顾', handoff: '新交接', provider: 'p', model: 'm' }),
    })
    expect(afterCancel.status).toBe('committed')
    expect((await loadBotState(root)).handoff?.summary).toBe('新交接')

    // 2. dispose() while a pre-flight prepare() is suspended inside readEvents() is irreversible
    let releaseRead2!: (value: SessionEventLike[]) => void
    let markRead2!: () => void
    const waitRead2 = new Promise<void>((resolve) => { markRead2 = resolve })
    const acquire2 = vi.fn(async () => ({ session: live, release: () => undefined }))
    const summarize2 = vi.fn(async () => ({ recap: 'r2', handoff: 'h2', provider: 'p', model: 'm' }))

    const pendingDispose = coordinator.prepare({
      sessionId: 's1',
      root,
      acquireSession: acquire2,
      sessionRunning: () => false,
      readEvents: async () => {
        markRead2()
        return await new Promise<SessionEventLike[]>((resolve) => { releaseRead2 = resolve })
      },
      summarize: summarize2,
    })

    await waitRead2
    coordinator.dispose()
    releaseRead2([...events, userEvent(3, '第二段'), assistantEvent(4, '完成')])

    expect(await pendingDispose).toEqual({ status: 'skipped', reason: 'aborted' })
    expect(acquire2).not.toHaveBeenCalled()
    expect(summarize2).not.toHaveBeenCalled()
    expect(coordinator.isInflight('s1')).toBe(false)
    expect((await loadBotState(root)).handoff?.coversThroughSeq).toBe(2)

    // Future prepare() after dispose() immediately returns aborted without reading events
    const readAfterDispose = vi.fn(async () => events)
    const afterDispose = await coordinator.prepare({
      sessionId: 's1',
      root,
      acquireSession: acquire2,
      sessionRunning: () => false,
      readEvents: readAfterDispose,
      summarize: summarize2,
    })
    expect(afterDispose).toEqual({ status: 'skipped', reason: 'aborted' })
    expect(readAfterDispose).not.toHaveBeenCalled()
  })

  it('propagates shared job rejection to AbortSignal waiters and avoids unhandled rejections on early abort (#13)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    try {
      const coordinator = new HandoffCoordinator()
      const events = [userEvent(1, 'hi'), assistantEvent(2, 'ok')]

      // Case A: Waiter with AbortSignal does NOT hang when shared job rejects
      let rejectAcquireA!: (error: Error) => void
      let markAcquireA!: () => void
      const acquireAStarted = new Promise<void>((resolve) => { markAcquireA = resolve })
      const controllerA = new AbortController()
      const promiseA = coordinator.prepare({
        sessionId: 's1',
        root,
        signal: controllerA.signal,
        acquireSession: () => {
          markAcquireA()
          return new Promise((_, reject) => { rejectAcquireA = reject })
        },
        sessionRunning: () => false,
        readEvents: async () => events,
        summarize: async () => undefined,
      })

      await acquireAStarted
      rejectAcquireA(new Error('acquire exploded'))
      await expect(promiseA).rejects.toThrow('acquire exploded')

      // Case B: Waiter aborts early BEFORE the shared job rejects -> resolves aborted with zero unhandled rejections
      let rejectAcquireB!: (error: Error) => void
      let markAcquireB!: () => void
      const acquireBStarted = new Promise<void>((resolve) => { markAcquireB = resolve })
      const controllerB = new AbortController()
      const promiseB = coordinator.prepare({
        sessionId: 's1',
        root,
        signal: controllerB.signal,
        acquireSession: () => {
          markAcquireB()
          return new Promise((_, reject) => { rejectAcquireB = reject })
        },
        sessionRunning: () => false,
        readEvents: async () => events,
        summarize: async () => undefined,
      })

      await acquireBStarted
      controllerB.abort()
      expect(await promiseB).toEqual({ status: 'skipped', reason: 'aborted' })

      rejectAcquireB(new Error('late failure after early abort'))
      // Flush macrotask/microtask queues so Node would report any unhandled rejection
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('re-checks fresh bot.json via recentCommitted when caller B races past caller A completing (#41)', async () => {
    const coordinator = new HandoffCoordinator()
    const events = [userEvent(1, '写一段'), assistantEvent(2, '写好了')]
    const live = makeLiveSession('s1')
    const summarize = vi.fn(async () => ({ recap: '回顾', handoff: '交接', provider: 'p', model: 'm' }))

    // Caller B pauses on its final pre-job sessionRunning check AFTER reading stale bot.json (no handoff yet)
    let bRunningCalls = 0
    let releaseB!: () => void
    let markBPaused!: () => void
    const bPaused = new Promise<void>((resolve) => { markBPaused = resolve })

    const callerB = coordinator.prepare({
      sessionId: 's1',
      root,
      acquireSession: async () => ({ session: live, release: () => undefined }),
      sessionRunning: async () => {
        bRunningCalls++
        // 3rd call is the post-loadBotState running check right before registering a job
        if (bRunningCalls === 3) {
          markBPaused()
          await new Promise<void>((resolve) => { releaseB = resolve })
        }
        return false
      },
      readEvents: async () => events,
      summarize,
    })

    await bPaused

    // Caller A starts, summarizes, commits to bot.json, and removes itself from inflight
    const resA = await coordinator.prepare({
      sessionId: 's1',
      root,
      acquireSession: async () => ({ session: live, release: () => undefined }),
      sessionRunning: () => false,
      readEvents: async () => events,
      summarize,
    })
    expect(resA.status).toBe('committed')
    expect(coordinator.isInflight('s1')).toBe(false)
    expect(summarize).toHaveBeenCalledTimes(1)

    // Caller B resumes with stale pre-commit prior state and empty inflight map:
    // recentCommitted forces a fresh loadBotState -> already-covered with ZERO duplicate LLM calls!
    releaseB()
    const resB = await callerB
    expect(resB).toEqual({ status: 'already-covered', coversThroughSeq: 2, lastEventSeq: 2 })
    expect(summarize).toHaveBeenCalledTimes(1)
  })
})
