/**
 * Message quote parsing, Markdown blockquote formatting, and assistant selection
 * helpers aligned with @deepseek-ai/dsh-message-quotes.
 */

/** One blockquote span in original UTF-16 text, excluding its trailing line break. */
export interface MessageQuoteRange {
  readonly start: number
  readonly end: number
}

export type UserTextSegment =
  | { readonly kind: 'quote'; readonly text: string; readonly raw: string }
  | { readonly kind: 'text'; readonly text: string }

/** Quote/text slice with original-text indices for each displayed character. */
export type QuotedUserSlice =
  | { readonly kind: 'quote'; readonly text: string; readonly raw: string; readonly sourceIndices: readonly number[] }
  | { readonly kind: 'text'; readonly text: string; readonly sourceIndices: readonly number[] }

/**
 * Remove one Markdown blockquote marker from each explicitly quoted line.
 * Matches `@deepseek-ai/dsh-message-quotes` (`quoteTextOf`).
 */
export function quoteTextOf(text: string): string {
  return quoteTextWithSourceMap(text).text
}

/** Strip quote markers like `quoteTextOf`, keeping original indices for each kept character. */
function quoteTextWithSourceMap(text: string): { readonly text: string; readonly sourceIndices: readonly number[] } {
  const normalized: { ch: string; index: number }[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r') {
      normalized.push({ ch: '\n', index: i })
      if (text[i + 1] === '\n') i++
    } else {
      normalized.push({ ch: text[i]!, index: i })
    }
  }
  const chars: string[] = []
  const sourceIndices: number[] = []
  let i = 0
  let atLineStart = true
  while (i < normalized.length) {
    if (atLineStart) {
      atLineStart = false
      let j = i
      let spaces = 0
      while (spaces < 3 && j < normalized.length && normalized[j]!.ch === ' ') {
        j++
        spaces++
      }
      if (j < normalized.length && normalized[j]!.ch === '>') {
        j++
        if (j < normalized.length && (normalized[j]!.ch === ' ' || normalized[j]!.ch === '\t')) j++
        i = j
        continue
      }
    }
    const node = normalized[i]!
    chars.push(node.ch)
    sourceIndices.push(node.index)
    atLineStart = node.ch === '\n'
    i++
  }
  return { text: chars.join(''), sourceIndices }
}

/**
 * Recognize consecutive explicitly marked Markdown blockquote lines.
 * Inline `>` characters, blank blockquotes, and `>` lines inside fenced
 * code blocks are ignored. Returned offsets stay in the original string.
 */
export function messageQuoteRanges(text: string): readonly MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = []
  const fences = markdownFenceRanges(text)
  for (const match of text.matchAll(/^ {0,3}>[^\r\n]*/gmu)) {
    const start = match.index
    if (start === undefined) continue
    const end = start + match[0].length
    if (overlapsFence(start, end, fences)) continue
    const prev = ranges.at(-1)
    if (prev && quoteLinesAreAdjacent(text, prev.end, start)) {
      ranges[ranges.length - 1] = { start: prev.start, end }
    } else {
      ranges.push({ start, end })
    }
  }
  return ranges.filter((range) => quoteTextOf(text.slice(range.start, range.end)).trim() !== '')
}

function quoteLinesAreAdjacent(text: string, prevEnd: number, nextStart: number): boolean {
  if (nextStart < prevEnd) return false
  const gap = text.slice(prevEnd, nextStart)
  return gap === '\n' || gap === '\r\n' || gap === '\r'
}

/**
 * CommonMark fenced code blocks (` ``` ` / `~~~`, 0–3 space indent).
 * Unclosed fences run through the end of the containing list item, or the
 * string if the fence is not inside a list.
 */
const TAB_SIZE = 4

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== ' ' && line[i] !== '\t') return false
  }
  return true
}

function advanceColumn(column: number, ch: string): number {
  return ch === '\t' ? column + (TAB_SIZE - (column % TAB_SIZE)) : column + 1
}

function columnAt(line: string, endIndex: number): number {
  let column = 0
  for (let i = 0; i < endIndex; i++) column = advanceColumn(column, line[i]!)
  return column
}

/** Walk until `targetColumn`, allowing a tab to overshoot the stop. */
function skipColumns(line: string, targetColumn: number): { index: number; column: number } {
  let index = 0
  let column = 0
  while (index < line.length && column < targetColumn) {
    column = advanceColumn(column, line[index]!)
    index++
  }
  return { index, column }
}

/** Leading whitespace as CommonMark columns (tab stops of 4). */
function leadingIndent(line: string): { column: number; index: number } {
  let column = 0
  let index = 0
  while (index < line.length) {
    const ch = line[index]
    if (ch !== ' ' && ch !== '\t') break
    column = advanceColumn(column, ch)
    index++
  }
  return { column, index }
}

/** Consume 0–3 columns of indent relative to `fromColumn`. */
function skipRelativeIndent(line: string, fromColumn: number): { index: number; column: number; indent: number } | null {
  const skipped = skipColumns(line, fromColumn)
  if (skipped.column < fromColumn) return null
  let { index, column } = skipped
  let indent = column - fromColumn
  while (index < line.length && indent < 4) {
    const ch = line[index]!
    if (ch !== ' ' && ch !== '\t') break
    const next = advanceColumn(column, ch)
    if (next - fromColumn > 3) break
    index++
    column = next
    indent = column - fromColumn
  }
  if (indent > 3) return null
  return { index, column, indent }
}

/** Blank lines and lines indented to the list item's content column stay in the item. */
function continuesListItem(line: string, contentColumn: number): boolean {
  return isBlankLine(line) || leadingIndent(line).column >= contentColumn
}

/** CommonMark ATX heading: 0–3 indent, 1–6 `#`, then space/tab or end of line. */
function isAtxHeading(line: string, fromColumn = 0): boolean {
  const pos = skipRelativeIndent(line, fromColumn)
  if (!pos || pos.index >= line.length || line[pos.index] !== '#') return false
  let i = pos.index
  let hashes = 0
  while (hashes < 6 && i < line.length && line[i] === '#') {
    hashes++
    i++
  }
  if (hashes === 0 || (i < line.length && line[i] === '#')) return false
  return i === line.length || line[i] === ' ' || line[i] === '\t'
}

/** CommonMark thematic break relative to the containing block. */
function isThematicBreak(line: string, fromColumn = 0): boolean {
  const pos = skipRelativeIndent(line, fromColumn)
  if (!pos || pos.index >= line.length) return false
  const ch = line[pos.index]!
  if (ch !== '-' && ch !== '_' && ch !== '*') return false
  let i = pos.index
  let count = 0
  while (i < line.length) {
    if (line[i] === ch) {
      count++
      i++
    } else if (line[i] === ' ' || line[i] === '\t') {
      i++
    } else {
      return false
    }
  }
  return count >= 3
}

/** Setext underline: a run of `=` or `-` plus trailing whitespace, 0–3 relative indent. */
function isSetextUnderline(line: string, fromColumn = 0): boolean {
  const pos = skipRelativeIndent(line, fromColumn)
  if (!pos || pos.index >= line.length) return false
  const ch = line[pos.index]!
  if (ch !== '=' && ch !== '-') return false
  let i = pos.index
  while (i < line.length && line[i] === ch) i++
  if (i === pos.index) return false
  while (i < line.length) {
    if (line[i] !== ' ' && line[i] !== '\t') return false
    i++
  }
  return true
}

/** Nested `>` markers at `fromColumn` (0–3 relative indent, optional space after each). */
function quoteMarkerCount(line: string, fromColumn: number): number {
  let count = 0
  let column = fromColumn
  for (;;) {
    const pos = skipRelativeIndent(line, column)
    if (!pos || pos.index >= line.length || line[pos.index] !== '>') return count
    count++
    column = pos.column + 1
    const after = pos.index + 1
    if (after < line.length && (line[after] === ' ' || line[after] === '\t')) {
      column = advanceColumn(column, line[after]!)
    }
  }
}

function markdownFenceRanges(text: string): readonly MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = []
  let i = 0
  let open: {
    start: number
    marker: string
    length: number
    closeMaxColumn: number
    listContentColumn: number | null
  } | null = null
  let inParagraph = false
  let paragraphQuoteLevel = 0
  const lists: { contentColumn: number }[] = []
  const resetParagraph = () => {
    inParagraph = false
    paragraphQuoteLevel = 0
  }
  while (i < text.length) {
    const lineStart = i
    let contentEnd = i
    while (contentEnd < text.length && text[contentEnd] !== '\n' && text[contentEnd] !== '\r') {
      contentEnd++
    }
    let next = contentEnd
    if (next < text.length && text[next] === '\r') next++
    if (next < text.length && text[next] === '\n') next++
    const line = text.slice(lineStart, contentEnd)
    let consumed = false
    if (open) {
      if (open.listContentColumn !== null && !continuesListItem(line, open.listContentColumn)) {
        ranges.push({ start: open.start, end: lineStart })
        open = null
        resetParagraph()
      } else if (isClosingFence(line, open.marker, open.length, open.closeMaxColumn)) {
        ranges.push({ start: open.start, end: next })
        open = null
        resetParagraph()
        consumed = true
      } else {
        consumed = true
      }
    }
    if (!consumed) {
      while (lists.length > 0 && !continuesListItem(line, lists[lists.length - 1]!.contentColumn)) {
        lists.pop()
        resetParagraph()
      }
      const containerColumn = lists.at(-1)?.contentColumn ?? 0
      const quoteLevel = quoteMarkerCount(line, containerColumn)
      const paragraphInCurrentContainer = inParagraph && quoteLevel === paragraphQuoteLevel
      const setext = paragraphInCurrentContainer && isSetextUnderline(line, containerColumn)
      const prefix = setext ? null : listItemPrefix(line, containerColumn)
      const canOpenList = prefix !== null && !(
        paragraphInCurrentContainer && ((prefix.ordered && prefix.start !== 1) || !prefix.hasContent)
      )
      if (canOpenList && prefix) lists.push({ contentColumn: prefix.contentColumn })
      const fromColumn = lists.at(-1)?.contentColumn ?? 0
      const fence = openingFence(line, fromColumn)
      if (fence) {
        open = {
          start: lineStart,
          ...fence,
          listContentColumn: lists.length > 0 ? lists[lists.length - 1]!.contentColumn : null,
        }
        resetParagraph()
      } else if (
        isBlankLine(line)
        || isThematicBreak(line, containerColumn)
        || setext
        || isAtxHeading(line, fromColumn)
        || (canOpenList && prefix !== null && !prefix.hasContent)
      ) {
        resetParagraph()
      } else {
        inParagraph = true
        paragraphQuoteLevel = quoteLevel
      }
    }
    if (next === i) break
    i = next
  }
  if (open) ranges.push({ start: open.start, end: text.length })
  return ranges
}

/**
 * CommonMark list marker at 0–3 indent relative to `fromColumn`, or null.
 * Padding follows the 1–4 space (tab-stop) rule; thematic breaks are not lists.
 */
function listItemPrefix(
  line: string,
  fromColumn = 0,
): { contentColumn: number; ordered: boolean; start: number; hasContent: boolean } | null {
  if (isThematicBreak(line, fromColumn)) return null
  const pos = skipRelativeIndent(line, fromColumn)
  if (!pos || pos.index >= line.length) return null
  let i = pos.index
  const ch = line[i]!
  let markerEnd = i
  let ordered = false
  let start = 0
  if (ch === '-' || ch === '*' || ch === '+') {
    markerEnd = i + 1
  } else {
    const digitsStart = i
    while (markerEnd < line.length && markerEnd - digitsStart < 9 && line[markerEnd]! >= '0' && line[markerEnd]! <= '9') {
      markerEnd++
    }
    if (markerEnd === digitsStart) return null
    if (line[markerEnd] !== '.' && line[markerEnd] !== ')') return null
    ordered = true
    start = Number(line.slice(digitsStart, markerEnd))
    markerEnd++
  }
  if (markerEnd >= line.length) return null
  if (line[markerEnd] !== ' ' && line[markerEnd] !== '\t') return null
  const markerColumn = columnAt(line, markerEnd)
  let padIndex = markerEnd
  let padColumn = markerColumn
  while (padIndex < line.length) {
    const pad = line[padIndex]!
    if (pad !== ' ' && pad !== '\t') break
    padColumn = advanceColumn(padColumn, pad)
    padIndex++
  }
  const spacesAfterMarker = padColumn - markerColumn
  const padding = padIndex >= line.length || spacesAfterMarker >= 5 ? 1 : spacesAfterMarker
  return { contentColumn: markerColumn + padding, ordered, start, hasContent: padIndex < line.length }
}

function openingFence(
  line: string,
  fromColumn: number,
): { marker: string; length: number; closeMaxColumn: number } | null {
  const pos = skipRelativeIndent(line, fromColumn)
  if (!pos || pos.index >= line.length) return null
  const marker = line[pos.index]
  if (marker !== '`' && marker !== '~') return null
  let i = pos.index
  let length = 0
  while (i < line.length && line[i] === marker) {
    length++
    i++
  }
  if (length < 3) return null
  if (marker === '`' && line.slice(i).includes('`')) return null
  return { marker, length, closeMaxColumn: fromColumn + 3 }
}

function isClosingFence(line: string, marker: string, minLength: number, closeMaxColumn: number): boolean {
  let i = 0
  let column = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch !== ' ' && ch !== '\t') break
    const next = advanceColumn(column, ch)
    if (next > closeMaxColumn) break
    i++
    column = next
  }
  let length = 0
  while (i < line.length && line[i] === marker) {
    length++
    i++
  }
  if (length < minLength) return false
  while (i < line.length) {
    if (line[i] !== ' ' && line[i] !== '\t') return false
    i++
  }
  return true
}

function overlapsFence(start: number, end: number, fences: readonly MessageQuoteRange[]): boolean {
  return fences.some((fence) => start < fence.end && end > fence.start)
}

function identitySourceIndices(start: number, end: number): number[] {
  const indices = Array<number>(end - start)
  for (let i = 0; i < indices.length; i++) indices[i] = start + i
  return indices
}

/**
 * Split user message text into quote and plain-text slices, mapping each
 * displayed character back to its index in the original string.
 */
export function parseQuotedUserSlices(text: string): readonly QuotedUserSlice[] {
  if (!text) return []
  const ranges = messageQuoteRanges(text)
  if (ranges.length === 0) return [{ kind: 'text', text, sourceIndices: identitySourceIndices(0, text.length) }]

  const slices: QuotedUserSlice[] = []
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) {
      let start = cursor
      let end = range.start
      if (slices.at(-1)?.kind === 'quote') {
        const lead = text.slice(start, end).match(/^(?:\r?\n){1,2}/u)
        if (lead) start += lead[0].length
      }
      const trail = text.slice(start, end).match(/(?:\r?\n){1,2}$/u)
      if (trail) end -= trail[0].length
      if (start < end) {
        slices.push({ kind: 'text', text: text.slice(start, end), sourceIndices: identitySourceIndices(start, end) })
      }
    }
    const raw = text.slice(range.start, range.end)
    const quoted = quoteTextWithSourceMap(raw)
    slices.push({
      kind: 'quote',
      text: quoted.text,
      raw,
      sourceIndices: quoted.sourceIndices.map((index) => index + range.start),
    })
    cursor = range.end
  }
  if (cursor < text.length) {
    let start = cursor
    const lead = text.slice(start).match(/^(?:\r?\n){1,2}/u)
    if (lead) start += lead[0].length
    if (start < text.length) {
      slices.push({ kind: 'text', text: text.slice(start), sourceIndices: identitySourceIndices(start, text.length) })
    }
  }
  return slices
}

/**
 * Split user message text into ordered quote and plain-text segments so sent
 * messages can render blockquote excerpts separately without hiding user prose.
 */
export function parseQuotedUserText(text: string): readonly UserTextSegment[] {
  return parseQuotedUserSlices(text).map((slice) => (
    slice.kind === 'quote'
      ? { kind: 'quote', text: slice.text, raw: slice.raw }
      : { kind: 'text', text: slice.text }
  ))
}

/**
 * Normalize newlines and drop surrounding blank lines, keeping first-line indent.
 * `trim()` is only used to decide emptiness so indented code stays intact.
 */
function normalizeExcerptText(raw: string): string {
  return raw.replace(/\r\n?/gu, '\n').replace(/^\n+/u, '').trimEnd()
}

/**
 * Format a selected excerpt as a Markdown blockquote string.
 */
export function formatQuoteMarkdown(excerpt: string): string {
  const normalized = normalizeExcerptText(excerpt)
  if (normalized.trim() === '') return ''
  return normalized
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n')
}

/**
 * Prefix a formatted Markdown blockquote to the composer draft without
 * overwriting existing author text or auto-sending.
 */
export function prependQuoteToDraft(draft: string, excerpt: string): string {
  const quoted = formatQuoteMarkdown(excerpt)
  if (!quoted) return draft
  if (draft.trim() === '') return `${quoted}\n\n`
  const rest = draft.replace(/^(?:\r?\n)+/u, '')
  return `${quoted}\n\n${rest}`
}

/** Normalize browser-selected text and reject whitespace-only selections. */
export function normalizeSelectedExcerpt(raw: string): string | null {
  const normalized = normalizeExcerptText(raw)
  return normalized.trim() === '' ? null : normalized
}

export type AssistantSelectionResult = {
  readonly source: Element
  readonly range: Range
  readonly text: string
}

function closestElement(node: Node | null, selector: string): Element | null {
  if (!node) return null
  const el = 'closest' in node && typeof node.closest === 'function'
    ? (node as Element)
    : node.parentElement
  return el?.closest(selector) ?? null
}

function previousContentNode(node: Node): Node | null {
  let current: Node | null = node
  while (current) {
    const sibling = current.previousSibling
    if (sibling) {
      let last: Node = sibling
      while (last.lastChild) last = last.lastChild
      return last
    }
    current = current.parentNode
  }
  return null
}

/** Triple-clicking a last paragraph often ends at offset 0 of the following node. */
function selectionEndNode(range: Range): Node {
  if (range.endOffset !== 0) return range.endContainer
  return previousContentNode(range.endContainer) ?? range.endContainer
}

/**
 * Validate a non-collapsed single-range selection inside one enabled
 * assistant reply (`[data-chat-quote-source]`) within `root`.
 */
export function readAssistantSelection(
  root: Element | null,
  selection: Pick<Selection, 'rangeCount' | 'isCollapsed' | 'getRangeAt' | 'toString'> | null,
): AssistantSelectionResult | null {
  if (!root || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const endNode = selectionEndNode(range)
  const startSource = closestElement(range.startContainer, '[data-chat-quote-source]')
  const endSource = closestElement(endNode, '[data-chat-quote-source]')
  if (!startSource || startSource !== endSource || !root.contains(startSource)) return null
  if (
    closestElement(range.startContainer, '[hidden], [inert], [data-chat-quote-exclude], button')
    || closestElement(endNode, '[hidden], [inert], [data-chat-quote-exclude], button')
  ) {
    return null
  }
  const text = normalizeSelectedExcerpt(selection.toString())
  if (!text) return null
  return { source: startSource, range, text }
}

export type RectBox = {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/**
 * Compute floating trigger coordinates inside `.chat`, preferring placement above
 * the selection and falling back below when near the top of `.chat-history`.
 */
export function computeQuoteTriggerPosition(input: {
  chatRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
  historyRect: RectBox
  anchorRect: RectBox
}): { readonly left: number; readonly top: number } | null {
  const { chatRect, historyRect, anchorRect } = input
  if (
    anchorRect.bottom <= historyRect.top
    || anchorRect.top >= historyRect.bottom
    || anchorRect.right <= historyRect.left
    || anchorRect.left >= historyRect.right
  ) {
    return null
  }
  const visibleLeft = Math.max(anchorRect.left, historyRect.left)
  const visibleRight = Math.min(anchorRect.right, historyRect.right)
  const centerX = (visibleLeft + visibleRight) / 2 - chatRect.left
  const horizontalMargin = 56
  const maxLeft = Math.max(horizontalMargin, chatRect.width - horizontalMargin)
  const left = Math.round(Math.min(Math.max(centerX, horizontalMargin), maxLeft))

  const minTop = Math.max(4, historyRect.top - chatRect.top + 4)
  const maxTop = Math.max(minTop, historyRect.bottom - chatRect.top - 36)
  const aboveTop = anchorRect.top - chatRect.top - 40
  const belowTop = anchorRect.bottom - chatRect.top + 8
  const preferredTop = aboveTop >= minTop ? aboveTop : belowTop
  const top = Math.round(Math.min(Math.max(preferredTop, minTop), maxTop))
  return { left, top }
}
