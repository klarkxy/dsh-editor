import { describe, expect, it, vi } from 'vitest'
import { searchHistory } from './chat-search.tsx'
import type { ShellContext } from './shared.ts'

function context(call: ReturnType<typeof vi.fn>) {
  return { connection: { rpc: { call } } } as unknown as ShellContext
}

const state = { ok: true, value: { segments: ['first', 'broken', 'latest'].map(sessionId => ({ sessionId })) } }

describe('work conversation search', () => {
  it('scans unloaded history newest first, keeps partial hits, and masks before taking snippets', async () => {
    const credential = `sk-${'a1'.repeat(36)}`
    const call = vi.fn().mockResolvedValueOnce(state)
      .mockResolvedValueOnce({ ok: true, value: { rows: [
        { seq: 1, role: 'user', text: `${credential} 年终` },
        { seq: 2, role: 'assistant', text: '年终总结' },
        { seq: 3, role: 'tool', text: '年终' },
      ] } })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, value: { rows: [{ seq: 1, role: 'user', text: '去年年终' }] } })
    const append = vi.fn()
    expect(await searchHistory(context(call), 'latest', '年终', new AbortController().signal, append)).toBe(false)
    expect(call.mock.calls.slice(1).map(([, , body]) => body.segmentSessionId)).toEqual(['latest', 'broken', 'first'])
    const hits = append.mock.calls.flatMap(([batch]) => batch)
    expect(hits.map(hit => hit.id)).toEqual(['latest:2', 'latest:1', 'first:1'])
    expect(hits[1].preview).not.toContain('a1a1a1')
    expect(hits[1].text).not.toContain(credential)
  })

  it('pauses broad searches and resumes at the oldest returned sequence', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, role: 'user', text: '我' }))
    const call = vi.fn().mockResolvedValueOnce({ ok: true, value: { segments: [{ sessionId: 'last' }] } })
      .mockResolvedValueOnce({ ok: true, value: { rows, hasMore: true } })
      .mockResolvedValueOnce({ ok: true, value: { rows: [{ seq: 0, role: 'user', text: '我' }] } })
    const pause = vi.fn(async () => { expect(call).toHaveBeenCalledTimes(2) })
    const append = vi.fn()
    await searchHistory(context(call), 'last', '我', new AbortController().signal, append, pause)
    expect(pause).toHaveBeenCalledOnce()
    expect(call.mock.calls[2]?.[2]).toMatchObject({ beforeSeq: 1, limit: 40 })
    expect(append.mock.calls[1]?.[0][0].id).toBe('last:0')
  })

  it('counts masked matches toward the read budget before searching another page', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, role: 'user', text: `sk-${'a1'.repeat(36)}` }))
    const call = vi.fn().mockResolvedValueOnce(state).mockResolvedValueOnce({ ok: true, value: { rows, hasMore: true } })
    const controller = new AbortController()
    const append = vi.fn()
    const pause = vi.fn(async () => controller.abort())
    await searchHistory(context(call), 'latest', 'a1a1a1a1a1', controller.signal, append, pause)
    expect(pause).toHaveBeenCalledOnce()
    expect(append).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('ignores stale results and cancels remaining reads on query change', async () => {
    const controller = new AbortController()
    const call = vi.fn().mockResolvedValueOnce(state).mockImplementationOnce(() => {
      controller.abort()
      return { ok: true, value: { rows: [{ seq: 1, role: 'user', text: 'old' }] } }
    })
    const append = vi.fn()
    await searchHistory(context(call), 'latest', 'old', controller.signal, append)
    expect(call).toHaveBeenCalledTimes(2)
    expect(append).not.toHaveBeenCalled()
  })
})
