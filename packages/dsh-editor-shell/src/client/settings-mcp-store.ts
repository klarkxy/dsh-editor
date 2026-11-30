/**
 * Pure store and form/validation helpers for the MCP server manager settings page.
 *
 * Bridges the host's `mcp-manager` settings namespace (`settings.mutate`) with
 * the live `@deepseek-ai/dsh-mcp-manager` `remote.mcpManager` watch/probe/restart
 * surface without pulling React or DOM dependencies into the state layer.
 */
import type {
  EditorRemote,
  McpManagedServerStatus,
  McpManagedServerView,
  McpProbeResult,
  RpcResult,
  SettingsNamespaceView,
  SettingsPathOpView,
} from '../dsh-compat.ts'
import type { SettingsSchemaOps } from './settings-models-store.ts'
import type { SettingsDescribeFace } from './shared.ts'
import { t } from '../i18n/index.ts'

export const MCP_SETTINGS_NAMESPACE = 'mcp-manager'
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

const CREDENTIAL_TOKEN = /\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}/
const CREDENTIAL_TOKEN_EXACT = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/
const SUSPECT_TEMPLATE = /\$\{[^}]*\}/g
const MCP_SECRET_MASK = '••••'
const SECRET_QUERY_KEY = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth(?:orization|[_-]?token)?|secret|password|passwd|token|key|credential|client[_-]?secret)$/i
const SECRET_FLAG = /^-{1,2}(?:api[_-]?key|access[_-]?token|token|secret|password|passwd|auth|authorization|header|key)$/i
const TOKEN_LIKE = /^(?:sk-|rk-|ak-|ghp_|github_pat_|xox[baprs]-|nfw_|eyJ)[A-Za-z0-9._\-+=/]{8,}$/

export type McpTransport = 'stdio' | 'streamable-http'

export type McpReconnectConfig = {
  enabled?: boolean
  initialDelayMs?: number
  maxDelayMs?: number
  maxAttempts?: number
}

export type McpServerConfig = {
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled: boolean
  toolCallTimeoutMs?: number
  startupTimeoutMs?: number
  closeTimeoutMs?: number
  reconnect?: McpReconnectConfig
}

export type McpServerSource = 'user' | 'base' | 'plugin' | 'retained'

export type McpServerRow = {
  name: string
  source: McpServerSource
  configured: boolean
  config?: McpServerConfig
  status: McpManagedServerStatus
  removable: boolean
  editable: boolean
  controllable: boolean
}

export type McpServerFormDraft = {
  name: string
  transport: McpTransport
  enabled: boolean
  command: string
  argsText: string
  cwd: string
  envText: string
  url: string
  headersText: string
}

export type McpFormField = 'name' | 'command' | 'args' | 'cwd' | 'env' | 'url' | 'headers'

export type McpFormValidation =
  | { ok: true; entry: Record<string, unknown> }
  | { ok: false; fieldErrors: Partial<Record<McpFormField, string>>; message: string }

export type McpSnapshot = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  refreshing: boolean
  error: string | null
  managerAvailable: boolean
  watchError: string | null
  writable: boolean
  namespace: SettingsNamespaceView | undefined
  views: readonly McpManagedServerView[]
  rows: readonly McpServerRow[]
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

export function failureMessage(result: RpcResult<unknown>, fallback = t('common.requestFailed')): string {
  if (result.ok) return fallback
  const msg = result.error?.message
  return typeof msg === 'string' && msg.trim().length > 0 ? msg : fallback
}

export function findInvalidTemplate(value: string): string | undefined {
  for (const match of value.matchAll(SUSPECT_TEMPLATE)) {
    if (!CREDENTIAL_TOKEN_EXACT.test(match[0])) return match[0]
  }
  return undefined
}

export function containsCredentialTemplate(value: string): boolean {
  return CREDENTIAL_TOKEN.test(value)
}

export function isSettingsConflictCode(code: string | undefined): boolean {
  return code === 'settings/conflict' || code === 'settings-conflict'
}

/**
 * Split command arguments on whitespace (including newlines). Double-quoted
 * segments keep Windows backslashes literal; only `\"` is an escape so quoted
 * UNC paths like `"\\server\share"` round-trip.
 */
export function parseMcpArgs(raw: string): { args: string[]; error?: 'unterminatedQuote' } {
  const args: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < raw.length && raw[i + 1] === '"') {
        current += '"'
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (quote !== null) return { args: [], error: 'unterminatedQuote' }
  if (inToken) args.push(current)
  return { args }
}

function quoteMcpArg(arg: string): string {
  if (arg === '') return '""'
  if (!/[\s"']/.test(arg)) return arg
  if (!arg.includes("'") && (arg.includes('"') || arg.endsWith('\\'))) {
    return `'${arg}'`
  }
  const body = arg.replace(/\\+$/, '')
  return `"${body.replace(/"/g, '\\"')}"${arg.slice(body.length)}`
}

export function formatMcpArgs(args: readonly string[] | undefined): string {
  if (!args || args.length === 0) return ''
  return args.map(quoteMcpArg).join(' ')
}

function looksLikeSecretToken(value: string): boolean {
  if (!value || containsCredentialTemplate(value)) return false
  return TOKEN_LIKE.test(value) || /^[0-9a-f]{32,}$/i.test(value)
}

/** Mask plaintext tokens in list summaries. Form fields keep the real values. */
export function maskMcpSecrets(text: string): string {
  if (!text) return text
  let out = text.replace(/\b(https?:\/\/)([^/@\s]+)@/gi, (_all, proto: string, userinfo: string) => (
    userinfo.includes(':') ? `${proto}${MCP_SECRET_MASK}:${MCP_SECRET_MASK}@` : `${proto}${MCP_SECRET_MASK}@`
  ))
  out = out.replace(/([?&])([^=&#]+)=([^&#]*)/g, (all, sep: string, key: string, value: string) => {
    let decodedKey = key
    let decodedValue = value
    try { decodedKey = decodeURIComponent(key) } catch { /* keep raw */ }
    try { decodedValue = decodeURIComponent(value) } catch { /* keep raw */ }
    if (containsCredentialTemplate(decodedValue)) return all
    if (SECRET_QUERY_KEY.test(decodedKey) || looksLikeSecretToken(decodedValue)) {
      return `${sep}${key}=${MCP_SECRET_MASK}`
    }
    return all
  })
  out = out.replace(/(Bearer\s+)(\S+)/gi, (_all, prefix: string, token: string) => (
    containsCredentialTemplate(token) ? `${prefix}${token}` : `${prefix}${MCP_SECRET_MASK}`
  ))
  return out.split(/(\s+)/).map((part) => {
    if (!part || /^\s+$/.test(part)) return part
    if (/^https?:\/\//i.test(part)) {
      return part.replace(/\/([^/?#]+)/g, (segment, value: string) => (
        looksLikeSecretToken(value) ? `/${MCP_SECRET_MASK}` : segment
      ))
    }
    return looksLikeSecretToken(part) ? MCP_SECRET_MASK : part
  }).join('')
}

export function maskMcpArgList(args: readonly string[]): string[] {
  return args.map((arg, index) => {
    if (index > 0 && SECRET_FLAG.test(args[index - 1]!)) {
      return containsCredentialTemplate(arg) ? arg : MCP_SECRET_MASK
    }
    return maskMcpSecrets(arg)
  })
}

export function summarizeMcpServerRow(row: McpServerRow): string {
  if (row.source === 'plugin') return t('mcp.pluginDescription')
  if (row.source === 'retained') return t('mcp.retainedDescription')
  if (!row.config) return ''
  if (row.config.transport === 'streamable-http') return maskMcpSecrets(row.config.url ?? '')
  const command = row.config.command ?? ''
  const argsText = formatMcpArgs(maskMcpArgList(row.config.args ?? []))
  return argsText ? `${command} ${argsText}` : command
}

export function parseKeyValueLines(
  raw: string,
  separator: '=' | ':',
  options: { trimValue?: boolean } = {},
): { entries: Record<string, string>; errorLine?: number } {
  const entries: Record<string, string> = {}
  const lines = raw.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line.trim().length === 0) continue
    const sepAt = line.indexOf(separator)
    if (sepAt <= 0) return { entries: {}, errorLine: index + 1 }
    const key = line.slice(0, sepAt).trim()
    if (!key || (separator === '=' && /\s/.test(key))) return { entries: {}, errorLine: index + 1 }
    const rawValue = line.slice(sepAt + 1)
    entries[key] = options.trimValue ? rawValue.trim() : rawValue
  }
  return { entries }
}

export function formatKeyValueLines(entries: Readonly<Record<string, string>> | undefined, separator: '=' | ':'): string {
  if (!entries) return ''
  const glue = separator === ':' ? ': ' : '='
  return Object.entries(entries).map(([key, value]) => `${key}${glue}${value}`).join('\n')
}

function stringDict(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

export function normalizeMcpServerConfig(raw: unknown): McpServerConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const row = raw as Record<string, unknown>
  const transport: McpTransport = row.transport === 'streamable-http' ? 'streamable-http' : row.transport === 'stdio' ? 'stdio' : (typeof row.url === 'string' && row.url ? 'streamable-http' : 'stdio')
  const args = Array.isArray(row.args) ? row.args.filter((item): item is string => typeof item === 'string') : undefined
  const env = stringDict(row.env)
  const headers = stringDict(row.headers)
  const reconnect = row.reconnect !== null && typeof row.reconnect === 'object' && !Array.isArray(row.reconnect)
    ? row.reconnect as McpReconnectConfig
    : undefined
  return {
    transport,
    ...(typeof row.command === 'string' ? { command: row.command } : {}),
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(typeof row.cwd === 'string' ? { cwd: row.cwd } : {}),
    ...(typeof row.url === 'string' ? { url: row.url } : {}),
    ...(headers ? { headers } : {}),
    enabled: row.enabled !== false,
    ...(typeof row.toolCallTimeoutMs === 'number' ? { toolCallTimeoutMs: row.toolCallTimeoutMs } : {}),
    ...(typeof row.startupTimeoutMs === 'number' ? { startupTimeoutMs: row.startupTimeoutMs } : {}),
    ...(typeof row.closeTimeoutMs === 'number' ? { closeTimeoutMs: row.closeTimeoutMs } : {}),
    ...(reconnect ? { reconnect } : {}),
  }
}

export function emptyMcpFormDraft(): McpServerFormDraft {
  return {
    name: '',
    transport: 'stdio',
    enabled: true,
    command: '',
    argsText: '',
    cwd: '',
    envText: '',
    url: '',
    headersText: '',
  }
}

export function draftFromServerRow(row: McpServerRow): McpServerFormDraft {
  const cfg = row.config
  if (!cfg) return { ...emptyMcpFormDraft(), name: row.name }
  return {
    name: row.name,
    transport: cfg.transport,
    enabled: cfg.enabled,
    command: cfg.command ?? '',
    argsText: formatMcpArgs(cfg.args),
    cwd: cfg.cwd ?? '',
    envText: formatKeyValueLines(cfg.env, '='),
    url: cfg.url ?? '',
    headersText: formatKeyValueLines(cfg.headers, ':'),
  }
}

function isValidHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+/i.test(value)
}

/** Literal scheme when it appears before any credential template. */
function determinedUrlProtocol(value: string): string | undefined {
  const templateAt = value.search(/\$\{/u)
  const prefix = templateAt >= 0 ? value.slice(0, templateAt) : value
  const match = prefix.match(/^([A-Za-z][A-Za-z0-9+.-]*):/u)
  return match?.[1]?.toLowerCase()
}

export function validateMcpFormDraft(
  draft: McpServerFormDraft,
  options: {
    mode: 'create' | 'edit'
    existingNames: ReadonlySet<string>
    existingConfig?: McpServerConfig
    inBase?: boolean
  },
): McpFormValidation {
  const fieldErrors: Partial<Record<McpFormField, string>> = {}
  const name = draft.name.trim()
  if (options.mode === 'create') {
    if (!name) fieldErrors.name = t('mcp.errNameRequired')
    else if (!MCP_SERVER_NAME_PATTERN.test(name)) fieldErrors.name = t('mcp.errNamePattern')
    else if (options.existingNames.has(name)) fieldErrors.name = t('mcp.errNameExists')
  }

  const preserveCommon: Record<string, unknown> = {}
  if (options.existingConfig?.toolCallTimeoutMs !== undefined) preserveCommon.toolCallTimeoutMs = options.existingConfig.toolCallTimeoutMs
  if (options.existingConfig?.startupTimeoutMs !== undefined) preserveCommon.startupTimeoutMs = options.existingConfig.startupTimeoutMs
  if (options.existingConfig?.closeTimeoutMs !== undefined) preserveCommon.closeTimeoutMs = options.existingConfig.closeTimeoutMs
  if (options.existingConfig?.reconnect !== undefined) preserveCommon.reconnect = options.existingConfig.reconnect

  if (draft.transport === 'stdio') {
    const command = draft.command.trim()
    if (!command) {
      fieldErrors.command = t('mcp.errCommandRequired')
    } else {
      const bad = findInvalidTemplate(command)
      if (bad) fieldErrors.command = t('mcp.errTemplate', { token: bad })
    }
    const parsedArgs = parseMcpArgs(draft.argsText)
    if (parsedArgs.error === 'unterminatedQuote') {
      fieldErrors.args = t('mcp.errArgsQuotes')
    } else {
      for (const arg of parsedArgs.args) {
        const bad = findInvalidTemplate(arg)
        if (bad) { fieldErrors.args = t('mcp.errTemplate', { token: bad }); break }
      }
    }
    const cwd = draft.cwd.trim()
    if (cwd) {
      const bad = findInvalidTemplate(cwd)
      if (bad) fieldErrors.cwd = t('mcp.errTemplate', { token: bad })
    }
    const parsedEnv = parseKeyValueLines(draft.envText, '=')
    if (parsedEnv.errorLine !== undefined) {
      fieldErrors.env = t('mcp.errEnvLine', { line: parsedEnv.errorLine })
    } else {
      for (const value of Object.values(parsedEnv.entries)) {
        const bad = findInvalidTemplate(value)
        if (bad) { fieldErrors.env = t('mcp.errTemplate', { token: bad }); break }
      }
    }

    const first = Object.values(fieldErrors)[0]
    if (first) return { ok: false, fieldErrors, message: first }

    const entry: Record<string, unknown> = {
      ...preserveCommon,
      transport: 'stdio',
      command,
      enabled: draft.enabled,
      ...(parsedArgs.args.length > 0 || options.inBase ? { args: parsedArgs.args } : {}),
      ...(Object.keys(parsedEnv.entries).length > 0 || options.inBase ? { env: parsedEnv.entries } : {}),
      ...(cwd || options.inBase ? { cwd } : {}),
      ...(options.inBase ? { url: '', headers: {} } : {}),
    }
    return { ok: true, entry }
  }

  const url = draft.url.trim()
  if (!url) {
    fieldErrors.url = t('mcp.errUrlRequired')
  } else {
    const bad = findInvalidTemplate(url)
    if (bad) fieldErrors.url = t('mcp.errTemplate', { token: bad })
    else {
      const protocol = determinedUrlProtocol(url)
      if (protocol && protocol !== 'http' && protocol !== 'https') {
        fieldErrors.url = t('mcp.errUrlInvalid')
      } else if (!containsCredentialTemplate(url) && !isValidHttpUrl(url)) {
        fieldErrors.url = t('mcp.errUrlInvalid')
      }
    }
  }

  const parsedHeaders = parseKeyValueLines(draft.headersText, ':', { trimValue: true })
  if (parsedHeaders.errorLine !== undefined) {
    fieldErrors.headers = t('mcp.errHeaderLine', { line: parsedHeaders.errorLine })
  } else {
    for (const value of Object.values(parsedHeaders.entries)) {
      const bad = findInvalidTemplate(value)
      if (bad) { fieldErrors.headers = t('mcp.errTemplate', { token: bad }); break }
    }
  }

  const first = Object.values(fieldErrors)[0]
  if (first) return { ok: false, fieldErrors, message: first }

  const entry: Record<string, unknown> = {
    ...preserveCommon,
    transport: 'streamable-http',
    url,
    enabled: draft.enabled,
    ...(Object.keys(parsedHeaders.entries).length > 0 || options.inBase ? { headers: parsedHeaders.entries } : {}),
    ...(options.inBase ? { command: '', args: [], env: {}, cwd: '' } : {}),
  }
  return { ok: true, entry }
}

/**
 * Join the `mcp-manager` settings namespace with the live `watch()` server
 * views: settings entries first in document order, followed by plugin-registered
 * and retained-cleanup rows reported only by the runtime manager.
 */
export function joinMcpServerRows(
  namespace: SettingsNamespaceView | undefined,
  views: readonly McpManagedServerView[],
  writable: boolean,
  managerAvailable: boolean,
  schema: Pick<SettingsSchemaOps, 'getPath' | 'hasPath'>,
): McpServerRow[] {
  const servers = namespace ? recordOf(schema.getPath(namespace.value, ['servers'])) : {}
  const viewByName = new Map(views.map((view) => [view.name, view]))
  const rows: McpServerRow[] = []

  for (const [name, raw] of Object.entries(servers)) {
    const config = normalizeMcpServerConfig(raw)
    if (!config) continue
    const inBase = namespace !== undefined && schema.hasPath(namespace.base, ['servers', name])
    const inUser = namespace !== undefined && schema.hasPath(namespace.user, ['servers', name])
    const live = viewByName.get(name)
    const fallbackStatus: McpManagedServerStatus = config.enabled
      ? { state: 'connecting', attempt: 0 }
      : { state: 'disabled' }
    rows.push({
      name,
      source: inBase ? 'base' : 'user',
      configured: true,
      config,
      status: live?.status ?? fallbackStatus,
      removable: writable && inUser && !inBase,
      editable: writable,
      controllable: managerAvailable,
    })
  }

  for (const view of views) {
    if (Object.hasOwn(servers, view.name)) continue
    rows.push({
      name: view.name,
      source: view.configured ? 'plugin' : 'retained',
      configured: view.configured,
      status: view.status,
      removable: false,
      editable: false,
      controllable: managerAvailable && view.configured,
    })
  }

  return rows
}

const INITIAL_SNAPSHOT: McpSnapshot = {
  status: 'idle',
  refreshing: false,
  error: null,
  managerAvailable: false,
  watchError: null,
  writable: false,
  namespace: undefined,
  views: [],
  rows: [],
}

/**
 * Observable store for the MCP settings section. Mirrors `ModelsStore`'s
 * `SettingsDescribeFace` coordination and adds a live `mcpManager.watch()`
 * stream that reopens on `connection/reset`.
 */
export class McpStore {
  private state: McpSnapshot
  private readonly listeners = new Set<() => void>()
  private generation = 0
  private watchGeneration = 0
  private retryPending = false
  private disposed = false
  private activeStream: { dispose(): void } | undefined
  private activeAbort: AbortController | undefined

  constructor(
    private readonly api: EditorRemote,
    private readonly describeFace: SettingsDescribeFace,
    private readonly schema: Pick<SettingsSchemaOps, 'getPath' | 'hasPath'>,
  ) {
    this.state = {
      ...INITIAL_SNAPSHOT,
      managerAvailable: Boolean(api.mcpManager),
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): McpSnapshot => this.state

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private commitRows(partial: Partial<McpSnapshot>): void {
    const next: McpSnapshot = { ...this.state, ...partial }
    next.rows = joinMcpServerRows(
      next.namespace,
      next.views,
      next.writable,
      next.managerAvailable,
      this.schema,
    )
    this.state = next
    this.emit()
  }

  refreshIfLoaded(): void {
    if (this.state.status === 'idle' || this.disposed) return
    void this.load()
  }

  async load(): Promise<void> {
    if (this.disposed) return
    const generation = ++this.generation
    const loaded = this.state.status === 'ready'
    this.state = {
      ...this.state,
      status: loaded ? 'ready' : 'loading',
      refreshing: loaded,
      error: null,
    }
    this.emit()

    try {
      await this.describeFace.ensure()
      if (generation !== this.generation || this.disposed) return
      const mirrored = this.describeFace.getSnapshot()
      if (mirrored.view === undefined) {
        throw new Error(mirrored.error ?? t('mcp.loadFailed'))
      }
      const namespace = mirrored.view.namespaces.find((item) => item.ns === MCP_SETTINGS_NAMESPACE)
      const writable = mirrored.view.writable && namespace !== undefined
      this.commitRows({
        status: 'ready',
        refreshing: false,
        error: null,
        writable,
        namespace,
      })
    } catch (error) {
      if (generation !== this.generation || this.disposed) return
      this.state = {
        ...this.state,
        status: loaded ? 'ready' : 'error',
        refreshing: false,
        error: error instanceof Error ? error.message : String(error),
      }
      this.emit()
    }
  }

  startWatch(): void {
    if (this.disposed) return
    const manager = this.api.mcpManager
    if (!manager) {
      if (this.state.managerAvailable) {
        this.commitRows({ managerAvailable: false, watchError: null })
      }
      return
    }

    const ticket = ++this.watchGeneration
    this.stopWatchStream()
    this.retryPending = false
    const controller = new AbortController()
    this.activeAbort = controller

    try {
      const handle = manager.watch(controller.signal)
      this.activeStream = handle
      void (async () => {
        try {
          for await (const views of handle) {
            if (this.disposed || ticket !== this.watchGeneration) break
            this.commitRows({
              managerAvailable: true,
              watchError: null,
              views: Array.isArray(views) ? views : [],
            })
          }
        } catch (error) {
          if (!this.disposed && ticket === this.watchGeneration) {
            this.retryPending = true
            this.commitRows({
              watchError: error instanceof Error ? error.message : String(error),
            })
          }
          return
        }
        if (!this.disposed && ticket === this.watchGeneration) {
          this.retryPending = true
        }
      })()
    } catch (error) {
      this.retryPending = true
      this.commitRows({
        watchError: error instanceof Error ? error.message : String(error),
      })
    }
  }

  handleConnectionReset(): void {
    if (this.disposed) return
    if (this.retryPending || (this.api.mcpManager && !this.activeStream)) {
      this.retryPending = false
      this.startWatch()
    }
    this.refreshIfLoaded()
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
  }

  private async mutateServers(
    ops: readonly SettingsPathOpView[],
    expectedRevision?: number,
  ): Promise<RpcResult<SettingsNamespaceView>> {
    const namespace = this.state.namespace
    if (namespace === undefined) {
      return { ok: false, error: { code: 'unavailable', message: t('mcp.unavailable') } }
    }
    if (!this.state.writable) {
      return { ok: false, error: { code: 'read-only', message: t('mcp.readOnly') } }
    }
    const revision = expectedRevision ?? namespace.revision
    const result = await this.api.settings.mutate(MCP_SETTINGS_NAMESPACE, ops, revision)
    if (!result.ok) {
      if (isSettingsConflictCode(result.error?.code)) {
        await this.load()
        return { ok: false, error: { code: 'settings/conflict', message: t('mcp.conflict') } }
      }
      return result
    }
    this.describeFace.acceptView(result.value)
    this.commitRows({ namespace: result.value })
    return result
  }

  async saveServer(
    name: string,
    entry: Record<string, unknown>,
    expectedRevision?: number,
  ): Promise<RpcResult<SettingsNamespaceView>> {
    return this.mutateServers([{ op: 'set', path: ['servers', name], value: entry }], expectedRevision)
  }

  async toggleServer(name: string, enabled: boolean): Promise<RpcResult<SettingsNamespaceView>> {
    return this.mutateServers([{ op: 'set', path: ['servers', name, 'enabled'], value: enabled }])
  }

  async deleteServer(name: string): Promise<RpcResult<SettingsNamespaceView>> {
    return this.mutateServers([{ op: 'unset', path: ['servers', name] }])
  }

  async probeServer(name: string, signal?: AbortSignal): Promise<RpcResult<McpProbeResult>> {
    const manager = this.api.mcpManager
    if (!manager) return { ok: false, error: { code: 'unavailable', message: t('mcp.unavailable') } }
    try {
      return await manager.probe(name, signal)
    } catch (error) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
    }
  }

  async restartServer(name: string): Promise<RpcResult<void>> {
    const manager = this.api.mcpManager
    if (!manager) return { ok: false, error: { code: 'unavailable', message: t('mcp.unavailable') } }
    try {
      return await manager.restart(name)
    } catch (error) {
      return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
    }
  }
}
