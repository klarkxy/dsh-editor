import {
  EDITOR_TURN_ENVELOPE_VERSION,
  EDITOR_TURN_MAX_CHARS,
  PROJECT_CONTEXT_SCHEMA,
  isEditorDocumentPath,
  parseProjectContextEnvelope,
  type EditorTurnChange,
  type EditorTurnEnvelope,
} from 'dsh-editor-workbench/contracts'

/** What the shell reads from the open editor at the moment a message is sent. */
export type ActiveDocumentSnapshot = { path: string; text: string; savedText: string }

export type PreparedTurn = {
  /** Wire text for the author message: the plain request, or the per-turn envelope. */
  text: string
  /** Records the document state this turn reported. */
  commit(): void
}

export type TurnBaselineStore = {
  /** `scope` identifies the work, so the comparison is with the previous turn and not with the previous chat mount. */
  prepare(scope: string, userRequest: string, document?: ActiveDocumentSnapshot): PreparedTurn
}

/** Upper bound for the exact line diff; larger rewrites are reported as one replaced region. */
const MAX_LCS_CELLS = 1_000_000
const MAX_DOCUMENTS_PER_SCOPE = 8
const MAX_SCOPES = 4
const MAX_CHARS_PER_SCOPE = 2_000_000

export function normalizeDocumentPath(path: string): string | undefined {
  const normalized = path.replace(/\\/g, '/')
  return isEditorDocumentPath(normalized) ? normalized : undefined
}

type DiffOp = { kind: 'equal' | 'delete' | 'insert'; text: string }

function splitLines(text: string): string[] {
  return text.split(/\r?\n/)
}

function lcsOps(left: readonly string[], right: readonly string[]): DiffOp[] {
  const width = right.length + 1
  const table = new Int32Array((left.length + 1) * width)
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      table[i * width + j] = left[i] === right[j]
        ? table[(i + 1) * width + j + 1]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) { ops.push({ kind: 'equal', text: left[i]! }); i++; j++ }
    else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) { ops.push({ kind: 'delete', text: left[i]! }); i++ }
    else { ops.push({ kind: 'insert', text: right[j]! }); j++ }
  }
  while (i < left.length) ops.push({ kind: 'delete', text: left[i++]! })
  while (j < right.length) ops.push({ kind: 'insert', text: right[j++]! })
  return ops
}

/**
 * Line-level changes between two document states. `line` is 1-based in the current
 * document and always points at an existing line; a blank line added or removed on its
 * own carries no text and is left out.
 */
export function diffDocumentChanges(before: string, after: string): EditorTurnChange[] {
  const left = splitLines(before)
  const right = splitLines(after)
  let start = 0
  while (start < left.length && start < right.length && left[start] === right[start]) start++
  let leftEnd = left.length
  let rightEnd = right.length
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) { leftEnd--; rightEnd-- }
  const midLeft = left.slice(start, leftEnd)
  const midRight = right.slice(start, rightEnd)
  if (!midLeft.length && !midRight.length) return []
  const ops: DiffOp[] = midLeft.length * midRight.length <= MAX_LCS_CELLS
    ? lcsOps(midLeft, midRight)
    : [...midLeft.map((text): DiffOp => ({ kind: 'delete', text })), ...midRight.map((text): DiffOp => ({ kind: 'insert', text }))]
  const changes: EditorTurnChange[] = []
  let removed: string[] = []
  let added: string[] = []
  let line = start + 1
  let hunkLine = line
  const flush = () => {
    if (!removed.length && !added.length) return
    const removedText = removed.join('\n')
    const addedText = added.join('\n')
    removed = []
    added = []
    if (!removedText && !addedText) return
    changes.push({ line: Math.min(hunkLine, right.length), removed: removedText, added: addedText })
  }
  for (const op of ops) {
    if (op.kind === 'equal') { flush(); line++; continue }
    if (!removed.length && !added.length) hunkLine = line
    if (op.kind === 'delete') removed.push(op.text)
    else { added.push(op.text); line++ }
  }
  flush()
  return changes
}

function withinBudget(changes: readonly EditorTurnChange[]): { changes: EditorTurnChange[]; truncated: boolean } {
  const out: EditorTurnChange[] = []
  let used = 0
  for (const change of changes) {
    const size = change.removed.length + change.added.length
    if (used + size <= EDITOR_TURN_MAX_CHARS) {
      out.push(change)
      used += size
      continue
    }
    /* The first region alone exceeds the budget: keep the head of what is there now and flag the cut. */
    if (out.length === 0) {
      const added = change.added.slice(0, EDITOR_TURN_MAX_CHARS)
      out.push({ line: change.line, removed: change.removed.slice(0, EDITOR_TURN_MAX_CHARS - added.length), added })
    }
    return { changes: out, truncated: true }
  }
  return { changes: out, truncated: false }
}

/** Returns undefined when the path cannot travel in an envelope; the caller then sends the plain request. */
export function buildEditorTurnEnvelope(input: {
  userRequest: string
  document: ActiveDocumentSnapshot
  baseline?: string
}): EditorTurnEnvelope | undefined {
  const path = normalizeDocumentPath(input.document.path)
  if (!path) return undefined
  const unsaved = input.document.text !== input.document.savedText
  /* user_request 排在最前：官方回合大纲只保留前 49 个字符的预览，作者的话要落在里面。 */
  const envelope: EditorTurnEnvelope = {
    user_request: input.userRequest,
    schema: PROJECT_CONTEXT_SCHEMA,
    version: EDITOR_TURN_ENVELOPE_VERSION,
    active_path: path,
    active_document: { status: 'unknown', unsaved },
  }
  if (input.baseline === undefined) return envelope
  const diff = diffDocumentChanges(input.baseline, input.document.text)
  if (!diff.length) {
    envelope.active_document = { status: 'unchanged', unsaved }
    return envelope
  }
  const limited = withinBudget(diff)
  envelope.active_document = {
    status: 'changed',
    unsaved,
    changes: limited.changes,
    ...(limited.truncated ? { truncated: true } : {}),
  }
  return envelope
}

/** Author-facing text of a wire message: the request itself, without the envelope. */
export function authorRequestText(wireText: string): string {
  return parseProjectContextEnvelope(wireText)?.user_request ?? wireText
}

/** Keep an edited queue item's editor context while replacing the author request. */
export function rewriteAuthorRequest(wireText: string, nextRequest: string): string {
  const envelope = parseProjectContextEnvelope(wireText)
  if (envelope?.version !== EDITOR_TURN_ENVELOPE_VERSION) return nextRequest
  return JSON.stringify({ ...envelope, user_request: nextRequest })
}

export function createTurnBaselineStore(): TurnBaselineStore {
  const scopes = new Map<string, Map<string, string>>()
  return {
    prepare(scope, userRequest, document) {
      const path = document ? normalizeDocumentPath(document.path) : undefined
      if (!document || !path) return { text: userRequest, commit() {} }
      const envelope = buildEditorTurnEnvelope({ userRequest, document, baseline: scopes.get(scope)?.get(path) })
      const text = envelope ? JSON.stringify(envelope) : ''
      const commit = () => {
        let documents = scopes.get(scope)
        if (!documents) { documents = new Map(); scopes.set(scope, documents) }
        documents.delete(path)
        documents.set(path, document.text)
        let chars = 0
        for (const value of documents.values()) chars += value.length
        while (documents.size > MAX_DOCUMENTS_PER_SCOPE || (chars > MAX_CHARS_PER_SCOPE && documents.size > 1)) {
          const oldest = documents.keys().next()
          if (oldest.done) break
          chars -= documents.get(oldest.value)!.length
          documents.delete(oldest.value)
        }
        while (scopes.size > MAX_SCOPES) {
          const oldest = scopes.keys().next()
          if (oldest.done) break
          scopes.delete(oldest.value)
        }
      }
      if (envelope && parseProjectContextEnvelope(text)) return { text, commit }
      /* 变化没能通过信封校验时只报路径：模型据此读文件，基线照常推进，避免此后每轮都退回纯文本。 */
      const bare = JSON.stringify({ user_request: userRequest, schema: PROJECT_CONTEXT_SCHEMA, version: EDITOR_TURN_ENVELOPE_VERSION, active_path: path })
      if (!parseProjectContextEnvelope(bare)) return { text: userRequest, commit() {} }
      return { text: bare, commit }
    },
  }
}

/** Shared across chat mounts and segment rollovers: "since the previous turn" must survive both. */
export const editorTurnBaselines = createTurnBaselineStore()

/**
 * Reads the editor at send time and wraps the request. The baseline advances only for an
 * accepted send that starts a turn right away: a queued or steering message may still be
 * edited or removed, so its changes stay in the comparison and later messages repeat them.
 */
export async function sendTurnWithContext(input: {
  scope: string
  userRequest: string
  document?: ActiveDocumentSnapshot
  /** The target session was already running, so the message is queued or steered instead of starting a turn. */
  running: boolean
  send(wireText: string): Promise<{ ok: boolean } | undefined>
  store?: TurnBaselineStore
}): Promise<{ ok: boolean } | undefined> {
  const prepared = (input.store ?? editorTurnBaselines).prepare(input.scope, input.userRequest, input.document)
  const result = await input.send(prepared.text)
  if (result?.ok && !input.running) prepared.commit()
  return result
}
