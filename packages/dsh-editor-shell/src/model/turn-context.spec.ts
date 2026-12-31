import { describe, expect, it } from 'vitest'
import { EDITOR_TURN_MAX_CHARS, parseProjectContextEnvelope } from 'dsh-editor-workbench/contracts'
import {
  authorRequestText,
  buildEditorTurnEnvelope,
  createTurnBaselineStore,
  diffDocumentChanges,
  normalizeDocumentPath,
  rewriteAuthorRequest,
  sendTurnWithContext,
} from './turn-context.ts'

const doc = (text: string, savedText = text) => ({ path: '正文/001.md', text, savedText })

describe('diffDocumentChanges', () => {
  it('reports replaced, inserted and deleted lines with current line numbers', () => {
    expect(diffDocumentChanges('一\n二\n三\n四\n五', '一\n二改\n三\n新\n四\n五')).toEqual([
      { line: 2, removed: '二', added: '二改' },
      { line: 4, removed: '', added: '新' },
    ])
    expect(diffDocumentChanges('一\n二\n三', '一\n三')).toEqual([{ line: 2, removed: '二', added: '' }])
    expect(diffDocumentChanges('一', '一\n二')).toEqual([{ line: 2, removed: '', added: '二' }])
  })

  it('keeps a trailing deletion on the last existing line', () => {
    expect(diffDocumentChanges('一\n二', '一')).toEqual([{ line: 1, removed: '二', added: '' }])
    expect(diffDocumentChanges('一\n二\n三', '一')).toEqual([{ line: 1, removed: '二\n三', added: '' }])
  })

  it('returns nothing when the text is identical', () => {
    expect(diffDocumentChanges('一\n二', '一\n二')).toEqual([])
    expect(diffDocumentChanges('', '')).toEqual([])
  })

  it('leaves out a blank line added or removed on its own', () => {
    expect(diffDocumentChanges('一\n\n二', '一\n二')).toEqual([])
    expect(diffDocumentChanges('一\n二', '一\n\n二')).toEqual([])
    /* 拆段时整行被替换，空行随改后文本一起给出。 */
    expect(diffDocumentChanges('甲乙', '甲\n\n乙')).toEqual([{ line: 1, removed: '甲乙', added: '甲\n\n乙' }])
  })

  it('keeps a moved paragraph as a deletion plus an insertion', () => {
    expect(diffDocumentChanges('甲\n乙\n丙\n丁', '乙\n丙\n丁\n甲')).toEqual([
      { line: 1, removed: '甲', added: '' },
      { line: 4, removed: '', added: '甲' },
    ])
  })

  it('reports one replaced region when the middle is too large for an exact diff', () => {
    const before = Array.from({ length: 1200 }, (_, index) => `旧${index}`).join('\n')
    const after = Array.from({ length: 1200 }, (_, index) => `新${index}`).join('\n')
    expect(diffDocumentChanges(before, after)).toEqual([{ line: 1, removed: before, added: after }])
  })
})

describe('buildEditorTurnEnvelope', () => {
  it('reports unknown on the first turn and unchanged when nothing moved', () => {
    expect(buildEditorTurnEnvelope({ userRequest: '继续', document: doc('正文') })).toEqual({
      schema: 'dsh-editor.project-context',
      version: 4,
      user_request: '继续',
      active_path: '正文/001.md',
      active_document: { status: 'unknown', unsaved: false },
    })
    expect(buildEditorTurnEnvelope({ userRequest: '继续', document: doc('正文'), baseline: '正文' })?.active_document)
      .toEqual({ status: 'unchanged', unsaved: false })
  })

  it('marks an unsaved buffer and carries the changed lines', () => {
    const envelope = buildEditorTurnEnvelope({ userRequest: '改', document: doc('一\n二改', '一\n二'), baseline: '一\n二' })
    expect(envelope?.active_document).toEqual({
      status: 'changed',
      unsaved: true,
      changes: [{ line: 2, removed: '二', added: '二改' }],
    })
    expect(parseProjectContextEnvelope(JSON.stringify(envelope))).toEqual(envelope)
  })

  it('stays parseable when only a blank line changed', () => {
    const envelope = buildEditorTurnEnvelope({ userRequest: '改', document: doc('一\n二'), baseline: '一\n\n二' })
    expect(envelope?.active_document).toEqual({ status: 'unchanged', unsaved: false })
    expect(parseProjectContextEnvelope(JSON.stringify(envelope))).toEqual(envelope)
  })

  it('normalizes backslashes and refuses paths that cannot travel', () => {
    expect(buildEditorTurnEnvelope({ userRequest: 'x', document: { path: '正文\\001.md', text: '', savedText: '' } })?.active_path)
      .toBe('正文/001.md')
    expect(normalizeDocumentPath('../outside.md')).toBeUndefined()
    expect(normalizeDocumentPath('C:/x.md')).toBeUndefined()
    expect(buildEditorTurnEnvelope({ userRequest: 'x', document: { path: '../outside.md', text: '', savedText: '' } })).toBeUndefined()
  })

  it('cuts an oversized region to the budget and flags it', () => {
    const envelope = buildEditorTurnEnvelope({
      userRequest: 'x',
      document: doc('乙'.repeat(EDITOR_TURN_MAX_CHARS + 100)),
      baseline: '甲',
    })
    expect(envelope?.active_document).toEqual({
      status: 'changed',
      unsaved: false,
      truncated: true,
      changes: [{ line: 1, removed: '', added: '乙'.repeat(EDITOR_TURN_MAX_CHARS) }],
    })
    expect(parseProjectContextEnvelope(JSON.stringify(envelope))).toEqual(envelope)
  })

  it('drops later regions once the budget is used up', () => {
    const before = '甲\n同\n丙'
    const after = `${'乙'.repeat(EDITOR_TURN_MAX_CHARS - 1)}\n同\n丙改`
    expect(buildEditorTurnEnvelope({ userRequest: 'x', document: doc(after), baseline: before })?.active_document).toEqual({
      status: 'changed',
      unsaved: false,
      truncated: true,
      changes: [{ line: 1, removed: '甲', added: '乙'.repeat(EDITOR_TURN_MAX_CHARS - 1) }],
    })
  })
})

describe('createTurnBaselineStore', () => {
  it('compares with the last committed send', () => {
    const store = createTurnBaselineStore()
    const first = store.prepare('w1', '第一轮', doc('一\n二'))
    expect(JSON.parse(first.text)).toMatchObject({ user_request: '第一轮', active_document: { status: 'unknown' } })
    first.commit()

    const second = store.prepare('w1', '第二轮', doc('一\n二改'))
    expect(JSON.parse(second.text).active_document).toMatchObject({
      status: 'changed',
      changes: [{ line: 2, removed: '二', added: '二改' }],
    })
    second.commit()

    expect(JSON.parse(store.prepare('w1', '第三轮', doc('一\n二改')).text).active_document)
      .toEqual({ status: 'unchanged', unsaved: false })
  })

  it('keeps documents and works apart', () => {
    const store = createTurnBaselineStore()
    store.prepare('w1', 'a', doc('甲')).commit()
    const other = store.prepare('w1', 'b', { path: '正文/002.md', text: '乙', savedText: '乙' })
    expect(JSON.parse(other.text).active_document.status).toBe('unknown')
    other.commit()
    expect(JSON.parse(store.prepare('w1', 'c', doc('甲改')).text).active_document.status).toBe('changed')
    expect(JSON.parse(store.prepare('w2', 'd', doc('甲改')).text).active_document.status).toBe('unknown')
  })

  it('sends the plain request without a document or with a path that cannot travel', () => {
    const store = createTurnBaselineStore()
    expect(store.prepare('w1', '只说话').text).toBe('只说话')
    expect(store.prepare('w1', '只说话', { path: 'C:/x.md', text: '', savedText: '' }).text).toBe('只说话')
  })

  it('keeps sending envelopes after a turn that only moved a blank line', () => {
    const store = createTurnBaselineStore()
    store.prepare('w1', '一', doc('一\n\n二')).commit()
    const blank = store.prepare('w1', '二', doc('一\n二'))
    expect(parseProjectContextEnvelope(blank.text)).toBeDefined()
    blank.commit()
    expect(JSON.parse(store.prepare('w1', '三', doc('一\n二改')).text).active_document.changes)
      .toEqual([{ line: 2, removed: '二', added: '二改' }])
  })

  it('evicts the oldest document beyond the per-work limit', () => {
    const store = createTurnBaselineStore()
    for (let index = 0; index < 9; index++) {
      store.prepare('w1', 'x', { path: `正文/${index}.md`, text: 't', savedText: 't' }).commit()
    }
    expect(JSON.parse(store.prepare('w1', 'x', { path: '正文/0.md', text: 't2', savedText: 't2' }).text).active_document.status).toBe('unknown')
    expect(JSON.parse(store.prepare('w1', 'x', { path: '正文/8.md', text: 't2', savedText: 't2' }).text).active_document.status).toBe('changed')
  })
})

describe('sendTurnWithContext', () => {
  const harness = () => {
    const store = createTurnBaselineStore()
    const sent: string[] = []
    let accepted = true
    const send = async (wire: string) => { sent.push(wire); return { ok: accepted } }
    const turn = (userRequest: string, text: string, running = false) => sendTurnWithContext({
      scope: 'w1', userRequest, document: doc(text), running, send, store,
    })
    return { sent, turn, setAccepted: (value: boolean) => { accepted = value } }
  }

  it('advances the baseline only for an accepted send that starts a turn', async () => {
    const { sent, turn, setAccepted } = harness()
    const status = (index: number) => JSON.parse(sent[index]!).active_document

    await turn('一', '甲')
    expect(status(0).status).toBe('unknown')
    await turn('二', '甲改')
    expect(status(1).changes).toEqual([{ line: 1, removed: '甲', added: '甲改' }])

    setAccepted(false)
    await turn('三', '甲再改')
    expect(status(2).changes).toEqual([{ line: 1, removed: '甲改', added: '甲再改' }])
    setAccepted(true)
    await turn('四', '甲再改')
    expect(status(3).changes).toEqual([{ line: 1, removed: '甲改', added: '甲再改' }])

    /* 排队或插话期间不推进：这条消息可能仍被编辑或移除。 */
    await turn('五', '甲三改', true)
    expect(status(4).changes).toEqual([{ line: 1, removed: '甲再改', added: '甲三改' }])
    await turn('六', '甲三改')
    expect(status(5).changes).toEqual([{ line: 1, removed: '甲再改', added: '甲三改' }])
    await turn('七', '甲三改')
    expect(status(6).status).toBe('unchanged')
  })

  it('re-reports the changes of a queued message the author removes', async () => {
    const { sent, turn } = harness()
    await turn('一', '甲')
    await turn('二', '甲改', true)
    await turn('三', '甲改')
    expect(JSON.parse(sent[2]!).active_document.changes).toEqual([{ line: 1, removed: '甲', added: '甲改' }])
  })

  it('sends the plain request when no document is open', async () => {
    const sent: string[] = []
    const result = await sendTurnWithContext({
      scope: 'w1', userRequest: '只说话', running: false,
      send: async (wire) => { sent.push(wire); return { ok: true } },
    })
    expect(sent).toEqual(['只说话'])
    expect(result).toEqual({ ok: true })
  })
})


describe('author request projection', () => {
  it('unwraps the request for display and keeps the context when a queued item is edited', () => {
    const wire = JSON.stringify(buildEditorTurnEnvelope({ userRequest: '原话', document: doc('一\n二改', '一\n二'), baseline: '一\n二' }))
    expect(authorRequestText(wire)).toBe('原话')
    expect(authorRequestText('普通消息')).toBe('普通消息')
    const edited = rewriteAuthorRequest(wire, '改过的话')
    expect(authorRequestText(edited)).toBe('改过的话')
    expect(JSON.parse(edited).active_document.changes).toEqual([{ line: 2, removed: '二', added: '二改' }])
    expect(rewriteAuthorRequest('普通消息', '改过的话')).toBe('改过的话')
  })
})
