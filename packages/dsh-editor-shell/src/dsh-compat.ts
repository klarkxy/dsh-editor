/**
 * Editor-facing 0.4.0-rc.1 shapes.
 *
 * Official client types now live across session-controller / ui-conversation /
 * ui-chat / remotes, and those packages pull the Host graph. The shell only
 * needs the fields it already reads, so the contracts stay local and
 * structurally compatible with the profile-loaded plugins.
 */

export type SessionId = string
export type WorkspaceId = string

export type RpcResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: { code?: string; message?: string; details?: unknown } }

export type ObservableSource<T> = {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export type ModelSelection = {
  provider: string
  model: string
  reasoningEffort?: string
}

export type ModelCatalogFailure = {
  readonly id: string
  readonly name: string
  readonly message: string
}

export type ModelCatalogModel = {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
  readonly badge?: unknown
}

export type ModelCatalog = {
  readonly default: ModelSelection
  readonly routableProviders?: readonly string[]
  readonly groups: readonly { readonly id: string; readonly name: string; readonly models: readonly ModelCatalogModel[] }[]
  readonly failures?: readonly ModelCatalogFailure[]
  readonly auxiliarySlots?: readonly unknown[]
  readonly auxiliaryAutomatic?: ModelSelection | 'primary' | null
}

export type SessionModels = {
  current: ModelSelection
  groups: ModelCatalog['groups']
  failures?: readonly ModelCatalogFailure[]
}

export type QueueAction =
  | { readonly kind: 'edit'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

export type SessionUpdateQueueRequest = {
  readonly sessionId: SessionId
  readonly itemId: string
  readonly action: QueueAction
}

export type SessionResumeQueueRequest = {
  readonly sessionId: SessionId
}

export type PendingSubmission = {
  requestId: string
  placement: 'transcript' | 'queued' | 'steering'
  text: string
}

export type SessionLifecycle = {
  sessionId: SessionId
  /** Local prompt echoes only. Durable queued turns belong to uiConversation. */
  pendingSubmissions: readonly PendingSubmission[]
  running: boolean
  removed?: boolean
  openState: 'cold' | 'loading' | 'open' | 'error'
  promptError: { op?: string; error?: { code?: string; message?: string } } | null
}

export type SessionFace = ObservableSource<SessionLifecycle> & {
  sessionId: SessionId
  projections: { faceOf(key: string): ObservableSource<unknown> }
  prompt(content: Array<{ type: 'text'; text: string }>, mode: 'queue' | 'steer'): Promise<RpcResult<{ accepted: true }>>
  cancel(): Promise<RpcResult<{ accepted: true }>>
  loadOlder(): Promise<void>
  rename(title: string): Promise<RpcResult<{ title: string; seq: number }>>
  command(line: string): Promise<RpcResult<{ matched: boolean }>>
}

/** Upstream `@deepseek-ai/dsh-session-turn-outline` projection item (`turnOutline`). */
export type TurnOutlineEntry = {
  readonly turn: number
  readonly seq: number
  readonly prompt: string
  readonly response: string
}

/** Upstream `turnOutline` projection wire value. */
export type TurnOutlineProjection = readonly TurnOutlineEntry[]

/** Upstream `@deepseek-ai/dsh-session-stats` projection (`sessionStats`). */
export type SessionStatsProjection = {
  readonly turns: number
  readonly steps: number
  readonly llmMs: number
  readonly toolMs: number
  readonly ttftMs: number
  readonly ttftSteps: number
  readonly decodeMs: number
  readonly decodeTokens: number
}

export type AssistantBlock = {
  kind?: string
  type?: string
  text?: string
  name?: string
  argsRaw?: string
  content?: unknown[]
}

export type ConversationNode =
  /** `source` carries DSH message provenance; a deep-view answer lives at `source.deepView`. */
  | { kind: 'user' | 'steering'; seq: number; content: readonly unknown[]; source?: unknown }
  | { kind: 'assistant'; seq: number; blocks: readonly AssistantBlock[]; interrupted?: true }
  /** `meta` is DSH's persisted `output.presentationMeta` for the tool result. */
  | { kind: 'tool-result'; seq: number; callId: string; call: { name: string; argsRaw?: string } | null; content: readonly unknown[]; isError?: boolean; meta?: unknown }
  | { kind: 'turn-error'; seq: number; message?: string; code?: string }
  | { kind: 'model-retry'; seq: number }
  | { kind: string; seq: number; [key: string]: unknown }

/** Upstream tool-call root; `argsRaw` only arrives once the call has started. */
export type RunningToolCall = { callId: string; name: string; argsRaw?: string }

export type ChatTranscript = {
  nodes: readonly ConversationNode[]
  partial?: { blocks: readonly AssistantBlock[] } | null
  runningCalls?: readonly RunningToolCall[]
}

export type ChatView = {
  lifecycle: SessionLifecycle
  transcript: ChatTranscript
  pending: PendingInteraction[]
}

export type WorkspaceView = {
  workspaceId: WorkspaceId
  path: string
  title: string
  sessionIds: readonly SessionId[]
  createdAt: string
  updatedAt: string
}

export type SessionSummary = {
  id: SessionId
  title?: string
  displayTitle?: string
  cwd?: string
  blank?: boolean
  running?: boolean
  updatedAt?: number
  agentPreset?: string | null
  /* 会话控制器的列表条目把 agentPreset 等投影嵌在 projectionValues 里。 */
  projectionValues?: { agentPreset?: string | null }
}

export type SessionListState = {
  ids: SessionId[]
  byId: Record<string, SessionSummary>
  current?: SessionId
}

export type WorkspaceListState = {
  items: readonly WorkspaceView[]
  archivedSessionIds?: readonly SessionId[]
  pinnedSessionIds?: readonly SessionId[]
}

export type SettingsPathOpView = { op: string; path: string[]; value?: unknown }
export type SettingsNamespaceView = {
  ns: string
  value: unknown
  user?: unknown
  base?: unknown
  revision: number
  schema?: unknown
}
export type LlmNativeAuth = {
  env: string[]
  oauth: boolean
}
export type LlmProviderInfo = {
  id: string
  provider?: string
  name?: string
  displayName?: string
  active?: boolean
  declared?: boolean
  defaultBaseURL?: string
  baseURLEnv?: string | readonly string[]
  nativeAuth?: LlmNativeAuth
  error?: string
  [key: string]: unknown
}
export type ConfigurableProviderView = {
  id?: string
  provider?: string
  name?: string
  displayName?: string
  active?: boolean
  declared?: boolean
  defaultBaseURL?: string
  baseURLEnv?: string | readonly string[]
  nativeAuth?: LlmNativeAuth
  error?: string
  settingsNs: string
  settingsPath: string[]
  [key: string]: unknown
}
export type CredentialView = { configured: boolean; source?: string; writable?: boolean; masked?: string }
export type DiscoveredModelView = {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: unknown
  [key: string]: unknown
}

/* dsh-api-account-controller (0.2.1) remote `account` namespace. Optional on
   the shell's remote proxy: hosts without the account controller leave it
   absent and the page degrades to a muted note. */
export type AccountClientMetadata = {
  /** Requesting UI version; the Host derives Platform request headers from it. */
  version: string
  /** Active UI language; only its primary subtag selects the Platform wire locale. */
  locale: string
  /** Offset from UTC in seconds, positive east of Greenwich. */
  timezoneOffsetSeconds: number
}

export type AccountSignInAttempt = {
  id: string
  phase: 'initializing' | 'waiting-browser' | 'exchanging' | 'committing' | 'succeeded' | 'cancelled' | 'expired' | 'failed'
  authorizeUrl?: string
  expiresAt?: number
  errorCode?: 'no-response' | 'network' | 'protocol' | 'expired' | 'storage'
}

export type AccountView = {
  status: 'signed-out' | 'credential-stored'
  links: { usageUrl: string; topUpUrl: string }
  attempt: AccountSignInAttempt | null
}

/* rc.5 account/watch 的流元素是事件壳：真正的快照在 `state` 里,
   `type` 区分回放快照与凭据变更(消费侧只需要 `state`)。 */
export type AccountUpdate = {
  type: 'snapshot' | 'credentials-changed'
  state: AccountView
}

export type AccountProfileView = {
  id: string | null
  name: string | null
  contact: string | null
  avatarUrl?: string | null
}

/** `AccountDetails['profile']`: profile and balance failures resolve independently. */
export type AccountProfileResult = { status: 'ready'; value: AccountProfileView } | { status: 'failed' }

/** Provider lifetime token returned by `@deepseek-ai/dsh-office-kit`. */
export type OfficeKitGeneration = string

/** Foreground preview vs speculative background conversion priority. */
export type OfficeKitPriority = 'foreground' | 'background'

/** File or directory coordinates on the local filesystem or an execution host (`@deepseek-ai/dsh-api-workspace-files`). */
export type WorkspaceLocation = {
  readonly hostId?: string
  readonly path: string
}

/** Complete workspace byte slice returned by `workspaceFiles.readBytes`. */
export type WorkspaceFileBytes = {
  readonly absolutePath: string
  readonly version: string
  readonly bytes?: number
  readonly offset: number
  readonly data: Uint8Array
  readonly eof: boolean
}

/** PDF bytes converted from an Office document via `remote.officeKit.render`. */
export type RenderedDocumentBytes = WorkspaceFileBytes & {
  readonly missingFonts: readonly string[]
  readonly generation: OfficeKitGeneration
}

/* @deepseek-ai/dsh-mcp-manager (0.4.0-rc.1) remote `mcpManager` namespace. */
export type McpAuthorizationReason = 'missing' | 'expired' | 'binding' | 'rejected' | 'scope'

export type McpOAuthAttemptView = {
  id: string
  phase: 'starting' | 'waiting-browser' | 'exchanging' | 'committing' | 'authorized' | 'cancelled' | 'failed'
  authorizationUrl?: string
  lastError?: string
  [key: string]: unknown
}

export type McpCloseResult = {
  closeConfirmed: boolean
  cleanupError?: string
}

export type McpWaitingAuthorizationStatus = {
  state: 'waiting-authorization'
  reason?: McpAuthorizationReason
  lastError?: string
}

/** Runtime connection state for an MCP server. */
export type McpConnectionStatus =
  | { state: 'closed'; result: McpCloseResult }
  | { state: 'waiting-credentials'; lastError: string }
  | McpWaitingAuthorizationStatus
  | { state: 'connecting'; attempt: number }
  | { state: 'connected'; toolCount: number; connectedAt: number }
  | {
    state: 'reconnecting'
    attempt: number
    maxAttempts: number
    nextRetryAtMs: number
    lastError: string
  }
  | {
    state: 'failed'
    reason: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation'
    lastError?: string
  }

export type McpManagedServerStatus =
  | McpConnectionStatus
  | { state: 'disabled' }
  | { state: 'failed'; reason: 'load'; lastError: string }
  | { state: 'failed'; reason: 'cleanup'; result: McpCloseResult }

export type McpManagedServerView = {
  authorization?: McpOAuthAttemptView
  name: string
  configured: boolean
  status: McpManagedServerStatus
}

export type McpProbeStage = 'connect' | 'list'

export type McpProbeSuccess = {
  ok: true
  serverInfo?: { name: string; version: string }
  toolNames: string[]
  truncated: boolean
  durationMs: number
}

export type McpProbeFailure = {
  ok: false
  stage: McpProbeStage
  message: string
  durationMs: number
}

export type McpProbeResult = (McpProbeSuccess | McpProbeFailure) & McpCloseResult

/* @deepseek-ai/dsh-client-ui-connector-account (0.4.0-rc.1) remote `connectorAccounts`
   namespace. The host half registers connector accounts (MCP connectors and CLI
   app plugins) and serves their views; the shell reads the same view model the
   official Plugins page renders. */
export type ConnectorLocalizedText = string | Readonly<Record<string, string>>

export type ConnectorAccountPhase = 'checking' | 'connecting' | 'connected' | 'disconnected' | 'unavailable'

export type ConnectorAccountCommand =
  | { readonly kind: 'start'; readonly operation: string }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'open' }

export type ConnectorAccountConfirmation = {
  readonly title: ConnectorLocalizedText
  readonly body: ConnectorLocalizedText
  readonly label: ConnectorLocalizedText
}

export type ConnectorAccountButton = {
  readonly label: ConnectorLocalizedText
  readonly command: ConnectorAccountCommand
  readonly variant?: 'primary' | 'ghost'
  readonly confirm?: ConnectorAccountConfirmation
}

export type ConnectorAccountNote = {
  readonly text: ConnectorLocalizedText
  readonly button?: ConnectorAccountButton
}

export type ConnectorAccountFailure = {
  readonly text: ConnectorLocalizedText
  readonly details?: readonly string[]
}

export type ConnectorAccountDisplay = {
  readonly phase: ConnectorAccountPhase
  readonly status: ConnectorLocalizedText
  readonly badge?: ConnectorLocalizedText
  readonly buttons: readonly ConnectorAccountButton[]
  readonly connect?: Extract<ConnectorAccountCommand, { readonly kind: 'start' }>
  readonly detail?: ConnectorLocalizedText
  readonly notes: readonly ConnectorAccountNote[]
  readonly failure?: ConnectorAccountFailure
}

export type ConnectorAccountCopy = {
  readonly title: ConnectorLocalizedText
  readonly hint: ConnectorLocalizedText
  readonly activation: {
    readonly title: ConnectorLocalizedText
    readonly body: ConnectorLocalizedText
    readonly connect: ConnectorLocalizedText
  }
}

export type ConnectorAccountEntry = {
  readonly key: string
  readonly packageName?: string
  readonly copy: ConnectorAccountCopy
  readonly display: ConnectorAccountDisplay
  readonly operation?: { readonly id: string; readonly authorizationUrl?: string }
  readonly result?: { readonly id: string; readonly notice?: ConnectorLocalizedText }
}

export type ConnectorAccountsView = { readonly accounts: readonly ConnectorAccountEntry[] }

export type ConnectorOperationId = string

export type SettingsScopeSnapshot<T> = {
  status: 'loading' | 'ready' | 'unavailable'
  value: T | undefined
  base?: unknown
  user?: unknown
  revision?: number
  writable?: boolean
  mode?: 'host' | 'memory'
}

export type SettingsScope<T> = ObservableSource<SettingsScopeSnapshot<T>> & {
  mutate(ops: readonly SettingsPathOpView[], expectedRevision?: number): Promise<boolean | void>
  set(field: string, value: unknown): Promise<boolean | void>
  unset(field: string): Promise<boolean | void>
}

export type RootOwnerProps = { children?: never }

export type ConnectionState = 'connected' | 'disconnected' | 'connecting'

export type ConnectionHandle = {
  isLoopback?: boolean
  rpc: {
    call: (channel: string, endpoint: string, payload?: unknown, signal?: AbortSignal) => Promise<unknown>
    handle?: unknown
  }
  state: ObservableSource<ConnectionState | undefined>
  generation?: ObservableSource<unknown>
  reconnect?: () => void
}

export type EditorRemote = {
  $on(event: string, listener: () => void): unknown
  models: {
    catalog(): Promise<RpcResult<ModelCatalog>>
    initializeDefaultModel?(): Promise<RpcResult<void>>
  }
  session: {
    selectModel(request: { sessionId: SessionId } & ModelSelection): Promise<RpcResult<{ selected: ModelSelection }>>
    updateQueue?(request: SessionUpdateQueueRequest): Promise<RpcResult<{ accepted: true }>>
    resumeQueue?(request: SessionResumeQueueRequest): Promise<RpcResult<{ accepted: true }>>
  }
  settings: {
    mutate(ns: string, ops: readonly SettingsPathOpView[], expectedRevision: number): Promise<RpcResult<SettingsNamespaceView>>
    openSettingsDocument(signal?: AbortSignal): Promise<RpcResult<{ path?: string }>>
  }
  credentials: {
    describe(refs: string[]): Promise<RpcResult<Record<string, CredentialView>>>
    set(ref: string, value: string): Promise<RpcResult<void>>
    unset(ref: string): Promise<RpcResult<void>>
  }
  llm: {
    listProviders?(): Promise<RpcResult<LlmProviderInfo[]>>
    listConfigurableProviders(): Promise<RpcResult<ConfigurableProviderView[]>>
    discoverModels(settingsNs: string, request: unknown, signal?: AbortSignal): Promise<RpcResult<DiscoveredModelView[]>>
  }
  workspace: {
    create(request: { path: string }): Promise<RpcResult<{ workspace: WorkspaceView; created: boolean }>>
    delete(request: { workspaceId: WorkspaceId }): Promise<RpcResult<unknown>>
  }
  directoryPicker?: {
    pick(): Promise<RpcResult<string | null>>
    list?(path?: string, signal?: AbortSignal): Promise<RpcResult<unknown>>
    createDirectory?(path: string, name: string): Promise<RpcResult<string>>
  }
  agentPresets: {
    list(): Promise<RpcResult<unknown>>
    select(sessionId: SessionId, id: string): Promise<RpcResult<string>>
  }
  /* DeepSeek account controller namespace; absent when the host composition
     does not load it. */
  account?: {
    getState(): Promise<RpcResult<AccountView>>
    startSignIn(
      client: AccountClientMetadata,
      callbackOrigin: string,
      loginSource: 'web' | 'desktop',
    ): Promise<RpcResult<AccountView>>
    cancelSignIn(attemptId: string): Promise<RpcResult<AccountView>>
    signOut(client: AccountClientMetadata): Promise<RpcResult<AccountView>>
    getProfile(client: AccountClientMetadata): Promise<RpcResult<AccountProfileResult | null>>
    hasRunningAccountTasks(): Promise<RpcResult<boolean>>
    /** Streams `{type, state}` events: the full state once, then every change; ends/errors on carrier loss. */
    watch(signal?: AbortSignal): AsyncIterable<AccountUpdate> & { dispose(): void }
  }
  /* Optional DSH 0.4.0-rc.1 workspaceFiles byte-read namespace for binary reference previews (e.g. PDF). */
  workspaceFiles?: {
    readBytes(
      workspaceFileScopeId: SessionId,
      location: WorkspaceLocation,
      options: { readonly range?: { readonly offset?: number; readonly length?: number }; readonly baseFile?: string },
      signal?: AbortSignal,
    ): Promise<RpcResult<WorkspaceFileBytes>>
  }
  /* Optional DSH 0.4.0-rc.1 LibreOffice Kit conversion namespace for Office reference previews. */
  officeKit?: {
    generation(signal?: AbortSignal): Promise<RpcResult<OfficeKitGeneration>>
    render(
      workspaceFileScopeId: SessionId,
      path: string,
      priority: OfficeKitPriority,
      signal?: AbortSignal,
    ): Promise<RpcResult<RenderedDocumentBytes>>
  }
  /* MCP server manager controller namespace; absent when the host composition
     does not load `@deepseek-ai/dsh-mcp-manager`. */
  mcpManager?: {
    /** Streams the complete server list on open and after each status or entry change. */
    watch(signal?: AbortSignal): AsyncIterable<McpManagedServerView[]> & { dispose(): void }
    probe(name: string, signal?: AbortSignal): Promise<RpcResult<McpProbeResult>>
    restart(name: string): Promise<RpcResult<void>>
  }
  /* Connector accounts registry (`@deepseek-ai/dsh-client-ui-connector-account`);
     absent when the host composition does not load it. */
  connectorAccounts?: {
    /** Streams every registered account on open and after each account change. */
    watch(signal?: AbortSignal): AsyncIterable<ConnectorAccountsView> & { dispose(): void }
    start(key: string, operation: string): Promise<RpcResult<ConnectorOperationId>>
    cancel(key: string, id: ConnectorOperationId): Promise<RpcResult<void>>
  }
}

export type EditorSessions = {
  list: ObservableSource<SessionListState>
  create(opts?: { workspaceId?: WorkspaceId; cwd?: string }): Promise<SessionId>
  retain(
    id: SessionId,
    options: { source: 'workspaceOperation' | 'mainView'; signal?: AbortSignal; facets?: { conversation?: boolean } },
  ): EditorSessionReference
  binding(id: SessionId): { session: SessionFace } | undefined
  refresh?(): Promise<void>
}

export type EditorSessionReference = {
  sessionId: SessionId
  binding: { session: SessionFace }
  ready: Promise<{ session: SessionFace }>
  release(): void
}

export type EditorWorkspaces = {
  list: ObservableSource<WorkspaceListState>
  create(input: { path: string }): Promise<WorkspaceView>
  delete(workspaceId: WorkspaceId): Promise<void>
  archiveSession(sessionId: SessionId, options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession(sessionId: SessionId): Promise<void>
  pinSession(sessionId: SessionId): Promise<void>
  unpinSession(sessionId: SessionId): Promise<void>
}

export type EditorUiWorkspace = {
  connectWorkspace(workspaceId: WorkspaceId, authoritativeWorkspace?: WorkspaceView): Promise<SessionId>
  createSession(workspaceId: WorkspaceId): Promise<SessionId>
  /** The shell's editor-owned main session. It is retained while selected. */
  current: ObservableSource<SessionFace | undefined>
  /** Retained file/workspace RPC session; it outlives chat conversation switches. */
  workspace: ObservableSource<SessionFace | undefined>
  openWorkspaceSession(sessionId: SessionId): Promise<void>
  openSession(sessionId: SessionId): Promise<void>
  clearSession(): void
  openWorkspace(workspaceId: WorkspaceId, beforeOpen?: (sessionId: SessionId) => void): Promise<void>
  pickDirectory(): Promise<string | null>
  archiveSession(sessionId: SessionId): Promise<void>
}

/** DSH 0.4 publishes a fresh snapshot around a stable, live node store. */
export type KeyedChatSnapshot = {
  order: readonly string[]
  nodes: { get(key: string): unknown }
}

export type EditorUiConversation = {
  binding(source: SessionId): {
    target(name: 'chat'): ObservableSource<{ legacy?: ChatTranscript } | ChatTranscript | KeyedChatSnapshot | undefined>
  }
}

export type EditorUiSession = {
  sessionStatus?: ObservableSource<ReadonlyMap<SessionId, { pendingInteraction?: unknown }>>
}

export type PendingApproval = {
  kind: 'approval'
  key: string
  sessionId: SessionId
  payload: { approvalId: string; toolName?: string; reason?: string }
  respond: (value: { ok: true; value: ApprovalResponsePayload }) => Promise<unknown>
}

export type PendingQuestion = {
  kind: 'question'
  key: string
  sessionId: SessionId
  respond: (value: { ok: true; value: QuestionResponsePayload }) => Promise<unknown>
}

export type PendingInteraction = PendingApproval | PendingQuestion

export type ApprovalResponsePayload = {
  sessionId: SessionId
  approvalId: string
  outcome: string
}

export type QuestionResponsePayload = {
  sessionId: SessionId
  answer: { answers: Array<{ id: string; selected: string[]; custom?: string }> }
}

export function catalogToSessionModels(catalog: ModelCatalog, current?: ModelSelection | null): SessionModels {
  return {
    current: current ?? catalog.default,
    groups: catalog.groups,
    ...(catalog.failures && catalog.failures.length > 0 ? { failures: catalog.failures } : {}),
  }
}

export function modelSelectionOf(value: unknown): ModelSelection | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as { next?: ModelSelection | null; pending?: ModelSelection | null; lastUsed?: ModelSelection | null }
  const next = record.next ?? record.pending ?? record.lastUsed
  if (!next || typeof next.provider !== 'string' || typeof next.model !== 'string') return undefined
  return next
}

export function emptyTranscript(): ChatTranscript {
  return { nodes: [], partial: null, runningCalls: [] }
}
