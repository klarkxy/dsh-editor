import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { SessionId } from '../dsh-compat.ts'
import { t, useLocale, type MessageKey } from '../i18n/index.ts'
import {
  classifyReferenceDocument,
  classifyReferencePreviewError,
  createPdfBlobUrl,
  hasPdfMagic,
  revokePreviewBlobUrl,
  type ReferenceDocumentDescriptor,
  type ReferencePreviewErrorKind,
} from '../model/reference-preview.ts'
import { Badge, Button, FileTextIcon, Notice, Spinner, Text } from '../ui/index.ts'
import type { ShellContext } from './shared.ts'
import './reference-preview.styles.ts'

export type ReferencePreviewStatus = 'loading' | 'ready' | 'error'

const ERROR_MESSAGE_KEYS: Readonly<Record<Exclude<ReferencePreviewErrorKind, 'cancelled'>, MessageKey>> = {
  unavailable: 'referencePreview.error.unavailable',
  tooLarge: 'referencePreview.error.tooLarge',
  invalid: 'referencePreview.error.invalid',
  timeout: 'referencePreview.error.timeout',
  busy: 'referencePreview.error.busy',
  changed: 'referencePreview.error.changed',
  notFound: 'referencePreview.error.notFound',
  failed: 'referencePreview.error.failed',
}

export function referencePreviewErrorMessage(kind: Exclude<ReferencePreviewErrorKind, 'cancelled'>): string {
  return t(ERROR_MESSAGE_KEYS[kind])
}

export type ReferencePreviewSurfaceProps = {
  descriptor: ReferenceDocumentDescriptor
  status: ReferencePreviewStatus
  blobUrl: string | null
  errorMessage?: string
  missingFonts?: readonly string[]
  hasManuscript?: boolean
  onReload(): void
  onClose(): void
}

/** Pure presentation surface for read-only Office/PDF reference document previews. */
export function ReferencePreviewSurface(props: ReferencePreviewSurfaceProps): ReactNode {
  useLocale()
  const { descriptor, status, blobUrl, errorMessage, missingFonts = [], hasManuscript = true, onReload, onClose } = props
  const closeLabel = hasManuscript ? t('referencePreview.close') : t('referencePreview.closeEmpty')

  return (
    <section
      className="dsh-reference-preview"
      aria-label={t('referencePreview.aria', { path: descriptor.path })}
      data-testid="dsh-reference-preview"
      data-kind={descriptor.kind}
      data-status={status}>
      <header className="dsh-reference-preview__header" data-testid="dsh-reference-preview-header">
        <div className="dsh-reference-preview__title-group">
          <span className="dsh-reference-preview__icon" aria-hidden="true">
            <FileTextIcon size="md" />
          </span>
          <div className="dsh-reference-preview__heading">
            <span className="dsh-reference-preview__name" title={descriptor.path}>
              {descriptor.filename}
            </span>
            {descriptor.directory ? (
              <span className="dsh-reference-preview__path" title={descriptor.path}>
                {descriptor.path}
              </span>
            ) : null}
          </div>
          <span className="dsh-reference-preview__badge-wrap" data-testid="dsh-reference-preview-badge">
            <Badge tone="neutral">{t('referencePreview.readOnly')}</Badge>
          </span>
        </div>
        <div className="dsh-reference-preview__actions">
          <Button
            variant="ghost"
            size="sm"
            disabled={status === 'loading'}
            data-testid="dsh-reference-preview-reload"
            onClick={onReload}>
            {t('referencePreview.reload')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            data-testid="dsh-reference-preview-close"
            onClick={onClose}>
            {closeLabel}
          </Button>
        </div>
      </header>

      {status === 'ready' && missingFonts.length > 0 ? (
        <Notice tone="warning" className="dsh-reference-preview__notice">
          {t('referencePreview.missingFonts', { fonts: missingFonts.join(', ') })}
        </Notice>
      ) : null}

      <div className="dsh-reference-preview__body">
        {status === 'loading' ? (
          <div
            className="dsh-reference-preview__state"
            role="status"
            aria-live="polite"
            data-testid="dsh-reference-preview-loading">
            <Spinner />
            <Text size="2" color="gray">
              {descriptor.kind === 'office' ? t('referencePreview.converting') : t('referencePreview.loading')}
            </Text>
          </div>
        ) : null}

        {status === 'error' ? (
          <div className="dsh-reference-preview__state" data-testid="dsh-reference-preview-error">
            <div className="dsh-reference-preview__error-box">
              <Notice
                tone="danger"
                title={t('referencePreview.errorTitle')}
                action={
                  <Button variant="secondary" size="sm" onClick={onReload}>
                    {t('common.retry')}
                  </Button>
                }>
                {errorMessage || referencePreviewErrorMessage('failed')}
              </Notice>
            </div>
          </div>
        ) : null}

        {status === 'ready' && blobUrl ? (
          <div className="dsh-reference-preview__stage">
            <iframe
              className="dsh-reference-preview__frame"
              src={blobUrl}
              title={t('referencePreview.frameTitle', { name: descriptor.filename })}
              data-testid="dsh-reference-preview-frame" />
          </div>
        ) : null}
      </div>
    </section>
  )
}

type PreviewLoadState =
  | { key: string; status: 'loading' }
  | { key: string; status: 'ready'; blobUrl: string; missingFonts: readonly string[] }
  | { key: string; status: 'error'; errorKind: Exclude<ReferencePreviewErrorKind, 'cancelled'> }

/**
 * Fetches Office conversions via `ctx.remote.officeKit` or PDF bytes via
 * `ctx.remote.workspaceFiles`, manages Blob URL lifetime and revocation, and
 * presents a read-only preview over the manuscript area.
 */
export function ReferencePreview(props: {
  ctx: Pick<ShellContext, 'remote'>
  sessionId: SessionId
  path: string
  hasManuscript?: boolean
  onClose(): void
}): ReactNode {
  useLocale()
  const { ctx, sessionId, path, hasManuscript = true, onClose } = props
  const [reloadTick, setReloadTick] = useState(0)
  const requestKey = `${sessionId}\0${path}\0${reloadTick}`
  const [state, setState] = useState<PreviewLoadState>({ key: requestKey, status: 'loading' })
  const activeState: PreviewLoadState = state.key === requestKey ? state : { key: requestKey, status: 'loading' }
  const descriptor = classifyReferenceDocument(path)

  const reload = useCallback(() => {
    setReloadTick((tick) => tick + 1)
  }, [])

  useEffect(() => {
    const target = classifyReferenceDocument(path)
    if (!target) {
      setState({ key: requestKey, status: 'error', errorKind: 'invalid' })
      return
    }
    const controller = new AbortController()
    let active = true
    let createdUrl: string | null = null
    setState({ key: requestKey, status: 'loading' })

    const load = async () => {
      try {
        if (target.kind === 'office') {
          const officeKit = ctx.remote.officeKit
          if (!officeKit) {
            if (active) setState({ key: requestKey, status: 'error', errorKind: 'unavailable' })
            return
          }
          const result = await officeKit.render(sessionId, target.path, 'foreground', controller.signal)
          if (!active || controller.signal.aborted) return
          if (!result.ok) {
            const kind = classifyReferencePreviewError(result.error)
            if (kind !== 'cancelled') setState({ key: requestKey, status: 'error', errorKind: kind })
            return
          }
          if (!(result.value.data instanceof Uint8Array) || result.value.data.byteLength === 0 || !hasPdfMagic(result.value.data)) {
            setState({ key: requestKey, status: 'error', errorKind: 'invalid' })
            return
          }
          createdUrl = createPdfBlobUrl(result.value.data, target.previewMime)
          setState({
            key: requestKey,
            status: 'ready',
            blobUrl: createdUrl,
            missingFonts: result.value.missingFonts ?? [],
          })
          return
        }

        const workspaceFiles = ctx.remote.workspaceFiles
        if (!workspaceFiles) {
          if (active) setState({ key: requestKey, status: 'error', errorKind: 'unavailable' })
          return
        }
        const result = await workspaceFiles.readBytes(sessionId, target.path, {}, controller.signal)
        if (!active || controller.signal.aborted) return
        if (!result.ok) {
          const kind = classifyReferencePreviewError(result.error)
          if (kind !== 'cancelled') setState({ key: requestKey, status: 'error', errorKind: kind })
          return
        }
        if (!(result.value.data instanceof Uint8Array) || result.value.data.byteLength === 0 || !hasPdfMagic(result.value.data)) {
          setState({ key: requestKey, status: 'error', errorKind: 'invalid' })
          return
        }
        createdUrl = createPdfBlobUrl(result.value.data, target.previewMime)
        setState({
          key: requestKey,
          status: 'ready',
          blobUrl: createdUrl,
          missingFonts: [],
        })
      } catch (error) {
        if (!active || controller.signal.aborted) return
        const kind = classifyReferencePreviewError(error)
        if (kind !== 'cancelled') setState({ key: requestKey, status: 'error', errorKind: kind })
      }
    }

    void load()
    return () => {
      active = false
      controller.abort()
      if (createdUrl) {
        revokePreviewBlobUrl(createdUrl)
        createdUrl = null
      }
    }
  }, [ctx.remote.officeKit, ctx.remote.workspaceFiles, sessionId, path, reloadTick, requestKey])

  const fallbackDescriptor = descriptor ?? {
    path,
    filename: path.split('/').at(-1) ?? path,
    directory: '',
    extension: 'pdf' as const,
    kind: 'pdf' as const,
    source: 'workspaceFiles' as const,
    previewMime: 'application/pdf' as const,
    sourceMime: 'application/pdf',
  }

  return (
    <ReferencePreviewSurface
      descriptor={fallbackDescriptor}
      status={activeState.status}
      blobUrl={activeState.status === 'ready' ? activeState.blobUrl : null}
      errorMessage={activeState.status === 'error' ? referencePreviewErrorMessage(activeState.errorKind) : undefined}
      missingFonts={activeState.status === 'ready' ? activeState.missingFonts : undefined}
      hasManuscript={hasManuscript}
      onReload={reload}
      onClose={onClose} />
  )
}
