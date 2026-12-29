import {
  isValidElement,
  useEffect,
  useState,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Button, Input, Notice } from '../ui/index.ts'
import { ChatQueueSection } from './chat-history.tsx'
import type { EditorRemote } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useEffect: vi.fn(),
}))

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}

let slots: unknown[] = []
let cursor = 0

function wireHooks(): void {
  vi.mocked(useState).mockImplementation(((initial: unknown) => {
    const slot = cursor++
    if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[slot], (next: SetStateAction<unknown>) => {
      slots[slot] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[slot]) : next
    }]
  }) as typeof useState)
  vi.mocked(useEffect).mockImplementation(() => {})
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  slots = []
  cursor = 0
  wireHooks()
})

describe('ChatQueueSection actions', () => {
  it('supports inline edit (with IME-safe Enter), steer, remove, resume, and surfaces action errors', async () => {
    const updateQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const resumeQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const ctx = {
      remote: { session: { updateQueue, resumeQueue } } as unknown as EditorRemote,
    } as ShellContext
    const durableQueued = [
      { id: 'item-1', placement: 'queued' as const, text: '原排队内容', editable: true },
    ]

    const renderSection = (running: boolean) => {
      cursor = 0
      return ChatQueueSection({
        ctx,
        sessionId: 'session-1',
        running,
        durableQueued,
        durableSteering: [],
        isNewMessage: () => false,
      })
    }

    let tree = renderSection(true)
    const editBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!
    ;(editBtn.props.onClick as () => void)()

    tree = renderSection(true)
    const input = elements(tree).find((el) => el.type === Input && el.props['data-testid'] === 'dsh-chat-queue-input')!
    ;(input.props.onChange as (val: string) => void)('修改后的排队内容')
    tree = renderSection(true)

    /* IME Enter must not submit the inline edit. */
    const inputAfterEdit = elements(tree).find((el) => el.type === Input && el.props['data-testid'] === 'dsh-chat-queue-input')!
    const preventDefault = vi.fn()
    ;(inputAfterEdit.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      preventDefault,
      nativeEvent: { isComposing: true, keyCode: 229 },
    })
    expect(updateQueue).not.toHaveBeenCalled()

    /* Save button commits the edited text via session.updateQueue. */
    const saveBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-save')!
    ;(saveBtn.props.onClick as () => void)()
    await flush()
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-1',
      itemId: 'item-1',
      action: { kind: 'edit', content: [{ type: 'text', text: '修改后的排队内容' }] },
    })

    /* Steer & remove invoke updateQueue with the right action kinds. */
    tree = renderSection(true)
    const steerBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-steer')!
    ;(steerBtn.props.onClick as () => void)()
    await flush()
    expect(updateQueue).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      itemId: 'item-1',
      action: { kind: 'steer' },
    })

    tree = renderSection(true)
    const removeBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-remove')!
    ;(removeBtn.props.onClick as () => void)()
    await flush()
    expect(updateQueue).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      itemId: 'item-1',
      action: { kind: 'remove' },
    })

    /* When idle with queued items, resume button calls resumeQueue and surfaces failure notice on error. */
    resumeQueue.mockResolvedValueOnce({ ok: false as const, error: { code: 'failed', message: 'nope' } } as never)
    tree = renderSection(false)
    const resumeBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-resume')!
    ;(resumeBtn.props.onClick as () => void)()
    await flush()
    expect(resumeQueue).toHaveBeenCalledWith({ sessionId: 'session-1' })

    tree = renderSection(false)
    const errorNotice = elements(tree).find((el) => el.type === Notice && el.props.tone === 'danger')
    expect(errorNotice?.props.title).toBe('队列操作未能完成，请重试。')
  })
})
