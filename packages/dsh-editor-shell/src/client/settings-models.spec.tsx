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
import { ModelPicker, routeKey, type ModelPickerDiagnostics, type ModelPickerState } from './chat-model-picker.tsx'
import { PartnerSetupState } from '../app/assistant/partner-empty.tsx'
import { renderToStaticMarkup } from 'react-dom/server'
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

  it('clears stale partial failures when a subsequent whole catalog refresh fails so only one notice renders (#24)', async () => {
    let response: RpcResult<ModelCatalog> = {
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        routableProviders: ['deepseek'],
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        failures: [{ id: 'openai', name: 'OpenAI', message: 'invalid api key' }],
      },
    }
    const harness = createHarness(async () => response)

    render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    await tick()
    const partialTree = render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    expect(nodes(partialTree, (node) => node.type === Notice)).toHaveLength(1)

    // Subsequent whole catalog failure must replace (not stack alongside) stale partial failures.
    response = { ok: false, error: { message: 'service unreachable' } }
    harness.emit('llm/models-updated')
    await tick()
    const failedTree = render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    const failedNotices = nodes(failedTree, (node) => node.type === Notice)
    expect(failedNotices).toHaveLength(1)
    expect(textContent(failedNotices[0])).toContain('service unreachable')
    expect(textContent(failedNotices[0])).not.toContain('OpenAI: invalid api key')

    // Thrown rejection also clears stale failures cleanly.
    response = {
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        routableProviders: ['deepseek'],
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        failures: [{ id: 'anthropic', name: 'Anthropic', message: 'quota' }],
      },
    }
    harness.emit('llm/models-updated')
    await tick()
    render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    harness.catalog.mockRejectedValueOnce(new Error('socket closed'))
    harness.emit('llm/models-updated')
    await tick()
    const thrownTree = render(() => SettingsChatModelRoute({ ctx: harness.ctx, writingScope: harness.scope }))
    const thrownNotices = nodes(thrownTree, (node) => node.type === Notice)
    expect(thrownNotices).toHaveLength(1)
    expect(textContent(thrownNotices[0])).toContain('socket closed')
    expect(textContent(thrownNotices[0])).not.toContain('Anthropic: quota')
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

  it('surfaces all-provider failure diagnostics when inlineSetup=false instead of generic empty onboarding (#8)', async () => {
    const makeCtx = (catalogResult: RpcResult<ModelCatalog>) => ({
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
        models: { catalog: vi.fn(async () => catalogResult) },
        session: { selectModel: vi.fn() },
        llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
        credentials: { describe: async () => ({ ok: true as const, value: {} }) },
      },
    } as unknown as ShellContext)
    const session = {
      sessionId: 's-fail',
      projections: { faceOf: () => ({ getSnapshot: () => undefined }) },
    } as unknown as SessionFace

    let latestState: ModelPickerState | undefined
    let latestDiag: ModelPickerDiagnostics | undefined
    const recordDiag = (diag: ModelPickerDiagnostics) => { latestDiag = diag }
    const failedCtx = makeCtx({
      ok: true,
      value: {
        default: { provider: 'openai', model: 'gpt-5' },
        groups: [],
        failures: [{ id: 'openai', name: 'OpenAI', message: 'invalid api key' }],
      },
    })
    const renderFailed = () => render(() => ModelPicker({
      ctx: failedCtx,
      session,
      inlineSetup: false,
      onConfigure: () => {},
      onStateChange: (next) => { latestState = next },
      onDiagnosticsChange: recordDiag,
    }))
    renderFailed()
    await tick()
    renderFailed()
    expect(latestState).toBe('unavailable')
    const failedDiag = latestDiag as ModelPickerDiagnostics | undefined
    expect(failedDiag?.state).toBe('unavailable')
    expect(failedDiag?.error).toContain('OpenAI: invalid api key')
    expect(failedDiag?.failures).toHaveLength(1)

    /* PartnerSetupState displays the real provider error instead of generic onboarding body. */
    const setupHtml = renderToStaticMarkup(PartnerSetupState({
      unavailable: true,
      detail: failedDiag?.error,
      onConfigure: () => {},
      onRetry: () => {},
    }))
    expect(setupHtml).toContain('OpenAI: invalid api key')
    expect(setupHtml).not.toContain(t('chat.setupBody'))

    /* Only genuinely empty catalog (zero groups, zero failures, no note) reports 'empty'. */
    slots = []
    cursor = 0
    pendingEffects = []
    mountedEffects.length = 0
    latestState = undefined
    latestDiag = undefined
    const emptyCtx = makeCtx({
      ok: true,
      value: { default: { provider: '', model: '' }, groups: [], failures: [] },
    })
    const renderEmpty = () => render(() => ModelPicker({
      ctx: emptyCtx,
      session,
      inlineSetup: false,
      onConfigure: () => {},
      onStateChange: (next) => { latestState = next },
      onDiagnosticsChange: recordDiag,
    }))
    renderEmpty()
    await tick()
    renderEmpty()
    const emptyDiag = latestDiag as ModelPickerDiagnostics | undefined
    expect(latestState).toBe('empty')
    expect(emptyDiag?.error).toBeUndefined()
  })

  it('adds a synthetic effort option when the session holds a removed explicit reasoningEffort so clearing to default always fires onChange (#9)', async () => {
    let selection: { provider: string; model: string; reasoningEffort?: string } = {
      provider: 'openai',
      model: 'gpt-5',
      reasoningEffort: 'xhigh',
    }
    const catalogData: ModelCatalog = {
      default: { provider: 'openai', model: 'gpt-5' },
      groups: [{
        id: 'openai',
        name: 'OpenAI',
        models: [{
          id: 'gpt-5',
          name: 'GPT-5',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
        }],
      }],
    }
    const selectModel = vi.fn(async (req: { sessionId: string; provider: string; model: string; reasoningEffort?: string }) => {
      selection = {
        provider: req.provider,
        model: req.model,
        ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
      }
      return { ok: true as const, value: { selected: selection } }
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
        models: { catalog: vi.fn(async () => ({ ok: true as const, value: catalogData })) },
        session: { selectModel },
        llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
        credentials: { describe: async () => ({ ok: true as const, value: {} }) },
      },
    } as unknown as ShellContext
    const session = {
      sessionId: 's-stale-effort',
      projections: { faceOf: () => ({ getSnapshot: () => ({ next: selection }) }) },
    } as unknown as SessionFace
    const effortPreference = new EffortPreference()
    effortPreference.remember({ provider: 'openai', model: 'gpt-5' }, 'xhigh')

    const renderPicker = () => render(() => ModelPicker({
      ctx,
      session,
      onConfigure: () => {},
      effortPreference,
    }))
    renderPicker()
    await tick()
    const tree = renderPicker()
    const effortSelect = nodes(tree, (n) => n.type === Select && n.props['aria-label'] === t('chat.reasoning'))[0]!
    expect(effortSelect.props.value).toBe('xhigh')
    const options = effortSelect.props.options as Array<{ value: string; label: string }>
    expect(options.some((opt) => opt.value === 'xhigh')).toBe(true)
    expect(options.some((opt) => opt.value === '')).toBe(true)

    /* Selecting Model default ('') transitions from 'xhigh' -> '' and clears effort. */
    ;(effortSelect.props.onChange as (v: string) => void)('')
    await tick()
    expect(selectModel).toHaveBeenCalledWith({
      sessionId: 's-stale-effort',
      provider: 'openai',
      model: 'gpt-5',
      reasoningEffort: undefined,
    })
    expect(effortPreference.effortFor({ provider: 'openai', model: 'gpt-5' })).toBeUndefined()
  })

  it('prevents a late-resolving effort choice from an older session from overwriting a newer confirmed choice (#12)', async () => {
    let resolveSlow!: (result: RpcResult<{ selected: { provider: string; model: string; reasoningEffort?: string } }>) => void
    const catalogData: ModelCatalog = {
      default: { provider: 'openai', model: 'gpt-5' },
      groups: [{
        id: 'openai',
        name: 'OpenAI',
        models: [{
          id: 'gpt-5',
          name: 'GPT-5',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
        }],
      }],
    }
    const selectModel = vi.fn((req: { sessionId: string; provider: string; model: string; reasoningEffort?: string }) => {
      if (req.sessionId === 's-old') {
        return new Promise<RpcResult<{ selected: { provider: string; model: string; reasoningEffort?: string } }>>((resolve) => {
          resolveSlow = resolve
        })
      }
      return Promise.resolve({
        ok: true as const,
        value: { selected: { provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort } },
      })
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
        models: { catalog: vi.fn(async () => ({ ok: true as const, value: catalogData })) },
        session: { selectModel },
        llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
        credentials: { describe: async () => ({ ok: true as const, value: {} }) },
      },
    } as unknown as ShellContext
    const effortPreference = new EffortPreference()

    const oldSession = {
      sessionId: 's-old',
      projections: { faceOf: () => ({ getSnapshot: () => ({ next: { provider: 'openai', model: 'gpt-5' } }) }) },
    } as unknown as SessionFace
    const renderOld = () => render(() => ModelPicker({
      ctx,
      session: oldSession,
      onConfigure: () => {},
      effortPreference,
    }))
    renderOld()
    await tick()
    const oldTree = renderOld()
    const oldEffortSelect = nodes(oldTree, (n) => n.type === Select && n.props['aria-label'] === t('chat.reasoning'))[0]!
    /* Old session starts choosing 'high', which stays in flight. */
    ;(oldEffortSelect.props.onChange as (v: string) => void)('high')

    /* New session mounts and confirms 'low' first. */
    slots = []
    cursor = 0
    pendingEffects = []
    mountedEffects.length = 0
    const newSession = {
      sessionId: 's-new',
      projections: { faceOf: () => ({ getSnapshot: () => ({ next: { provider: 'openai', model: 'gpt-5' } }) }) },
    } as unknown as SessionFace
    const renderNew = () => render(() => ModelPicker({
      ctx,
      session: newSession,
      onConfigure: () => {},
      effortPreference,
    }))
    renderNew()
    await tick()
    const newTree = renderNew()
    const newEffortSelect = nodes(newTree, (n) => n.type === Select && n.props['aria-label'] === t('chat.reasoning'))[0]!
    ;(newEffortSelect.props.onChange as (v: string) => void)('low')
    await tick()
    expect(effortPreference.effortFor({ provider: 'openai', model: 'gpt-5' })).toBe('low')

    /* Old session's stale 'high' resolves late: must NOT overwrite 'low'! */
    resolveSlow({ ok: true, value: { selected: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } } })
    await tick()
    expect(effortPreference.effortFor({ provider: 'openai', model: 'gpt-5' })).toBe('low')
  })
})
