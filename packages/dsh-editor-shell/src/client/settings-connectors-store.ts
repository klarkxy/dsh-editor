/**
 * Pure store and projections for the Connectors settings section.
 *
 * Projects official connector catalog metadata, bundle install/enable state
 * (from the shell's plugin manager store) and account views from the host's
 * `remote.connectorAccounts` watch stream without React or DOM dependencies.
 */
import { OFFICIAL_CONNECTOR_CATALOG } from '@deepseek-ai/dsh-official-bundles'
import type {
  ConnectorAccountButton,
  ConnectorAccountCommand,
  ConnectorAccountEntry,
  ConnectorAccountPhase,
  ConnectorLocalizedText,
  EditorRemote,
  RpcResult,
} from '../dsh-compat.ts'
import type { BundleInfo } from './plugin-manager.ts'
import { getLocale, t, type Locale } from '../i18n/index.ts'

/**
 * DSH release the connector install specs pin to. The shell has no shared
 * release constant; desktop pins the same version in
 * `apps/desktop/src/runtime-cache.ts`.
 */
export const DSH_RELEASE_VERSION = '0.4.0-rc.1'

/** Official connectors that work in this Editor, in display order. */
export const CONNECTOR_PACKAGE_NAMES = [
  '@deepseek-ai/dsh-notion',
  '@deepseek-ai/dsh-tencent-docs',
  '@deepseek-ai/dsh-linear',
] as const

export type ConnectorCatalogItem = {
  readonly id: string
  readonly packageName: string
  readonly title: ConnectorLocalizedText
  readonly description: ConnectorLocalizedText
  readonly icon: string
}

export function connectorIdOf(packageName: string): string {
  const segment = packageName.split('/').at(-1) ?? packageName
  return segment.startsWith('dsh-') ? segment.slice('dsh-'.length) : segment
}

type OfficialCatalogEntry = (typeof OFFICIAL_CONNECTOR_CATALOG)[number]

const CATALOG_BY_PACKAGE = new Map<string, OfficialCatalogEntry>(
  OFFICIAL_CONNECTOR_CATALOG.map((entry) => [entry.packageName, entry]),
)

export const CONNECTOR_CATALOG: readonly ConnectorCatalogItem[] = CONNECTOR_PACKAGE_NAMES.map((packageName) => {
  const entry = CATALOG_BY_PACKAGE.get(packageName)
  return {
    id: connectorIdOf(packageName),
    packageName,
    title: entry?.meta.title ?? packageName,
    description: entry?.meta.description ?? '',
    icon: entry?.meta.icon ?? '',
  }
})

export function connectorInstallSpec(packageName: string, version: string = DSH_RELEASE_VERSION): string {
  return `${packageName}@${version}`
}

export function localizedText(value: ConnectorLocalizedText | undefined, locale: Locale = getLocale()): string {
  if (typeof value === 'string') return value
  if (!value) return ''
  const preferred = value[locale] ?? value.en
  if (typeof preferred === 'string' && preferred.trim()) return preferred
  for (const item of Object.values(value)) {
    if (typeof item === 'string' && item.trim()) return item
  }
  return ''
}

export type ConnectorBundleState = 'missing' | 'installed' | 'enabled'

export type ConnectorBundleLike = Pick<BundleInfo, 'name' | 'installed' | 'enabled'>

/** Same rule as the official Connectors tab: uninstalled or unknown bundles are missing. */
export function connectorBundleState(bundles: readonly ConnectorBundleLike[], packageName: string): ConnectorBundleState {
  const bundle = bundles.find((item) => item.name === packageName)
  if (bundle?.installed !== true) return 'missing'
  return bundle.enabled ? 'enabled' : 'installed'
}

export function connectorAccountFor(
  accounts: readonly ConnectorAccountEntry[],
  packageName: string,
): ConnectorAccountEntry | undefined {
  return accounts.find((entry) => entry.packageName === packageName)
}

export function connectorActionName(command: ConnectorAccountCommand): string {
  switch (command.kind) {
    case 'start':
      return command.operation
    case 'cancel':
      return 'cancel'
    case 'open':
      return 'open'
    default:
      return 'unknown'
  }
}

export function connectorCommandKey(command: ConnectorAccountCommand): string {
  switch (command.kind) {
    case 'start':
      return `start:${command.operation}`
    case 'cancel':
      return 'cancel'
    case 'open':
      return 'open'
    default:
      return 'unknown'
  }
}

export type ConnectorActionRequest =
  | { readonly kind: 'start'; readonly key: string; readonly operation: string }
  | { readonly kind: 'cancel'; readonly key: string; readonly id: string }
  | { readonly kind: 'open'; readonly url?: string }

/** Map a view-model button command onto the host call it dispatches. */
export function connectorActionRequest(
  key: string,
  command: ConnectorAccountCommand,
  entry: Pick<ConnectorAccountEntry, 'operation'>,
): ConnectorActionRequest | undefined {
  switch (command.kind) {
    case 'start':
      return { kind: 'start', key, operation: command.operation }
    case 'cancel': {
      const operation = entry.operation
      return operation ? { kind: 'cancel', key, id: operation.id } : undefined
    }
    case 'open': {
      const url = entry.operation?.authorizationUrl
      return { kind: 'open', ...(url ? { url } : {}) }
    }
    default:
      return undefined
  }
}

export type ConnectorActionConfirmation = {
  readonly title: string
  readonly body: string
  readonly label: string
}

function actionButtons(entry: ConnectorAccountEntry): ConnectorAccountButton[] {
  const notes = entry.display.notes ?? []
  return [
    ...(entry.display.buttons ?? []),
    ...notes.flatMap((note) => (note.button ? [note.button] : [])),
  ]
}

export function connectorActionConfirmation(
  entry: ConnectorAccountEntry,
  command: ConnectorAccountCommand,
  locale: Locale = getLocale(),
): ConnectorActionConfirmation | null {
  const wanted = connectorCommandKey(command)
  const provided = actionButtons(entry).find((button) => connectorCommandKey(button.command) === wanted)?.confirm
  if (provided) {
    return {
      title: localizedText(provided.title, locale) || t('connectors.signOutConfirmTitle'),
      body: localizedText(provided.body, locale),
      label: localizedText(provided.label, locale) || t('connectors.signOutConfirmLabel'),
    }
  }
  if (command.kind === 'start' && command.operation === 'sign-out') {
    const name = localizedText(entry.copy.title, locale) || entry.key
    return {
      title: t('connectors.signOutConfirmTitle'),
      body: t('connectors.signOutConfirmBody', { name }),
      label: t('connectors.signOutConfirmLabel'),
    }
  }
  return null
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Authorization pages open only over HTTPS, or HTTP on loopback. */
export function authorizationUrlOpenable(url: string | undefined): url is string {
  if (!url) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return parsed.protocol === 'https:'
    || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
}

export type ConnectorPhaseTone = 'neutral' | 'accent' | 'success' | 'warning'

export type ConnectorPhasePresentation = {
  readonly tone: ConnectorPhaseTone
  readonly spinning: boolean
  readonly label: string
}

export function connectorPhasePresentation(
  phase: ConnectorAccountPhase | string,
  statusText?: string,
): ConnectorPhasePresentation {
  let fallback: string
  switch (phase) {
    case 'checking': fallback = t('connectors.phaseChecking'); break
    case 'connecting': fallback = t('connectors.phaseConnecting'); break
    case 'connected': fallback = t('connectors.phaseConnected'); break
    case 'disconnected': fallback = t('connectors.phaseDisconnected'); break
    case 'unavailable': fallback = t('connectors.phaseUnavailable'); break
    default: fallback = t('connectors.phaseUnknown'); break
  }
  const label = statusText?.trim() ? statusText : fallback
  switch (phase) {
    case 'connecting':
      return { tone: 'accent', spinning: true, label }
    case 'connected':
      return { tone: 'success', spinning: false, label }
    case 'unavailable':
      return { tone: 'warning', spinning: false, label }
    case 'checking':
      return { tone: 'neutral', spinning: true, label }
    case 'disconnected':
    default:
      return { tone: 'neutral', spinning: false, label }
  }
}

export type ConnectorRowModel = {
  readonly catalog: ConnectorCatalogItem
  readonly bundleState: ConnectorBundleState
  readonly account?: ConnectorAccountEntry
  readonly busy: boolean
  readonly error?: string
  readonly toggleBusy: boolean
  readonly toggleError?: string
}

export type ConnectorRowOptions = {
  readonly busy?: Readonly<Record<string, boolean>>
  readonly errors?: Readonly<Record<string, string>>
  readonly toggles?: Readonly<Record<string, { readonly busy?: boolean; readonly error?: string }>>
}

export function connectorRowsOf(
  bundles: readonly ConnectorBundleLike[],
  accounts: readonly ConnectorAccountEntry[],
  options: ConnectorRowOptions = {},
): ConnectorRowModel[] {
  return CONNECTOR_CATALOG.map((catalog) => {
    const bundleState = connectorBundleState(bundles, catalog.packageName)
    const account = connectorAccountFor(accounts, catalog.packageName)
    const error = account ? options.errors?.[account.key] : undefined
    const toggle = options.toggles?.[catalog.packageName]
    return {
      catalog,
      bundleState,
      ...(account ? { account } : {}),
      busy: account ? options.busy?.[account.key] === true : false,
      ...(error ? { error } : {}),
      toggleBusy: toggle?.busy === true,
      ...(toggle?.error ? { toggleError: toggle.error } : {}),
    }
  })
}

export type ConnectorsAccountsSnapshot = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly managerAvailable: boolean
  readonly watchError: string | null
  readonly accounts: readonly ConnectorAccountEntry[]
  readonly busy: Readonly<Record<string, boolean>>
  readonly errors: Readonly<Record<string, string>>
}

export type ConnectorAccountsApi = Pick<NonNullable<EditorRemote['connectorAccounts']>, 'watch' | 'start' | 'cancel'>

const INITIAL: ConnectorsAccountsSnapshot = {
  status: 'idle',
  managerAvailable: false,
  watchError: null,
  accounts: [],
  busy: {},
  errors: {},
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Observes `connectorAccounts.watch()` and dispatches account operations. */
export class ConnectorsStore {
  private state: ConnectorsAccountsSnapshot
  private readonly listeners = new Set<() => void>()
  private watchGeneration = 0
  private retryPending = false
  private disposed = false
  private activeStream: { dispose(): void } | undefined
  private activeAbort: AbortController | undefined
  /** Authorization pages already opened per account key and operation id. */
  private readonly opened = new Map<string, { id: string; urls: Set<string> }>()

  constructor(
    private readonly api: ConnectorAccountsApi | undefined,
    private readonly openExternal?: (url: string) => void,
  ) {
    this.state = { ...INITIAL, managerAvailable: Boolean(api) }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): ConnectorsAccountsSnapshot => this.state

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private patch(change: Partial<ConnectorsAccountsSnapshot>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...change }
    this.emit()
  }

  startWatch(): void {
    if (this.disposed) return
    const manager = this.api
    if (!manager) {
      if (this.state.managerAvailable || this.state.status !== 'idle') {
        this.patch({ managerAvailable: false, status: 'idle', watchError: null })
      }
      return
    }
    const ticket = ++this.watchGeneration
    this.stopWatchStream()
    this.retryPending = false
    const controller = new AbortController()
    this.activeAbort = controller
    this.patch({
      managerAvailable: true,
      status: this.state.status === 'ready' ? 'ready' : 'loading',
      watchError: null,
    })

    try {
      const handle = manager.watch(controller.signal)
      this.activeStream = handle
      void (async () => {
        try {
          for await (const view of handle) {
            if (this.disposed || ticket !== this.watchGeneration) break
            const accounts = Array.isArray(view?.accounts) ? view.accounts : []
            this.openAuthorizations(accounts)
            this.patch({ status: 'ready', managerAvailable: true, watchError: null, accounts })
          }
        } catch (error) {
          if (!this.disposed && ticket === this.watchGeneration) {
            this.retryPending = true
            this.patch({
              status: this.state.status === 'ready' ? 'ready' : 'error',
              watchError: errorText(error),
            })
          }
          return
        }
        if (!this.disposed && ticket === this.watchGeneration) this.retryPending = true
      })()
    } catch (error) {
      this.retryPending = true
      this.patch({
        status: this.state.status === 'ready' ? 'ready' : 'error',
        watchError: errorText(error),
      })
    }
  }

  handleConnectionReset(): void {
    if (this.disposed) return
    if (this.retryPending || (this.api && !this.activeStream)) {
      this.retryPending = false
      this.startWatch()
    }
  }

  async startOperation(key: string, operation: string): Promise<void> {
    const api = this.api
    if (!api) {
      this.setRowError(key, t('connectors.accountUnavailable'))
      return
    }
    if (this.state.busy[key]) return
    this.setRowError(key, undefined)
    this.setRowBusy(key, true)
    try {
      const result: RpcResult<unknown> = await api.start(key, operation)
      if (!result.ok) {
        const message = result.error?.message
        this.setRowError(key, typeof message === 'string' && message.trim() ? message : t('common.requestFailed'))
      }
    } catch (error) {
      this.setRowError(key, errorText(error))
    } finally {
      this.setRowBusy(key, false)
    }
  }

  async cancelOperation(key: string, id: string): Promise<void> {
    const api = this.api
    if (!api) {
      this.setRowError(key, t('connectors.accountUnavailable'))
      return
    }
    if (this.state.busy[key]) return
    this.setRowError(key, undefined)
    this.setRowBusy(key, true)
    try {
      const result: RpcResult<void> = await api.cancel(key, id)
      if (!result.ok) {
        const message = result.error?.message
        this.setRowError(key, typeof message === 'string' && message.trim() ? message : t('common.requestFailed'))
      }
    } catch (error) {
      this.setRowError(key, errorText(error))
    } finally {
      this.setRowBusy(key, false)
    }
  }

  async runCommand(entry: ConnectorAccountEntry, command: ConnectorAccountCommand): Promise<void> {
    const request = connectorActionRequest(entry.key, command, entry)
    if (!request) return
    if (request.kind === 'open') {
      if (authorizationUrlOpenable(request.url)) this.invokeOpen(request.url)
      return
    }
    if (request.kind === 'start') {
      await this.startOperation(request.key, request.operation)
      return
    }
    await this.cancelOperation(request.key, request.id)
  }

  private setRowBusy(key: string, busy: boolean): void {
    const next = { ...this.state.busy }
    if (busy) next[key] = true
    else delete next[key]
    this.patch({ busy: next })
  }

  private setRowError(key: string, message: string | undefined): void {
    const next = { ...this.state.errors }
    if (message) next[key] = message
    else delete next[key]
    this.patch({ errors: next })
  }

  private openAuthorizations(accounts: readonly ConnectorAccountEntry[]): void {
    const present = new Set<string>()
    for (const entry of accounts) {
      present.add(entry.key)
      const operation = entry.operation
      if (!operation) {
        this.opened.delete(entry.key)
        continue
      }
      const url = operation.authorizationUrl
      if (!authorizationUrlOpenable(url)) continue
      const current = this.opened.get(entry.key)
      const tracking = current?.id === operation.id ? current : { id: operation.id, urls: new Set<string>() }
      if (current?.id !== operation.id) this.opened.set(entry.key, tracking)
      if (tracking.urls.has(url)) continue
      tracking.urls.add(url)
      this.invokeOpen(url)
    }
    for (const key of [...this.opened.keys()]) {
      if (!present.has(key)) this.opened.delete(key)
    }
  }

  private invokeOpen(url: string): void {
    try {
      if (this.openExternal) {
        this.openExternal(url)
        return
      }
      globalThis.open?.(url, '_blank', 'noopener,noreferrer')
    } catch { /* external opener unavailable */ }
  }

  private stopWatchStream(): void {
    const abort = this.activeAbort
    this.activeAbort = undefined
    try { abort?.abort() } catch { /* ignore */ }
    const stream = this.activeStream
    this.activeStream = undefined
    try { stream?.dispose() } catch { /* carrier already gone */ }
  }

  dispose(): void {
    this.disposed = true
    this.watchGeneration += 1
    this.stopWatchStream()
    this.listeners.clear()
  }
}

export type { ConnectorAccountEntry, ConnectorAccountPhase }
