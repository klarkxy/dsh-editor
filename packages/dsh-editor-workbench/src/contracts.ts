export {
  parseMemoryUpdateReceipt,
  type MemoryChange,
  type MemoryChangeSummary,
  type MemoryUpdateReceipt,
  type MemoryUpdate,
  type MemoryEvidence,
} from './memory/memory-contracts.ts'

export type {
  CardMetaFields,
  CardRelation,
  CharacterCardFields,
  WorldbookCardFields,
} from './io/frontmatter.ts'

export type { ChapterMetaFields, ChapterStateFields } from './proposals/chapter-meta.ts'
export {
  CHAPTER_BEATS_MAX,
  CHAPTER_BEAT_MAX_CHARS,
  CHAPTER_STATE_KEYS,
  CHAPTER_STATE_MAX_TOTAL_CHARS,
  applyChapterMeta,
  formatChapterContextText,
  parseChapterMeta,
  stripChapterFrontmatter,
  validateChapterMeta,
} from './proposals/chapter-meta.ts'

export { AUTHOR_MEMORY_MAX_CHARS, AUTHOR_PREFERENCES_MAX_CHARS, normalizeAuthorMemory, normalizeAuthorPreferences } from './memory/author-preferences.ts'
export {
  AUTHOR_MEMORY_MARKER,
  AUTHOR_OBSERVE_MAX_CHARS,
  AUTHOR_OBSERVE_TOOL_NAME,
  authorMemoryMarker,
  parseAuthorMemoryMarker,
  type AuthorMemoryMarker,
} from './memory/author-memory.ts'

export {
  BOT_SETTINGS_DEFAULTS,
  BOT_SETTINGS_NAMESPACE,
  decodeBotSettings,
  type BotSettings,
} from './contracts/bot-settings.ts'

export {
  BOT_INIT_SENTINEL,
  WORKBENCH_RPC_CHANNEL,
  type BotCheckResult,
  type BotHandoffMode,
  type BotHandoffView,
  type BotHistoryRow,
  type BotInitializeResult,
  type BotRecap,
  type BotRolloverReason,
  type BotSegmentView,
  type BotStateView,
  type ProposalApplyResult,
  type ProposalCreatePlan,
  type ProposalChapterMetaPlan,
  type ProposalFileApplied,
  type ProposalMergePlan,
  type ProposalPayload,
  type ProposalRename,
  type ProposalRenamesPlan,
  type ProposalSplitPlan,
  type WorkbenchEndpoint,
  type WorkbenchRequestMap,
  type WorkbenchResponseMap,
  type WorkbenchRpcError,
  type WorkbenchRpcIssue,
  type WorkbenchRpcResult,
} from './contracts/channel.ts'

export {
  WRITING_CHANGE_MARKER,
  WRITING_CHANGE_TOOL_NAME,
  isWritingChangeReceipt,
  parseWritingChangeReceipt,
  type WritingChangeEdit,
  type WritingChangeFile,
  type WritingChangeGetResponse,
  type WritingChangeKind,
  type WritingChangeReceipt,
  type WritingChangeRecord,
  type WritingChangeRename,
  type WritingChangeStatus,
} from './contracts/writing-change.ts'

export type {
  ChapterSummary,
  OutlineSummary,
  ProgressDay,
  ProgressHistory,
  ProgressRecordResult,
  ProgressWeek,
  ProjectInitResponse,
  ProjectInspectionResponse,
  ProjectOverview,
  WorkbenchPathResponse,
  WritingLogEntry,
} from './contracts/project.ts'

export type { ImportProbeResponse } from './contracts/import.ts'
export type { RestoreProbeResponse, SnapshotChange, SnapshotResponse } from './contracts/snapshot.ts'
export type { ArchiveListResponse, ArchiveResponse } from './contracts/archive.ts'

export {
  EDITOR_TURN_ENVELOPE_VERSION,
  EDITOR_TURN_MAX_CHARS,
  PROJECT_CONTEXT_CURRENT_VERSION,
  PROJECT_CONTEXT_MAX_CHARS_PER_FILE,
  PROJECT_CONTEXT_MAX_TOTAL_CHARS,
  PROJECT_CONTEXT_SCHEMA,
  PROJECT_CONTEXT_SOURCE_PATHS,
  PROJECT_CONTEXT_VERSION,
  WORLDBOOK_MAX_CHARS_PER_FILE,
  WORLDBOOK_MAX_TOTAL_CHARS,
  compileProjectContext,
  compileProjectContextV2,
  formatWorldbookTriggerLines,
  isEditorDocumentPath,
  parseProjectContextEnvelope,
  parseWorldbookFrontmatter,
  parseWorldbookTriggerLines,
  projectContextReceipt,
  worldbookEditorMetadata,
  writeWorldbookFrontmatter,
  type EditorTaskEnvelope,
  type EditorTurnChange,
  type EditorTurnDocument,
  type EditorTurnEnvelope,
  type EditorTurnStatus,
  type ProjectChapterContext,
  type ProjectContextCompilation,
  type ProjectContextEnvelope,
  type ProjectContextEnvelopeV1,
  type ProjectContextEnvelopeV2,
  type ProjectContextReadResult,
  type ProjectContextReceipt,
  type ProjectContextReceiptBundle,
  type ProjectContextSource,
  type ProjectContextStatus,
  type TaskContextCompilation,
  type WorldbookCandidate,
  type WorldbookEditorMetadata,
  type WorldbookMatchedBy,
  type WorldbookScanSummary,
} from './contracts/context.ts'

export { FILE_READ_BINARY_MAX_BYTES, FILE_READ_BINARY_MIME } from './contracts/binary.ts'
export type { OperationRecovery } from './contracts/recovery.ts'
