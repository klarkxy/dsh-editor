export const OFFICE_PREVIEW_EXTENSIONS = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'] as const
export const PDF_PREVIEW_EXTENSION = 'pdf' as const
export const PREVIEW_PDF_MIME = 'application/pdf' as const

export type OfficePreviewExtension = (typeof OFFICE_PREVIEW_EXTENSIONS)[number]
export type ReferenceDocumentExtension = OfficePreviewExtension | typeof PDF_PREVIEW_EXTENSION
export type ReferenceDocumentKind = 'office' | 'pdf'
export type ReferenceDocumentSource = 'officeKit' | 'workspaceFiles'

export type ReferenceDocumentDescriptor = {
  readonly path: string
  readonly filename: string
  readonly directory: string
  readonly extension: ReferenceDocumentExtension
  readonly kind: ReferenceDocumentKind
  readonly source: ReferenceDocumentSource
  readonly previewMime: typeof PREVIEW_PDF_MIME
  readonly sourceMime: string
}

const OFFICE_MIME_BY_EXTENSION: Readonly<Record<OfficePreviewExtension, string>> = {
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const OFFICE_EXTENSION_SET = new Set<string>(OFFICE_PREVIEW_EXTENSIONS)

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, '/')
}

/** Extract the lowercase extension (without leading dot) of a file path. */
export function referenceDocumentExtension(path: string): string {
  const normalized = normalizeSlashes(path)
  if (!normalized || normalized.endsWith('/')) return ''
  const slash = normalized.lastIndexOf('/')
  const filename = slash >= 0 ? normalized.slice(slash + 1) : normalized
  const dot = filename.lastIndexOf('.')
  if (dot <= 0 || dot === filename.length - 1) return ''
  return filename.slice(dot + 1).toLowerCase()
}

export function isOfficePreviewPath(path: string): boolean {
  return OFFICE_EXTENSION_SET.has(referenceDocumentExtension(path))
}

export function isPdfPreviewPath(path: string): boolean {
  return referenceDocumentExtension(path) === PDF_PREVIEW_EXTENSION
}

/** True for Office (.doc/.docx/.xls/.xlsx/.ppt/.pptx) and PDF (.pdf) files opened in read-only reference preview. */
export function isReferencePreviewPath(path: string): boolean {
  return isOfficePreviewPath(path) || isPdfPreviewPath(path)
}

/** Classify a workspace file path into its read-only reference preview metadata and fetch source. */
export function classifyReferenceDocument(path: string): ReferenceDocumentDescriptor | null {
  const normalized = normalizeSlashes(path)
  if (!normalized || normalized.endsWith('/')) return null
  const ext = referenceDocumentExtension(normalized)
  const slash = normalized.lastIndexOf('/')
  const filename = slash >= 0 ? normalized.slice(slash + 1) : normalized
  const directory = slash >= 0 ? normalized.slice(0, slash) : ''
  if (ext === PDF_PREVIEW_EXTENSION) {
    return {
      path: normalized,
      filename,
      directory,
      extension: PDF_PREVIEW_EXTENSION,
      kind: 'pdf',
      source: 'workspaceFiles',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: PREVIEW_PDF_MIME,
    }
  }
  if (OFFICE_EXTENSION_SET.has(ext)) {
    const officeExt = ext as OfficePreviewExtension
    return {
      path: normalized,
      filename,
      directory,
      extension: officeExt,
      kind: 'office',
      source: 'officeKit',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: OFFICE_MIME_BY_EXTENSION[officeExt],
    }
  }
  return null
}

export type BlobUrlFactory = {
  createObjectURL(blob: Blob): string
  revokeObjectURL(url: string): void
}

function defaultUrlApi(): Pick<BlobUrlFactory, 'createObjectURL' | 'revokeObjectURL'> | undefined {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof URL.revokeObjectURL === 'function') {
    return URL
  }
  return undefined
}

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
/** PDFium accepts `%PDF-` starting anywhere in the first 1024 bytes. */
const PDF_MAGIC_MAX_OFFSET = 1024

/** True when `%PDF-` appears within the first 1024 bytes of `bytes`. */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  const lastStart = Math.min(bytes.byteLength - PDF_MAGIC.byteLength, PDF_MAGIC_MAX_OFFSET)
  for (let start = 0; start <= lastStart; start++) {
    let matched = true
    for (let i = 0; i < PDF_MAGIC.byteLength; i++) {
      if (bytes[start + i] !== PDF_MAGIC[i]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/** Create a Blob URL from PDF bytes, copying into an owned ArrayBuffer-backed Uint8Array. */
export function createPdfBlobUrl(
  bytes: Uint8Array,
  mime: string = PREVIEW_PDF_MIME,
  urlApi: Pick<BlobUrlFactory, 'createObjectURL'> | undefined = defaultUrlApi(),
): string {
  if (!hasPdfMagic(bytes)) throw new Error('invalid PDF')
  if (!urlApi) throw new Error('URL.createObjectURL is unavailable')
  const owned = new Uint8Array(bytes.byteLength)
  owned.set(bytes)
  return urlApi.createObjectURL(new Blob([owned], { type: mime }))
}

/** Safely revoke a previously created preview Blob URL. */
export function revokePreviewBlobUrl(
  url: string | null | undefined,
  revoke: (target: string) => void = (target) => { defaultUrlApi()?.revokeObjectURL(target) },
): void {
  if (!url) return
  try {
    revoke(url)
  } catch {
    /* Cleanup must never throw during unmount or path changes. */
  }
}

/** Tracks the active Blob URL for one preview surface so replacement and disposal always revoke prior URLs. */
export function createPreviewUrlRegistry(
  revoke: (target: string) => void = (target) => { defaultUrlApi()?.revokeObjectURL(target) },
) {
  let current: string | null = null
  return {
    get(): string | null {
      return current
    },
    replace(next: string | null): string | null {
      const previous = current
      if (previous && previous !== next) revokePreviewBlobUrl(previous, revoke)
      current = next
      return next
    },
    dispose(): void {
      if (!current) return
      const previous = current
      current = null
      revokePreviewBlobUrl(previous, revoke)
    },
  }
}

export type ReferencePreviewErrorKind =
  | 'unavailable'
  | 'tooLarge'
  | 'invalid'
  | 'timeout'
  | 'busy'
  | 'changed'
  | 'notFound'
  | 'cancelled'
  | 'failed'

function officeRenderReason(details: unknown): string {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return ''
  const reason = (details as Record<string, unknown>).reason
  return typeof reason === 'string' ? reason : ''
}

/** Map OfficeKit or workspaceFiles Remote error shapes to user-facing preview error categories. */
export function classifyReferencePreviewError(error: unknown): ReferencePreviewErrorKind {
  if (!error || typeof error !== 'object') return 'failed'
  const record = error as { code?: unknown; message?: unknown; details?: unknown }
  const code = typeof record.code === 'string' ? record.code : ''
  const message = typeof record.message === 'string' ? record.message : ''
  const reason = officeRenderReason(record.details)

  if (code === 'gateway/cancelled' || code === 'FS_ABORTED') return 'cancelled'
  if (code === 'document-render/failed') {
    switch (reason) {
      case 'input-too-large':
      case 'output-too-large':
        return 'tooLarge'
      case 'invalid-document':
      case 'unsupported-format':
        return 'invalid'
      case 'timeout':
        return 'timeout'
      case 'unavailable':
        return 'unavailable'
      case 'busy':
        return 'busy'
      case 'source-changed':
        return 'changed'
      default:
        return 'failed'
    }
  }
  if (code === 'gateway/invocation-unavailable' || code === 'gateway/service-unavailable' || code === 'unavailable') {
    return 'unavailable'
  }
  if (code === 'FS_NOT_FOUND' || /not-found|not found|ENOENT/i.test(`${code} ${message}`)) return 'notFound'
  if (code === 'FS_TOO_LARGE' || /too-large|too large/i.test(`${code} ${message}`)) return 'tooLarge'
  return 'failed'
}

/** Reconcile the active reference preview path after file tree rename, move, or delete operations. */
export function reconcileReferencePreviewPath(
  currentPath: string | null,
  event: { kind: 'rename' | 'move' | 'delete'; entryKind: 'file' | 'directory'; from: string; to?: string },
): string | null {
  if (!currentPath) return null
  if (event.entryKind === 'file') {
    if (currentPath !== event.from) return currentPath
    if (event.kind === 'delete' || !event.to) return null
    return isReferencePreviewPath(event.to) ? event.to : null
  }
  if (!currentPath.startsWith(`${event.from}/`)) return currentPath
  if (event.kind === 'delete' || !event.to) return null
  return `${event.to}${currentPath.slice(event.from.length)}`
}
