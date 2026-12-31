import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { AssistantBotBlock } from './settings-general.tsx'
import { Select } from './select.tsx'
import type { ShellContext } from './shared.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}))

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}

function renderBlock(writable: boolean, cacheTtlMinutes = 60) {
  const set = vi.fn(async () => {})
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { cacheTtlMinutes }, writable }),
    subscribe: () => () => {}, set,
  }
  const ctx = { configForms: { get: () => scope } } as unknown as ShellContext
  const selects = elements(AssistantBotBlock({ ctx })).filter((el) => el.type === Select)
  expect(selects).toHaveLength(1)
  const { onChange, disabled, options, value } = selects[0]!.props
  return { set, disabled, options, value, change: onChange as (value: string) => void }
}

describe('AssistantBotBlock', () => {
  it.each([[0, '永不失效'], [5, '5 分钟'], [75, '75 分钟'], [120, '2 小时']] as const)('shows a saved TTL of %i minutes', (minutes, label) => {
    const { value, options } = renderBlock(true, minutes)
    expect(value).toBe(String(minutes))
    expect(options).toContainEqual({ value, label })
  })

  it('writes only the cache lifetime, including short and unlimited durations', () => {
    const { set, change } = renderBlock(true)
    change('5')
    change('15')
    change('0')
    change('bad')
    expect(set.mock.calls).toEqual([['cacheTtlMinutes', 5], ['cacheTtlMinutes', 15], ['cacheTtlMinutes', 0]])
  })

  it('respects a read-only scope', () => {
    const { set, change, disabled } = renderBlock(false)
    expect(disabled).toBe(true)
    change('5')
    expect(set).not.toHaveBeenCalled()
  })
})
