import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Text } from '../ui/index.ts'
import { Select } from './select.tsx'
import { ModelPicker, routeKey, type ModelPickerDiagnostics } from './chat-model-picker.tsx'
import { EffortPreference } from '../model/effort-preference.ts'
import type { ModelCatalog, SessionFace } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useRef: vi.fn(),
  useMemo: vi.fn(),
  useEffect: vi.fn(),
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
let pendingEffects: Array<{ fn: () => void | (() => void); deps: unknown[] | undefined }> = []
const mountedEffects: Array<{ deps: unknown[] | undefined; cleanup?: () => void } | undefined> = []

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

function wireHooks(): void {
  vi.mocked(useState).mockImplementation(((initial: unknown) => {
    const slot = cursor++
    if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[slot], (next: SetStateAction<unknown>) => {
      slots[slot] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[slot]) : next
    }]
  }) as typeof useState)
  vi.mocked(useRef).mockImplementation(((initial: unknown) => {
    const slot = cursor++
    if (!(slot in slots)) slots[slot] = { current: initial }
    return slots[slot]
  }) as typeof useRef)
  vi.mocked(useMemo).mockImplementation(((factory: () => unknown, deps: unknown[] | undefined) => {
    const slot = cursor++
    const cached = slots[slot] as { deps: unknown[] | undefined; value: unknown } | undefined
    if (!cached || !depsEqual(cached.deps, deps)) slots[slot] = { deps, value: factory() }
    return (slots[slot] as { value: unknown }).value
  }) as typeof useMemo)
  vi.mocked(useEffect).mockImplementation(((fn: () => void | (() => void), deps?: unknown[]) => {
    pendingEffects.push({ fn, deps })
  }) as typeof useEffect)
  vi.mocked(useSyncExternalStore).mockImplementation(((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as unknown as typeof useSyncExternalStore)
}

function runRender<T>(fn: () => T): T {
  cursor = 0
  pendingEffects = []
  const tree = fn()
  const batch = pendingEffects
  for (const [index, eff] of batch.entries()) {
    const previous = mountedEffects[index]
    if (previous !== undefined && depsEqual(previous.deps, eff.deps)) continue
    previous?.cleanup?.()
    const cleanup = eff.fn()
    mountedEffects[index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  }
  mountedEffects.length = batch.length
  return tree
}

function unmount(): void {
  for (const entry of mountedEffects.splice(0)) entry?.cleanup?.()
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  slots = []
  cursor = 0
  pendingEffects = []
  mountedEffects.length = 0
  wireHooks()
})

afterEach(() => {
  unmount()
  vi.restoreAllMocks()
})

describe('ModelPicker diagnostics isolation (#8)', () => {
  it('keeps catalog diagnostics separate from selectModel failures', async () => {
    const partialFailures = [{ id: 'openai', name: 'OpenAI', message: 'invalid key' }]
    let catalogResult: { ok: true; value: ModelCatalog } | { ok: false; error: { message: string } } = {
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{
          id: 'deepseek',
          name: 'DeepSeek',
          models: [
            { id: 'deepseek-chat', name: 'DeepSeek Chat' },
            { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
          ],
        }],
        failures: partialFailures,
      },
    }
    let resolveSelect!: (value: { ok: false; error: { message: string } }) => void
    const selectModel = vi.fn(() => new Promise<{ ok: false; error: { message: string } }>((resolve) => {
      resolveSelect = resolve
    }))
    const catalog = vi.fn(async () => catalogResult)
    let invalidationListener: (() => void) | undefined
    const ctx = {
      remote: {
        $on: vi.fn((_event: string, listener: () => void) => {
          invalidationListener ??= listener
          return () => {}
        }),
        models: { catalog },
        session: { selectModel },
        llm: { listConfigurableProviders: vi.fn(async () => ({ ok: true, value: [] })) },
        credentials: { describe: vi.fn(async () => ({ ok: true, value: {} })) },
      },
      configForms: { describe: vi.fn(() => []) },
    } as unknown as ShellContext
    const session = {
      sessionId: 's-1',
      projections: {
        faceOf: vi.fn(() => ({
          getSnapshot: () => ({ next: { provider: 'deepseek', model: 'deepseek-chat' } }),
          subscribe: () => () => {},
        })),
      },
    } as unknown as SessionFace
    const diagnostics: ModelPickerDiagnostics[] = []
    const pref = new EffortPreference()

    const renderPicker = () => runRender(() => ModelPicker({
      ctx,
      session,
      onConfigure: vi.fn(),
      onDiagnosticsChange: (next) => diagnostics.push(next),
      effortPreference: pref,
    }))

    renderPicker()
    await flush()
    let tree = renderPicker()
    const initialDiag = diagnostics.at(-1)
    expect(initialDiag?.state).toBe('ready')
    expect(initialDiag?.failures).toEqual(partialFailures)
    expect(initialDiag?.error).toContain('OpenAI')

    /* Trigger a model switch whose selectModel fails late. */
    const modelSelect = elements(tree).find((el) => el.type === Select)!
    ;(modelSelect.props.onChange as (next: string) => void)(routeKey('deepseek', 'deepseek-reasoner'))
    resolveSelect({ ok: false, error: { message: 'switch rejected' } })
    await flush()
    tree = renderPicker()

    /* Inline alert shows selectionNote, while onDiagnosticsChange STILL reports only catalog diagnostics. */
    const alertText = elements(tree).find((el) => el.type === Text && el.props.role === 'alert')
    expect(alertText?.props.children).toBe('模型切换未能完成，请重试。')
    const afterFailureDiag = diagnostics.at(-1)
    expect(afterFailureDiag?.state).toBe('ready')
    expect(afterFailureDiag?.error).toContain('OpenAI')
    expect(afterFailureDiag?.error).not.toContain('模型切换未能完成')

    /* Even if catalog refresh later returns an empty catalog with no failures, selectionNote must NOT mark state unavailable. */
    catalogResult = {
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [],
      },
    }
    invalidationListener?.()
    await flush()
    renderPicker()
    const afterEmptyDiag = diagnostics.at(-1)
    expect(afterEmptyDiag?.state).toBe('empty')
    expect(afterEmptyDiag?.error).toBeUndefined()
  })
})
