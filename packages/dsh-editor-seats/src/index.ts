/**
 * Browser-safe Shell extension seats.
 *
 * How a sidebar contribution receives context
 * ------------------------------------------
 * `ctx.slots.renderSlot` on the client renderer only accepts `'root'`
 * (renderer SlotRegistry: `renderSlot(key, owner)` is the root entry;
 * official `dsh-client-runtime` types are gone). Child list seats
 * render through the `renderSlot` function the slot renderer injects into the
 * root entry's props (`RootOwnerProps` plus that face).
 *
 * Shell calls `renderSlot(SIDEBAR_TOOLS_SLOT, seatContext)` and
 * `renderSlot(CENTER_OVERLAYS_SLOT, seatContext)` with the same owner
 * object. The renderer merges that owner into each contribution's
 * registered `render` component props (together with global standard kit
 * fields such as `useSessions`). A contribution of the form
 * `(props: ShellToolSeatContext) => …` therefore receives `sessionId`,
 * `openDocument`, `ProposalCard`, and the rest as its own props.
 */
import type { ComponentType, KeyboardEvent, MouseEvent, ReactNode, RefObject } from 'react'

export const SIDEBAR_TOOLS_SLOT = 'dsh-editor.sidebar.tools'
export const CENTER_OVERLAYS_SLOT = 'dsh-editor.center.overlays'
/** Non-transcript cards. Rendering here never adds a user message or tool result. */
export const CHAT_EVENTS_SLOT = 'dsh-editor.chat.events'
/** Optional model settings page; its owner provides the native provider editor. */
export const MODEL_SETTINGS_SLOT = 'dsh-editor.settings.models'
export const COMMANDS_SERVICE = 'dshEditorCommands'
/** Chat tool-result cards. Plugins `inject` this and `register` a renderer per tool name. */
export const MESSAGE_CARDS_SERVICE = 'dshEditorMessageCards'
/**
 * Layout contract for `CENTER_OVERLAYS_SLOT` contributions: put this attribute
 * on the overlay's root element while it is open (render `null` when closed).
 * The Shell places any element carrying it into the editor's grid cell and
 * hides the editor underneath; plugins must not write their own grid rules.
 */
export const CENTER_OVERLAY_ATTRIBUTE = 'data-dsh-center-overlay'

export type ShellLocale = 'zh' | 'en'

/** Range accepted by today's `openDocument(path, hit)` (SearchHit / ProofreadFinding). */
export type ShellRange = {
  start: number
  end: number
  version?: string
  line?: number
  column?: number
  excerpt?: string
}

export type ShellProposalCardProps = {
  sessionId: string
  proposal: {
    marker: 'dsh-editor.proposal'
    version: 1
    kind: 'edit'
    path: string
    oldText: string
    newText: string
    summary: string
  }
  onApplied(path: string): void
  onDismiss?(): void
}

/** Host Select contract. Empty option values stay injective via a `v:` encoding in the shell implementation. */
export type ShellSelectProps = {
  value: string
  options: readonly { value: string; label: string }[]
  onChange(value: string): void
  disabled?: boolean
  'aria-label': string
  placeholder?: string
}

/**
 * Host Dialog contract. The shell owns the Radix title/description, a single
 * modal focus/scroll stack, and restoration to the invoking element when no
 * Trigger is used. Children own the visible header/footer.
 */
export type ShellDialogProps = {
  open: boolean
  onOpenChange(open: boolean): void
  title: string
  description?: string
  children?: ReactNode
  className?: string
  overlayClassName?: string
  dismissible?: boolean
  initialFocusRef?: RefObject<HTMLElement | null>
}

/** Host Button contract. Variants map onto the shell's shared action classes. */
export type ShellButtonProps = {
  type?: 'button' | 'submit'
  variant?: 'default' | 'primary' | 'danger' | 'icon'
  className?: string
  disabled?: boolean
  title?: string
  onClick?(event: MouseEvent<HTMLButtonElement>): void
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-pressed'?: boolean
  'aria-expanded'?: boolean
  'aria-selected'?: boolean
  'aria-checked'?: boolean
  'aria-current'?: boolean | 'true' | 'false' | 'page' | 'step' | 'location' | 'date' | 'time'
  'aria-controls'?: string
  'aria-describedby'?: string
  'data-testid'?: string
  role?: string
  tabIndex?: number
  children?: ReactNode
}

/** Host Input contract. Single-line text input with IME-safe Enter handling. */
export type ShellInputProps = {
  value: string
  onChange(value: string): void
  disabled?: boolean
  maxLength?: number
  placeholder?: string
  type?: 'text' | 'search' | 'password'
  'aria-label'?: string
  autoFocus?: boolean
  className?: string
  'data-testid'?: string
  onKeyDown?(event: KeyboardEvent<HTMLInputElement>): void
}

/** Host TextArea contract. Multiline text with IME-safe Enter handling left to the caller. */
export type ShellTextAreaProps = {
  value: string
  onChange(value: string): void
  disabled?: boolean
  maxLength?: number
  placeholder?: string
  rows?: number
  'aria-label'?: string
  autoFocus?: boolean
  className?: string
  'data-testid'?: string
  onKeyDown?(event: KeyboardEvent<HTMLTextAreaElement>): void
}

export type ShellToolSeatContext = {
  /** Live workbench session, or empty when no workspace is open. */
  sessionId: string
  /** Currently open manuscript path, or empty. */
  activePath: string
  /** True when the open editor buffer has unsaved changes. */
  editorDirty: boolean
  /** Bumps when the file tree should reload. */
  treeRevision: number
  /** Bumps when the open document should reload from disk. */
  contentRevision: number
  /** Author-facing UI language. */
  locale: ShellLocale
  /** Open a document, optionally revealing a range. */
  openDocument(path: string, range?: ShellRange): void
  /** After a plugin-confirmed write: refresh tree/content and navigate when safe. */
  onApplied(path: string): void
  /** Show a short status line in the Shell chrome. */
  note(message: string): void
  /** Open the file sidebar and leave focus mode so a tool panel can be seen. */
  revealSidebar(): void
  /** Ask the Shell to reload tree glyphs, the open document, or the cached overview used by the tree. */
  refresh(scope: 'tree' | 'content' | 'overview'): void
  /** Expand file-tree ancestors so `path` is visible. */
  expandTreePath(path: string): void
  /** Highlight a tree row (today used by the cards plugin for the selected card). */
  highlightTreePath(path: string | null): void
  /** Currently pinned document path, or null when the pinned pane is empty. */
  pinnedPath: string | null
  /** Pin `path` beside the editor, or unpin it when it is already pinned. */
  togglePin(path: string): void
  /** Shell-owned author-confirmation card. Plugins never write author content themselves. */
  ProposalCard: ComponentType<ShellProposalCardProps>
  /** Optional host Select. Standalone plugins keep their own fallback. */
  Select?: ComponentType<ShellSelectProps>
  /** Optional host Dialog. Standalone plugins keep their own fallback. */
  Dialog?: ComponentType<ShellDialogProps>
  /** Optional host Button. Standalone plugins keep their own fallback. */
  Button?: ComponentType<ShellButtonProps>
  /** Optional host Input. Standalone plugins keep their own fallback. */
  Input?: ComponentType<ShellInputProps>
  /** Optional host TextArea. Standalone plugins keep their own fallback. */
  TextArea?: ComponentType<ShellTextAreaProps>
}

export type ShellCommandShortcut = {
  key: string
  ctrl?: boolean
  shift?: boolean
  alt?: boolean
}

export type ShellCommand = {
  id: string
  group: 'workspace' | 'writing' | 'view'
  label: Record<ShellLocale, string>
  hint?: Record<ShellLocale, string>
  /** Extra palette search terms; labels and hints are already searchable. */
  keywords?: string[]
  /** `ctrl` is Ctrl on Windows and Cmd on macOS, matching `workspaceShortcut`. */
  shortcut?: ShellCommandShortcut
  when?: 'workspace' | 'always'
  enabled?(context: ShellToolSeatContext): boolean
  run(context: ShellToolSeatContext): void
}

export type ShellCommandRegistry = {
  register(command: ShellCommand): () => void
  list(): ShellCommand[]
  subscribe(listener: () => void): () => void
}

/**
 * Callbacks Chat already owns when a plugin card renders inside a tool-result row.
 * `onApplied` / `refresh` / `note` are the same faces as `ShellToolSeatContext`.
 */
export type ShellMessageCardContext = {
  /** Live workbench session for the conversation that produced this tool result. */
  sessionId: string
  /** Author-facing UI language. */
  locale: ShellLocale
  /** After a plugin-confirmed write: refresh tree/content and navigate when safe. */
  onApplied(path: string): void
  /**
   * Optional: a written path was moved or archived away. The shell refreshes
   * the tree and opens `to` when the editor is clean; a dirty editor keeps its
   * buffer and the existing missing-file handling takes over.
   */
  onMoved?(from: string, to: string): void
  /** Optional: open `path` and reveal the first occurrence of `excerpt` in the open editor text. */
  onLocate?(path: string, excerpt: string, start?: number): void
  /** Ask the Shell to reload tree glyphs, the open document, or the cached overview. */
  refresh(scope: 'tree' | 'content' | 'overview'): void
  /** Show a short status line in the Shell chrome (Chat composer note today). */
  note(message: string): void
}

/**
 * Data Chat hands to a registered tool card for one row or running call.
 * The first two fields are the original contract; the rest expose the DSH
 * presentation facts a view card needs (tool-result `meta`, the committed
 * answer, and pending call arguments).
 */
export type ShellMessageCardPayload = {
  /** The payload Chat already has for the row: the parsed receipt, otherwise the raw body/text. */
  result: unknown
  context: ShellMessageCardContext
  /** DSH tool-result or running call id. */
  callId?: string
  /** DSH tool-result `meta` (`output.presentationMeta`) when the result persisted one. */
  meta?: unknown
  /** Committed answer for this card: `meta.answer`, or the following user message's `source.deepView.answer`. */
  answer?: unknown
  /** Raw running-call arguments while the tool result is pending. */
  argsRaw?: string
  /** The settled tool result was flagged as an error. */
  isError?: boolean
  /** True while the card renders a running call that has no tool-result node yet. */
  pending?: boolean
}

export type ShellMessageCard = {
  /** `node.call.name` on the conversation tool-result; Chat looks up cards by this key. */
  toolName: string
  /**
   * Optional `meta.owner` values this card renders for history rows whose
   * `node.call` is gone. Chat matches by owner only when the tool name is unknown.
   */
  owners?: readonly string[]
  /**
   * Render that tool's result. A node replaces the default tool row. `null`
   * declines this payload and Chat keeps the default tool row.
   */
  render(props: ShellMessageCardPayload): ReactNode | null
}

export type ShellMessageCardRegistry = {
  /** Register a card. Duplicate `toolName` throws. The disposer unregisters it. */
  register(card: ShellMessageCard): () => void
  /** The card for this tool, or `undefined` when none is registered. */
  get(toolName: string): ShellMessageCard | undefined
  /** The card claiming `meta.owner`, or `undefined` when none is registered. */
  getByOwner(owner: string): ShellMessageCard | undefined
  /** Notify Chat (or tests) after register/dispose. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void
}

export type ShortcutInput = {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export function createCommandRegistry(): ShellCommandRegistry {
  const commands: ShellCommand[] = []
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  return {
    register(command) {
      if (commands.some((item) => item.id === command.id)) {
        throw new Error(`duplicate shell command id: ${command.id}`)
      }
      commands.push(command)
      emit()
      return () => {
        const index = commands.indexOf(command)
        if (index < 0) return
        commands.splice(index, 1)
        emit()
      }
    },
    list() {
      return [...commands]
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function createMessageCardRegistry(): ShellMessageCardRegistry {
  const cards = new Map<string, ShellMessageCard>()
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  return {
    register(card) {
      if (cards.has(card.toolName)) {
        throw new Error(`duplicate message card toolName: ${card.toolName}`)
      }
      cards.set(card.toolName, card)
      emit()
      return () => {
        if (cards.get(card.toolName) !== card) return
        cards.delete(card.toolName)
        emit()
      }
    },
    get(toolName) {
      return cards.get(toolName)
    },
    getByOwner(owner) {
      for (const card of cards.values()) {
        if (card.owners?.includes(owner)) return card
      }
      return undefined
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function shortcutMatches(shortcut: ShellCommandShortcut, input: ShortcutInput): boolean {
  const mod = input.ctrlKey || input.metaKey
  if (Boolean(shortcut.ctrl) !== mod) return false
  if (Boolean(shortcut.shift) !== input.shiftKey) return false
  if (Boolean(shortcut.alt) !== input.altKey) return false
  return input.key.toLowerCase() === shortcut.key.toLowerCase()
}

export function matchRegistryShortcut(commands: readonly ShellCommand[], input: ShortcutInput): ShellCommand | undefined {
  return commands.find((command) => command.shortcut && shortcutMatches(command.shortcut, input))
}

export type RegistryPaletteItem = {
  id: string
  group: ShellCommand['group']
  label: string
  hint?: string
  keywords?: string[]
  disabled?: boolean
  run(): void
}

export function registryPaletteItems(
  commands: readonly ShellCommand[],
  locale: ShellLocale,
  context: ShellToolSeatContext,
  hasWorkspace: boolean,
): RegistryPaletteItem[] {
  return commands.map((command) => {
    const workspaceOnly = command.when === 'workspace'
    const disabled = (workspaceOnly && !hasWorkspace) || command.enabled?.(context) === false
    return {
      id: command.id,
      group: command.group,
      label: command.label[locale] || command.label.zh,
      hint: command.hint?.[locale] || command.hint?.zh,
      keywords: command.keywords,
      disabled,
      run: () => {
        if (disabled) return
        if (workspaceOnly) context.revealSidebar()
        command.run(context)
      },
    }
  })
}
