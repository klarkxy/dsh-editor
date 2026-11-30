import { Fragment, useCallback, useEffect, useId, useRef, useState, type ChangeEvent, type RefObject } from 'react'
import type { SessionId, WorkspaceId } from '../dsh-compat.ts'
import { t } from '../i18n/index.ts'
import {
  Button,
  DataList,
  DataListItem,
  DataListLabel,
  DataListValue,
  Dialog,
  Flex,
  ImportIcon,
  Notice,
  Progress,
  Text,
} from '../ui/index.ts'
import {
  canImportDeepseekChat,
  fetchDeepseekChatImportLimits,
  formatArchiveBytes,
  formatImportFailure,
  importDeepseekChatArchive,
  openImportedChatSession,
  type ChatImportDeps,
  type ChatImportOutcome,
  type ChatImportProgress,
} from '../model/chat-import.ts'
import type { ShellContext } from './shared.ts'
import './dialogs.styles.ts'

export type ChatImportDialogProps = {
  open: boolean
  onOpenChange(open: boolean): void
  ctx: Partial<ShellContext>
  workspaceId: WorkspaceId
  workspaceTitle?: string
  returnFocusRef?: RefObject<HTMLElement | null>
  onOpenSession?(sessionId: SessionId): void | boolean | Promise<void | boolean>
  importRemote?: import('./chat-import-remote.ts').DeepseekChatImportRemote
  /** Test / visual harness hooks. */
  initialLimitsBytes?: number
  initialOutcome?: ChatImportOutcome
  initialProgress?: ChatImportProgress | null
  importDeps?: ChatImportDeps
}

export function describeImportProgress(progress: ChatImportProgress): string {
  switch (progress.phase) {
    case 'preparing':
      return t('chatImport.statusPreparing')
    case 'uploading':
      return t('chatImport.statusUploading', { percent: Math.round(progress.fraction * 100) })
    case 'reading':
      return t('chatImport.statusReading')
    case 'importing':
      return t('chatImport.statusImporting', { done: progress.done, total: progress.total })
  }
}

export function importProgressPercent(progress: ChatImportProgress): number | null {
  if (progress.phase === 'uploading') return Math.round(progress.fraction * 100)
  if (progress.phase === 'importing') {
    return progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : null
  }
  return null
}

/** Dialog allowing authors to upload `.zip`/`.json` DeepSeek chat exports into the active workspace. */
export function ChatImportDialog({
  open,
  onOpenChange,
  ctx,
  workspaceId,
  workspaceTitle,
  returnFocusRef,
  onOpenSession,
  importRemote,
  initialLimitsBytes,
  initialOutcome,
  initialProgress,
  importDeps,
}: ChatImportDialogProps) {
  const fileInputId = useId()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const chooseButtonRef = useRef<HTMLButtonElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [maxBytes, setMaxBytes] = useState<number | undefined>(initialLimitsBytes)
  const [limitsLoading, setLimitsLoading] = useState(false)
  const [limitError, setLimitError] = useState<string | null>(null)
  const [progress, setProgress] = useState<ChatImportProgress | null>(initialProgress ?? null)
  const [outcome, setOutcome] = useState<ChatImportOutcome | null>(initialOutcome ?? null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [openingSession, setOpeningSession] = useState(false)

  const busy = progress !== null

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort()
      abortRef.current = null
      return
    }
    setOpenError(null)
    if (initialOutcome !== undefined) setOutcome(initialOutcome)
    if (initialProgress !== undefined) setProgress(initialProgress)
    if (initialLimitsBytes !== undefined) {
      setMaxBytes(initialLimitsBytes)
      setLimitsLoading(false)
      setLimitError(null)
      return
    }
    const controller = new AbortController()
    setLimitsLoading(true)
    setLimitError(null)
    void fetchDeepseekChatImportLimits(importRemote ?? ctx.remote, controller.signal).then((res) => {
      if (controller.signal.aborted) return
      if (res.ok) {
        setMaxBytes(res.maxBytes)
      } else if (res.code !== 'aborted') {
        setMaxBytes(undefined)
        setLimitError(formatImportFailure(res))
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLimitsLoading(false)
    })
    return () => { controller.abort() }
  }, [open, ctx.remote, importRemote, initialLimitsBytes, initialOutcome, initialProgress])

  const resetForm = useCallback(() => {
    setSelectedFile(null)
    setProgress(null)
    setOutcome(null)
    setOpenError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [])

  const handleClose = useCallback(() => {
    if (busy) {
      abortRef.current?.abort()
      return
    }
    resetForm()
    onOpenChange(false)
  }, [busy, onOpenChange, resetForm])

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null
    setSelectedFile(file)
    setOutcome(null)
    setOpenError(null)
  }

  const startImport = async () => {
    if (!selectedFile || busy) return
    const controller = new AbortController()
    abortRef.current = controller
    setOutcome(null)
    setOpenError(null)
    setProgress({ phase: 'preparing' })
    try {
      const result = await importDeepseekChatArchive(
        ctx,
        selectedFile,
        workspaceId,
        (step) => {
          if (!controller.signal.aborted) setProgress(step)
        },
        controller.signal,
        importDeps,
      )
      setOutcome(result)
    } finally {
      abortRef.current = null
      setProgress(null)
    }
  }

  const handleOpenSession = async (sessionId: SessionId) => {
    if (openingSession) return
    setOpeningSession(true)
    setOpenError(null)
    try {
      let opened: void | boolean = true
      if (onOpenSession) {
        opened = await onOpenSession(sessionId)
      } else {
        await openImportedChatSession(ctx, sessionId)
      }
      if (opened === false) return
      resetForm()
      onOpenChange(false)
    } catch (error) {
      setOpenError(t('chatImport.errorOpenFailed', {
        detail: error instanceof Error ? error.message : String(error),
      }))
    } finally {
      setOpeningSession(false)
    }
  }

  const importedIds = outcome?.ok ? outcome.result.sessionIds : []
  const progressText = progress ? describeImportProgress(progress) : ''
  const progressValue = progress ? importProgressPercent(progress) : null

  const footer = (
    <Flex justify="end" gap="2" wrap="wrap">
      <Button
        type="button"
        variant="secondary"
        data-testid="dsh-chat-import-cancel"
        onClick={handleClose}
        disabled={openingSession}>
        {busy ? t('common.cancel') : t('common.close')}
      </Button>
      {importedIds.length > 0 ? (
        <Button
          type="button"
          variant="primary"
          data-testid="dsh-chat-import-open"
          disabled={openingSession || busy}
          onClick={() => void handleOpenSession(importedIds[0]!)}>
          {t('chatImport.openLatest')}
        </Button>
      ) : (
        <Button
          type="button"
          variant="primary"
          data-testid="dsh-chat-import-submit"
          disabled={!selectedFile || busy || limitsLoading || Boolean(limitError)}
          onClick={() => void startImport()}>
          {busy ? t('chatImport.importing') : t('chatImport.start')}
        </Button>
      )}
    </Flex>
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next) handleClose() }}
      title={t('chatImport.title')}
      description={t('chatImport.description')}
      size="md"
      dismissible={!busy}
      initialFocusRef={chooseButtonRef}
      returnFocusRef={returnFocusRef}
      footer={footer}
      testid="dsh-chat-import-dialog"
      className="file-dialog chat-import-dialog"
      overlayClassName="file-dialog-overlay">
      <Flex direction="column" gap="3">
        <DataList.Root size="2">
          <DataList.Item>
            <DataList.Label>{t('chatImport.workspaceLabel')}</DataList.Label>
            <DataList.Value>{workspaceTitle || t('chatImport.workspaceFallback')}</DataList.Value>
          </DataList.Item>
          <DataList.Item>
            <DataList.Label>{t('chatImport.selectedFile')}</DataList.Label>
            <DataList.Value>
              {selectedFile
                ? `${selectedFile.name} (${formatArchiveBytes(selectedFile.size)})`
                : t('chatImport.fileHint')}
            </DataList.Value>
          </DataList.Item>
        </DataList.Root>

        <div className="chat-import-picker">
          <div className="chat-import-picker-info">
            <Text as="div" size="2" className="chat-import-file-name">
              {selectedFile ? selectedFile.name : t('chatImport.fileHint')}
            </Text>
            <Text as="div" size="1" color="gray">
              {limitsLoading
                ? t('chatImport.limitLoading')
                : maxBytes !== undefined
                  ? t('chatImport.limitNote', { size: formatArchiveBytes(maxBytes) })
                  : t('chatImport.fileHint')}
            </Text>
          </div>
          <input
            ref={fileInputRef}
            id={fileInputId}
            data-testid="dsh-chat-import-file-input"
            type="file"
            accept=".zip,.json,application/zip,application/json"
            hidden
            onChange={handleFileChange} />
          <Button
            ref={chooseButtonRef}
            type="button"
            variant="secondary"
            size="sm"
            data-testid="dsh-chat-import-choose"
            disabled={busy || openingSession}
            onClick={() => fileInputRef.current?.click()}>
            <ImportIcon size="sm" />
            {selectedFile ? t('chatImport.replaceFile') : t('chatImport.chooseFile')}
          </Button>
        </div>

        {limitError ? (
          <Notice tone="danger" data-testid="dsh-chat-import-limit-error">
            {limitError}
          </Notice>
        ) : null}

        {progress ? (
          <div className="chat-import-progress" role="status" aria-live="polite" data-testid="dsh-chat-import-progress">
            <Text size="2" color="gray">{progressText}</Text>
            <Progress value={progressValue} max={100} aria-label={progressText} />
          </div>
        ) : null}

        {outcome && !outcome.ok ? (
          <Notice tone="danger" data-testid="dsh-chat-import-error">
            {formatImportFailure(outcome)}
          </Notice>
        ) : null}

        {outcome?.ok ? (
          <Notice
            tone={importedIds.length > 0 ? 'success' : 'warning'}
            title={t('chatImport.summaryTitle')}
            data-testid="dsh-chat-import-summary">
            <Flex direction="column" gap="2">
              <Text size="2">
                {importedIds.length > 0
                  ? t('chatImport.summaryCount', {
                      count: importedIds.length,
                      total: outcome.result.conversationCount,
                    })
                  : t('chatImport.summaryNone')}
              </Text>
              {outcome.result.omittedByLimit > 0 ? (
                <Text size="1" color="gray">
                  {t('chatImport.omittedByLimit', { count: outcome.result.omittedByLimit })}
                </Text>
              ) : null}
              {outcome.result.skipped.length > 0 ? (
                <Fragment>
                  <Text size="1" color="gray">
                    {t('chatImport.skippedCount', { count: outcome.result.skipped.length })}
                  </Text>
                  <ul className="chat-import-skips">
                    {outcome.result.skipped.slice(0, 6).map((item) => (
                      <li key={`${item.conversationId}:${item.reason}`}>
                        {`${item.title || item.conversationId}: ${item.reason}`}
                      </li>
                    ))}
                  </ul>
                </Fragment>
              ) : null}
              {importedIds.length > 1 ? (
                <div className="chat-import-sessions" aria-label={t('chatImport.importedSessions')}>
                  {importedIds.map((id, index) => (
                    <Button
                      key={id}
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={openingSession}
                      onClick={() => void handleOpenSession(id)}>
                      {t('chatImport.openSession', { index: index + 1 })}
                    </Button>
                  ))}
                </div>
              ) : null}
            </Flex>
          </Notice>
        ) : null}

        {openError ? (
          <Notice tone="danger">
            {openError}
          </Notice>
        ) : null}
      </Flex>
    </Dialog>
  )
}

/** Button + dialog pair rendered inside ChatHistory when the active workspace supports chat import. */
export function ChatImportControl(props: {
  ctx: Partial<ShellContext>
  workspaceId: WorkspaceId
  workspaceTitle?: string
  importRemote?: import('./chat-import-remote.ts').DeepseekChatImportRemote
  onOpenSession?(sessionId: SessionId): void | boolean | Promise<void | boolean>
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  if (!canImportDeepseekChat(props.ctx, props.workspaceId, props.importRemote)) return null
  return (
    <div className="chat-import-bar">
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="sm"
        data-testid="dsh-chat-import-trigger"
        onClick={() => setOpen(true)}>
        <ImportIcon size="sm" />
        {t('chatImport.trigger')}
      </Button>
      <ChatImportDialog
        open={open}
        onOpenChange={setOpen}
        ctx={props.ctx}
        workspaceId={props.workspaceId}
        workspaceTitle={props.workspaceTitle}
        returnFocusRef={triggerRef}
        importRemote={props.importRemote}
        onOpenSession={props.onOpenSession} />
    </div>
  )
}
