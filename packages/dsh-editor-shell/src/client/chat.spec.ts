import { describe, expect, it, vi } from 'vitest'
import { parseAuthorProposal } from '../adapter.ts'
import type { ComposerHandoff } from './bot-conversation.ts'
import { bindComposerHandoff, buildExpectedVersions, inboxProjectionSource, isOutgoingRepresentedInQueue, proposalBasisItems, proposalBasisLine, proposalFingerprint, proposalTargetBaselines, settleConversationStop, snapshotQueueKeys, submitConversationMessage, unwrapWorkbenchPrepared } from './chat.tsx'

describe('rollover send failure', () => {
  it('restores a buffered failure with the transferred draft exactly once across remounts', () => {
    const previous = { draft: '下一条草稿', failed: '未发出的消息' }
    const draft = { current: '' }
    const update = vi.fn()
    const notify = vi.fn()
    bindComposerHandoff(previous, draft, true, update, notify)()
    bindComposerHandoff(previous, draft, false, update, notify)()
    expect(update).toHaveBeenCalledExactlyOnceWith('未发出的消息\n\n下一条草稿')
    expect(notify).toHaveBeenCalledOnce()
  })

  it('delivers a delayed failure only to the latest bound composer', () => {
    const channel: ComposerHandoff = { draft: '' }
    const first = vi.fn()
    bindComposerHandoff(channel, { current: '' }, true, first, vi.fn())()
    const latest = vi.fn()
    const unbind = bindComposerHandoff(channel, { current: '新草稿' }, true, latest, vi.fn())
    channel.onFailure?.('未发送')
    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledExactlyOnceWith('未发送\n\n新草稿')
    unbind()
  })

  it('keeps the transferred draft if the failure beats the native echo', () => {
    const previous: ComposerHandoff = { draft: '下一条草稿' }
    const update = vi.fn()
    const cleanup = bindComposerHandoff(previous, { current: '' }, true, update, vi.fn())
    expect(update).toHaveBeenCalledWith('下一条草稿')
    previous.onFailure?.('未发出的消息')
    expect(update).toHaveBeenLastCalledWith('未发出的消息\n\n下一条草稿')
    cleanup()
  })

  it.each([
    ['新输入的草稿', '未发出的消息\n\n新输入的草稿'],
    ['', '未发出的消息'],
    ['未发出的消息', '未发出的消息'],
  ])('keeps the current draft %j when the failure arrives after mount', (current, expected) => {
    const previous: ComposerHandoff = { draft: '先前的草稿' }
    const draft = { current: '' }
    const update = vi.fn()
    const cleanup = bindComposerHandoff(previous, draft, true, update, vi.fn())
    draft.current = current
    previous.onFailure?.('未发出的消息')
    expect(update).toHaveBeenLastCalledWith(expected)
    cleanup()
    expect(previous.onFailure).toBeUndefined()
  })
})

describe('chat proposal V2 compatibility', () => {
  it('builds expected versions for V2 kinds the same way as V1 file ops', () => {
    const edit = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
    }))!
    expect(buildExpectedVersions(edit, { kind: 'edit', version: 'v1', before: '旧', after: '新' })).toBeUndefined()

    const create = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'create', path: 'notes/b.md', summary: '新建', text: '# 新',
    }))!
    expect(buildExpectedVersions(create, { kind: 'create', applicable: true, version: '', missingDirectories: ['notes'] }))
      .toEqual({ 'notes/b.md': '' })
    const txt = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'create', path: 'notes/b.txt', summary: '新建', text: 'plain',
    }))!
    expect(buildExpectedVersions(txt, { kind: 'create', applicable: true, version: '', missingDirectories: ['notes'] }))
      .toEqual({ 'notes/b.txt': '' })

    const split = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'split', path: 'notes/a.md', summary: '拆', anchor: '## x', newPath: 'notes/c.md', targetVersion: 'v7',
    }))!
    expect(unwrapWorkbenchPrepared(split, { split: { kind: 'split', version: 'v1', before: '', after: '', headChars: 1, tailChars: 2 } }))
      .toMatchObject({ kind: 'split', version: 'v1' })
    expect(buildExpectedVersions(split, { kind: 'split', version: 'v9', before: '', after: '', headChars: 1, tailChars: 2 }))
      .toEqual({ 'notes/a.md': 'v9' })
  })

  it('keeps V1 chapter proposals on the workbench unwrap path', () => {
    const plan = { marker: 'dsh-editor.proposal', version: 1, kind: 'chapter_plan', path: '正文/001.md', summary: '章纲', sourceVersion: 'v1', beats: ['码头'] } as const
    expect(unwrapWorkbenchPrepared(plan, { chapterMeta: { kind: 'chapter_plan', version: 'v1', before: '', after: '1. 码头' } }))
      .toEqual({ kind: 'chapter_plan', version: 'v1', before: '', after: '1. 码头' })
    expect(parseAuthorProposal(JSON.stringify(plan))).toMatchObject({ version: 1, kind: 'chapter_plan' })
  })

  it('includes ordered basis path/version/label in V2 fingerprints and ignores empty or V1 basis', () => {
    const v2 = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
      basis: [
        { path: '大纲/总纲.md', version: 'v1', label: '总纲' },
        { path: '正文/001.md', version: 'v9' },
      ],
    }))!
    const finger = proposalFingerprint(v2)
    expect(finger).toContain('大纲/总纲.md|v1|总纲')
    expect(finger).toContain('正文/001.md|v9|')
    expect(finger.indexOf('大纲/总纲.md|v1|总纲')).toBeLessThan(finger.indexOf('正文/001.md|v9|'))

    const reordered = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
      basis: [
        { path: '正文/001.md', version: 'v9' },
        { path: '大纲/总纲.md', version: 'v1', label: '总纲' },
      ],
    }))!
    expect(proposalFingerprint(reordered)).not.toBe(finger)

    const relabeled = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
      basis: [
        { path: '大纲/总纲.md', version: 'v1', label: '设定' },
        { path: '正文/001.md', version: 'v9' },
      ],
    }))!
    expect(proposalFingerprint(relabeled)).not.toBe(finger)

    const bumped = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
      basis: [
        { path: '大纲/总纲.md', version: 'v2', label: '总纲' },
        { path: '正文/001.md', version: 'v9' },
      ],
    }))!
    expect(proposalFingerprint(bumped)).not.toBe(finger)

    const v2empty = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
    }))!
    expect(proposalFingerprint(v2empty)).toBe('edit|改|notes/a.md|旧|新|target|notes/a.md|v7')
    expect(proposalFingerprint({
      ...v2empty,
      targetVersion: 'v8',
    })).not.toBe(proposalFingerprint(v2empty))
    expect(proposalTargetBaselines(v2empty)).toEqual([{ path: 'notes/a.md', version: 'v7' }])
    expect(proposalTargetBaselines(parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'create', path: 'notes/b.md', summary: '新建', text: '# 新',
    }))!)).toEqual([])
    const merge = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'merge', path: 'notes/a.md', summary: '合',
      sourcePath: 'notes/b.md', targetVersion: 'v7', sourceVersion: 'v3',
    }))!
    expect(proposalTargetBaselines(merge)).toEqual([
      { path: 'notes/a.md', version: 'v7' },
      { path: 'notes/b.md', version: 'v3' },
    ])
    expect(proposalFingerprint(merge)).toContain('target|notes/a.md|v7')
    expect(proposalFingerprint(merge)).toContain('target|notes/b.md|v3')
    const renames = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'renames', summary: '改名',
      renames: [{ from: 'notes/a.md', to: 'notes/b.md', version: 'v7' }],
    }))!
    expect(proposalTargetBaselines(renames)).toEqual([{ path: 'notes/a.md', version: 'v7' }])

    const v1 = { marker: 'dsh-editor.proposal', version: 1, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新' } as const
    expect(proposalFingerprint(v1)).toBe('edit|改|notes/a.md|旧|新')
    expect(proposalTargetBaselines(v1)).toEqual([])
    expect(proposalFingerprint({
      ...v1,
      basis: [{ path: '大纲/总纲.md', version: 'v1', label: '总纲' }],
    } as typeof v1 & { basis: Array<{ path: string; version: string; label: string }> })).toBe('edit|改|notes/a.md|旧|新')
  })

  it('lists non-empty V2 basis with preferred label and path, without version hashes', () => {
    const v2 = parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'create', path: 'notes/b.md', summary: '新建', text: '# 新',
      basis: [
        { path: 'notes/source.md', version: 'v1', label: '来源' },
        { path: 'notes/other.md', version: 'v3' },
      ],
    }))!
    const items = proposalBasisItems(v2)
    expect(items).toEqual([
      { path: 'notes/source.md', version: 'v1', label: '来源' },
      { path: 'notes/other.md', version: 'v3' },
    ])
    expect(proposalBasisLine(items[0]!)).toBe('来源 · notes/source.md')
    expect(proposalBasisLine(items[1]!)).toBe('notes/other.md')
    expect(proposalBasisLine(items[0]!)).not.toMatch(/旧|# 新|正文内容|v1/)

    const v1 = { marker: 'dsh-editor.proposal', version: 1, kind: 'create', path: 'notes/b.md', summary: '新建', text: '# 新' } as const
    expect(proposalBasisItems(v1)).toEqual([])
    expect(proposalBasisItems(parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'create', path: 'notes/b.md', summary: '新建', text: '# 新',
    }))!)).toEqual([])
  })
})

describe('settleConversationStop', () => {
  it('releases outgoing after cancel succeeds and when cancel rejects', async () => {
    const released = vi.fn()
    await settleConversationStop({
      cancel: async () => ({ ok: true }),
      releaseOutgoing: released,
    })
    expect(released).toHaveBeenCalledOnce()

    released.mockClear()
    await expect(settleConversationStop({
      cancel: async () => {
        throw new Error('cancel failed')
      },
      releaseOutgoing: released,
    })).rejects.toThrow('cancel failed')
    expect(released).toHaveBeenCalledOnce()
  })

  it('releases outgoing when cancel returns a failed RPC result', async () => {
    const released = vi.fn()
    await settleConversationStop({
      cancel: async () => ({ ok: false, error: { message: 'busy' } }),
      releaseOutgoing: released,
    })
    expect(released).toHaveBeenCalledOnce()
  })
})

describe('inboxProjectionSource', () => {
  it('reads session.projections.faceOf(inbox) and degrades cleanly when absent', () => {
    const face = { getSnapshot: () => ({ 'next-turn': [], 'next-step': [] }), subscribe: () => () => {} }
    const session = { projections: { faceOf: vi.fn(() => face) } }
    expect(inboxProjectionSource(session as never)).toBe(face)
    expect(session.projections.faceOf).toHaveBeenCalledWith('inbox')

    const fallback = inboxProjectionSource(undefined)
    expect(fallback.getSnapshot()).toBeUndefined()
    expect(inboxProjectionSource({ projections: { faceOf: () => { throw new Error('missing') } } } as never).getSnapshot()).toBeUndefined()
  })
})

describe('submitConversationMessage and outgoing queue coordination (#10)', () => {
  it('skips bot.onSubmit when already running and uses live running state after bot.onSubmit finishes', async () => {
    let liveRunning = true
    const session = {
      sessionId: 's-1',
      getSnapshot: () => ({ running: liveRunning }),
    } as never
    const onBotSubmit = vi.fn(async () => ({ rolled: false }))
    const sendMessage = vi.fn(async () => ({ ok: true }))

    /* When wasRunning is true, bot.onSubmit is skipped completely. */
    const whileRunning = await submitConversationMessage({
      session,
      value: '插话消息',
      wasRunning: true,
      busyEnter: 'queue',
      gesture: 'accelerated',
      onBotSubmit,
      retainSession: vi.fn() as never,
      sendMessage,
    })
    expect(onBotSubmit).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledWith(session, '插话消息', 'steer', { running: true })
    expect(whileRunning).toEqual({ ok: true, targetRunning: true, rolled: false })

    /* When wasRunning was false, but session became running during bot.onSubmit, live running state wins. */
    liveRunning = false
    onBotSubmit.mockImplementationOnce(async () => {
      liveRunning = true
      return { rolled: false }
    })
    const transitioned = await submitConversationMessage({
      session,
      value: '后发消息',
      wasRunning: false,
      busyEnter: 'steer',
      gesture: 'enter',
      onBotSubmit,
      retainSession: vi.fn() as never,
      sendMessage,
    })
    expect(onBotSubmit).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenLastCalledWith(session, '后发消息', 'steer', { running: true })
    expect(transitioned).toEqual({ ok: true, targetRunning: true, rolled: false })
  })

  it('reads live running state from the rolled target session and releases its ref', async () => {
    const oldSession = { sessionId: 's-1', getSnapshot: () => ({ running: false }) } as never
    const newSession = { sessionId: 's-2', getSnapshot: () => ({ running: false }) } as never
    const release = vi.fn()
    const retainSession = vi.fn(() => ({ ready: Promise.resolve({ session: newSession }), release }))
    const sendMessage = vi.fn(async () => ({ ok: true }))

    const res = await submitConversationMessage({
      session: oldSession,
      value: '新段消息',
      wasRunning: false,
      busyEnter: 'queue',
      gesture: 'enter',
      onBotSubmit: async () => ({ rolled: true, sessionId: 's-2' }),
      retainSession,
      sendMessage,
    })
    expect(retainSession).toHaveBeenCalledWith('s-2')
    expect(sendMessage).toHaveBeenCalledWith(newSession, '新段消息', 'queue', { running: false })
    expect(release).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ ok: true, targetRunning: false, rolled: true })
  })

  it('recognizes accepted outgoing messages once represented in durable queue, steering, or pending echoes', () => {
    const accepted = { text: '排队草稿', state: 'accepted' as const, afterRows: 1 }
    const sending = { text: '排队草稿', state: 'sending' as const, afterRows: 1 }

    expect(isOutgoingRepresentedInQueue(sending, {
      durableQueued: [{ text: '排队草稿' }],
      durableSteering: [],
      queuedSubmissions: [],
    })).toBe(false)

    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [{ text: '排队草稿' }],
      durableSteering: [],
      queuedSubmissions: [],
    })).toBe(true)

    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [],
      durableSteering: [{ text: '排队草稿' }],
      queuedSubmissions: [],
    })).toBe(true)

    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [],
      durableSteering: [],
      queuedSubmissions: [{ text: '排队草稿' }],
    })).toBe(true)

    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [{ text: '其他消息' }],
      durableSteering: [],
      queuedSubmissions: [],
    })).toBe(false)
  })

  it('aborts send without touching the old session when onBotSubmit returns blocked (#6)', async () => {
    const oldSession = { sessionId: 's-1', getSnapshot: () => ({ running: false }) } as never
    const retainSession = vi.fn()
    const sendMessage = vi.fn()

    const outcome = await submitConversationMessage({
      session: oldSession,
      value: '作者草稿',
      wasRunning: false,
      busyEnter: 'queue',
      gesture: 'enter',
      onBotSubmit: async () => ({ rolled: false, blocked: true }),
      retainSession: retainSession as never,
      sendMessage,
    })
    expect(outcome).toEqual({ ok: false, targetRunning: false, rolled: false, blocked: true })
    expect(retainSession).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('ignores pre-existing duplicate queue items snapshotted at submit time until a new key appears (#9)', () => {
    const existingQueueKeys = snapshotQueueKeys({
      durableQueued: [{ id: 'item-1', rpcId: 'rpc-1' }],
      durableSteering: [{ id: 'steer-1', rpcId: 'rpc-steer-1' }],
      queuedSubmissions: [{ requestId: 'req-echo-1' }],
    })
    const accepted = {
      text: '继续写',
      state: 'accepted' as const,
      afterRows: 1,
      existingQueueKeys,
    }

    /* Duplicate text already in durableQueued, durableSteering, or queuedSubmissions must NOT clear outgoing. */
    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [{ id: 'item-1', rpcId: 'rpc-1', text: '继续写' }],
      durableSteering: [{ id: 'steer-1', rpcId: 'rpc-steer-1', text: '继续写' }],
      queuedSubmissions: [{ requestId: 'req-echo-1', text: '继续写' }],
    })).toBe(false)

    /* A pre-existing pending echo promoted into durableQueued with its original rpcId must still be ignored. */
    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [{ id: 'item-promoted', rpcId: 'req-echo-1', text: '继续写' }],
      durableSteering: [],
      queuedSubmissions: [],
    })).toBe(false)

    /* A genuinely new durable item or pending echo clears outgoing cleanly. */
    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [
        { id: 'item-1', rpcId: 'rpc-1', text: '继续写' },
        { id: 'item-2', rpcId: 'rpc-2', text: '继续写' },
      ],
      durableSteering: [],
      queuedSubmissions: [],
    })).toBe(true)

    expect(isOutgoingRepresentedInQueue(accepted, {
      durableQueued: [],
      durableSteering: [],
      queuedSubmissions: [{ requestId: 'req-echo-2', text: '继续写' }],
    })).toBe(true)
  })
})
