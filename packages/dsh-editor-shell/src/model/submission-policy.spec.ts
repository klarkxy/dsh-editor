import { describe, expect, it } from 'vitest'
import {
  composerSubmitGesture,
  decodeBusyEnterBehavior,
  extractQueueText,
  parseInboxQueue,
  resolveSubmitMode,
} from './submission-policy.ts'

describe('decodeBusyEnterBehavior', () => {
  it('decodes steer and defaults everything else to queue', () => {
    expect(decodeBusyEnterBehavior({ busyEnter: 'steer' })).toBe('steer')
    expect(decodeBusyEnterBehavior({ busyEnter: 'queue' })).toBe('queue')
    expect(decodeBusyEnterBehavior({ busyEnter: 'invalid' })).toBe('queue')
    expect(decodeBusyEnterBehavior(undefined)).toBe('queue')
  })
})

describe('resolveSubmitMode', () => {
  it('always returns queue when idle regardless of busyEnter or gesture', () => {
    expect(resolveSubmitMode('queue', false, 'enter', false)).toBe('queue')
    expect(resolveSubmitMode('queue', false, 'accelerated', false)).toBe('queue')
    expect(resolveSubmitMode('steer', false, 'enter', false)).toBe('queue')
    expect(resolveSubmitMode('steer', false, 'accelerated', false)).toBe('queue')
  })

  it('uses busyEnter for plain Enter and flips for Cmd/Ctrl+Enter while running', () => {
    expect(resolveSubmitMode('queue', true, 'enter', false)).toBe('queue')
    expect(resolveSubmitMode('queue', true, 'accelerated', false)).toBe('steer')
    expect(resolveSubmitMode('steer', true, 'enter', false)).toBe('steer')
    expect(resolveSubmitMode('steer', true, 'accelerated', false)).toBe('queue')
  })

  it('never submits while IME composition is active', () => {
    expect(resolveSubmitMode('queue', false, 'enter', true)).toBeNull()
    expect(resolveSubmitMode('queue', true, 'enter', true)).toBeNull()
    expect(resolveSubmitMode('queue', true, 'accelerated', true)).toBeNull()
    expect(resolveSubmitMode('steer', true, 'enter', true)).toBeNull()
    expect(resolveSubmitMode('steer', true, 'accelerated', true)).toBeNull()
  })
})

describe('composerSubmitGesture', () => {
  it('maps plain Enter to enter and Cmd/Ctrl+Enter to accelerated', () => {
    expect(composerSubmitGesture({ key: 'Enter' })).toBe('enter')
    expect(composerSubmitGesture({ key: 'Enter', ctrlKey: true })).toBe('accelerated')
    expect(composerSubmitGesture({ key: 'Enter', metaKey: true })).toBe('accelerated')
  })

  it('blocks Shift+Enter, Alt+Enter, combined Ctrl+Meta, repeats, and non-Enter keys', () => {
    expect(composerSubmitGesture({ key: 'Enter', shiftKey: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', shiftKey: true, ctrlKey: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', altKey: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', ctrlKey: true, metaKey: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', repeat: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'a' })).toBeNull()
  })

  it('never submits during Chinese IME composition (isComposing or keyCode 229)', () => {
    expect(composerSubmitGesture({ key: 'Enter', isComposing: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', keyCode: 229 })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', ctrlKey: true, isComposing: true })).toBeNull()
    expect(composerSubmitGesture({ key: 'Enter', metaKey: true, keyCode: 229 })).toBeNull()
  })
})

describe('extractQueueText and parseInboxQueue', () => {
  it('marks pure text content editable and mixed attachment content non-editable', () => {
    expect(extractQueueText([{ type: 'text', text: '继续写下一段' }])).toEqual({
      text: '继续写下一段',
      editable: true,
    })
    expect(extractQueueText([
      { type: 'text', text: '看这张图' },
      { type: 'image', attachment: { attachmentId: 'img-1' } },
    ])).toEqual({
      text: '看这张图',
      editable: false,
    })
    expect(extractQueueText([])).toEqual({ text: '', editable: false })
  })

  it('reconciles durable next-turn/next-step rows with pendingSubmissions echoes', () => {
    const parsed = parseInboxQueue(
      {
        'next-turn': [
          { id: 'm-1', content: [{ type: 'text', text: '排队消息一' }], source: { kind: 'user', rpcId: 'req-1' } },
          { id: 'm-2', content: [{ type: 'text', text: '已进入正文' }], source: { kind: 'user', rpcId: 'req-tx' } },
        ],
        'next-step': [
          { id: 'm-3', content: [{ type: 'text', text: '插话指令' }], source: { kind: 'user', rpcId: 'req-steer' } },
        ],
      },
      [
        { requestId: 'req-1', placement: 'queued', text: '排队消息一' },
        { requestId: 'req-tx', placement: 'transcript', text: '已进入正文' },
        { requestId: 'req-steer', placement: 'steering', text: '插话指令' },
        { requestId: 'req-pending', placement: 'queued', text: '尚未落盘的回显' },
      ],
    )

    expect(parsed.durableQueued).toEqual([
      { id: 'm-1', placement: 'queued', text: '排队消息一', editable: true, rpcId: 'req-1' },
    ])
    expect(parsed.durableSteering).toEqual([
      { id: 'm-3', placement: 'steering', text: '插话指令', editable: true, rpcId: 'req-steer' },
    ])
    expect(parsed.pendingEchoes).toEqual([
      { requestId: 'req-pending', placement: 'queued', text: '尚未落盘的回显' },
    ])
  })

  it('shows the author request of an envelope while keeping the wire text for edits', () => {
    const wire = JSON.stringify({
      schema: 'dsh-editor.project-context',
      version: 4,
      user_request: '排队消息',
      active_path: '正文/001.md',
      active_document: { status: 'unchanged', unsaved: false },
    })
    const parsed = parseInboxQueue(
      {
        'next-turn': [{ id: 'm-1', content: [{ type: 'text', text: wire }], source: { kind: 'user', rpcId: 'req-1' } }],
        'next-step': [{ id: 'm-2', content: [{ type: 'text', text: wire }], source: { kind: 'user', rpcId: 'req-2' } }],
      },
      [{ requestId: 'req-pending', placement: 'queued', text: wire }],
    )

    expect(parsed.durableQueued).toEqual([
      { id: 'm-1', placement: 'queued', text: '排队消息', editable: true, wire, rpcId: 'req-1' },
    ])
    expect(parsed.durableSteering).toEqual([
      { id: 'm-2', placement: 'steering', text: '排队消息', editable: true, wire, rpcId: 'req-2' },
    ])
    expect(parsed.pendingEchoes).toEqual([
      { requestId: 'req-pending', placement: 'queued', text: '排队消息' },
    ])
  })
})
