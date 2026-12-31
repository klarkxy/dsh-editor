import { describe, expect, it, vi } from 'vitest'
import { answerApproval, answerQuestions, blocksText, chatRows, internalIndexTurnActive, isLegacyProposalResult, parseAuthorProposal, parseProposalMarker, partialView, pendingRows, readModels, resumeQueue, runningCallRow, send, stop, toolCallObject, toolOutcomeKey, toolResultRow, toolRunningKey, turnFailureCopy, updateQueue, visibleRunningCalls } from './adapter.ts'
import { compileProjectContext, compileProjectContextV2 } from 'dsh-editor-workbench/contracts'
import { buildNovelIndexPrompt } from './novel-index.ts'

describe('DSH snapshot adapter', () => {
  it('recognizes only exact versioned proposal markers', () => {
    expect(parseProposalMarker(JSON.stringify({ marker: 'dsh-editor.proposal', version: 1, kind: 'create', path: '正文/001.md', summary: '创建', text: '# 第一章' }))).toMatchObject({ kind: 'create' })
    expect(parseProposalMarker(JSON.stringify({ marker: 'dsh-editor.proposal', version: 2 }))).toBeUndefined()
    expect(parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
      basis: [{ path: 'notes/source.md', version: 'v1' }],
    }))).toMatchObject({ version: 2, kind: 'edit', targetVersion: 'v7', basis: [{ path: 'notes/source.md', version: 'v1' }] })
    expect(parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.txt', summary: '改', oldText: '旧', newText: '新', targetVersion: 'v7',
    }))).toMatchObject({ version: 2, path: 'notes/a.txt', targetVersion: 'v7' })
    expect(parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', oldText: '旧', newText: '新',
    }))).toBeUndefined()
    expect(parseAuthorProposal(JSON.stringify({
      marker: 'dsh-editor.proposal', version: 2, kind: 'edit', path: 'notes/a.md', summary: '改', old_text: '旧', new_text: '新', targetVersion: 'v7',
    }))).toBeUndefined()
  })
  it('renders proposals from the canonical nested tool-result content block', () => {
    const marker = JSON.stringify({ marker: 'dsh-editor.proposal', version: 1, kind: 'edit', path: '项目总览.md', summary: '完善总览', oldText: '旧', newText: '新' })
    const [row] = chatRows({ nodes: [{
      kind: 'tool-result', seq: 3, callId: 'proposal', call: { name: 'novel_propose', argsRaw: '{}' },
      content: [{ type: 'tool-result', toolCallId: 'proposal', content: [{ type: 'text', text: marker }] }], isError: false,
    }] } as never)
    expect(row).toMatchObject({ role: 'tool', detail: '旧版提案，未写入' })
    expect(row.proposal).toBeUndefined()
    const v2 = JSON.stringify({ marker: 'dsh-editor.proposal', version: 2, kind: 'create', path: 'notes/a.md', summary: '新建', text: '# 新' })
    const [v2Row] = chatRows({ nodes: [{
      kind: 'tool-result', seq: 4, callId: 'proposal', call: { name: 'writing_propose', argsRaw: '{}' },
      content: [{ type: 'text', text: v2 }], isError: false,
    }] } as never)
    expect(v2Row).toMatchObject({ role: 'tool', detail: '旧版提案，未写入' })
    expect(v2Row.proposal).toBeUndefined()
  })
  it('labels split/merge/renames proposals with their own detail copy and never touches proposal.path on renames', () => {
    const splitMarker = JSON.stringify({ marker: 'dsh-editor.proposal', version: 1, kind: 'split', path: '正文/001.md', summary: '把后半章拆出来', anchor: '### 转折', newPath: '正文/002.md' })
    const mergeMarker = JSON.stringify({ marker: 'dsh-editor.proposal', version: 1, kind: 'merge', path: '正文/001.md', summary: '合并两章', sourcePath: '正文/002.md' })
    const renamesMarker = JSON.stringify({ marker: 'dsh-editor.proposal', version: 1, kind: 'renames', summary: '批量改名', renames: [{ from: '正文/001.md', to: '正文/序章.md' }] })
    const splitRow = toolResultRow({ kind: 'tool-result', seq: 10, callId: 'p', call: { name: 'novel_propose', argsRaw: '{}' }, content: [{ type: 'text', text: splitMarker }], isError: false } as never)
    const mergeRow = toolResultRow({ kind: 'tool-result', seq: 11, callId: 'p', call: { name: 'novel_propose', argsRaw: '{}' }, content: [{ type: 'text', text: mergeMarker }], isError: false } as never)
    const renamesRow = toolResultRow({ kind: 'tool-result', seq: 12, callId: 'p', call: { name: 'novel_propose', argsRaw: '{}' }, content: [{ type: 'text', text: renamesMarker }], isError: false } as never)
    /* 旧版提案行只读：detail 说明未写入，不携带 proposal 对象、不触发任何 RPC。 */
    for (const legacyRow of [splitRow, mergeRow, renamesRow]) {
      expect(legacyRow).toMatchObject({ role: 'tool', detail: '旧版提案，未写入' })
      expect(legacyRow.proposal).toBeUndefined()
    }
  })
  it('reads legacy author_observe markers without replaying writes and keeps their tool turns hidden', () => {
    const marker = JSON.stringify({ marker: 'dsh-editor.memory', version: 1, observation: '留白优先', reason: '多次出现' })
    const snapshot = { nodes: [
      { kind: 'assistant', seq: 8, blocks: [{ kind: 'tool-call', name: 'author_observe', argsRaw: '{}' }] },
      { kind: 'tool-result', seq: 9, callId: 'm', call: { name: 'author_observe', argsRaw: '{}' }, content: [{ type: 'text', text: marker }], isError: false },
      { kind: 'assistant', seq: 10, blocks: [{ kind: 'text', text: '记住了，后面按这个来。' }] },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'assistant:10', seq: 10, role: 'assistant', text: '记住了，后面按这个来。', detail: undefined },
    ])
  })
  it('surfaces writing_change receipts as writable-change rows with the parsed receipt', () => {
    const marker = JSON.stringify({ marker: 'dsh-editor.writing-change', version: 1, id: 'f'.repeat(32), kind: 'edit', summary: '替换了一句', status: 'applied', paths: ['正文/001.md'], count: 1 })
    const row = toolResultRow({ kind: 'tool-result', seq: 15, callId: 'wc', call: { name: 'writing_change', argsRaw: '{}' }, content: [{ type: 'text', text: marker }], isError: false } as never)
    expect(row).toMatchObject({ role: 'tool', text: '替换了一句', toolName: 'writing_change', result: { id: 'f'.repeat(32), kind: 'edit', status: 'applied' } })
    expect(row.writingChange).toMatchObject({ kind: 'edit', paths: ['正文/001.md'] })
    /* 其他工具输出同形状文本不升级成回执行。 */
    const otherTool = toolResultRow({ kind: 'tool-result', seq: 16, callId: 'w', call: { name: 'write', argsRaw: '{}' }, content: [{ type: 'text', text: marker }], isError: false } as never)
    expect(otherTool.writingChange).toBeUndefined()
  })
  it('recovers a writing_change card from a failed tool row that still recorded the journal id', () => {
    const id = 'ab'.repeat(16)
    const row = toolResultRow({
      kind: 'tool-result', seq: 21, callId: 'wc', call: { name: 'writing_change', argsRaw: '{}' },
      content: [{ type: 'text', text: `写入未完成（记录 ${id}）。磁盘忙` }], isError: true,
    } as never)
    expect(row.writingChange).toMatchObject({ id, status: 'applied', marker: 'dsh-editor.writing-change' })
    expect(row.text).toBe('写入已落盘，记录待核对')
  })
  it('keeps a legacy proposal payload so the card can distinguish a landed receipt from never-written', () => {
    const marker = JSON.stringify({ marker: 'dsh-editor.proposal', version: 1, kind: 'edit', path: '项目总览.md', summary: '完善总览', oldText: '旧', newText: '新' })
    const row = toolResultRow({
      kind: 'tool-result', seq: 3, callId: 'proposal', call: { name: 'novel_propose', argsRaw: '{}' },
      content: [{ type: 'text', text: marker }], isError: false,
    } as never)
    expect(isLegacyProposalResult(row.result)).toBe(true)
    if (isLegacyProposalResult(row.result)) {
      expect(row.result.proposal.summary).toBe('完善总览')
      expect(row.result.receiptId).toBe('tool-result:3')
    }
    expect(row.detail).toBe('旧版提案，未写入')
  })
  it('surfaces novel_memory_update markers as memory-update rows for the review card', () => {
    const marker = JSON.stringify({ marker: 'dsh-editor.memory-update', version: 1, id: 'mu-1', path: '项目规则.md', summary: '记录结局走向', status: 'pending', createdAt: '2026-09-09T08:00:00.000Z' })
    const row = toolResultRow({ kind: 'tool-result', seq: 13, callId: 'mu', call: { name: 'novel_memory_update', argsRaw: '{}' }, content: [{ type: 'text', text: marker }], isError: false } as never)
    expect(row).toMatchObject({ role: 'tool', text: '记录结局走向', detail: '作品记忆更新', toolName: 'novel_memory_update', result: { id: 'mu-1', path: '项目规则.md', status: 'pending' } })
    const otherTool = toolResultRow({ kind: 'tool-result', seq: 14, callId: 'w', call: { name: 'write', argsRaw: '{}' }, content: [{ type: 'text', text: marker }], isError: false } as never)
    expect(otherTool.toolName).toBe('write')
    expect(otherTool.result).toBeUndefined()
  })
  it('keeps author text but excludes DSH context producers on replay', () => {
    const text = '<system-reminder>\n保留这段原文\n</system-reminder>'
    const content = [{ type: 'text', text }]
    const source = { kind: 'user', rpcId: 'req-1' }
    const nodes = [
      { kind: 'context', seq: 1, source: { kind: 'runtime-context' }, content },
      { kind: 'user', seq: 2, source: { kind: 'time-context', form: 'snapshot' }, content },
      { kind: 'user', seq: 3, source: { kind: 'compact-checkpoint', compactionId: 'c' }, content: [{ type: 'text', text: '摘要' }] },
      { kind: 'user', seq: 4, source: { kind: 'retry' }, content: [] },
      { kind: 'user', seq: 5, source, content },
      { kind: 'steering', seq: 6, source, content: [{ type: 'text', text: '<handoff>交接</handoff>' }] },
    ]
    expect(chatRows({ nodes }).map(row => row.text)).toEqual([text, '<handoff>交接</handoff>'])
    expect(internalIndexTurnActive({ nodes: [
      { kind: 'user', seq: 0, content: [{ type: 'text', text: buildNovelIndexPrompt() }] },
      ...nodes.slice(0, 4),
    ] })).toBe(true)
  })
  it('hides rollover calls and results while keeping accompanying prose and ordinary tools', () => {
    const call = { name: 'conversation_wrap_up', callId: 'wrap', argsRaw: '{}' }
    const read = { name: 'read', callId: 'read' }
    expect(visibleRunningCalls([call, read])).toEqual([read])
    expect(chatRows({ nodes: [
      { kind: 'assistant', seq: 1, blocks: [{ kind: 'text', text: '这一章写完了。' }, { kind: 'tool-call', ...call }] },
      { kind: 'tool-result', seq: 2, callId: call.callId, call, content: [{ type: 'text', text: '已记下：本轮结束后会整理对话。' }] },
    ] }).map(row => row.text)).toEqual(['这一章写完了。'])
  })
  it('renders published prose while hiding unknown runtime details', () => {
    const snapshot = { nodes: [
      { kind: 'user', seq: 1, content: [{ type: 'text', text: '审这一段' }] },
      { kind: 'assistant', seq: 2, blocks: [{ kind: 'text', text: '先看动机。' }] },
      { kind: 'unknown', seq: 3, type: 'future/event', data: {} },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { role: 'user', text: '审这一段' },
      { role: 'assistant', text: '先看动机。' },
    ].map((row, index) => ({
      id: index ? 'assistant:2' : 'user:1',
      seq: index ? 2 : 1,
      ...row,
      ...(index ? { detail: undefined } : { projectContextReceipt: undefined }),
    })))
  })
  it('renders reasoning blocks and think islands as thinking rows, not reply text', () => {
    const snapshot = { nodes: [
      { kind: 'assistant', seq: 1, blocks: [
        { kind: 'reasoning', text: 'hidden reasoning' },
        { kind: 'thinking', text: 'hidden thinking' },
        { kind: 'text', text: '<think>hidden island</think>给作者看的回复。' },
      ] },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'assistant:1:thinking', seq: 1, role: 'thinking', text: 'hidden reasoning\nhidden thinking\nhidden island' },
      { id: 'assistant:1', seq: 1, role: 'assistant', text: '给作者看的回复。', detail: undefined },
    ])
    expect(blocksText([{ type: 'analysis', text: 'hidden analysis' }, { type: 'text', text: '可见' }] as never)).toBe('可见')
    expect(partialView({ partial: { blocks: [{ kind: 'text', text: '<think>streaming secret' }] } } as never)).toEqual({ thinking: 'streaming secret', text: '' })
    expect(partialView({ partial: { blocks: [{ kind: 'text', text: '可见回复<thi' }] } } as never)).toEqual({ thinking: '', text: '可见回复' })
    expect(partialView({ partial: { blocks: [{ kind: 'text', text: '<think>done</think>流式正文' }] } } as never)).toEqual({ thinking: 'done', text: '流式正文' })
  })
  it('keeps tool steps visible with an expandable result body', () => {
    const snapshot = { nodes: [
      { kind: 'assistant', seq: 1, blocks: [{ kind: 'tool-call', name: 'read', callId: 'read-1', argsRaw: '{"path":"项目总览.md"}' }] },
      { kind: 'tool-result', seq: 2, callId: 'read-1', call: { name: 'read', argsRaw: '{"path":"项目总览.md"}' }, content: [{ type: 'text', text: '文件正文' }], isError: false },
      { kind: 'tool-result', seq: 3, callId: 'read-2', call: { name: 'read', argsRaw: '{}' }, content: [{ type: 'text', text: '读取失败原因' }], isError: true },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'tool-result:2', seq: 2, role: 'tool', text: '看完啦', detail: 'read', object: '项目总览.md', content: '文件正文', toolName: 'read', callId: 'read-1', isError: false },
      { id: 'tool-result:3', seq: 3, role: 'tool', text: '没搞定', detail: 'read', content: '读取失败原因', error: true, reason: '读取失败原因', toolName: 'read', callId: 'read-2', isError: true },
    ])
    const guarded = toolResultRow({
      kind: 'tool-result', seq: 5, callId: 'ask', call: { name: 'ask_user_question', argsRaw: '{}' },
      content: [{ type: 'text', text: 'DSH Editor only allows project search, read, and previewable proposals.' }], isError: true,
    } as never)
    expect(guarded.reason).toContain('ask_user_question')
    expect(guarded.reason).toContain('不在允许范围')
    expect(toolResultRow({
      kind: 'tool-result', seq: 6, callId: 'read-abs', call: { name: 'read', argsRaw: '{}' },
      content: [{ type: 'text', text: 'Only project-relative Markdown files may be read.' }], isError: true,
    } as never).reason).toBe('没读到这份文件：请用作品里的相对路径，例如 正文/001.md。')
    expect(toolResultRow({ kind: 'tool-result', seq: 4, callId: 'x', call: { name: 'write', argsRaw: '{}' }, content: [{ type: 'text', text: 'a'.repeat(5000) }], isError: false } as never).content).toHaveLength(4001)
  })
  it('folds a failed tool step after the same tool succeeds later in the turn', () => {
    const snapshot = { nodes: [
      { kind: 'user', seq: 1, content: [{ type: 'text', text: '核对场面' }] },
      { kind: 'tool-result', seq: 2, callId: 'read-1', call: { name: 'read', argsRaw: '{}' }, content: [{ type: 'text', text: 'Only project-relative Markdown files may be read.' }], isError: true },
      { kind: 'tool-result', seq: 3, callId: 'read-2', call: { name: 'read', argsRaw: '{}' }, content: [{ type: 'text', text: '正文' }], isError: false },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'user:1', seq: 1, role: 'user', text: '核对场面', projectContextReceipt: undefined },
      { id: 'tool-result:2', seq: 2, role: 'tool', text: '换个路子，成了', detail: 'read', content: 'Only project-relative Markdown files may be read.', error: true, recovered: true, reason: '没读到这份文件：请用作品里的相对路径，例如 正文/001.md。', toolName: 'read', callId: 'read-1', isError: true },
      { id: 'tool-result:3', seq: 3, role: 'tool', text: '看完啦', detail: 'read', content: '正文', toolName: 'read', callId: 'read-2', isError: false },
    ])
  })
  it('hides only the index prompt itself and keeps the indexing process visible', () => {
    const prompt = buildNovelIndexPrompt()
    const snapshot = { nodes: [
      { kind: 'user', seq: 1, content: [{ type: 'text', text: prompt }] },
      { kind: 'assistant', seq: 2, blocks: [{ kind: 'tool-call', name: 'read', argsRaw: '{"path":"项目总览.md"}' }] },
      { kind: 'tool-result', seq: 3, callId: 'read', call: { name: 'read', argsRaw: '{}' }, content: [{ type: 'text', text: 'internal' }], isError: false },
      { kind: 'assistant', seq: 4, blocks: [{ kind: 'text', text: '已通过 novel_propose 更新 .dsh-editor/作品索引.md' }] },
      { kind: 'turn-finished', seq: 5 },
      { kind: 'turn-error', seq: 6 },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'tool-result:3', seq: 3, role: 'tool', text: '看完啦', detail: 'read', content: 'internal', toolName: 'read', callId: 'read', isError: false },
      { id: 'assistant:4', seq: 4, role: 'assistant', text: '已通过 novel_propose 更新 .dsh-editor/作品索引.md', detail: undefined },
      { id: 'turn-error:6', seq: 6, role: 'notice', text: '写作助手未能完成这次请求，请重试。' },
    ])
    expect(internalIndexTurnActive(snapshot as never)).toBe(true)
    /* 初始化指令原文（含"不可信数据"约束）不出现在 UI */
    expect(JSON.stringify(chatRows(snapshot as never))).not.toContain('不可信数据')

    const authorSnapshot = { nodes: [
      ...snapshot.nodes,
      { kind: 'user', seq: 7, content: [{ type: 'text', text: '讨论下一章' }] },
      { kind: 'assistant', seq: 8, blocks: [{ kind: 'tool-call', name: 'read', argsRaw: '{}' }] },
      { kind: 'tool-result', seq: 9, callId: 'read-2', call: { name: 'read', argsRaw: '{}' }, content: [{ type: 'text', text: 'raw' }], isError: false },
      { kind: 'step-finished', seq: 10 },
    ] }
    expect(chatRows(authorSnapshot as never)).toEqual([
      { id: 'tool-result:3', seq: 3, role: 'tool', text: '看完啦', detail: 'read', content: 'internal', toolName: 'read', callId: 'read', isError: false },
      { id: 'assistant:4', seq: 4, role: 'assistant', text: '已通过 novel_propose 更新 .dsh-editor/作品索引.md', detail: undefined },
      { id: 'turn-error:6', seq: 6, role: 'notice', text: '写作助手未能完成这次请求，请重试。' },
      { id: 'user:7', seq: 7, role: 'user', text: '讨论下一章', projectContextReceipt: undefined },
      { id: 'tool-result:9', seq: 9, role: 'tool', text: '看完啦', detail: 'read', content: 'raw', toolName: 'read', callId: 'read-2', isError: false },
    ])
    expect(internalIndexTurnActive(authorSnapshot as never)).toBe(false)
    expect(chatRows({ nodes: [
      { kind: 'user', seq: 1, content: [{ type: 'text', text: '为当前工作区建立作品索引。' }] },
    ] } as never)).toEqual([
      { id: 'user:1', seq: 1, role: 'user', text: '为当前工作区建立作品索引。', projectContextReceipt: undefined },
    ])
  })
  it('completely hides bundled knowledge tool results', () => {
    const snapshot = { nodes: [
      { kind: 'assistant', seq: 1, blocks: [{ kind: 'tool-call', name: 'novel_knowledge', argsRaw: '{"topics":["planning"]}' }] },
      { kind: 'tool-result', seq: 2, callId: 'knowledge', call: { name: 'novel_knowledge', argsRaw: '{"topics":["planning"]}' }, content: [{ type: 'text', text: 'internal card' }], isError: false },
      { kind: 'tool-result', seq: 2.5, callId: 'knowledge-outside-window', call: null, content: [{ type: 'text', text: '<novel_knowledge topic="canon" version="1">internal card</novel_knowledge>' }], isError: false },
      { kind: 'assistant', seq: 3, blocks: [{ kind: 'text', text: '这一章可以从误判开始。' }] },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'assistant:3', seq: 3, role: 'assistant', text: '这一章可以从误判开始。', detail: undefined },
    ])
    expect(JSON.stringify(chatRows(snapshot as never))).not.toContain('novel_knowledge')
    expect(JSON.stringify(chatRows(snapshot as never))).not.toContain('internal card')
    expect(visibleRunningCalls([
      { name: 'novel_knowledge', callId: 'hidden' },
      { name: 'novel_index_write', callId: 'hidden-index' },
      { name: 'novel_scratch_write', callId: 'hidden-scratch' },
      { name: 'novel_scratch_read', callId: 'hidden-scratch-read' },
      { name: 'novel_scratch_list', callId: 'hidden-scratch-list' },
      { name: 'author_observe', callId: 'hidden-observe' },
      { name: 'read', callId: 'visible' },
    ])).toEqual([{ name: 'read', callId: 'visible' }])
  })
  it('completely hides internal index writes', () => {
    const snapshot = { nodes: [
      { kind: 'assistant', seq: 1, blocks: [{ kind: 'tool-call', name: 'novel_index_write', argsRaw: '{"text":"# 作品索引"}' }] },
      { kind: 'tool-result', seq: 2, callId: 'index', call: { name: 'novel_index_write', argsRaw: '{"text":"# 作品索引"}' }, content: [{ type: 'text', text: '作品索引已写入（5 字符）。' }], isError: false },
      { kind: 'assistant', seq: 3, blocks: [{ kind: 'text', text: '索引已建好。' }] },
    ] }
    expect(chatRows(snapshot as never)).toEqual([
      { id: 'assistant:3', seq: 3, role: 'assistant', text: '索引已建好。', detail: undefined },
    ])
  })
  it('does not start another connection to send or cancel, and supports steer mode and queue controls', async () => {
    const prompt = vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } })
    const cancel = vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } })
    const session = { prompt, cancel } as never
    await send(session, '  问剧情  ')
    await send(session, '插话修正', 'steer')
    await stop(session)
    expect(prompt).toHaveBeenNthCalledWith(1, [{ type: 'text', text: '问剧情' }], 'queue')
    expect(prompt).toHaveBeenNthCalledWith(2, [{ type: 'text', text: '插话修正' }], 'steer')
    expect(cancel).toHaveBeenCalledTimes(1)

    const remoteUpdateQueue = vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } })
    const remoteResumeQueue = vi.fn().mockResolvedValue({ ok: true, value: { accepted: true } })
    const remote = { selectModel: vi.fn(), updateQueue: remoteUpdateQueue, resumeQueue: remoteResumeQueue }
    await expect(updateQueue(remote, 's1', 'item-1', { kind: 'steer' })).resolves.toEqual({ ok: true, value: { accepted: true } })
    expect(remoteUpdateQueue).toHaveBeenCalledWith({ sessionId: 's1', itemId: 'item-1', action: { kind: 'steer' } })
    await expect(resumeQueue(remote, 's1')).resolves.toEqual({ ok: true, value: { accepted: true } })
    expect(remoteResumeQueue).toHaveBeenCalledWith({ sessionId: 's1' })
    await expect(updateQueue({ selectModel: vi.fn() }, 's1', 'item-1', { kind: 'remove' })).resolves.toMatchObject({ ok: false })
    await expect(resumeQueue({ selectModel: vi.fn() }, 's1')).resolves.toMatchObject({ ok: false })
  })
  it('reads model catalog through remote.models.catalog() and preserves provider failures', async () => {
    const catalog = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        routableProviders: ['deepseek'],
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        failures: [{ id: 'openai', name: 'OpenAI', message: 'missing key' }],
      },
    })
    const session = {
      sessionId: 's1',
      projections: { faceOf: () => ({ getSnapshot: () => ({ next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } }) }) },
    } as never
    const viaRoot = await readModels({ models: { catalog } }, session)
    expect(viaRoot).toEqual({
      ok: true,
      value: {
        current: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        failures: [{ id: 'openai', name: 'OpenAI', message: 'missing key' }],
      },
    })
    const viaModels = await readModels({ catalog }, session)
    expect(viaModels.ok).toBe(true)
    const cordisLikeProxy = new Proxy({ models: { catalog } }, { has: () => false })
    expect('models' in cordisLikeProxy).toBe(false)
    const viaProxy = await readModels(cordisLikeProxy, session)
    expect(viaProxy.ok).toBe(true)
    expect(catalog).toHaveBeenCalledTimes(3)
  })
  it('projects a canonical V2 message without exposing source text in the UI receipt', async () => {
    const compiled = await compileProjectContextV2('写港口冲突', async () => ({ ok: true as const, value: { text: '固定秘密', version: 'v1' } }), {
      candidates: [{ path: '世界书/港口.md', version: 'w1', text: '绝不能出现在回执里的港口原文' }],
      scan: { scanned: 1 },
    })
    const [row] = chatRows({ nodes: [{ kind: 'user', seq: 2, content: [{ type: 'text', text: compiled.serialized }] }] } as never)
    expect(row?.text).toBe('写港口冲突')
    expect(row?.projectContextReceipt?.sources.some((item) => item.kind === 'worldbook')).toBe(true)
    expect(JSON.stringify(row?.projectContextReceipt)).not.toContain('绝不能出现在回执里的港口原文')
    expect(JSON.stringify(row?.projectContextReceipt)).not.toContain('固定秘密')
  })
  it('keeps historical plain user messages unchanged', () => {
    const [row] = chatRows({ nodes: [{ kind: 'user', seq: 1, content: [{ type: 'text', text: '普通旧消息' }] }] } as never)
    expect(row).toEqual({ id: 'user:1', seq: 1, role: 'user', text: '普通旧消息', projectContextReceipt: undefined })
  })
  it('projects V3 lightweight requests as plain text without an empty injection receipt', () => {
    const serialized = JSON.stringify({ schema: 'dsh-editor.project-context', version: 3, user_request: '继续写', active_path: '正文/001.md' })
    const [row] = chatRows({ nodes: [{ kind: 'user', seq: 1, content: [{ type: 'text', text: serialized }] }] } as never)
    expect(row).toEqual({ id: 'user:1', seq: 1, role: 'user', text: '继续写', projectContextReceipt: undefined })
  })
  it('projects V4 per-turn envelopes as the author request alone', () => {
    const serialized = JSON.stringify({
      schema: 'dsh-editor.project-context',
      version: 4,
      user_request: '接着写',
      active_path: '正文/001.md',
      active_document: { status: 'changed', unsaved: true, changes: [{ line: 3, removed: '旧句子', added: '新句子' }] },
    })
    const [row] = chatRows({ nodes: [{ kind: 'user', seq: 1, content: [{ type: 'text', text: serialized }] }] } as never)
    expect(row).toEqual({ id: 'user:1', seq: 1, role: 'user', text: '接着写', projectContextReceipt: undefined })
  })
  it('keeps host-owned approval and question payloads generic', () => {
    expect(pendingRows([{ key: 'a', kind: 'approval', payload: { toolName: 'write' } }, { key: 'q', kind: 'question', payload: { questions: [] } }] as never)).toMatchObject([
      { text: '等待确认一项操作' }, { text: '等待你的回答' },
    ])
  })
  it('renders partial text and answers pending waits through their public response carrier', async () => {
    expect(partialView({ partial: { blocks: [{ kind: 'text', text: '流式正文' }] } } as never)).toEqual({ thinking: '', text: '流式正文' })
    const approvalRespond = vi.fn().mockResolvedValue({ accepted: true })
    await answerApproval({
      kind: 'approval', sessionId: 's', payload: { approvalId: 'a', toolName: 'write' }, respond: approvalRespond,
    } as never, 'allowed-once')
    expect(approvalRespond).toHaveBeenCalledWith({ ok: true, value: { sessionId: 's', approvalId: 'a', outcome: 'allowed-once' } })
    const questionRespond = vi.fn().mockResolvedValue({ accepted: true })
    await answerQuestions({
      kind: 'question', sessionId: 's', payload: { questions: [] }, respond: questionRespond,
    } as never, [{ id: 'q', selected: ['继续'] }])
    expect(questionRespond).toHaveBeenCalledWith({ ok: true, value: { sessionId: 's', answer: { answers: [{ id: 'q', selected: ['继续'] }] } } })
  })
  it('never exposes error codes or nested calls, and truncates long tool output', () => {
    const row = toolResultRow({
      kind: 'tool-result', seq: 8, callId: 'root', call: { name: '写入', argsRaw: '{"path":"x"}' },
      content: [{ type: 'text', text: '写入被拒绝' }], isError: true, error: { name: 'Denied', code: 'sandbox-denied' },
      subCalls: [{ callId: 'child', name: '检查路径', argsRaw: '', turn: 1, step: 1, time: 1, callView: null, subCalls: [] }],
    } as never)
    expect(row).toMatchObject({ role: 'tool', text: '没搞定', detail: '写入', content: '写入被拒绝' })
    expect(JSON.stringify(row)).not.toContain('Denied')
    expect(JSON.stringify(row)).not.toContain('检查路径')
    const long = toolResultRow({
      kind: 'tool-result', seq: 9, callId: 'long', call: null,
      content: [{ type: 'text', text: 'x'.repeat(1300) }], isError: false, subCalls: [],
    } as never)
    expect(long).toMatchObject({ text: '搞定', detail: '工具 long' })
  })

  it('names each tool in its own words and shows a short, credential-masked target', () => {
    expect(toolOutcomeKey('read')).toBe('adapter.readNotes')
    expect(toolOutcomeKey('glob')).toBe('adapter.searchedNotes')
    expect(toolOutcomeKey('web_fetch')).toBe('adapter.fetchedWeb')
    expect(toolOutcomeKey('pwsh')).toBe('adapter.done')
    expect(toolRunningKey('grep')).toBe('chat.searchingNotes')
    expect(toolRunningKey('web_search')).toBe('chat.searchingWeb')
    expect(toolRunningKey('pwsh')).toBe('chat.processing')

    expect(toolCallObject('read', '{"path":"正文/001.md"}')).toBe('正文/001.md')
    expect(toolCallObject('grep', '{"pattern":"  主角\\n名字 "}')).toBe('主角 名字')
    expect(toolCallObject('web_search', '{"query":"流年 歌词"}')).toBe('流年 歌词')
    expect(toolCallObject('web_fetch', '{"url":"https://user:secret@www.qupu123.com/jipu/p74090.html?token=1"}')).toBe('www.qupu123.com')
    const masked = toolCallObject('read', JSON.stringify({ path: 'sk-test-1234567890abcdefghij' }))
    expect(masked).toMatch(/^sk-test-\*+$/)
    expect(masked).not.toContain('1234567890')
    expect(toolCallObject('read', '{"path":"' + 'x'.repeat(80) + '"}')).toHaveLength(48)
    expect(toolCallObject('read', 'not json')).toBeUndefined()
    expect(toolCallObject('read', '{"path":"   "}')).toBeUndefined()
    expect(toolCallObject('web_fetch', '{"url":"not a url"}')).toBeUndefined()
    expect(toolCallObject('pwsh', '{"command":"rm"}')).toBeUndefined()
  })
})

describe('turnFailureCopy', () => {
  it('names the cause for every mapped failure group', () => {
    expect(turnFailureCopy('INVALID_CREDENTIAL', 'bad key')).toEqual({ text: '模型服务拒绝了这次请求：API 密钥缺失或无效。到「设置 → 模型」检查这个接口的密钥。' })
    expect(turnFailureCopy('ACCOUNT_TOKEN_INVALID', '')).toEqual({ text: '需要登录 DeepSeek 账号。到「设置 → 模型」登录后重试。' })
    expect(turnFailureCopy('ACCOUNT_SIGNED_OUT', '')).toEqual({ text: '需要登录 DeepSeek 账号。到「设置 → 模型」登录后重试。' })
    expect(turnFailureCopy('QUOTA', '')).toEqual({ text: '模型额度已用完。充值后重试，或到「设置 → 模型」换一个模型。' })
    expect(turnFailureCopy('RATE_LIMIT', 'slow down')).toEqual({ text: '请求太频繁，模型服务暂时拒绝了。稍等一会儿再试。' })
    expect(turnFailureCopy('TRANSPORT', 'econnrefused')).toEqual({ text: '连不上模型服务。检查网络和接口地址后重试。' })
    expect(turnFailureCopy('SERVER', '')).toEqual({ text: '模型服务出错了，稍后再试。' })
    expect(turnFailureCopy('UNKNOWN_MODEL', '')).toEqual({ text: '找不到所选的模型。到「设置 → 模型」重新选择对话模型。' })
    expect(turnFailureCopy('CONTEXT_WINDOW_EXCEEDED', '')).toEqual({ text: '这次请求超出了模型能处理的长度，请重试。' })
    expect(turnFailureCopy('CONTENT_REFUSED', '')).toEqual({ text: '模型拒绝回答这次请求。换个说法再试。' })
    expect(turnFailureCopy('INTERRUPTED', '')).toEqual({ text: '这次请求还没完成，后台服务就退出了，请重试。' })
  })
  it('classifies HTTP status codes by range', () => {
    expect(turnFailureCopy('HTTP_503', 'overloaded')).toEqual({ text: '模型服务出错了，稍后再试。' })
    expect(turnFailureCopy('HTTP_404', '')).toEqual({ text: '找不到所选的模型。到「设置 → 模型」重新选择对话模型。' })
  })
  it('never leaks a detail for mapped codes even when the node carries a message', () => {
    expect(turnFailureCopy('AUTH', '')).toEqual({ text: '模型服务拒绝了这次请求：API 密钥缺失或无效。到「设置 → 模型」检查这个接口的密钥。' })
    expect(turnFailureCopy('MISSING_CREDENTIAL', 'some detail')).toEqual({ text: '模型服务拒绝了这次请求：API 密钥缺失或无效。到「设置 → 模型」检查这个接口的密钥。' })
  })
  it('keeps the sanitized message as detail for unmapped codes', () => {
    expect(turnFailureCopy('HTTP_418', ' teapot ')).toEqual({ text: '写作助手未能完成这次请求，请重试。', detail: 'teapot' })
    expect(turnFailureCopy('WEIRD_CODE', '')).toEqual({ text: '写作助手未能完成这次请求，请重试。', detail: 'WEIRD_CODE' })
  })
  it('truncates long messages and falls back to no detail', () => {
    const copy = turnFailureCopy(undefined, 'x'.repeat(400))
    expect(copy.text).toBe('写作助手未能完成这次请求，请重试。')
    expect(copy.detail).toBe('x'.repeat(299) + '…')
    expect(turnFailureCopy(undefined, '   ')).toEqual({ text: '写作助手未能完成这次请求，请重试。' })
    expect(turnFailureCopy(undefined, undefined)).toEqual({ text: '写作助手未能完成这次请求，请重试。' })
  })
})

describe('DSH deep-view adapter facts', () => {
  it('builds a running-call row with its call id and raw args', () => {
    expect(runningCallRow({ callId: 'call-1', name: 'ask_view', argsRaw: '{"title":"选一个"}' }))
      .toEqual({ id: 'running:call-1', role: 'tool', text: '', toolName: 'ask_view', callId: 'call-1', argsRaw: '{"title":"选一个"}' })
    expect(runningCallRow({ callId: 'call-2', name: 'show_view' }))
      .toEqual({ id: 'running:call-2', role: 'tool', text: '', toolName: 'show_view', callId: 'call-2' })
  })

  it('exposes callId, isError and meta on tool rows, and keeps user source provenance', () => {
    const meta = { owner: 'dsh-deep-view', version: 1, viewId: 'view-1' }
    const source = { kind: 'user', deepView: { owner: 'dsh-deep-view', version: 1, answer: { id: 'view-1', action: 'submit', values: { pick: 'a' } } } }
    const rows = chatRows({ nodes: [
      { kind: 'user', seq: 1, content: [{ type: 'text', text: '画个图' }] },
      { kind: 'tool-result', seq: 2, callId: 'call-1', call: { name: 'show_view', argsRaw: '{}' }, content: [{ type: 'text', text: 'shown' }], meta },
      { kind: 'user', seq: 3, source, content: [{ type: 'text', text: '选了 a' }] },
    ] } as never)
    const user = rows.find((row) => row.id === 'user:1')!
    expect(user).toMatchObject({ role: 'user', text: '画个图' })
    expect(user.source).toBeUndefined()
    const tool = rows.find((row) => row.id === 'tool-result:2')!
    expect(tool).toMatchObject({ role: 'tool', toolName: 'show_view', callId: 'call-1', isError: false, meta })
    const answerUser = rows.find((row) => row.id === 'user:3')!
    expect(answerUser).toMatchObject({ role: 'user', text: '选了 a', source })
  })

  it('attaches a committed answer from the following user message to the awaiting card', () => {
    const answer = { id: 'view-1', action: 'submit', values: { pick: 'a' } }
    const meta = { owner: 'dsh-deep-view', version: 1, viewId: 'view-1', awaitReply: true }
    const rows = chatRows({ nodes: [
      { kind: 'assistant', seq: 1, blocks: [{ kind: 'tool-call', name: 'ask_view', callId: 'call-1', argsRaw: '{}' }] },
      { kind: 'tool-result', seq: 2, callId: 'call-1', call: { name: 'ask_view', argsRaw: '{}' }, content: [{ type: 'text', text: '等待回答' }], meta },
      { kind: 'assistant', seq: 3, blocks: [{ kind: 'tool-call', name: 'show_view', callId: 'call-2', argsRaw: '{}' }] },
      { kind: 'tool-result', seq: 4, callId: 'call-2', call: { name: 'show_view', argsRaw: '{}' }, content: [{ type: 'text', text: '已展示' }], meta: { owner: 'dsh-deep-view', version: 1, viewId: 'view-2', awaitReply: true } },
      { kind: 'user', seq: 5, source: { kind: 'user', deepView: { owner: 'dsh-deep-view', version: 1, answer } }, content: [{ type: 'text', text: '选了 a' }] },
      { kind: 'assistant', seq: 6, blocks: [{ kind: 'tool-call', name: 'show_view', callId: 'call-3', argsRaw: '{}' }] },
      { kind: 'tool-result', seq: 7, callId: 'call-3', call: { name: 'show_view', argsRaw: '{}' }, content: [{ type: 'text', text: '新视图' }], meta: { owner: 'dsh-deep-view', version: 1, viewId: 'view-1', awaitReply: true } },
    ] } as never)
    expect(rows.find((row) => row.id === 'tool-result:2')?.answer).toEqual(answer)
    /* Only the awaiting card whose viewId matches receives the answer; view-2 is untouched. */
    expect(rows.find((row) => row.id === 'tool-result:4')?.answer).toBeUndefined()
    /* Cards after the answer message are out of that answer's scope. */
    expect(rows.find((row) => row.id === 'tool-result:7')?.answer).toBeUndefined()
  })

  it('keeps meta.answer authoritative and ignores answers without an awaiting owner', () => {
    const metaAnswer = { id: 'view-1', action: 'cancel' }
    const userAnswer = { id: 'view-1', action: 'submit' }
    const rows = chatRows({ nodes: [
      { kind: 'tool-result', seq: 1, callId: 'call-1', call: { name: 'ask_view', argsRaw: '{}' }, content: [{ type: 'text', text: '同步回答' }], meta: { owner: 'dsh-deep-view', version: 1, viewId: 'view-1', awaitReply: true, answer: metaAnswer } },
      { kind: 'tool-result', seq: 2, callId: 'call-2', call: { name: 'ask_view', argsRaw: '{}' }, content: [{ type: 'text', text: '非阻塞' }], meta: { owner: 'dsh-deep-view', version: 1, viewId: 'view-2' } },
      { kind: 'user', seq: 3, source: { kind: 'user', deepView: { owner: 'dsh-deep-view', version: 1, answer: { id: 'view-2', action: 'submit', values: {} } } }, content: [{ type: 'text', text: '回答' }] },
    ] } as never)
    expect(rows.find((row) => row.id === 'tool-result:1')?.answer).toBeUndefined()
    expect(rows.find((row) => row.id === 'tool-result:1')?.meta).toMatchObject({ answer: metaAnswer })
    expect(rows.find((row) => row.id === 'tool-result:2')?.answer).toBeUndefined()
    expect(rows.find((row) => row.id === 'tool-result:2')?.meta).not.toHaveProperty('answer')
    /* The answer user message stays visible as a normal user row. */
    expect(rows.find((row) => row.id === 'user:3')?.text).toBe('回答')
  })
})
