import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { HostRpcAdmission, HostRpcPeer } from './rpc/channel.ts'

export type RpcResult = { ok: true; value: unknown } | { ok: false; error: { message: string } }

export type RpcBag = {
  call: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<RpcResult>
  handle: (
    channel: string,
    handler: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>,
    options: { authority: string },
  ) => () => void
}

export type SlotSpec = {
  name: string
  children?: Record<string, { kind: string; scope: string }>
}

export type FsTargetLike = {
  targetKey: string
  displayPath: string
}

export type FsVersionLike = string

export type FsInfoLike = {
  version: FsVersionLike
  type: 'file' | 'directory' | 'other'
  size?: number
}

export type FsPathInfoLike = {
  version: FsVersionLike
  type: 'file' | 'directory' | 'symlink' | 'other'
  size?: number
}

export type FsDirEntryLike = {
  name: string
  type: 'file' | 'directory' | 'other'
  target: FsTargetLike
  version?: FsVersionLike
  size?: number
}

export type FsWriteIntentLike =
  | { kind: 'createIfAbsent' }
  | { kind: 'replaceIfVersion'; version: FsVersionLike }

export type SandboxExecutionPolicyLike = {
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  workspaceRoot: string
  sessionId?: string
}

export type FileSystemLike = {
  resolve: (path: string, opts?: { cwd?: string; signal?: AbortSignal }) => Promise<FsTargetLike>
  contains: (parent: FsTargetLike, child: FsTargetLike) => boolean
  stat: (target: FsTargetLike, signal?: AbortSignal) => Promise<FsInfoLike | undefined>
  lstat: (path: string, opts?: { cwd?: string }, signal?: AbortSignal) => Promise<FsPathInfoLike | undefined>
  readText: (target: FsTargetLike, signal?: AbortSignal) => Promise<string>
  listDir: (target: FsTargetLike, signal?: AbortSignal) => Promise<FsDirEntryLike[]>
  writeText: (
    target: FsTargetLike,
    content: string,
    expected?: FsWriteIntentLike,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicyLike,
  ) => Promise<{ operation: 'create' | 'update'; version: FsVersionLike; before: string | null; after: string }>
}

export type SessionLike = {
  readonly id: string
  readonly header: { readonly cwd?: string }
  requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined
}

export type WorkspaceLike = {
  readonly path?: string
  readonly defaultEnvironmentId?: string
  readonly sessionIds: readonly string[]
  readonly accounts?: (sessionId: string) => boolean
}

export type ResolvedWorkspaceLike = {
  readonly path: string
  readonly sessionIds: readonly string[]
}

export type WorkspaceRegistryLike = {
  readonly resolveByPath: (path: string) => Promise<WorkspaceLike | undefined>
  readonly environments?: {
    readonly mainDirectory: (environmentId: string) => string | undefined
  }
}

/**
 * Resolve the canonical directory of a registered Workspace.
 * DSH 0.4.0 moved the path off WorkspaceEntity onto `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`;
 * keep reading `workspace.path` when present for legacy runtimes and test doubles.
 */
export function workspaceDirectory(
  registry: WorkspaceRegistryLike,
  workspace: WorkspaceLike,
): string | undefined {
  if (typeof workspace.path === 'string' && workspace.path.length > 0) return workspace.path
  if (typeof workspace.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId.length > 0) {
    const dir = registry.environments?.mainDirectory(workspace.defaultEnvironmentId)
    if (typeof dir === 'string' && dir.length > 0) return dir
  }
  return undefined
}

export type ManuscriptHost = Context & {
  connection: {
    rpc: RpcBag
    admit?: (request: IncomingMessage) => HostRpcAdmission
    requestRejection?: (request: IncomingMessage) => number | undefined
  }
  webServer: {
    register: (route: {
      kind: 'prefix'
      path: string
      auth: 'required'
      handler: (req: IncomingMessage, res: ServerResponse, peer?: HostRpcPeer) => void | Promise<void>
    }) => () => void
  }
  sessions: { get: (id: string) => SessionLike | undefined }
  workspaceRegistry: WorkspaceRegistryLike
  sandboxPolicy: { resolve: (request: { session: SessionLike }) => SandboxExecutionPolicyLike }
  fs: FileSystemLike
}

export type SessionListSnapshot = {
  current?: string
  byId?: Record<string, { cwd?: string }>
}

export type ManuscriptClient = Context & {
  slots: {
    inject: (key: string, callback: () => unknown) => () => void
    register: (
      spec: SlotSpec,
      render: (props: { sessionId?: string; renderSlot?: (name: string) => unknown }) => unknown,
    ) => () => void
  }
  sessions: {
    list?: {
      getSnapshot?: () => SessionListSnapshot
      subscribe?: (fn: () => void) => () => void
    }
  }
  uiWorkspace: { current?: { getSnapshot(): { sessionId: string } | undefined; subscribe(listener: () => void): () => void } }
  uiSession: { adapter: { current: { getSnapshot(): { key?: string }; subscribe(listener: () => void): () => void } } }
  connection: { rpc: RpcBag }
}

export class WorkspaceAuthorityError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'SESSION_REQUIRED'
      | 'SESSION_NOT_FOUND'
      | 'SESSION_CWD_MISSING'
      | 'WORKSPACE_NOT_FOUND'
      | 'WORKSPACE_MISMATCH'
      | 'WORKSPACE_UNAVAILABLE',
    readonly context: { sessionId?: string; workspacePath?: string } = {},
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'WorkspaceAuthorityError'
  }
}

export type WorkspaceAccess = {
  session: SessionLike
  workspace: ResolvedWorkspaceLike
  root: FsTargetLike
  policy: SandboxExecutionPolicyLike
}

/**
 * Select a live session and derive its registered canonical workspace.
 *
 * This is deliberately a live-session selection boundary, not caller
 * authentication: generic loopback RPC does not expose connection identity.
 */
export async function resolveWorkspaceAccess(
  host: ManuscriptHost,
  sessionId: string,
  signal?: AbortSignal,
): Promise<WorkspaceAccess> {
  if (!sessionId) throw new WorkspaceAuthorityError('session id is required', 'SESSION_REQUIRED', { sessionId })
  const session = host.sessions.get(sessionId)
  if (!session) throw new WorkspaceAuthorityError('session is not live', 'SESSION_NOT_FOUND', { sessionId })
  const cwd = session.header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new WorkspaceAuthorityError('session has no workspace cwd', 'SESSION_CWD_MISSING', { sessionId })
  }

  let workspace: WorkspaceLike | undefined
  try {
    workspace = await host.workspaceRegistry.resolveByPath(cwd)
  } catch (error) {
    throw new WorkspaceAuthorityError(
      'session workspace is unavailable',
      'WORKSPACE_UNAVAILABLE',
      { sessionId, workspacePath: cwd },
      { cause: error },
    )
  }
  if (!workspace) {
    throw new WorkspaceAuthorityError(
      'session cwd is not a registered workspace',
      'WORKSPACE_NOT_FOUND',
      { sessionId, workspacePath: cwd },
    )
  }
  const workspacePath = workspaceDirectory(host.workspaceRegistry, workspace)
  if (!workspacePath) {
    throw new WorkspaceAuthorityError(
      'registered workspace has no canonical directory',
      'WORKSPACE_UNAVAILABLE',
      { sessionId, workspacePath: cwd },
    )
  }
  const ownsSession = typeof workspace.accounts === 'function'
    ? workspace.accounts(String(session.id))
    : workspace.sessionIds.some((id) => String(id) === String(session.id))
  if (!ownsSession) {
    throw new WorkspaceAuthorityError(
      'session is not attached to this workspace',
      'WORKSPACE_MISMATCH',
      { sessionId, workspacePath },
    )
  }

  const root = await host.fs.resolve('.', { cwd: workspacePath, signal })
  const rootInfo = await host.fs.stat(root, signal)
  if (!rootInfo || rootInfo.type !== 'directory') {
    throw new WorkspaceAuthorityError(
      'registered workspace is not a readable directory',
      'WORKSPACE_UNAVAILABLE',
      { sessionId, workspacePath },
    )
  }
  return {
    session,
    workspace: { path: workspacePath, sessionIds: workspace.sessionIds },
    root,
    policy: host.sandboxPolicy.resolve({ session }),
  }
}

export function asHost(ctx: Context): ManuscriptHost {
  return ctx as ManuscriptHost
}

export function asClient(ctx: Context): ManuscriptClient {
  return ctx as ManuscriptClient
}

// One live Host owns workspace mutations. Queue top-level RPCs only; the file
// primitives remain unqueued so a multi-file operation can call them directly.
const workspaceWrites = new Map<string, Promise<unknown>>()
export function withWorkspaceWrite<T>(rootKey: string, operation: () => Promise<T>): Promise<T> {
  const previous = workspaceWrites.get(rootKey) ?? Promise.resolve()
  const result = previous.catch(() => undefined).then(operation)
  workspaceWrites.set(rootKey, result)
  void result.finally(() => {
    if (workspaceWrites.get(rootKey) === result) workspaceWrites.delete(rootKey)
  }).catch(() => undefined)
  return result
}
