/**
 * Pure utilities for batch importing local `.txt` files into `正文/`.
 * Handles UTF-8 (with/without BOM), UTF-16LE/BE (BOM or heuristic), and
 * GBK/GB18030 Chinese novel encodings, rejects binary/corrupted input,
 * normalizes line endings to LF, enforces the 2 MB UTF-8 manuscript limit,
 * and derives collision-free destinations.
 */

/** Aligns with manuscript save limit (`MAX_TEXT_BYTES` in dsh-manuscript / workbench). */
export const TXT_IMPORT_MAX_BYTES = 2_000_000

/** Raw read ceiling before decoding (UTF-16 can take up to 2x UTF-8 bytes). */
export const TXT_IMPORT_READ_LIMIT = 4_000_000

export type TxtImportItemResult =
  | { kind: 'imported'; sourceName: string; path: string }
  | { kind: 'skipped'; sourceName: string; reason: string }
  | { kind: 'failed'; sourceName: string; reason: string }

export type TxtImportSummary = {
  imported: Array<{ sourceName: string; path: string }>
  skipped: Array<{ sourceName: string; reason: string }>
  failed: Array<{ sourceName: string; reason: string }>
}

function hasBytePrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false
  }
  return true
}

/**
 * Decode a local `.txt` file into an LF-normalized UTF-8 string.
 * Supports UTF-8 (with/without BOM), UTF-16LE/BE, and strict UTF-8 fallback
 * to `gb18030` (covering GBK/GB18030 Chinese novels). Rejects binary/corrupted
 * content containing NUL or Unicode replacement characters.
 */
export function decodeImportedTxt(bytes: Uint8Array): string {
  const decode = (encoding: string): string => new TextDecoder(encoding, { fatal: true }).decode(bytes)
  let text: string
  if (hasBytePrefix(bytes, [0xEF, 0xBB, 0xBF])) {
    text = decode('utf-8')
  } else if (hasBytePrefix(bytes, [0xFF, 0xFE])) {
    text = decode('utf-16le')
  } else if (hasBytePrefix(bytes, [0xFE, 0xFF])) {
    text = decode('utf-16be')
  } else {
    const sample = Math.min(bytes.length, 4096)
    let zerosEven = 0
    let zerosOdd = 0
    for (let index = 0; index < sample; index += 1) {
      if (bytes[index] === 0) {
        if (index % 2 === 0) zerosEven += 1
        else zerosOdd += 1
      }
    }
    if (sample >= 8 && bytes.length % 2 === 0 && zerosOdd > sample / 4 && zerosEven < sample / 32) {
      text = decode('utf-16le')
    } else if (sample >= 8 && bytes.length % 2 === 0 && zerosEven > sample / 4 && zerosOdd < sample / 32) {
      text = decode('utf-16be')
    } else {
      try {
        text = decode('utf-8')
      } catch {
        try {
          text = decode('gb18030')
        } catch {
          throw new Error('无法识别 TXT 文件编码。请将文件另存为 UTF-8、GBK 或 UTF-16 后重试。')
        }
      }
    }
  }
  if (text.includes('\0') || text.includes('\uFFFD')) {
    throw new Error('文件包含无法识别的二进制或损坏内容，不能作为 TXT 正文导入。')
  }
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/**
 * Derive a clean, non-conflicting `.txt` destination path under `folder`
 * (defaults to `正文`). Avoids collisions case-insensitively against both
 * existing workspace files and earlier items in the same import batch by
 * appending ` (2)`, ` (3)`, …
 */
export function nextTxtImportDestination(
  rawName: string,
  existingNames: Iterable<string>,
  folder = '正文',
): { name: string; path: string } {
  const existingLower = new Set<string>()
  for (const existing of existingNames) {
    existingLower.add(existing.toLowerCase())
  }
  const leaf = String(rawName || '')
    .split(/[\\/]/)
    .pop() ?? ''
  const cleaned = leaf
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
  const withoutTxt = /\.txt$/i.test(cleaned) ? cleaned.slice(0, -4) : cleaned
  const stem = withoutTxt.replace(/^\.+/, '').replace(/[. ]+$/g, '').trim() || '未命名'
  let candidate = `${stem}.txt`
  let index = 2
  while (existingLower.has(candidate.toLowerCase())) {
    candidate = `${stem} (${index}).txt`
    index += 1
  }
  const normalizedFolder = folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return {
    name: candidate,
    path: normalizedFolder ? `${normalizedFolder}/${candidate}` : candidate,
  }
}

export type TxtImportPreflightResult =
  | { ok: true }
  | { ok: false; kind: 'skipped' | 'failed'; reason: string }

/**
 * Cheap pre-read guard run before `file.arrayBuffer()` so non-`.txt`, empty,
 * or oversized files are rejected without buffering them into memory.
 */
export function preflightImportedTxtFile(input: { name: string; size: number }): TxtImportPreflightResult {
  if (!/\.txt$/i.test(input.name)) {
    return { ok: false, kind: 'skipped', reason: '非 .txt 文件' }
  }
  if (input.size === 0) {
    return { ok: false, kind: 'skipped', reason: '文件为空' }
  }
  if (input.size > TXT_IMPORT_READ_LIMIT) {
    return { ok: false, kind: 'failed', reason: '超过单个正文文件 2 MB 上限' }
  }
  return { ok: true }
}

export type DecodedTxtValidation =
  | { ok: true; text: string; utf8Bytes: number }
  | { ok: false; kind: 'skipped' | 'failed'; reason: string }

/** Validate extension, size, encoding, and 2 MB UTF-8 cap for one local file. */
export function validateAndDecodeImportedTxt(input: { name: string; bytes: Uint8Array }): DecodedTxtValidation {
  const preflight = preflightImportedTxtFile({ name: input.name, size: input.bytes.byteLength })
  if (!preflight.ok) return preflight
  let text: string
  try {
    text = decodeImportedTxt(input.bytes)
  } catch (error) {
    return { ok: false, kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
  const utf8Bytes = new TextEncoder().encode(text).byteLength
  if (utf8Bytes > TXT_IMPORT_MAX_BYTES) {
    const megabytes = Math.ceil((utf8Bytes / 1024 / 1024) * 10) / 10
    return { ok: false, kind: 'failed', reason: `UTF-8 体积约 ${megabytes} MB，超过 2 MB 上限` }
  }
  return { ok: true, text, utf8Bytes }
}
