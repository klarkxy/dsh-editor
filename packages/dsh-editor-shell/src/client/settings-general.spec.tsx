import {
  isValidElement,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AssistantBotBlock } from './settings-general.tsx'
import { Select } from './select.tsx'
import { Input, Text } from '../ui/index.ts'
import type { ShellContext } from './shared.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useMemo: vi.fn(),
  useSyncExternalStore: vi.fn(),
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
  vi.mocked(useMemo).mockImplementation((factory) => factory())
  vi.mocked(useSyncExternalStore).mockImplementation(((_sub: unknown, getSnap: () => unknown) => getSnap()) as unknown as typeof useSyncExternalStore)
  vi.mocked(useState).mockImplementation(((initial: unknown) => {
    const slot = cursor++
    if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[slot], (next: SetStateAction<unknown>) => {
      slots[slot] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[slot]) : next
    }]
  }) as typeof useState)
}

function fakeScope(initial: { idleRecapMinutes?: unknown; cacheTtlMinutes?: unknown }) {
  let value = { ...initial }
  const set = vi.fn(async (field: string, next: unknown) => {
    value = { ...value, [field]: next }
  })
  return {
    getSnapshot: () => ({ status: 'ready' as const, value, writable: true }),
    subscribe: () => () => {},
    set,
  }
}

beforeEach(() => {
  slots = []
  cursor = 0
  wireHooks()
})

describe('AssistantBotBlock cacheTtlMinutes validation', () => {
  it('refuses persisting invalid cacheTtlMinutes <= idleRecapMinutes and shows inline alert', () => {
    const scope = fakeScope({ idleRecapMinutes: 15, cacheTtlMinutes: 60 })
    const ctx = { configForms: { get: () => scope } } as unknown as ShellContext

    const renderBlock = () => {
      cursor = 0
      return AssistantBotBlock({ ctx })
    }

    let tree = renderBlock()
    let selects = elements(tree).filter((el) => el.type === Select)
    expect(selects).toHaveLength(1)
    expect(elements(tree).some((el) => el.type === Text && el.props.role === 'alert')).toBe(false)

    /* Invalid combo: idle=15, ttl=5 -> refuse scope.set and show inline alert. */
    ;(selects[0]!.props.onChange as (value: string) => void)('5')
    expect(scope.set).not.toHaveBeenCalled()

    tree = renderBlock()
    expect(elements(tree).some((el) => el.type === Text && el.props.role === 'alert')).toBe(true)

    /* Boundary invalid combo: idle=15, ttl=15 -> also refuse scope.set. */
    selects = elements(tree).filter((el) => el.type === Select)
    ;(selects[0]!.props.onChange as (value: string) => void)('15')
    expect(scope.set).not.toHaveBeenCalled()

    /* Valid TTL (0 = never) persists and clears the alert. */
    ;(selects[0]!.props.onChange as (value: string) => void)('0')
    expect(scope.set).toHaveBeenCalledWith('cacheTtlMinutes', 0)

    tree = renderBlock()
    expect(elements(tree).some((el) => el.type === Text && el.props.role === 'alert')).toBe(false)

    /* Editing idle input also clears any prior TTL rejection alert. */
    selects = elements(tree).filter((el) => el.type === Select)
    ;(selects[0]!.props.onChange as (value: string) => void)('5')
    tree = renderBlock()
    expect(elements(tree).some((el) => el.type === Text && el.props.role === 'alert')).toBe(true)

    const input = elements(tree).find((el) => el.type === Input)!
    ;(input.props.onChange as (raw: string) => void)('3')
    tree = renderBlock()
    expect(elements(tree).some((el) => el.type === Text && el.props.role === 'alert')).toBe(false)
  })
})
