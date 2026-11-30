import JSZip from 'jszip'
import { WORKBENCH_RPC_CHANNEL } from 'dsh-editor-workbench/contracts'
import type {
  DeepseekChatImportFailureReason,
  DeepseekChatImportLimits,
  DeepseekChatImportLine,
  DeepseekChatImportResponse,
  DeepseekChatImportResult,
  EditorRemote,
  SessionId,
  WorkspaceId,
} from '../dsh-compat.ts'
import { t } from '../i18n/index.ts'
import { errorMessage, safeRpcCall, type ShellContext } from '../client/shared.ts'
import type { DeepseekChatImportRemote } from '../client/chat-import-remote.ts'

export type ChatImportProgress =
  | { readonly phase: 'preparing' }
  | { readonly phase: 'uploading'; readonly fraction: number }
  | { readonly phase: 'reading' }
  | { readonly phase: 'importing'; readonly done: number; readonly total: number }

export type ChatImportFailureCode =
  | DeepseekChatImportFailureReason
  | 'invalid-json'
  | 'unsupported-json'
  | 'remote-unavailable'
  | 'upload-failed'
  | 'aborted'
  | 'unknown'

export type ChatImportOutcome =
  | { readonly ok: true; readonly result: DeepseekChatImportResult }
  | {
      readonly ok: false
      readonly code: ChatImportFailureCode
      readonly message?: string
      readonly actualBytes?: number
      readonly limitBytes?: number
    }

export type UploadAnswer = DeepseekChatImportResponse | { readonly ok: false; readonly transport: string }

type PageTransportFetch = (input: string | URL, init: RequestInit) => Promise<Response>

interface PageTransportGlobal {
  __DSH_TRANSPORT__?: { fetch?: PageTransportFetch }
}

type AnswerStep =
  | { readonly kind: 'progress'; readonly done: number; readonly total: number }
  | { readonly kind: 'outcome'; readonly outcome: DeepseekChatImportResponse }
  | { readonly kind: 'invalid' }

const FAILURE_REASON_SET = new Set<DeepseekChatImportFailureReason>([
  'too-large',
  'unreadable-archive',
  'missing-manifest',
  'missing-index',
  'unsupported-version',
  'no-conversations',
  'workspace-not-found',
  'busy',
])

const UPLOAD_ROUTE = 'api/deepseek-chat-import/archive'
const INVALID_ANSWER_MESSAGE = 'the server answered with invalid JSON'
const MISSING_OUTCOME_MESSAGE = 'the server ended the answer without a result'
const SUPPORTED_EXPORT_FORMAT_VERSION = 3

function asImportRemote(value: unknown): DeepseekChatImportRemote | undefined {
  if (!value || typeof value !== 'object') return undefined
  return typeof (value as DeepseekChatImportRemote).limits === 'function' ? value as DeepseekChatImportRemote : undefined
}

/**
 * Read the import remote without throwing when Cordis refuses an uninjected
 * `ctx.remote.deepseekChatImport` access.
 */
export function peekDeepseekChatImport(
  ctx: Partial<ShellContext> | undefined,
  fallback?: DeepseekChatImportRemote,
): DeepseekChatImportRemote | undefined {
  if (fallback && typeof fallback.limits === 'function') return fallback
  try {
    if (typeof ctx?.get === 'function') {
      const fromGet = asImportRemote(ctx.get('remote.deepseekChatImport', true))
      if (fromGet) return fromGet
    }
  } catch { /* get refused in this fiber */ }
  try {
    return asImportRemote(ctx?.remote?.deepseekChatImport)
  } catch {
    /* Cordis: registered namespace is not on this fiber's inject list. */
    return undefined
  }
}

/** Check whether DeepSeek chat import can run for the active workspace and remote. */
export function canImportDeepseekChat(
  ctx: Partial<ShellContext> | undefined,
  workspaceId?: WorkspaceId,
  importRemote?: DeepseekChatImportRemote,
): boolean {
  if (!workspaceId) return false
  return typeof peekDeepseekChatImport(ctx, importRemote)?.limits === 'function'
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Pick the positive archive byte limit returned by the host remote service. */
export function resolveMaxArchiveBytes(limits?: DeepseekChatImportLimits | null): number | undefined {
  if (!limits || typeof limits !== 'object') return undefined
  return positiveFinite(limits.maxUploadBytes) ?? positiveFinite(limits.maxArchiveBytes)
}

/** Format byte counts cleanly for archive limits and picked files. */
export function formatArchiveBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const rounded = unit === 0 ? String(Math.round(value)) : (value >= 10 ? value.toFixed(0) : value.toFixed(1))
  return `${rounded} ${units[unit]}`
}

function limitsFnOf(remote: EditorRemote | DeepseekChatImportRemote | undefined): DeepseekChatImportRemote['limits'] | undefined {
  const direct = asImportRemote(remote)
  if (direct) return direct.limits
  try {
    return asImportRemote((remote as EditorRemote | undefined)?.deepseekChatImport)?.limits
  } catch {
    return undefined
  }
}

/** Read host import limits from `ctx.remote.deepseekChatImport.limits`. */
export async function fetchDeepseekChatImportLimits(
  remote: EditorRemote | DeepseekChatImportRemote | undefined,
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly limits: DeepseekChatImportLimits; readonly maxBytes: number } | { readonly ok: false; readonly code: ChatImportFailureCode; readonly message?: string }> {
  const limitsFn = limitsFnOf(remote)
  if (typeof limitsFn !== 'function') {
    return { ok: false, code: 'remote-unavailable' }
  }
  try {
    const response = await limitsFn(signal)
    if (!response.ok) {
      return { ok: false, code: 'unknown', message: response.error?.message }
    }
    const maxBytes = resolveMaxArchiveBytes(response.value)
    if (maxBytes === undefined) {
      return { ok: false, code: 'unknown', message: 'Invalid import limit returned by host' }
    }
    return { ok: true, limits: response.value, maxBytes }
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) return { ok: false, code: 'aborted' }
    return { ok: false, code: 'unknown', message: error instanceof Error ? error.message : String(error) }
  }
}

type NormalizedSession = {
  id: string
  title: string | null
  current_message_id: number | null
  inserted_at: string
  updated_at: string
  messages: Array<{
    id: number
    parent_id: number | null
    role: 'USER' | 'ASSISTANT'
    status: string
    inserted_at: string
    fragments: Array<Record<string, unknown>>
  }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validTimestamp(value: unknown, fallback: string): string | undefined {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'string') return undefined
  return Number.isFinite(Date.parse(value)) ? value : undefined
}

function normalizeMessage(
  raw: unknown,
  index: number,
  fallbackTime: string,
  previousId: number | null,
): NormalizedSession['messages'][number] | undefined {
  if (!isRecord(raw)) return undefined
  const roleUpper = typeof raw.role === 'string' ? raw.role.toUpperCase() : ''
  if (roleUpper !== 'USER' && roleUpper !== 'ASSISTANT') return undefined
  const insertedAt = validTimestamp(raw.inserted_at, fallbackTime)
  if (!insertedAt) return undefined
  let fragments: Array<Record<string, unknown>> | undefined
  if (Array.isArray(raw.fragments) && raw.fragments.every((item) => isRecord(item) && typeof item.type === 'string')) {
    fragments = raw.fragments as Array<Record<string, unknown>>
  } else if (typeof raw.content === 'string') {
    fragments = [{ type: roleUpper === 'USER' ? 'REQUEST' : 'RESPONSE', content: raw.content }]
  } else if (typeof raw.text === 'string') {
    fragments = [{ type: roleUpper === 'USER' ? 'REQUEST' : 'RESPONSE', content: raw.text }]
  }
  if (!fragments) return undefined
  const id = typeof raw.id === 'number' && Number.isInteger(raw.id) && raw.id >= 0 ? raw.id : index + 1
  const parentId = raw.parent_id === null
    ? null
    : (typeof raw.parent_id === 'number' && Number.isInteger(raw.parent_id) && raw.parent_id >= 0
        ? raw.parent_id
        : previousId)
  const status = typeof raw.status === 'string' && raw.status.length > 0 ? raw.status : 'FINISHED'
  return { id, parent_id: parentId, role: roleUpper, status, inserted_at: insertedAt, fragments }
}

function normalizeConversation(raw: unknown, index: number): NormalizedSession | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.messages)) return undefined
  const nowIso = new Date().toISOString()
  const insertedAt = validTimestamp(raw.inserted_at, nowIso)
  if (!insertedAt) return undefined
  const updatedAt = validTimestamp(raw.updated_at, insertedAt)
  if (!updatedAt) return undefined
  const messages: NormalizedSession['messages'] = []
  let previousId: number | null = null
  for (let i = 0; i < raw.messages.length; i += 1) {
    const msg = normalizeMessage(raw.messages[i], i, insertedAt, previousId)
    if (!msg) return undefined
    messages.push(msg)
    previousId = msg.id
  }
  const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : `imported-${index + 1}`
  const title = raw.title === null || raw.title === undefined
    ? null
    : (typeof raw.title === 'string' ? raw.title : String(raw.title))
  const currentMessageId = typeof raw.current_message_id === 'number' && Number.isInteger(raw.current_message_id) && raw.current_message_id >= 0
    ? raw.current_message_id
    : null
  return {
    id,
    title,
    current_message_id: currentMessageId,
    inserted_at: insertedAt,
    updated_at: updatedAt,
    messages,
  }
}

/** One ZIP path segment for `chat_sessions/{id}.json`; unique within the archive. */
export function archiveSessionId(raw: string, used: Set<string>): string {
  const last = raw.split(/[/\\]/).filter((part) => part !== '' && part !== '.' && part !== '..').pop() ?? ''
  const cleaned = last.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120)
  const base = cleaned.length > 0 ? cleaned : 'imported'
  let id = base
  let n = 2
  while (used.has(id)) {
    id = `${base}-${n}`
    n += 1
  }
  used.add(id)
  return id
}

/** Convert supported DeepSeek JSON export shapes into an in-memory v3 export `.zip` archive. */
export async function buildDeepseekZipFromJson(parsed: unknown): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly code: 'unsupported-json' }> {
  const sessions: NormalizedSession[] = []
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return { ok: false, code: 'unsupported-json' }
    for (let i = 0; i < parsed.length; i += 1) {
      const normalized = normalizeConversation(parsed[i], i)
      if (!normalized) return { ok: false, code: 'unsupported-json' }
      sessions.push(normalized)
    }
  } else if (isRecord(parsed)) {
    if (Array.isArray(parsed.messages)) {
      const normalized = normalizeConversation(parsed, 0)
      if (!normalized) return { ok: false, code: 'unsupported-json' }
      sessions.push(normalized)
    } else {
      const rawSessions = parsed.chat_sessions ?? parsed.sessions ?? parsed.conversations
      const rawIndex = Array.isArray(parsed.chat_session_index)
        ? parsed.chat_session_index
        : (Array.isArray(parsed.index) ? parsed.index : undefined)
      const list = Array.isArray(rawSessions)
        ? rawSessions
        : (isRecord(rawSessions) ? Object.entries(rawSessions).map(([key, val]) => (isRecord(val) ? { id: key, ...val } : val)) : undefined)
      if (!list || list.length === 0) return { ok: false, code: 'unsupported-json' }
      const indexById = new Map<string, Record<string, unknown>>()
      if (rawIndex) {
        for (const item of rawIndex) {
          if (isRecord(item) && typeof item.id === 'string') indexById.set(item.id, item)
        }
      }
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i]
        const merged = isRecord(entry) && typeof entry.id === 'string' && indexById.has(entry.id)
          ? { ...indexById.get(entry.id), ...entry }
          : entry
        const normalized = normalizeConversation(merged, i)
        if (!normalized) return { ok: false, code: 'unsupported-json' }
        sessions.push(normalized)
      }
    }
  } else {
    return { ok: false, code: 'unsupported-json' }
  }

  const usedIds = new Set<string>()
  for (const session of sessions) {
    session.id = archiveSessionId(session.id, usedIds)
  }

  const zip = new JSZip()
  zip.file('manifest.json', JSON.stringify({ export_format_version: SUPPORTED_EXPORT_FORMAT_VERSION }))
  zip.file(
    'chat_session_index.json',
    JSON.stringify(sessions.map((session) => ({
      id: session.id,
      inserted_at: session.inserted_at,
      updated_at: session.updated_at,
    }))),
  )
  for (const session of sessions) {
    zip.file(
      `chat_sessions/${session.id}.json`,
      JSON.stringify({
        id: session.id,
        title: session.title,
        current_message_id: session.current_message_id,
        inserted_at: session.inserted_at,
        messages: session.messages,
      }),
    )
  }
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  return { ok: true, bytes }
}

function isJsonArchiveFile(file: Pick<Blob, 'type'> & { readonly name?: string }): boolean {
  const name = file.name?.toLowerCase() ?? ''
  if (name.endsWith('.json')) return true
  if (name.endsWith('.zip')) return false
  return file.type === 'application/json' || file.type === 'text/json'
}

/** Validate picked `.zip` or `.json` file against size limits, packing `.json` into a v3 `.zip` when needed. */
export async function prepareDeepseekChatArchive(
  file: Blob & { readonly name?: string },
  maxBytes?: number,
): Promise<{ readonly ok: true; readonly archive: Blob; readonly size: number } | { readonly ok: false; readonly code: ChatImportFailureCode; readonly actualBytes?: number; readonly limitBytes?: number }> {
  if (maxBytes !== undefined && file.size > maxBytes) {
    return { ok: false, code: 'too-large', actualBytes: file.size, limitBytes: maxBytes }
  }
  if (!isJsonArchiveFile(file)) {
    return { ok: true, archive: file, size: file.size }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    return { ok: false, code: 'invalid-json' }
  }
  const packed = await buildDeepseekZipFromJson(parsed)
  if (!packed.ok) {
    return { ok: false, code: packed.code }
  }
  const bytes = new Uint8Array(packed.bytes.byteLength)
  bytes.set(packed.bytes)
  const archive = new Blob([bytes.buffer], { type: 'application/zip' })
  if (maxBytes !== undefined && archive.size > maxBytes) {
    return { ok: false, code: 'too-large', actualBytes: archive.size, limitBytes: maxBytes }
  }
  return { ok: true, archive, size: archive.size }
}

/** Parse one complete NDJSON line returned by `/api/deepseek-chat-import/archive`. */
export function parseDeepseekChatImportLine(raw: string): DeepseekChatImportLine | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value.type !== 'string') return undefined
  if (value.type === 'progress') {
    if (typeof value.done !== 'number' || typeof value.total !== 'number') return undefined
    return { type: 'progress', done: value.done, total: value.total }
  }
  if (value.type === 'outcome') {
    const outcome = value.outcome
    if (!isRecord(outcome) || typeof outcome.ok !== 'boolean') return undefined
    if (outcome.ok) {
      if (!isRecord(outcome.value) || !Array.isArray(outcome.value.sessionIds)) return undefined
      return { type: 'outcome', outcome: { ok: true, value: outcome.value as unknown as DeepseekChatImportResult } }
    }
    if (!isRecord(outcome.error) || typeof outcome.error.reason !== 'string' || typeof outcome.error.message !== 'string') {
      return undefined
    }
    if (!FAILURE_REASON_SET.has(outcome.error.reason as DeepseekChatImportFailureReason)) return undefined
    return {
      type: 'outcome',
      outcome: {
        ok: false,
        error: {
          reason: outcome.error.reason as DeepseekChatImportFailureReason,
          message: outcome.error.message,
        },
      },
    }
  }
  return undefined
}

/** Collect progressive NDJSON lines and track the final host outcome. */
export function createNdjsonAnswerCollector(onProgress: (progress: ChatImportProgress) => void) {
  let parsed = 0
  let invalid = false
  let finalOutcome: DeepseekChatImportResponse | undefined
  return {
    take(text: string): boolean {
      const steps: AnswerStep[] = []
      for (let end = text.indexOf('\n', parsed); end >= 0; end = text.indexOf('\n', parsed)) {
        const chunk = text.slice(parsed, end).trim()
        parsed = end + 1
        if (!chunk) continue
        const line = parseDeepseekChatImportLine(chunk)
        if (!line) steps.push({ kind: 'invalid' })
        else if (line.type === 'progress') steps.push({ kind: 'progress', done: line.done, total: line.total })
        else steps.push({ kind: 'outcome', outcome: line.outcome })
      }
      for (const step of steps) {
        if (step.kind === 'invalid') {
          invalid = true
          return true
        }
        if (step.kind === 'progress') {
          onProgress({ phase: 'importing', done: step.done, total: step.total })
        } else {
          finalOutcome = step.outcome
        }
      }
      return false
    },
    finish(trailingText?: string): UploadAnswer {
      if (!invalid && trailingText && parsed < trailingText.length) {
        const rest = trailingText.slice(parsed).trim()
        if (rest) {
          const line = parseDeepseekChatImportLine(rest)
          if (!line) invalid = true
          else if (line.type === 'progress') onProgress({ phase: 'importing', done: line.done, total: line.total })
          else finalOutcome = line.outcome
        }
      }
      if (invalid) return { ok: false, transport: INVALID_ANSWER_MESSAGE }
      if (finalOutcome !== undefined) return finalOutcome
      return { ok: false, transport: MISSING_OUTCOME_MESSAGE }
    },
  }
}

export function buildArchiveUploadUrl(workspaceId: WorkspaceId): URL {
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://localhost/'
  const url = new URL(UPLOAD_ROUTE, base)
  url.searchParams.set('workspaceId', workspaceId)
  return url
}

async function readFetchStream(
  response: Response,
  onProgress: (progress: ChatImportProgress) => void,
  signal?: AbortSignal,
): Promise<UploadAnswer> {
  if (!response.body) {
    const collector = createNdjsonAnswerCollector(onProgress)
    const text = await response.text()
    collector.take(text)
    return collector.finish(text)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const collector = createNdjsonAnswerCollector(onProgress)
  let received = ''
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const chunk = await reader.read()
      if (chunk.done) break
      received += decoder.decode(chunk.value, { stream: true })
      if (collector.take(received)) {
        await reader.cancel().catch(() => {})
        return collector.finish()
      }
    }
    received += decoder.decode()
    collector.take(received)
    return collector.finish(received)
  } finally {
    reader.releaseLock()
  }
}

/** Upload an export archive directly to the host upload route with streaming progress. */
export async function uploadDeepseekChatArchive(
  archive: Blob,
  workspaceId: WorkspaceId,
  onProgress: (progress: ChatImportProgress) => void,
  signal?: AbortSignal,
): Promise<UploadAnswer> {
  const url = buildArchiveUploadUrl(workspaceId)
  const transportFetch = (globalThis as PageTransportGlobal).__DSH_TRANSPORT__?.fetch
  if (typeof transportFetch === 'function') {
    onProgress({ phase: 'reading' })
    const response = await transportFetch(url.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: archive,
      signal,
    })
    return await readFetchStream(response, onProgress, signal)
  }

  return await new Promise<UploadAnswer>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const collector = createNdjsonAnswerCollector(onProgress)
    let uploadFinished = false

    const abortHandler = () => { xhr.abort() }
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'))
        return
      }
      signal.addEventListener('abort', abortHandler, { once: true })
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', abortHandler)
    }

    xhr.open('POST', url.toString())
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.responseType = 'text'

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress({ phase: 'uploading', fraction: Math.min(1, Math.max(0, event.loaded / event.total)) })
      }
    }
    xhr.upload.onload = () => {
      uploadFinished = true
      onProgress({ phase: 'reading' })
    }
    xhr.onprogress = () => {
      if (!uploadFinished) {
        uploadFinished = true
        onProgress({ phase: 'reading' })
      }
      if (collector.take(xhr.responseText)) {
        xhr.abort()
        cleanup()
        resolve(collector.finish())
      }
    }
    xhr.onload = () => {
      cleanup()
      collector.take(xhr.responseText)
      resolve(collector.finish(xhr.responseText))
    }
    xhr.onerror = () => {
      cleanup()
      resolve({ ok: false, transport: `HTTP transport error (${xhr.status || 0})` })
    }
    xhr.onabort = () => {
      cleanup()
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'))
      } else {
        resolve({ ok: false, transport: 'Upload aborted' })
      }
    }
    xhr.send(archive)
  })
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'Aborted')
}

export type ChatImportDeps = {
  upload?: (
    archive: Blob,
    workspaceId: WorkspaceId,
    onProgress: (progress: ChatImportProgress) => void,
    signal?: AbortSignal,
  ) => Promise<UploadAnswer>
}

/** Run end-to-end check-limits, pack-if-json, upload, and refresh sessions for the workspace. */
export async function importDeepseekChatArchive(
  ctx: Partial<ShellContext>,
  file: Blob & { readonly name?: string },
  workspaceId: WorkspaceId,
  onProgress: (progress: ChatImportProgress) => void,
  signal?: AbortSignal,
  deps?: ChatImportDeps,
): Promise<ChatImportOutcome> {
  if (signal?.aborted) return { ok: false, code: 'aborted' }
  const limitCheck = await fetchDeepseekChatImportLimits(peekDeepseekChatImport(ctx) ?? ctx.remote, signal)
  if (!limitCheck.ok) return limitCheck

  onProgress({ phase: 'preparing' })
  const prepared = await prepareDeepseekChatArchive(file, limitCheck.maxBytes)
  if (!prepared.ok) return prepared
  if (signal?.aborted) return { ok: false, code: 'aborted' }

  try {
    const upload = deps?.upload ?? uploadDeepseekChatArchive
    const answer = await upload(prepared.archive, workspaceId, onProgress, signal)
    if ('transport' in answer) {
      return { ok: false, code: 'upload-failed', message: answer.transport }
    }
    if (!answer.ok) {
      return { ok: false, code: answer.error.reason, message: answer.error.message }
    }
    return { ok: true, result: answer.value }
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) return { ok: false, code: 'aborted' }
    return { ok: false, code: 'upload-failed', message: error instanceof Error ? error.message : String(error) }
  } finally {
    await ctx.sessions?.refresh?.()?.catch(() => {})
  }
}

/**
 * Load an imported conversation into the live session table, make it the
 * work's current companion segment, then switch the visible chat to it.
 * Does not confirm unsaved drafts; the Shell wraps this with
 * `canLeaveAssistantDraft`.
 */
export async function openImportedChatSession(
  ctx: Partial<ShellContext>,
  sessionId: SessionId,
): Promise<void> {
  if (!ctx.sessions?.retain) throw new Error('session switcher is unavailable')
  if (!ctx.uiWorkspace?.openSession) throw new Error('session switcher is unavailable')
  const held = ctx.sessions.retain(sessionId, { source: 'workspaceOperation' })
  try {
    await held.ready
    const rpc = ctx.connection?.rpc
    if (rpc) {
      const attached = await safeRpcCall(() => rpc.call(WORKBENCH_RPC_CHANNEL, 'bot.attach', {
        sessionId,
        reason: 'first',
      }))
      if (!attached.ok) throw new Error(errorMessage(attached))
    }
    await ctx.uiWorkspace.openSession(sessionId)
  } finally {
    held.release()
  }
}

/** Map a structured import failure code to a localized message. */
export function formatImportFailure(
  outcome: Extract<ChatImportOutcome, { ok: false }>,
): string {
  switch (outcome.code) {
    case 'too-large': {
      const actual = outcome.actualBytes !== undefined ? formatArchiveBytes(outcome.actualBytes) : '-'
      const limit = outcome.limitBytes !== undefined ? formatArchiveBytes(outcome.limitBytes) : '-'
      return outcome.actualBytes !== undefined && outcome.limitBytes !== undefined
        ? t('chatImport.errorTooLarge', { actual, limit })
        : (outcome.message ?? t('chatImport.errorUploadFailed', { detail: 'too-large' }))
    }
    case 'invalid-json':
      return t('chatImport.errorInvalidJson')
    case 'unsupported-json':
      return t('chatImport.errorUnsupportedJson')
    case 'unreadable-archive':
      return t('chatImport.errorUnreadableArchive')
    case 'missing-manifest':
      return t('chatImport.errorMissingManifest')
    case 'missing-index':
      return t('chatImport.errorMissingIndex')
    case 'unsupported-version':
      return t('chatImport.errorUnsupportedVersion')
    case 'no-conversations':
      return t('chatImport.errorNoConversations')
    case 'workspace-not-found':
      return t('chatImport.errorWorkspaceNotFound')
    case 'busy':
      return t('chatImport.errorBusy')
    case 'remote-unavailable':
      return t('chatImport.errorRemoteUnavailable')
    case 'aborted':
      return t('chatImport.errorAborted')
    case 'upload-failed':
    case 'unknown':
    default:
      return t('chatImport.errorUploadFailed', { detail: outcome.message || outcome.code })
  }
}
