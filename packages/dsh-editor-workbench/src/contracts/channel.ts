import type { ChapterStateFields } from '../proposals/chapter-meta.ts'
import type { MemoryChange, MemoryChangeSummary, MemoryUpdateReceipt } from './memory.ts'
import type { WritingChangeGetResponse, WritingChangeReceipt } from './writing-change.ts'
import type {
  ProgressHistory,
  ProgressRecordResult,
  ProjectInitResponse,
  ProjectInspectionResponse,
  ProjectOverview,
  WorkbenchPathResponse,
} from './project.ts'
import type { ImportProbeResponse } from './import.ts'
import type { RestoreProbeResponse, SnapshotResponse } from './snapshot.ts'
import type { ArchiveListResponse, ArchiveResponse } from './archive.ts'
import type { ProjectContextCompilation, TaskContextCompilation } from './context.ts'
import type { OperationRecovery } from './recovery.ts'
import type { WritingProposalV2 } from 'dsh-manuscript/client/editor-core'

/** Loopback-only Host RPC channel for desktop workspace lifecycle operations. */
export const WORKBENCH_RPC_CHANNEL = '/dsh-editor-workbench'

export type WorkbenchEndpoint =
  | 'project.inspect'
  | 'project.homeDirectory'
  | 'project.createHome'
  | 'project.init'
  | 'project.prepareIndex'
  | 'project.overview'
  | 'progress.record'
  | 'progress.history'
  | 'structure.groupCreate'
  | 'directory.create'
  | 'context.compile'
  | 'rules.get'
  | 'rules.open'
  | 'memory.list'
  | 'memory.get'
  | 'memory.apply'
  | 'memory.undo'
  | 'project.importProbe'
  | 'project.importApply'
  | 'project.importCleanup'
  | 'snapshot.list'
  | 'snapshot.create'
  | 'snapshot.rollback'
  | 'snapshot.restoreProbe'
  | 'snapshot.restoreApply'
  | 'snapshot.restoreCleanup'
  | 'file.rename'
  | 'file.moveManuscript'
  | 'file.readBinary'
  | 'archive.list'
  | 'archive.apply'
  | 'archive.restore'
  | 'proposal.prepare'
  | 'proposal.apply'
  | 'writing.change.get'
  | 'writing.change.undo'
  | 'entry.copy'
  | 'entry.move'
  | 'entry.delete'
  | 'entry.rename'
  | 'bot.state'
  | 'bot.check'
  | 'bot.prepareHandoff'
  | 'bot.attach'
  | 'bot.history'
  | 'bot.initialize'

export type ProposalRename = { from: string; to: string }
export type ProposalPayload =
  | { marker: 'dsh-editor.proposal'; version: 1; kind: 'create'; summary: string; path: string; text: string }
  | { marker: 'dsh-editor.proposal'; version: 1; kind: 'chapter_plan'; summary: string; path: string; sourceVersion: string; beats: string[] }
  | { marker: 'dsh-editor.proposal'; version: 1; kind: 'chapter_summary'; summary: string; path: string; sourceVersion: string; state: ChapterStateFields }
  | { marker: 'dsh-editor.proposal'; version: 1; kind: 'split'; summary: string; path: string; anchor: string; newPath: string }
  | { marker: 'dsh-editor.proposal'; version: 1; kind: 'merge'; summary: string; path: string; sourcePath: string }
  | { marker: 'dsh-editor.proposal'; version: 1; kind: 'renames'; summary: string; renames: ProposalRename[] }
  | WritingProposalV2
export type ProposalCreatePlan = { kind: 'create'; applicable: true; version: string; missingDirectories: string[] }
export type ProposalChapterMetaPlan = { kind: 'chapter_plan' | 'chapter_summary'; version: string; before: string; after: string }
export type ProposalFileApplied = { path: string; version: string; operation: 'create' | 'edit' }
export type ProposalSplitPlan = { kind: 'split'; version: string; before: string; after: string; headChars: number; tailChars: number }
export type ProposalMergePlan = { kind: 'merge'; versions: { path: string; sourcePath: string }; pathChars: number; sourceChars: number }
export type ProposalRenamesPlan = { kind: 'renames'; versions: Record<string, string>; entries: ProposalRename[] }
export type ProposalApplyResult = { applied: string[]; failed?: { from: string; reason: string }; snapshotDir?: string }

export type WorkbenchRequestMap = {
  'project.inspect': { workspacePath: string }
  'project.homeDirectory': Record<string, never>
  'project.createHome': { title: string }
  'project.init': { sessionId: string; newProject: boolean }
  'project.prepareIndex': { sessionId: string }
  'project.overview': { sessionId: string }
  'progress.record': { sessionId: string; totalChars: number }
  'progress.history': { sessionId: string; days?: number }
  'structure.groupCreate': { sessionId: string; path: string }
  'directory.create': { sessionId: string; path: string }
  'context.compile': { sessionId: string; userRequest: string; activePath?: string; authorPreferences?: string; authorMemory?: string }
  'rules.get': { sessionId: string }
  'rules.open': { sessionId: string }
  'memory.list': { sessionId: string }
  'memory.get': { sessionId: string; id: string }
  'memory.apply': { sessionId: string; id: string }
  'memory.undo': { sessionId: string; id: string }
  'project.importProbe': { targetSessionId: string; sourceSessionId?: string }
  'project.importApply': { targetSessionId: string; sourceSessionId: string; probeToken: string }
  'project.importCleanup': { targetSessionId: string; receiptId: string }
  'snapshot.list': { sessionId: string }
  'snapshot.create': { sessionId: string; label?: string }
  'snapshot.rollback': { sessionId: string; snapshotId: string }
  'snapshot.restoreProbe': { targetSessionId: string; sourceSessionId?: string; snapshotId?: string }
  'snapshot.restoreApply': { targetSessionId: string; sourceSessionId: string; snapshotId: string; token: string }
  'snapshot.restoreCleanup': { targetSessionId: string; receiptId: string }
  'file.rename': { sessionId: string; path: string; newName: string; expectedVersion: string }
  'file.moveManuscript': { sessionId: string; path: string; targetDirectory: string; expectedVersion: string }
  'file.readBinary': { sessionId: string; path: string }
  'archive.list': { sessionId: string }
  'archive.apply': { sessionId: string; path?: string; expectedVersion?: string; archiveId?: string }
  'archive.restore': { sessionId: string; archiveId: string; expectedVersion?: string }
  'proposal.prepare': { sessionId: string; proposal: ProposalPayload }
  'proposal.apply': { sessionId: string; proposal: ProposalPayload; expectedVersions?: Record<string, string> }
  'writing.change.get': { sessionId: string; id: string }
  'writing.change.undo': { sessionId: string; id: string }
  'entry.copy': { sessionId: string; path: string; targetDir: string }
  'entry.move': { sessionId: string; path: string; targetDir: string }
  'entry.delete': { sessionId: string; path: string }
  'entry.rename': { sessionId: string; path: string; name: string }
  'bot.state': { sessionId: string }
  'bot.check': { sessionId: string }
  'bot.prepareHandoff': { sessionId: string }
  'bot.attach': { sessionId: string; fromSessionId?: string; reason?: string; targetModel?: { provider: string; model: string } }
  'bot.history': { sessionId: string; segmentSessionId: string; query?: string; beforeSeq?: number; limit?: number }
  'bot.initialize': { sessionId: string; confirm?: boolean; release?: boolean; renew?: boolean; claimToken?: string }
}

export type WorkbenchResponseMap = {
  'project.inspect': ProjectInspectionResponse
  'project.homeDirectory': WorkbenchPathResponse
  'project.createHome': WorkbenchPathResponse
  'project.init': ProjectInitResponse
  'project.prepareIndex': ProjectInitResponse
  'project.overview': ProjectOverview
  'progress.record': ProgressRecordResult
  'progress.history': ProgressHistory
  'structure.groupCreate': WorkbenchPathResponse
  'directory.create': WorkbenchPathResponse
  'context.compile': ProjectContextCompilation | TaskContextCompilation
  'rules.get': { path: string; text: string; version: string | null; exists: boolean }
  'rules.open': { path: string; text: string; version: string | null; exists: boolean }
  'memory.list': { items: MemoryChangeSummary[] }
  'memory.get': { record: MemoryChange }
  'memory.apply': MemoryUpdateReceipt
  'memory.undo': MemoryUpdateReceipt
  'project.importProbe': ImportProbeResponse
  'project.importApply': { imported: number; skipped: number }
  'project.importCleanup': { removed: number }
  'snapshot.list': SnapshotResponse[]
  'snapshot.create': SnapshotResponse
  'snapshot.rollback': { restored: number; removed: number; safetySnapshotId?: string }
  'snapshot.restoreProbe': RestoreProbeResponse
  'snapshot.restoreApply': { restored: number; skipped: number; complete: true }
  'snapshot.restoreCleanup': { removed: number }
  'file.rename': Required<WorkbenchPathResponse>
  'file.moveManuscript': Required<WorkbenchPathResponse>
  'file.readBinary': { base64: string; mime: string }
  'archive.list': ArchiveListResponse
  'archive.apply': ArchiveResponse
  'archive.restore': ArchiveResponse
  'proposal.prepare': { create?: ProposalCreatePlan; chapterMeta?: ProposalChapterMetaPlan; split?: ProposalSplitPlan; merge?: ProposalMergePlan; renames?: ProposalRenamesPlan }
  'proposal.apply': ProposalApplyResult | ProposalFileApplied
  'writing.change.get': WritingChangeGetResponse
  'writing.change.undo': WritingChangeReceipt
  'entry.copy': { path: string }
  'entry.move': { path: string }
  'entry.delete': { path: string }
  'entry.rename': { path: string }
  'bot.state': BotStateView
  'bot.check': BotCheckResult
  'bot.prepareHandoff': { recap: BotRecap } | { skipped: 'busy' | 'no-new-content' | 'failed' }
  'bot.attach': { handoffMode?: BotHandoffMode }
  'bot.history': { rows: BotHistoryRow[]; missing?: boolean; hasMore?: boolean }
  'bot.initialize': BotInitializeResult
}

export const BOT_INIT_SENTINEL = '【DSH Editor 作品概况】'

export type BotInitializeResult =
  | { empty: true }
  | { empty: false; prompt: string; claimToken: string }
  | { empty: false; renewed: true }
  | { empty: false; confirmed: true }
  | { empty: false; released: true }

export type BotRolloverReason = 'idle-expired' | 'model-switch' | 'prompt-changed' | 'context-full' | 'wrap-up' | 'tools-changed'
export type BotHandoffMode = 'verbatim' | 'stored' | 'summarized' | 'tail'
export type BotSegmentView = { sessionId: string; startedAt: number; reason: BotRolloverReason | 'first'; handoffMode?: BotHandoffMode }
export type BotRecap = { sessionId: string; afterSeq: number; text: string; createdAt: number }
export type BotHandoffView = { sessionId: string; coversThroughSeq: number; summary?: string; createdAt: number; provider: string; model: string }
export type BotStateView = {
  schema: 1
  initialized: boolean
  current?: string
  segments: BotSegmentView[]
  handoff?: BotHandoffView
  recaps: BotRecap[]
  latestRecap?: BotRecap
  wrapUpRequested?: string
  projectEmpty: boolean
}
export type BotCheckResult = {
  hasMessages: boolean
  lastMessageSeq?: number
  lastActivityAt?: number
  ratio?: number
  promptChanged: boolean
  wrapUpRequested: boolean
  latestRecap?: BotRecap
  handoffCoversThroughSeq?: number
}
export type BotHistoryRow = {
  seq: number
  role: 'user' | 'assistant' | 'tool'
  text: string
  time: number
  writingChange?: WritingChangeReceipt
}

export type WorkbenchRpcIssue = { code: 'custom'; path: string[]; message: string }
export type WorkbenchRpcError = (
  | { code: 'bad-request'; message: string; details: { issues: WorkbenchRpcIssue[] } }
  | { code: 'cancelled'; message: string; details: Record<string, never> }
  | { code: 'session-not-found'; message: string; details: { sessionId: string } }
  | { code: 'workspace-attach-failed'; message: string; details: { sessionId: string; workspaceId: string } }
  | { code: 'workspace-not-found'; message: string; details: { workspaceId: string } }
  | { code: 'workspace-invalid-path'; message: string; details: { path: string } }
  | { code: 'directory-unreadable'; message: string; details: { path: string } }
  | { code: 'directory-exists'; message: string; details: { path: string } }
  | { code: 'internal'; message: string; details: Partial<OperationRecovery> }
) & { details: { reason?: string } }
export type WorkbenchRpcResult<T = unknown> = { ok: true; value: T } | { ok: false; error: WorkbenchRpcError }
