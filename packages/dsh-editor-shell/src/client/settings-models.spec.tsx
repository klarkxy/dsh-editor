import {
  isValidElement,
  useCallback,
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
import type { ModelCatalog, RpcResult, SessionFace, SettingsScope } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'
import { DEFAULT_WRITING_PREFERENCES, type WritingPreferences } from '../writing-settings.tsx'
import { Button, Notice } from '../ui/index.ts'
import { Select } from './select.tsx'
import { SettingsChatModelRoute } from './settings-models.tsx'
import { ModelPicker, routeKey } from './chat-model-picker.tsx'
import { MODEL_CATALOG_REMOTE_EVENTS } from './settings-models-state.ts'
import { EffortPreference } from '../model/effort-preference.ts'
import { resetLocaleForTests, t } from '../i18n/index.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useRef: vi.fn(),
  useMemo: vi.fn(),
  useCallback: vi.fn(),
  useEffect: vi.fn(),
  useSyncExternalStore: vi.fn(),
}))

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
    const index = cursor++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[index], (next: SetStateAction<unknown>) => {
      slots[index] = typeof next === 'function' ? (next as (previous: unknown) => unknown)(slots[index]) : next
    }]
  }) as typeof useState)

  vi.mocked(useRef).mockImplementation(((initial: unknown) => {
    const index = cursor++
    if (!(index in slots)) slots[index] = { current: initial }
    return slots[index]
  }) as typeof useRef)

  vi.mocked(useMemo).mockImplementation(((factory: () => unknown, deps: unknown[] | undefined) => {
    const index = cursor++
    const slot = slots[index] as { deps: unknown[] | undefined; value: unknown } | undefined
    if (!slot || !depsEqual(slot.deps, deps)) slots[index] = { deps, value: factory() }
    return (slots[index] as { value: unknown }).value
  }) as typeof useMemo)

  vi.mocked(useCallback).mockImplementation(((fn: unknown, deps: unknown[] | undefined) => {
    const index = cursor++
    const slot = slots[index] as { deps: unknown[] | undefined; value: unknown } | undefined
    if (!slot || !depsEqual(slot.deps, deps)) slots[index] = { deps, value: fn }
    return (slots[index] as { value: unknown }).value
  }) as typeof useCallback)

  vi.mocked(useEffect).mockImplementation(((fn: () => void | (() => void), deps?: unknown[]) => {
    pendingEffects.push({ fn, deps })
  }) as typeof useEffect)

  vi.mocked(useSyncExternalStore).mockImplementation(((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as unknown as typeof useSyncExternalStore)
}

function render(fn: () => ReactNode): ReactNode {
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

function nodes(tree: ReactNode, predicate: (node: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(tree)) return tree.flatMap((child) => nodes(child, predicate))
  if (!isValidElement<Record<string, unknown>>(tree)) return []
  const self = predicate(tree) ? [tree] : []
  if (typeof tree.type === 'function' && tree.type.name === 'CatalogDiagnostics') {
    const rendered = (tree.type as (props: Record<string, unknown>) => ReactNode)(tree.props)
    return [...self, ...nodes(rendered, predicate)]
  }
  return [...self, ...nodes(tree.props.children as ReactNode, predicate)]
}

function textContent(tree: ReactNode): string {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textContent).join('')
  if (!isValidElement<Record<string, unknown>>(tree)) return ''
  return textContent(tree.props.children as ReactNode)
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  slots = []
  cursor = 0
  pendingEffects = []
  mountedEffects.length = 0
  vi.clearAllMocks()
  wireHooks()
})

afterEach(() => {
  unmount()
  resetLocaleForTests()
})

describe('SettingsChatModelRoute catalog migration & diagnostics', () => {
  function createHarness(catalogImpl: () => Promise<RpcResult<ModelCatalog>>) {
    const listeners = new Map<string, Set<() => void>>()
    const catalog = vi.fn(catalogImpl)
    const ctx = {
      connection: { rpc: { call: vi.fn() } },
      remote: {
        $on: vi.fn((event: string, listener: () => void) => {
          const group = listeners.get(event) ?? new Set()
          listeners.set(event, group)
          group.add(listener)
          return () => group.delete(listener)
        }),
        models: { catalog },
      },
      on: vi.fn((event: string, listener: () => void) => {
        const group = listeners.get(event) ?? new Set()
        listeners.set(event, group)
        group.add(listener)
        return () => group.delete(listener)
      }),
    } as unknown as ShellContext
    const scope = {
      getSnapshot: () => ({ status: 'ready' as const, value: DEFAULT_WRITING_PREFERENCES, revision: 1, writable: true }),
      subscribe: () => () => {},
      mutate: vi.fn(async () => true),
    } as unknown as SettingsScope<WritingPreferences>
    return {
      ctx,
      scope,
      catalog,
      emit: (event: string) => { for (const fn of listeners.get(event) ?? []) fn() },
      subscribedEvents: () => [...listeners.keys()],
    }
  }

  it('loads via remote.models.catalog(), subscribes to all invalidation events, and surfaces errors and partial failures', async () => {
    let response: RpcResult<ModelCatalog> = { ok: false, error: { message: 'gateway timeout' } }
    const harness = createHarness(async () => response)

    render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    await tick()
    const errorTree = render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    expect(harness.catalog).toHaveBeenCalledTimes(1)
    for (const event of [...MODEL_CATALOG_REMOTE_EVENTS, 'connection/reset']) {
      expect(harness.subscribedEvents()).toContain(event)
    }
    const notices = nodes(errorTree, (node) => node.type === Notice)
    expect(notices.some((node) => textContent(node).includes('gateway timeout'))).toBe(true)

    // Clicking Retry reloads and shows partial provider failures cleanly.
    response = {
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        routableProviders: ['deepseek'],
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        failures: [{ id: 'openai', name: 'OpenAI', message: 'invalid api key' }],
      },
    }
    const retryBtn = nodes(notices[0]!.props.action as ReactNode, (node) => node.type === Button)[0]!
    ;(retryBtn.props.onClick as () => void)()
    await tick()
    const partialTree = render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    expect(harness.catalog).toHaveBeenCalledTimes(2)
    const partialNotices = nodes(partialTree, (node) => node.type === Notice)
    expect(partialNotices.some((node) => textContent(node).includes('OpenAI: invalid api key'))).toBe(true)

    // Emitting llm/models-updated and credentials/record-updated refreshes the catalog.
    harness.emit('llm/models-updated')
    await tick()
    harness.emit('credentials/record-updated')
    await tick()
    expect(harness.catalog).toHaveBeenCalledTimes(4)
  })
})

describe('ModelPicker catalog migration, failures, and EffortPreference memory', () => {
  it('remembers confirmed explicit effort across model switches, clears on default, and ignores failed selects', async () => {
    let selection: { provider: string; model: string; reasoningEffort?: string } = { provider: 'openai', model: 'gpt-5' }
    const catalogData: ModelCatalog = {
      default: { provider: 'openai', model: 'gpt-5' },
      routableProviders: ['openai', 'deepseek'],
      groups: [
        {
          id: 'openai',
          name: 'OpenAI',
          models: [{
            id: 'gpt-5',
            name: 'GPT-5',
            reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
          }],
        },
        {
          id: 'deepseek',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        },
      ],
      failures: [{ id: 'anthropic', name: 'Anthropic', message: 'rate limited' }],
    }
    const catalog = vi.fn(async () => ({ ok: true as const, value: catalogData }))
    let selectResult: RpcResult<{ selected: typeof selection }> = { ok: true, value: { selected: selection } }
    const selectModel = vi.fn(async (req: { sessionId: string; provider: string; model: string; reasoningEffort?: string }) => {
      if (selectResult.ok) {
        selection = {
          provider: req.provider,
          model: req.model,
          ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
        }
        return { ok: true as const, value: { selected: selection } }
      }
      return selectResult
    })
    const ctx = {
      configForms: {
        describe: () => ({
          ensure: async () => {},
          subscribe: () => () => {},
          getSnapshot: () => ({ status: 'ready' as const, error: null, view: { writable: true, hasDocument: true, namespaces: [] } }),
          acceptView: () => {},
        }),
      },
      settingsSchema: { rehydrate: (v: unknown) => v, nodeAtPath: () => undefined, getPath: () => undefined, hasPath: () => false },
      remote: {
        $on: () => () => {},
        models: { catalog },
        session: { selectModel },
        llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
        credentials: { describe: async () => ({ ok: true as const, value: {} }) },
      },
    } as unknown as ShellContext
    const session = {
      sessionId: 's-1',
      projections: { faceOf: () => ({ getSnapshot: () => ({ next: selection }) }) },
    } as unknown as SessionFace
    const effortPreference = new EffortPreference()

    const renderPicker = () => render(() => ModelPicker({
      ctx,
      session,
      onConfigure: () => {},
      effortPreference,
    }))

    renderPicker()
    await tick()
    let tree = renderPicker()

    // Partial failure notice is surfaced with Retry.
    expect(nodes(tree, (n) => n.type === Notice).some((n) => textContent(n).includes('Anthropic: rate limited'))).toBe(true)

    const modelSelect = () => nodes(tree, (n) => n.type === Select && n.props['aria-label'] === t('chat.chooseModel'))[0]!
    const effortSelect = () => nodes(tree, (n) => n.type === Select && n.props['aria-label'] === t('chat.reasoning'))[0]!

    // 1. User picks explicit effort 'high' on openai/gpt-5 -> remembered on ok: true.
    ;(effortSelect().props.onChange as (v: string) => void)('high')
    await tick()
    tree = renderPicker()
    expect(selectModel).toHaveBeenLastCalledWith({ sessionId: 's-1', provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' })
    expect(effortPreference.effortFor({ provider: 'openai', model: 'gpt-5' })).toBe('high')

    // 2. Failed effort change leaves memory untouched.
    selectResult = { ok: false, error: { message: 'failed' } }
    ;(effortSelect().props.onChange as (v: string) => void)('low')
    await tick()
    tree = renderPicker()
    expect(effortPreference.effortFor({ provider: 'openai', model: 'gpt-5' })).toBe('high')

    // 3. Switch to deepseek/deepseek-chat (no efforts), then switch back to openai/gpt-5 -> 'high' re-attaches!
    selectResult = { ok: true, value: { selected: selection } }
    ;(modelSelect().props.onChange as (v: string) => void)(routeKey('deepseek', 'deepseek-chat'))
    await tick()
    tree = renderPicker()
    expect(selectModel).toHaveBeenLastCalledWith({ sessionId: 's-1', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: undefined })

    ;(modelSelect().props.onChange as (v: string) => void)(routeKey('openai', 'gpt-5'))
    await tick()
    tree = renderPicker()
    expect(selectModel).toHaveBeenLastCalledWith({ sessionId: 's-1', provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' })

    // 4. Choosing Model default ('') clears the remembered effort explicitly.
    ;(effortSelect().props.onChange as (v: string) => void)('')
    await tick()
    tree = renderPicker()
    expect(selectModel).toHaveBeenLastCalledWith({ sessionId: 's-1', provider: 'openai', model: 'gpt-5', reasoningEffort: undefined })
    expect(effortPreference.effortFor({ provider: 'openai', model: 'gpt-5' })).toBeUndefined()
  })
})
