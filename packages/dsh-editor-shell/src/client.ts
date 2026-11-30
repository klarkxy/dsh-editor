import { provideOfficialLayout } from './client/official-layout.ts'
import { provideOfficialSurfaces } from './client/official-surfaces.tsx'
import { requestPluginNavSection } from './model/plugin-navigation.ts'
import deepseekChatImportRemote from '@deepseek-ai/dsh-deepseek-chat-import/remote'
import type { Context } from '@deepseek-ai/cordis'
import type { EditorRemote, SettingsScope } from './dsh-compat.ts'
import type { ReactNode } from 'react'
import { registerRoot } from './root-registration.ts'
import {
  WRITING_SETTINGS_NAMESPACE,
  createWritingMigration,
  decodeWritingPreferences,
} from './writing-settings.tsx'
import { decodeHostThemePreference, writeHostThemePreference, type HostThemeSync } from './model/theme.ts'
import { decodeLocalePreference } from './client/settings-general.tsx'
import { bindLocalePreference } from './i18n/index.ts'
import { type ShellContext } from './client/shared.ts'
import { registerShellRoot } from './client/root.tsx'
import { provideEditorUiWorkspace } from './client/ui-workspace.ts'
import { bindOfficialConversation } from './client/chat.tsx'
import { COMMANDS_SERVICE, MESSAGE_CARDS_SERVICE, createCommandRegistry, createMessageCardRegistry } from './seats.ts'

export const name = 'dsh-editor-shell-client'
export const inject = [
  'slots', 'sessions', 'workspaces', 'connection', 'configForms', 'settingsSchema', 'remote',
  'remote.session', 'remote.settings', 'remote.credentials', 'remote.llm', 'remote.workspace', 'remote.directoryPicker', 'remote.agentPresets', 'remote.account',
  'uiSession', 'locale', 'theme', 'shortcuts',
] as const

// Re-exports — keep the old monolith surface so existing callers and specs still work.
export {
  canSubmitComposer,
  composerSubmitBlock,
  claimInitialWorkspaceResume,
  consumeInitialWorkspaceResume,
  clampPanelWidth,
  createFlowWorkspace,
  errorMessage,
  hasRelocatableManuscriptFiles,
  hasVisibleWorkspaceEntries,
  isSessionMissing,
  isStaleFailure,
  isSuccessWorkbenchNote,
  canMoveTreeEntry,
  treeDropDirectory,
  treeMoveTargetDir,
  treeParentPath,
  isWorldbookPath,
  LatestRequestGate,
  orderTreeEntries,
  memoryAppliedNavigation,
  proposalAppliedNavigation,
  relocationFailureMessage,
  resumableConversationId,
  replaceWorldbookPaperText,
  safeRpcCall,
  searchSkippedText,
  shouldSubmitComposer,
  snapshotTimeLabel,
  startupResumeWorkspace,
  supportedWorkspaceTextPaths,
  TRANSIENT_STATUS_NOTE_MS,
  treeExpansionPaths,
  treeRevealDirectories,
  treeRowPadding,
  worldbookPaperProjection,
  workspaceOpenFailureMessage,
  workspaceFileContent,
  workspaceShortcut,
} from './client/shared.ts'
export type {
  ManagedWorkspace,
  PendingWorkspaceOpen,
  ProjectContextReceiptBundle,
  RequestTicket,
  RpcResult,
  ShellContext,
  TreeEntry,
  WorkspaceIntent,
  WorkspaceOpenState,
  WorkspaceShortcutAction,
} from './client/shared.ts'
export { THEME_STORAGE_KEY, THEME_VALUES } from './model/theme.ts'
export { ThemeToggle, useTheme } from './client/theme.tsx'
export type { HostThemeSync, ThemeValue } from './model/theme.ts'
export { ConfirmDialog, NewProjectDialog, TextPromptDialog } from './client/dialogs.tsx'
export { Chat, ModelPicker, PendingCard, ProjectContextReceiptView, ProposalCard, bindOfficialConversation, conversationChatSource } from './client/chat.tsx'
export { Editor } from './client/editor.tsx'
export { FileContextMenu } from './app/files/file-menu.tsx'
export { Tree } from './app/files/tree.tsx'
export { DeepSeekWhaleMark, PaperStage, useObservable } from './client/components.tsx'
export { currentSession } from './model/components.ts'

type SettingsSlot = { get<T>(entryId: string): SettingsScope<T> }

export function mountDeepseekChatImportRemote(
  ctx: Context,
  remote: EditorRemote & {
    $mount?: (contribution: unknown) => Promise<() => Promise<void> | void> | (() => void)
  },
): void {
  if (remote.deepseekChatImport || typeof remote.$mount !== 'function') return
  ctx.effect(() => {
    let disposed = false
    let unmount: (() => Promise<void> | void) | undefined
    void Promise.resolve(remote.$mount!(deepseekChatImportRemote)).then((dispose) => {
      if (disposed) {
        void dispose?.()
        return
      }
      unmount = dispose
    }).catch(() => { /* remote mount unavailable in stripped test contexts */ })
    return () => {
      disposed = true
      void unmount?.()
    }
  }, 'dsh-editor-shell.deepseek-chat-import-remote')
}

export function apply(ctx: Context): void {
  try {
    const client = ctx as ShellContext & { configForms: SettingsSlot }
    const writingScope = client.configForms.get<NonNullable<ReturnType<typeof decodeWritingPreferences>>>(WRITING_SETTINGS_NAMESPACE)
    /* The retired official manager published pluginNavigation during slot
       injection; plugins inject it at boot, so it must exist before mount. */
    try {
      const reflect = (client as { reflect?: { provide?: (name: string, value: unknown) => () => void } }).reflect
      reflect?.provide?.('pluginNavigation', {
        openList: () => requestPluginNavSection('plugins-installed'),
        openBundle: (packageName: string) => requestPluginNavSection(`plugin:${packageName}`),
      })
    } catch { /* reflect unavailable: callers degrade like an absent service */ }
    provideOfficialLayout(client)
    provideOfficialSurfaces(client)
    provideEditorUiWorkspace(client)
    bindOfficialConversation(client)
    const migrateWritingPreferences = createWritingMigration(writingScope, globalThis.localStorage)
    void migrateWritingPreferences()
    // Host chrome follows the host `ui-theme` preference; sync it so the
    // paper/ink toggle themes the host chrome too. Best-effort: when the scope
    // is read-only or the write fails, the local toggle still works.
    const localeScope = client.configForms.get<NonNullable<ReturnType<typeof decodeLocalePreference>>>('locale')
    bindLocalePreference(localeScope)
    const hostThemeScope = client.configForms.get<NonNullable<ReturnType<typeof decodeHostThemePreference>>>('ui-theme')
    const hostThemeSync: HostThemeSync = {
      read: () => hostThemeScope.getSnapshot().value?.preference,
      write: (preference, signal) => writeHostThemePreference(hostThemeScope, preference, signal),
      subscribe: (listener) => hostThemeScope.subscribe(listener),
    }
    const commands = createCommandRegistry()
    const messageCards = createMessageCardRegistry()
    ctx.provide(COMMANDS_SERVICE, commands)
    ctx.provide(MESSAGE_CARDS_SERVICE, messageCards)
    mountDeepseekChatImportRemote(ctx, client.remote)
    ctx.inject(['sidebarRight'], (previewCtx) => registerShellRoot(previewCtx as ShellContext, {
      writingScope,
      migrateWriting: migrateWritingPreferences,
      hostThemeSync,
      commands,
      registerRoot: (target: ShellContext, render: (props: unknown) => ReactNode) => registerRoot(target, render),
    }))
  } catch (error) {
    console.error('DSH Editor shell initialization failed', error)
    throw error
  }
}
