import { describe, expect, it, vi } from 'vitest'
import {
  classifyReferenceDocument,
  classifyReferencePreviewError,
  createPdfBlobUrl,
  hasPdfMagic,
  createPreviewUrlRegistry,
  isOfficePreviewPath,
  isPdfPreviewPath,
  isReferencePreviewPath,
  OFFICE_PREVIEW_EXTENSIONS,
  PREVIEW_PDF_MIME,
  reconcileReferencePreviewPath,
  referenceDocumentExtension,
  revokePreviewBlobUrl,
} from './reference-preview.ts'

describe('reference preview model', () => {
  it('detects previewable Office and PDF extensions case-insensitively and ignores manuscripts/images', () => {
    for (const ext of OFFICE_PREVIEW_EXTENSIONS) {
      expect(isOfficePreviewPath(`资料/示例.${ext}`)).toBe(true)
      expect(isOfficePreviewPath(`资料/示例.${ext.toUpperCase()}`)).toBe(true)
      expect(isPdfPreviewPath(`资料/示例.${ext}`)).toBe(false)
      expect(isReferencePreviewPath(`资料/示例.${ext}`)).toBe(true)
    }

    expect(isPdfPreviewPath('参考/设定集.pdf')).toBe(true)
    expect(isPdfPreviewPath('参考/设定集.PDF')).toBe(true)
    expect(isOfficePreviewPath('参考/设定集.pdf')).toBe(false)
    expect(isReferencePreviewPath('参考/设定集.pdf')).toBe(true)

    for (const nonPreview of [
      '正文/001.md',
      '大纲.txt',
      '封面.png',
      '图表.csv',
      '数据.tsv',
      'README',
      '.pdf',
      '目录/',
      '',
    ]) {
      expect(isReferencePreviewPath(nonPreview)).toBe(false)
      expect(classifyReferenceDocument(nonPreview)).toBeNull()
    }
  })

  it('extracts extensions across forward and back slashes', () => {
    expect(referenceDocumentExtension('folder\\sub\\report.DOCX')).toBe('docx')
    expect(referenceDocumentExtension('archive.v2.xlsx')).toBe('xlsx')
    expect(referenceDocumentExtension('no-ext')).toBe('')
  })

  it('preserves significant leading spaces in root-level and nested file names', () => {
    expect(classifyReferenceDocument(' 设定.pdf')).toEqual({
      path: ' 设定.pdf',
      filename: ' 设定.pdf',
      directory: '',
      extension: 'pdf',
      kind: 'pdf',
      source: 'workspaceFiles',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: PREVIEW_PDF_MIME,
    })
    expect(classifyReferenceDocument('资料/ 大纲.docx')).toEqual({
      path: '资料/ 大纲.docx',
      filename: ' 大纲.docx',
      directory: '资料',
      extension: 'docx',
      kind: 'office',
      source: 'officeKit',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })
    expect(referenceDocumentExtension(' 设定.PDF')).toBe('pdf')
    expect(isPdfPreviewPath(' 设定.pdf')).toBe(true)
    expect(isOfficePreviewPath('资料/ 大纲.docx')).toBe(true)
  })

  it('classifies Office documents to officeKit and PDFs to workspaceFiles with MIME types', () => {
    expect(classifyReferenceDocument('资料/世界观设定.docx')).toEqual({
      path: '资料/世界观设定.docx',
      filename: '世界观设定.docx',
      directory: '资料',
      extension: 'docx',
      kind: 'office',
      source: 'officeKit',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    })

    expect(classifyReferenceDocument('财务表.xls')).toEqual({
      path: '财务表.xls',
      filename: '财务表.xls',
      directory: '',
      extension: 'xls',
      kind: 'office',
      source: 'officeKit',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: 'application/vnd.ms-excel',
    })

    expect(classifyReferenceDocument('参考/分镜.PDF')).toEqual({
      path: '参考/分镜.PDF',
      filename: '分镜.PDF',
      directory: '参考',
      extension: 'pdf',
      kind: 'pdf',
      source: 'workspaceFiles',
      previewMime: PREVIEW_PDF_MIME,
      sourceMime: 'application/pdf',
    })
  })

  it('creates PDF Blob URLs from byte slices and revokes them safely', () => {
    const createObjectURL = vi.fn((blob: Blob) => {
      expect(blob.type).toBe(PREVIEW_PDF_MIME)
      expect(blob.size).toBe(6)
      return 'blob:dsh-preview/1'
    })
    const revokeObjectURL = vi.fn()

    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])
    expect(hasPdfMagic(bytes)).toBe(true)
    expect(hasPdfMagic(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe(false)
    expect(hasPdfMagic(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04]))).toBe(false)
    const url = createPdfBlobUrl(bytes, PREVIEW_PDF_MIME, { createObjectURL })
    expect(url).toBe('blob:dsh-preview/1')
    expect(() => createPdfBlobUrl(new Uint8Array([0x25, 0x50, 0x44, 0x46]), PREVIEW_PDF_MIME, { createObjectURL })).toThrow(/invalid PDF/)

    const leading = new Uint8Array(8 + bytes.byteLength)
    leading.set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
    leading.set(bytes, 8)
    expect(hasPdfMagic(leading)).toBe(true)
    const atLimit = new Uint8Array(1024 + bytes.byteLength)
    atLimit.set(bytes, 1024)
    expect(hasPdfMagic(atLimit)).toBe(true)
    const pastLimit = new Uint8Array(1025 + bytes.byteLength)
    pastLimit.set(bytes, 1025)
    expect(hasPdfMagic(pastLimit)).toBe(false)
    expect(hasPdfMagic(new Uint8Array(32))).toBe(false)

    const leadingCreateObjectURL = vi.fn((blob: Blob) => {
      expect(blob.type).toBe(PREVIEW_PDF_MIME)
      expect(blob.size).toBe(leading.byteLength)
      return 'blob:dsh-preview/leading'
    })
    expect(createPdfBlobUrl(leading, PREVIEW_PDF_MIME, { createObjectURL: leadingCreateObjectURL })).toBe('blob:dsh-preview/leading')
    expect(() => createPdfBlobUrl(pastLimit, PREVIEW_PDF_MIME, { createObjectURL })).toThrow(/invalid PDF/)
    expect(() => createPdfBlobUrl(new Uint8Array(32), PREVIEW_PDF_MIME, { createObjectURL })).toThrow(/invalid PDF/)

    revokePreviewBlobUrl(url, revokeObjectURL)
    revokePreviewBlobUrl(null, revokeObjectURL)
    revokePreviewBlobUrl('', revokeObjectURL)
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dsh-preview/1')

    // Swallows errors during teardown.
    expect(() => revokePreviewBlobUrl('blob:broken', () => {
      throw new Error('boom')
    })).not.toThrow()
  })

  it('revokes superseded Blob URLs via preview registry on replace and dispose', () => {
    const revoked: string[] = []
    const registry = createPreviewUrlRegistry((url) => revoked.push(url))

    expect(registry.replace('blob:1')).toBe('blob:1')
    expect(revoked).toEqual([])

    expect(registry.replace('blob:2')).toBe('blob:2')
    expect(revoked).toEqual(['blob:1'])

    // Replacing with the same URL does not prematurely revoke it.
    expect(registry.replace('blob:2')).toBe('blob:2')
    expect(revoked).toEqual(['blob:1'])

    registry.dispose()
    expect(revoked).toEqual(['blob:1', 'blob:2'])
    expect(registry.get()).toBeNull()

    // Disposing twice is a no-op.
    registry.dispose()
    expect(revoked).toEqual(['blob:1', 'blob:2'])
  })

  it('maps officeKit and workspaceFiles failure codes cleanly', () => {
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'input-too-large' } })).toBe('tooLarge')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'output-too-large' } })).toBe('tooLarge')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'invalid-document' } })).toBe('invalid')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'unsupported-format' } })).toBe('invalid')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'timeout' } })).toBe('timeout')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'unavailable' } })).toBe('unavailable')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'busy' } })).toBe('busy')
    expect(classifyReferencePreviewError({ code: 'document-render/failed', details: { reason: 'source-changed' } })).toBe('changed')
    expect(classifyReferencePreviewError({ code: 'gateway/service-unavailable' })).toBe('unavailable')
    expect(classifyReferencePreviewError({ code: 'gateway/cancelled' })).toBe('cancelled')
    expect(classifyReferencePreviewError({ code: 'FS_NOT_FOUND' })).toBe('notFound')
    expect(classifyReferencePreviewError({ code: 'FS_TOO_LARGE' })).toBe('tooLarge')
    expect(classifyReferencePreviewError({ code: 'internal', message: 'unexpected' })).toBe('failed')
  })

  it('reconciles open preview path on file/directory rename, move, and delete', () => {
    expect(reconcileReferencePreviewPath('资料/大纲.docx', { kind: 'rename', entryKind: 'file', from: '资料/大纲.docx', to: '资料/新大纲.docx' })).toBe('资料/新大纲.docx')
    expect(reconcileReferencePreviewPath('资料/大纲.docx', { kind: 'rename', entryKind: 'file', from: '资料/大纲.docx', to: '资料/新大纲.md' })).toBeNull()
    expect(reconcileReferencePreviewPath('资料/大纲.docx', { kind: 'delete', entryKind: 'file', from: '资料/大纲.docx' })).toBeNull()
    expect(reconcileReferencePreviewPath('资料/大纲.docx', { kind: 'move', entryKind: 'directory', from: '资料', to: '归档/资料' })).toBe('归档/资料/大纲.docx')
    expect(reconcileReferencePreviewPath('资料/大纲.docx', { kind: 'delete', entryKind: 'directory', from: '资料' })).toBeNull()
    expect(reconcileReferencePreviewPath('资料/大纲.docx', { kind: 'delete', entryKind: 'file', from: '资料/其他.docx' })).toBe('资料/大纲.docx')
  })
})
