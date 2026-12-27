import { describe, expect, it } from 'vitest'
import {
  TXT_IMPORT_MAX_BYTES,
  TXT_IMPORT_READ_LIMIT,
  decodeImportedTxt,
  nextTxtImportDestination,
  preflightImportedTxtFile,
  validateAndDecodeImportedTxt,
} from './txt-import.ts'

function encodeUtf16LE(text: string, withBom: boolean): Uint8Array {
  const offset = withBom ? 2 : 0
  const bytes = new Uint8Array(offset + text.length * 2)
  if (withBom) {
    bytes[0] = 0xFF
    bytes[1] = 0xFE
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    bytes[offset + i * 2] = code & 0xFF
    bytes[offset + i * 2 + 1] = code >> 8
  }
  return bytes
}

function encodeUtf16BE(text: string, withBom: boolean): Uint8Array {
  const offset = withBom ? 2 : 0
  const bytes = new Uint8Array(offset + text.length * 2)
  if (withBom) {
    bytes[0] = 0xFE
    bytes[1] = 0xFF
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    bytes[offset + i * 2] = code >> 8
    bytes[offset + i * 2 + 1] = code & 0xFF
  }
  return bytes
}

describe('decodeImportedTxt', () => {
  it('decodes UTF-8 without BOM and normalizes CRLF / CR line endings to LF', () => {
    const raw = new TextEncoder().encode('第一章\r\n雨夜。\r第二段。')
    expect(decodeImportedTxt(raw)).toBe('第一章\n雨夜。\n第二段。')
  })

  it('decodes UTF-8 with BOM and strips the leading BOM', () => {
    const body = new TextEncoder().encode('第一章\r\n正文。')
    const withBom = new Uint8Array([0xEF, 0xBB, 0xBF, ...body])
    expect(decodeImportedTxt(withBom)).toBe('第一章\n正文。')
  })

  it('decodes UTF-16LE and UTF-16BE with BOM', () => {
    expect(decodeImportedTxt(encodeUtf16LE('第一章\r\n启程。', true))).toBe('第一章\n启程。')
    expect(decodeImportedTxt(encodeUtf16BE('第一章\r\n启程。', true))).toBe('第一章\n启程。')
  })

  it('falls back to gb18030 for GBK/GB18030 Chinese novel files', () => {
    // GBK/GB18030 bytes for "第一章\r\n你好"
    const gbkBytes = new Uint8Array([0xB5, 0xDA, 0xD2, 0xBB, 0xD5, 0xC2, 0x0D, 0x0A, 0xC4, 0xE3, 0xBA, 0xC3])
    expect(decodeImportedTxt(gbkBytes)).toBe('第一章\n你好')
  })

  it('rejects binary files containing NUL bytes or Unicode replacement characters', () => {
    expect(() => decodeImportedTxt(new Uint8Array([0x41, 0x00, 0x42, 0x43]))).toThrow()
    const withReplacement = new TextEncoder().encode('正文\uFFFD乱码')
    expect(() => decodeImportedTxt(withReplacement)).toThrow()
  })
})

describe('nextTxtImportDestination', () => {
  it('sanitizes illegal path characters, strips leading dots, and normalizes .txt suffix', () => {
    expect(nextTxtImportDestination('..\\第一章:雨夜?.TXT', [])).toEqual({
      name: '第一章_雨夜_.txt',
      path: '正文/第一章_雨夜_.txt',
    })
    expect(nextTxtImportDestination('.hidden-chapter', [], '正文')).toEqual({
      name: 'hidden-chapter.txt',
      path: '正文/hidden-chapter.txt',
    })
    expect(nextTxtImportDestination('   ', [], '草稿')).toEqual({
      name: '未命名.txt',
      path: '草稿/未命名.txt',
    })
  })

  it('increments numeric suffixes across both workspace files and earlier batch files', () => {
    const existing = new Set(['第一章.txt'])
    const first = nextTxtImportDestination('第一章.txt', existing)
    expect(first).toEqual({ name: '第一章 (2).txt', path: '正文/第一章 (2).txt' })
    existing.add(first.name)
    const second = nextTxtImportDestination('第一章.txt', existing)
    expect(second).toEqual({ name: '第一章 (3).txt', path: '正文/第一章 (3).txt' })
  })
})

describe('validateAndDecodeImportedTxt', () => {
  it('enforces 2 MB UTF-8 limit and isolates per-file skips and failures in a batch', () => {
    const encoder = new TextEncoder()
    const oversized = new Uint8Array(TXT_IMPORT_MAX_BYTES + 1)
    oversized.fill(0x61)

    const batch = [
      { name: '第一章.txt', bytes: encoder.encode('开篇。') },
      { name: '说明.md', bytes: encoder.encode('# 跳过') },
      { name: '空章.txt', bytes: new Uint8Array(0) },
      { name: '超大.txt', bytes: oversized },
      { name: '损坏.txt', bytes: new Uint8Array([0x48, 0x00, 0x49]) },
    ]
    const outcomes = batch.map(validateAndDecodeImportedTxt)
    expect(outcomes[0]).toMatchObject({ ok: true, text: '开篇。' })
    expect(outcomes[1]).toMatchObject({ ok: false, kind: 'skipped' })
    expect(outcomes[2]).toMatchObject({ ok: false, kind: 'skipped' })
    expect(outcomes[3]).toMatchObject({ ok: false, kind: 'failed' })
    expect(outcomes[4]).toMatchObject({ ok: false, kind: 'failed' })
  })

  it('preflights extension, emptiness, and read-limit ceiling before buffering file bytes', () => {
    expect(preflightImportedTxtFile({ name: 'cover.png', size: 128 })).toMatchObject({ ok: false, kind: 'skipped' })
    expect(preflightImportedTxtFile({ name: 'empty.txt', size: 0 })).toMatchObject({ ok: false, kind: 'skipped' })
    expect(preflightImportedTxtFile({ name: 'huge.txt', size: TXT_IMPORT_READ_LIMIT + 1 })).toMatchObject({ ok: false, kind: 'failed' })
    expect(preflightImportedTxtFile({ name: 'exact-limit.txt', size: TXT_IMPORT_READ_LIMIT })).toEqual({ ok: true })
    expect(preflightImportedTxtFile({ name: 'CHAPTER.TXT', size: 1024 })).toEqual({ ok: true })
  })
})
