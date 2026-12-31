import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ConnectorAccountDisplay,
  ConnectorAccountEntry,
  ConnectorAccountsView,
  RpcResult,
} from '../dsh-compat.ts'
import { resetLocaleForTests, setLocale, t } from '../i18n/index.ts'
import {
  CONNECTOR_CATALOG,
  CONNECTOR_PACKAGE_NAMES,
  ConnectorsStore,
  DSH_RELEASE_VERSION,
  authorizationUrlOpenable,
  connectorActionConfirmation,
  connectorActionRequest,
  connectorAccountFor,
  connectorBundleState,
  connectorIdOf,
  connectorInstallSpec,
  connectorPhasePresentation,
  connectorRowsOf,
  localizedText,
  type ConnectorAccountsApi,
} from './settings-connectors-store.ts'

afterEach(() => {
  resetLocaleForTests()
})

function makeEntry(
  display: Partial<ConnectorAccountDisplay> = {},
  rest: Partial<ConnectorAccountEntry> = {},
): ConnectorAccountEntry {
  return {
    key: 'notion',
    packageName: '@deepseek-ai/dsh-notion',
    copy: {
      title: { zh: 'Notion 账号', en: 'Notion account' },
      hint: { zh: '在官网完成授权。', en: 'Authorize on the website.' },
      activation: { title: { zh: 'Notion', en: 'Notion' }, body: { zh: '', en: '' }, connect: { zh: '连接', en: 'Connect' } },
    },
    display: {
      phase: 'disconnected',
      status: { zh: '未连接', en: 'Not connected' },
      buttons: [
        { label: { zh: '连接', en: 'Connect' }, command: { kind: 'start', operation: 'connect' }, variant: 'primary' },
      ],
      notes: [],
      ...display,
    },
    ...rest,
  }
}

function createFakeStream() {
  const queue: Array<IteratorResult<ConnectorAccountsView>> = []
  const waiters: Array<{
    resolve: (r: IteratorResult<ConnectorAccountsView>) => void
    reject: (err: unknown) => void
  }> = []
  let closed = false
  const dispose = vi.fn(() => {
    closed = true
    while (waiters.length > 0) waiters.shift()!.resolve({ value: undefined as never, done: true })
  })
  const push = (view: ConnectorAccountsView) => {
    if (closed) return
    const waiter = waiters.shift()
    if (waiter) waiter.resolve({ value: view, done: false })
    else queue.push({ value: view, done: false })
  }
  const fail = (err: unknown) => {
    closed = true
    const waiter = waiters.shift()
    if (waiter) waiter.reject(err)
  }
  const handle: AsyncIterable<ConnectorAccountsView> & { dispose(): void } = {
    dispose,
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve(queue.shift()!)
          if (closed) return Promise.resolve({ value: undefined as never, done: true })
          return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
        },
        return() {
          dispose()
          return Promise.resolve({ value: undefined as never, done: true })
        },
      }
    },
  }
  return { handle, push, fail, dispose }
}

function makeApi(stream = createFakeStream()) {
  const watch = vi.fn(() => stream.handle)
  const start = vi.fn(async (_key: string, _operation: string): Promise<RpcResult<string>> => ({ ok: true, value: 'op-1' }))
  const cancel = vi.fn(async (_key: string, _id: string): Promise<RpcResult<void>> => ({ ok: true, value: undefined }))
  const api: ConnectorAccountsApi = { watch, start, cancel }
  return { api, watch, start, cancel, stream }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('connector catalog projection', () => {
  it('lists exactly the three hosted-MCP connectors in display order with catalog metadata', () => {
    expect(CONNECTOR_CATALOG.map((item) => item.packageName)).toEqual([...CONNECTOR_PACKAGE_NAMES])
    expect(CONNECTOR_CATALOG.map((item) => item.id)).toEqual(['notion', 'tencent-docs', 'linear'])
    for (const item of CONNECTOR_CATALOG) {
      expect(item.icon.startsWith('data:image/svg+xml')).toBe(true)
      expect(localizedText(item.title, 'zh').length).toBeGreaterThan(0)
      expect(localizedText(item.description, 'en').length).toBeGreaterThan(0)
    }
    expect(localizedText(CONNECTOR_CATALOG[1]!.title, 'zh')).toBe('腾讯文档')
    expect(localizedText(CONNECTOR_CATALOG[1]!.title, 'en')).toBe('Tencent Docs')
    expect(localizedText(CONNECTOR_CATALOG[0]!.title, 'en')).toBe('Notion')
  })

  it('derives stable ids and release-pinned install specs', () => {
    expect(connectorIdOf('@deepseek-ai/dsh-tencent-docs')).toBe('tencent-docs')
    expect(connectorIdOf('custom')).toBe('custom')
    expect(DSH_RELEASE_VERSION).toBe('0.4.0-rc.1')
    expect(connectorInstallSpec('@deepseek-ai/dsh-notion')).toBe('@deepseek-ai/dsh-notion@0.4.0-rc.1')
    expect(connectorInstallSpec('@deepseek-ai/dsh-linear', '1.2.3')).toBe('@deepseek-ai/dsh-linear@1.2.3')
  })

  it('picks the active locale with English fallback for localized text', () => {
    expect(localizedText('plain', 'zh')).toBe('plain')
    expect(localizedText({ zh: '中文', en: 'English' }, 'zh')).toBe('中文')
    expect(localizedText({ zh: '中文', en: 'English' }, 'en')).toBe('English')
    expect(localizedText({ zh: '中文' }, 'en')).toBe('中文')
    expect(localizedText({ de: 'Deutsch' }, 'en')).toBe('Deutsch')
    expect(localizedText(undefined, 'en')).toBe('')
    expect(localizedText({ zh: '  ', en: 'Fallback' }, 'zh')).toBe('Fallback')
  })
})

describe('connector bundle and account projection', () => {
  const bundles = [
    { name: '@deepseek-ai/dsh-notion', installed: true, enabled: true },
    { name: '@deepseek-ai/dsh-tencent-docs', installed: true, enabled: false },
  ]

  it('projects missing, installed and enabled bundle states', () => {
    expect(connectorBundleState(bundles, '@deepseek-ai/dsh-notion')).toBe('enabled')
    expect(connectorBundleState(bundles, '@deepseek-ai/dsh-tencent-docs')).toBe('installed')
    expect(connectorBundleState(bundles, '@deepseek-ai/dsh-linear')).toBe('missing')
    expect(connectorBundleState([{ name: '@deepseek-ai/dsh-linear', installed: false, enabled: true }], '@deepseek-ai/dsh-linear')).toBe('missing')
  })

  it('matches accounts by packageName, not by key', () => {
    const entry = makeEntry({}, { key: 'notion-account', packageName: '@deepseek-ai/dsh-notion' })
    expect(connectorAccountFor([entry], '@deepseek-ai/dsh-notion')).toBe(entry)
    expect(connectorAccountFor([entry], '@deepseek-ai/dsh-notion-extra')).toBeUndefined()
    expect(connectorAccountFor([], '@deepseek-ai/dsh-notion')).toBeUndefined()
  })

  it('projects rows in catalog order with per-row busy, errors, toggles and no account yet', () => {
    const enabledNoAccount = connectorRowsOf(bundles, [])
    expect(enabledNoAccount.map((row) => [row.catalog.id, row.bundleState])).toEqual([
      ['notion', 'enabled'],
      ['tencent-docs', 'installed'],
      ['linear', 'missing'],
    ])
    expect(enabledNoAccount[0]!.account).toBeUndefined()
    expect(enabledNoAccount[0]!.busy).toBe(false)

    const entry = makeEntry({}, { key: 'notion' })
    const rows = connectorRowsOf(bundles, [entry], {
      busy: { notion: true },
      errors: { notion: 'authorization failed' },
      toggles: { '@deepseek-ai/dsh-tencent-docs': { busy: true, error: 'toggle failed' } },
    })
    expect(rows[0]).toMatchObject({ account: entry, busy: true, error: 'authorization failed', toggleBusy: false })
    expect(rows[1]).toMatchObject({ toggleBusy: true, toggleError: 'toggle failed' })
    expect(rows[2]).toMatchObject({ bundleState: 'missing', toggleBusy: false })
  })
})

describe('connector action dispatch mapping', () => {
  const entry = makeEntry({
    buttons: [
      { label: { zh: '连接', en: 'Connect' }, command: { kind: 'start', operation: 'connect' } },
      { label: { zh: '退出', en: 'Sign out' }, command: { kind: 'start', operation: 'sign-out' } },
      { label: { zh: '重试', en: 'Retry' }, command: { kind: 'start', operation: 'retry' } },
      { label: { zh: '取消', en: 'Cancel' }, command: { kind: 'cancel' } },
      { label: { zh: '打开', en: 'Open' }, command: { kind: 'open' } },
    ],
  }, { operation: { id: 'op-7', authorizationUrl: 'https://auth.example/start' } })

  it('maps connect, sign-out and retry onto connectorAccounts.start', () => {
    expect(connectorActionRequest('notion', { kind: 'start', operation: 'connect' }, entry))
      .toEqual({ kind: 'start', key: 'notion', operation: 'connect' })
    expect(connectorActionRequest('notion', { kind: 'start', operation: 'sign-out' }, entry))
      .toEqual({ kind: 'start', key: 'notion', operation: 'sign-out' })
    expect(connectorActionRequest('notion', { kind: 'start', operation: 'retry' }, entry))
      .toEqual({ kind: 'start', key: 'notion', operation: 'retry' })
  })

  it('maps cancel onto the in-flight operation id and open onto the authorization URL', () => {
    expect(connectorActionRequest('notion', { kind: 'cancel' }, entry))
      .toEqual({ kind: 'cancel', key: 'notion', id: 'op-7' })
    expect(connectorActionRequest('notion', { kind: 'cancel' }, { operation: undefined })).toBeUndefined()
    expect(connectorActionRequest('notion', { kind: 'open' }, entry))
      .toEqual({ kind: 'open', url: 'https://auth.example/start' })
    expect(connectorActionRequest('notion', { kind: 'open' }, { operation: undefined }))
      .toEqual({ kind: 'open' })
  })

  it('requires a confirmation before sign-out and prefers view-model copy', () => {
    const fallback = connectorActionConfirmation(entry, { kind: 'start', operation: 'sign-out' }, 'zh')
    expect(fallback).toMatchObject({ title: t('connectors.signOutConfirmTitle'), label: t('connectors.signOutConfirmLabel') })
    expect(fallback?.body).toContain('Notion 账号')
    expect(connectorActionConfirmation(entry, { kind: 'start', operation: 'connect' }, 'zh')).toBeNull()
    expect(connectorActionConfirmation(entry, { kind: 'cancel' }, 'zh')).toBeNull()

    const withCopy = makeEntry({
      buttons: [{
        label: { zh: '退出', en: 'Sign out' },
        command: { kind: 'start', operation: 'sign-out' },
        confirm: {
          title: { zh: '确认退出', en: 'Confirm sign out' },
          body: { zh: '将撤销访问。', en: 'Access will be revoked.' },
          label: { zh: '退出', en: 'Sign out' },
        },
      }],
    })
    expect(connectorActionConfirmation(withCopy, { kind: 'start', operation: 'sign-out' }, 'en')).toEqual({
      title: 'Confirm sign out',
      body: 'Access will be revoked.',
      label: 'Sign out',
    })
  })
})

describe('connector phase presentation and authorization URLs', () => {
  it('maps every phase to accessible text plus tone and spinner', () => {
    expect(connectorPhasePresentation('checking')).toMatchObject({ tone: 'neutral', spinning: true, label: t('connectors.phaseChecking') })
    expect(connectorPhasePresentation('connecting')).toMatchObject({ tone: 'accent', spinning: true, label: t('connectors.phaseConnecting') })
    expect(connectorPhasePresentation('connected')).toMatchObject({ tone: 'success', spinning: false, label: t('connectors.phaseConnected') })
    expect(connectorPhasePresentation('disconnected')).toMatchObject({ tone: 'neutral', spinning: false, label: t('connectors.phaseDisconnected') })
    expect(connectorPhasePresentation('unavailable')).toMatchObject({ tone: 'warning', spinning: false, label: t('connectors.phaseUnavailable') })
    expect(connectorPhasePresentation('future')).toMatchObject({ tone: 'neutral', spinning: false, label: t('connectors.phaseUnknown') })
    expect(connectorPhasePresentation('connected', '已连接到 Notion')).toMatchObject({
      tone: 'success', label: '已连接到 Notion',
    })
  })

  it('accepts only HTTPS and loopback HTTP authorization URLs', () => {
    expect(authorizationUrlOpenable('https://auth.example/consent')).toBe(true)
    expect(authorizationUrlOpenable('http://127.0.0.1:8080/callback')).toBe(true)
    expect(authorizationUrlOpenable('http://localhost:3000/')).toBe(true)
    expect(authorizationUrlOpenable('http://example.com/consent')).toBe(false)
    expect(authorizationUrlOpenable('javascript:alert(1)')).toBe(false)
    expect(authorizationUrlOpenable('not a url')).toBe(false)
    expect(authorizationUrlOpenable(undefined)).toBe(false)
  })
})

describe('ConnectorsStore watch and command lifecycle', () => {
  it('reports unavailable when the host has no connectorAccounts namespace', async () => {
    const store = new ConnectorsStore(undefined)
    expect(store.getSnapshot()).toMatchObject({ managerAvailable: false, status: 'idle', watchError: null })
    store.startWatch()
    expect(store.getSnapshot().status).toBe('idle')
    await store.startOperation('notion', 'connect')
    expect(store.getSnapshot().errors['notion']).toBe(t('connectors.accountUnavailable'))
    store.dispose()
  })

  it('streams accounts and restarts after a watch error', async () => {
    const { api, stream } = makeApi()
    const store = new ConnectorsStore(api)
    store.startWatch()
    expect(store.getSnapshot()).toMatchObject({ status: 'loading', managerAvailable: true })

    const entry = makeEntry({ phase: 'connected', status: { zh: '已连接', en: 'Connected' } })
    stream.push({ accounts: [entry] })
    await tick()
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', accounts: [entry], watchError: null })

    stream.fail(new Error('stream down'))
    await tick()
    expect(store.getSnapshot().watchError).toBe('stream down')
    expect(store.getSnapshot().status).toBe('ready')

    const second = createFakeStream()
    api.watch.mockImplementationOnce(() => second.handle)
    store.handleConnectionReset()
    expect(api.watch).toHaveBeenCalledTimes(2)
    second.push({ accounts: [] })
    await tick()
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', accounts: [], watchError: null })
    store.dispose()
  })

  it('marks a failing initial watch stream as error', async () => {
    const { api, stream } = makeApi()
    const store = new ConnectorsStore(api)
    store.startWatch()
    stream.fail(new Error('no host'))
    await tick()
    expect(store.getSnapshot()).toMatchObject({ status: 'error', watchError: 'no host', managerAvailable: true })
    store.dispose()
  })

  it('opens each exposed authorization URL once per operation and ignores unsafe URLs', async () => {
    const opened: string[] = []
    const { api, stream } = makeApi()
    const store = new ConnectorsStore(api, (url) => opened.push(url))
    store.startWatch()

    const entry = makeEntry({ phase: 'connecting' }, {
      operation: { id: 'op-1', authorizationUrl: 'https://auth.example/consent' },
    })
    stream.push({ accounts: [entry] })
    await tick()
    expect(opened).toEqual(['https://auth.example/consent'])

    stream.push({ accounts: [entry] })
    await tick()
    expect(opened).toEqual(['https://auth.example/consent'])

    stream.push({
      accounts: [makeEntry({ phase: 'connecting' }, {
        operation: { id: 'op-1', authorizationUrl: 'https://auth.example/consent-2' },
      })],
    })
    await tick()
    expect(opened).toEqual(['https://auth.example/consent', 'https://auth.example/consent-2'])

    stream.push({
      accounts: [makeEntry({ phase: 'connecting' }, {
        operation: { id: 'op-2', authorizationUrl: 'http://example.com/unsafe' },
      })],
    })
    await tick()
    expect(opened).toEqual(['https://auth.example/consent', 'https://auth.example/consent-2'])
    store.dispose()
  })

  it('dispatches start and cancel calls with per-row busy and error state', async () => {
    let resolveStart!: (value: RpcResult<string>) => void
    const { api, stream } = makeApi()
    api.start.mockImplementationOnce(() => new Promise<RpcResult<string>>((resolve) => { resolveStart = resolve }))
    const store = new ConnectorsStore(api)
    store.startWatch()
    stream.push({ accounts: [makeEntry()] })
    await tick()

    const entry = makeEntry({}, { operation: { id: 'op-1' } })
    const started = store.runCommand(entry, { kind: 'start', operation: 'connect' })
    expect(store.getSnapshot().busy['notion']).toBe(true)
    resolveStart({ ok: true, value: 'op-1' })
    await started
    expect(api.start).toHaveBeenCalledWith('notion', 'connect')
    expect(store.getSnapshot().busy['notion']).toBeUndefined()
    expect(store.getSnapshot().errors['notion']).toBeUndefined()

    api.start.mockResolvedValueOnce({ ok: false, error: { message: 'authorization denied' } })
    await store.runCommand(entry, { kind: 'start', operation: 'sign-out' })
    expect(api.start).toHaveBeenLastCalledWith('notion', 'sign-out')
    expect(store.getSnapshot().errors['notion']).toBe('authorization denied')

    api.cancel.mockResolvedValueOnce({ ok: false, error: { message: 'cancel refused' } })
    await store.runCommand(entry, { kind: 'cancel' })
    expect(api.cancel).toHaveBeenCalledWith('notion', 'op-1')
    expect(store.getSnapshot().errors['notion']).toBe('cancel refused')
    store.dispose()
  })

  it('reopens the authorization page on an explicit open command', async () => {
    const opened: string[] = []
    const { api, stream } = makeApi()
    const store = new ConnectorsStore(api, (url) => opened.push(url))
    store.startWatch()
    const entry = makeEntry({ phase: 'connecting' }, {
      operation: { id: 'op-1', authorizationUrl: 'https://auth.example/consent' },
    })
    stream.push({ accounts: [entry] })
    await tick()
    expect(opened).toHaveLength(1)
    await store.runCommand(entry, { kind: 'open' })
    expect(opened).toEqual(['https://auth.example/consent', 'https://auth.example/consent'])
    expect(api.start).not.toHaveBeenCalled()
    store.dispose()
  })
})
