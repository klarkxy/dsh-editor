import { stripChapterFrontmatter } from 'dsh-editor-workbench/contracts'
import { countWords } from 'dsh-manuscript/client/editor-core'
import { t } from './i18n/index.ts'
import { isAuthorFacingDocumentPath, sortDocumentPaths } from './project-files.ts'

export type ChapterExport = { path: string; text: string }
export type ExportFormat = 'markdown' | 'text'
export type ExportChapterPreview = { path: string; chars: number; empty: boolean }
export type PreparedExport = {
  filename: string
  content: string
  format: ExportFormat
  chapters: ExportChapterPreview[]
  totalChars: number
}

export function sanitizeExportTitle(value: string): string {
  return value.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/g, '') || t('export.untitled')
}

export function orderedExportChapters(chapters: readonly ChapterExport[]): ChapterExport[] {
  const byPath = new Map(chapters
    .filter((item) => isAuthorFacingDocumentPath(item.path))
    .map((item) => [item.path, item] as const))
  const sorted = sortDocumentPaths([...byPath.keys()]).map((path) => byPath.get(path)!)
  if (!sorted.length) throw new Error(t('export.emptyError'))
  return sorted
}

function withoutLeadingHeading(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/^\s*#\s+[^\r\n]*(?:\r?\n|$)/, '')
}

/* 行字数与稿纸页脚、文档概览同一个 countWords（非空白字符数），
   .md 先剥章节 frontmatter，与概览的 prose 口径一致。 */
export function chapterExportChars(text: string): number {
  return countWords(text)
}

export function exportChapterChars(path: string, text: string): number {
  return countWords(chapterExportText(path, text))
}

export function chapterExportEmpty(text: string): boolean {
  return withoutLeadingHeading(text).trim().length === 0
}

function chapterExportText(path: string, text: string): string {
  return /\.md$/i.test(path) ? stripChapterFrontmatter(text) : text
}

function normalizedSlashPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '')
}

function deriveVolumeHeading(filePath: string): { key: string; heading: string } | undefined {
  const normalized = normalizedSlashPath(filePath)
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash < 0) return undefined
  const directory = normalized.slice(0, lastSlash)
  const segments = directory.split('/')
  if (segments[0] !== '正文' || segments.length <= 1) return undefined
  const volumeParts = segments
    .slice(1)
    .map((part) => part.replace(/^\d+[_\-\s.、]+/, '').trim() || part.trim())
    .filter(Boolean)
  if (volumeParts.length === 0) return undefined
  return { key: directory, heading: volumeParts.join(' · ') }
}

function deriveChapterHeading(filePath: string): { raw: string; display: string } {
  const normalized = normalizedSlashPath(filePath)
  const leaf = normalized.split('/').at(-1) ?? normalized
  const raw = leaf.replace(/\.(?:md|txt)$/i, '').trim()
  const stripped = raw.replace(/^\d+[_\-\s.、]+/, '').trim()
  return { raw, display: stripped || raw }
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

function hasChapterHeadingAtStart(rawText: string, cleanedBody: string, title: { raw: string; display: string }): boolean {
  const firstRawLine = firstNonEmptyLine(rawText)
  if (/^#{1,6}[ \t]+\S/.test(firstRawLine)) return true
  const firstLine = firstNonEmptyLine(cleanedBody)
  if (!firstLine) return false
  if (firstLine === title.display || firstLine === title.raw) return true
  /* 纯数字文件名（如 010.txt）若正文首行已是独立短标题行后跟空行（如「第十章\n\n…」），不再补数字文件名。 */
  if (/^\d+$/.test(title.raw) && /^[^\r\n]{1,40}\r?\n[ \t]*\r?\n/.test(cleanedBody)) return true
  return false
}

export function prepareExport(chapters: readonly ChapterExport[], title: string, format: ExportFormat): PreparedExport {
  const sorted = orderedExportChapters(chapters).map((item) => ({ ...item, text: chapterExportText(item.path, item.text) }))
  const name = sanitizeExportTitle(title)
  const preview = sorted.map((item) => ({ path: item.path, chars: chapterExportChars(item.text), empty: chapterExportEmpty(item.text) }))
  const totalChars = preview.reduce((sum, item) => sum + item.chars, 0)
  if (format === 'markdown') {
    return { filename: t('export.filenameMarkdown', { name }), content: `# ${name}\n\n${sorted.map((item) => item.text.trim()).join('\n\n---\n\n')}\n`, format, chapters: preview, totalChars }
  }
  const writtenVolumes = new Set<string>()
  const blocks: string[] = []
  for (const item of sorted) {
    const cleaned = item.text
      .replace(/^\uFEFF/, '')
      .replace(/^#{1,6}[ \t]+/gm, '')
      .replace(/^[ \t]*-{3,}[ \t]*$/gm, '')
      .trim()
    const chapterHeading = deriveChapterHeading(item.path)
    let block = cleaned
    if (chapterHeading.display && !hasChapterHeadingAtStart(item.text, cleaned, chapterHeading)) {
      block = block ? `${chapterHeading.display}\n\n${block}` : chapterHeading.display
    }
    const volume = deriveVolumeHeading(item.path)
    if (volume && !writtenVolumes.has(volume.key)) {
      writtenVolumes.add(volume.key)
      block = block ? `=== ${volume.heading} ===\n\n${block}` : `=== ${volume.heading} ===`
    }
    blocks.push(block)
  }
  const content = blocks.join('\n\n')
  return { filename: t('export.filenameText', { name }), content: `${content}\n`, format, chapters: preview, totalChars }
}

export function buildExport(chapters: readonly ChapterExport[], title: string, format: ExportFormat): { filename: string; content: string } {
  const prepared = prepareExport(chapters, title, format)
  return { filename: prepared.filename, content: prepared.content }
}
