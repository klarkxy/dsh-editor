import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { botHandlers, type BotRpcDeps } from './rpc.ts'
import { loadBotState, saveBotState, type BotState } from './state.ts'

const ctx = {} as Context

function depsWith(events: Record<string, { ok: SessionEventLike[] } | { err: string }>): BotRpcDeps {
  return {
    readEvents: async (id) => {
      const entry = events[id]
      if (!entry || 'err' in entry) throw new Error(entry?.err ?? `session ${id} not found`)
      return entry.ok
    },
    liveSession: async () => undefined,
    sessionRunning: async () => false,
    promptFingerprint: () => ({ current: 'x' }),
    hasTurns: async () => false,
  }
}
import type { SessionEventLike } from './transcript.ts'

const MSG = (seq: number): SessionEventLike => ({ seq, type: 'user/message', time: seq, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `m${seq}` }] } })

function stateAt(root: string): Promise<BotState> { return loadBotState(root) }

async function setup(segments: { sessionId: string; reason?: string }[], current?: string) {
  const root = await mkdtemp(join(tmpdir(), 'bot-attach-'))
  const state: BotState = { schema: 1, initialized: true, current, segments: segments.map((s) => ({ sessionId: s.sessionId, startedAt: 1, reason: (s.reason ?? 'first') as never })), recaps: [] }
  await saveBotState(root, state)
  return { root, access: { workspace: { path: root } } as never }
}

describe('bot.attach first', () => {
  it('prunes a missing prior segment before pushing the new one', async () => {
    const { root, access } = await setup([{ sessionId: 'dead' }], 'dead')
    const handlers = botHandlers(ctx, depsWith({}))
    await handlers['bot.attach'].run({ body: { sessionId: 'fresh', reason: 'first' }, access } as never)
    const state = await stateAt(root)
    expect(state.segments.map((s) => s.sessionId)).toEqual(['fresh'])
    expect(state.current).toBe('fresh')
    await rm(root, { recursive: true })
  })
  it('prunes a readable but empty prior segment', async () => {
    const { root, access } = await setup([{ sessionId: 'blank' }], 'blank')
    const handlers = botHandlers(ctx, depsWith({ blank: { ok: [] } }))
    await handlers['bot.attach'].run({ body: { sessionId: 'fresh', reason: 'first' }, access } as never)
    const state = await stateAt(root)
    expect(state.segments.map((s) => s.sessionId)).toEqual(['fresh'])
    await rm(root, { recursive: true })
  })
  it('keeps a prior segment that has transcript rows', async () => {
    const { root, access } = await setup([{ sessionId: 'old' }], 'old')
    const handlers = botHandlers(ctx, depsWith({ old: { ok: [MSG(1)] } }))
    await handlers['bot.attach'].run({ body: { sessionId: 'fresh', reason: 'first' }, access } as never)
    const state = await stateAt(root)
    expect(state.segments.map((s) => s.sessionId)).toEqual(['old', 'fresh'])
    await rm(root, { recursive: true })
  })
})

describe('bot.history', () => {
  it('returns the full segment and all literal case-insensitive text matches, excluding receipts and context from search', async () => {
    const { root, access } = await setup([{ sessionId: 'old' }], 'old')
    const receipt = {
      marker: 'dsh-editor.writing-change', version: 1, id: 'a'.repeat(32),
      kind: 'edit', summary: 'M.改了一句', status: 'applied', paths: ['正文/001.md'], count: 1,
    }
    const events: SessionEventLike[] = [
      ...Array.from({ length: 401 }, (_, seq) => ({ ...MSG(seq), data: { source: { kind: 'user' }, content: [{ type: 'text', text: `M.${seq}` }] } })),
      MSG(401),
      { seq: 402, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'm.回复' }] } } },
      { seq: 403, type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'M.隐藏' }] } },
      { seq: 404, type: 'tool/call', data: { name: 'writing_change', callId: 'c' } },
      { seq: 405, type: 'tool/result', data: { message: { toolCallId: 'c', content: [{ type: 'text', text: JSON.stringify(receipt) }] } } },
    ]
    const handler = botHandlers(ctx, depsWith({ old: { ok: events } }))['bot.history']
    const history = (query?: string) => handler.run({ body: { segmentSessionId: 'old', query }, access } as never) as Promise<{ rows: { seq: number; text: string }[] }>
    const all = await history()
    expect(all.rows).toHaveLength(404)
    expect(all.rows[0]?.text).toBe('M.0')
    expect(all.rows.at(-1)).toMatchObject({ role: 'tool', writingChange: receipt })
    const matches = await history('m.')
    expect(matches.rows).toHaveLength(402)
    expect(matches.rows[0]?.text).toBe('M.0')
    expect(matches.rows.at(-1)).toMatchObject({ role: 'assistant', text: 'm.回复' })
    expect(await history('隐藏')).toEqual({ rows: [] })
    await rm(root, { recursive: true })
  })
  it('returns missing:true when the segment session log is gone', async () => {
    const { root, access } = await setup([{ sessionId: 'gone' }], 'gone')
    const handlers = botHandlers(ctx, depsWith({}))
    const out = await handlers['bot.history'].run({ body: { segmentSessionId: 'gone' }, access } as never)
    expect(out).toEqual({ rows: [], missing: true })
    await rm(root, { recursive: true })
  })
  it('still fails on other read errors', async () => {
    const { root, access } = await setup([{ sessionId: 'broken' }], 'broken')
    const handlers = botHandlers(ctx, depsWith({ broken: { err: 'disk io exploded' } }))
    await expect(handlers['bot.history'].run({ body: { segmentSessionId: 'broken' }, access } as never)).rejects.toThrow('disk io')
    await rm(root, { recursive: true })
  })
})
