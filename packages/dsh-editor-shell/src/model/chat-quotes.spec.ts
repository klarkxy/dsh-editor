import { describe, expect, it } from 'vitest'
import {
  computeQuoteTriggerPosition,
  formatQuoteMarkdown,
  messageQuoteRanges,
  normalizeSelectedExcerpt,
  parseQuotedUserText,
  prependQuoteToDraft,
  quoteTextOf,
  readAssistantSelection,
} from './chat-quotes.ts'

describe('quoteTextOf and messageQuoteRanges', () => {
  it('decodes single and multiline blockquotes matching @deepseek-ai/dsh-message-quotes', () => {
    expect(quoteTextOf('> 第一行\n> 第二行')).toBe('第一行\n第二行')
    expect(quoteTextOf('   > 缩进引用\r\n>\t制表符')).toBe('缩进引用\n制表符')
    expect(quoteTextOf('> 外层\n> > 内层')).toBe('外层\n> 内层')
  })

  it('recognizes explicit blockquote spans and ignores inline > and blank quotes', () => {
    const text = 'a > b\n\n>   \n> \n\n> 有效引用\n> 第二句\n\n后续提问'
    const ranges = messageQuoteRanges(text)
    expect(ranges).toHaveLength(1)
    const slice = text.slice(ranges[0]!.start, ranges[0]!.end)
    expect(slice).toBe('> 有效引用\n> 第二句')
    expect(quoteTextOf(slice)).toBe('有效引用\n第二句')
  })

  it('supports multiple disconnected blockquote spans', () => {
    const text = '> 第一段\n\n中间正文\n\n> 第二段\n\n结尾问题'
    const ranges = messageQuoteRanges(text)
    expect(ranges).toHaveLength(2)
    expect(quoteTextOf(text.slice(ranges[0]!.start, ranges[0]!.end))).toBe('第一段')
    expect(quoteTextOf(text.slice(ranges[1]!.start, ranges[1]!.end))).toBe('第二段')
  })

  it('skips > lines inside fenced code blocks and keeps original quote indices', () => {
    const text = '> 雨停的时候，信还没有拆。\n\n```\nterminal\n> look\n```\n\n> 第二处\n\n请对照这段记录'
    const ranges = messageQuoteRanges(text)
    expect(ranges).toHaveLength(2)
    expect(text.slice(ranges[0]!.start, ranges[0]!.end)).toBe('> 雨停的时候，信还没有拆。')
    expect(text.slice(ranges[1]!.start, ranges[1]!.end)).toBe('> 第二处')
    expect(text.slice(ranges[0]!.end, ranges[1]!.start)).toContain('> look')
  })
})

describe('parseQuotedUserText', () => {
  it('returns plain text as a single text segment when there are no quotes', () => {
    expect(parseQuotedUserText('')).toEqual([])
    expect(parseQuotedUserText('请把这一节改紧凑一点，a > b')).toEqual([
      { kind: 'text', text: '请把这一节改紧凑一点，a > b' },
    ])
  })

  it('splits leading quotes and author reply cleanly without spurious blank lines', () => {
    expect(parseQuotedUserText('> 雨停的时候，信还没有拆。\n> 她将台灯向桌边移了半寸。\n\n把这里改得更克制。')).toEqual([
      {
        kind: 'quote',
        text: '雨停的时候，信还没有拆。\n她将台灯向桌边移了半寸。',
        raw: '> 雨停的时候，信还没有拆。\n> 她将台灯向桌边移了半寸。',
      },
      { kind: 'text', text: '把这里改得更克制。' },
    ])
  })

  it('preserves surrounding text and multiple quote blocks in order', () => {
    expect(parseQuotedUserText('先看两处：\n\n> 第一处\n\n> 第二处\n\n都收紧一下')).toEqual([
      { kind: 'text', text: '先看两处：' },
      { kind: 'quote', text: '第一处', raw: '> 第一处' },
      { kind: 'quote', text: '第二处', raw: '> 第二处' },
      { kind: 'text', text: '都收紧一下' },
    ])
  })

  it('handles quote-only messages', () => {
    expect(parseQuotedUserText('> 只有引用')).toEqual([
      { kind: 'quote', text: '只有引用', raw: '> 只有引用' },
    ])
  })

  it('keeps fenced > lines as literal text beside real quotes', () => {
    expect(parseQuotedUserText('> 雨停的时候，信还没有拆。\n\n```\nterminal\n> look\n```\n\n请对照这段记录')).toEqual([
      {
        kind: 'quote',
        text: '雨停的时候，信还没有拆。',
        raw: '> 雨停的时候，信还没有拆。',
      },
      { kind: 'text', text: '```\nterminal\n> look\n```\n\n请对照这段记录' },
    ])
  })

  it('does not treat an entire fenced terminal log as quotes', () => {
    const fenced = '```bash\n$ cat notes\n> look\n> still a prompt\n```'
    expect(parseQuotedUserText(fenced)).toEqual([{ kind: 'text', text: fenced }])
    expect(messageQuoteRanges(fenced)).toEqual([])
  })

  it('still quotes a fenced block that is itself marked as a blockquote', () => {
    expect(parseQuotedUserText('> ```\n> > look\n> ```')).toEqual([
      { kind: 'quote', text: '```\n> look\n```', raw: '> ```\n> > look\n> ```' },
    ])
  })

  it('ignores > lines inside tilde fences and unclosed fences', () => {
    const tilde = '~~~\n> look\n~~~\n\n> 有效引用'
    const tildeRanges = messageQuoteRanges(tilde)
    expect(tildeRanges).toHaveLength(1)
    expect(tilde.slice(tildeRanges[0]!.start, tildeRanges[0]!.end)).toBe('> 有效引用')

    const unclosed = '```\n> look\n> still inside'
    expect(messageQuoteRanges(unclosed)).toEqual([])
    expect(parseQuotedUserText(unclosed)).toEqual([{ kind: 'text', text: unclosed }])
  })

  it('requires a closing fence at least as long as the opener', () => {
    const text = '````\n```\n> look\n````\n\n> 有效引用'
    const ranges = messageQuoteRanges(text)
    expect(ranges).toHaveLength(1)
    expect(text.slice(ranges[0]!.start, ranges[0]!.end)).toBe('> 有效引用')
  })

  it('still quotes after a fenced block nested in a list item', () => {
    const text = '- ```text\n  示例\n  ```\n\n> 这一句需要修改'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 这一句需要修改'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- ```text\n  示例\n  ```' },
      { kind: 'quote', text: '这一句需要修改', raw: '> 这一句需要修改' },
    ])
  })

  it('does not open a fence from a non-1 ordered marker that cannot interrupt a paragraph', () => {
    const text = '版本如下\n2. ```text\n\n> 这一句需要修改'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 这一句需要修改'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '版本如下\n2. ```text' },
      { kind: 'quote', text: '这一句需要修改', raw: '> 这一句需要修改' },
    ])
  })

  it('opens a non-1 ordered fence after an ATX heading and still quotes the following blockquote', () => {
    const text = '# 标题\n2. ```text\n   > 围栏内\n   ```\n\n> 这一句需要修改'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 这一句需要修改'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '# 标题\n2. ```text\n   > 围栏内\n   ```' },
      { kind: 'quote', text: '这一句需要修改', raw: '> 这一句需要修改' },
    ])
  })

  it('opens a non-1 ordered fence after an indented list continuation and still quotes the following blockquote', () => {
    const text = '- 列表项\n  续行\n2. ```text\n   > 围栏内\n   ```\n\n> 这一句需要修改'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 这一句需要修改'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- 列表项\n  续行\n2. ```text\n   > 围栏内\n   ```' },
      { kind: 'quote', text: '这一句需要修改', raw: '> 这一句需要修改' },
    ])
  })

  it('keeps same-indent ordered backticks inside a list item as inline code so the following quote remains a quote', () => {
    const text = '- 项目说明\n  续行\n  2. ```js\n  这里是内联示例```。\n\n> 真正的引用'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 真正的引用'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- 项目说明\n  续行\n  2. ```js\n  这里是内联示例```。' },
      { kind: 'quote', text: '真正的引用', raw: '> 真正的引用' },
    ])
  })

  it('closes an unclosed list-item fence at the next sibling list item so later quotes remain quotes', () => {
    const text = '# 标题\n2. ~~~\n   示例\n3. 修订稿\n\n> 有效引用'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 有效引用'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '# 标题\n2. ~~~\n   示例\n3. 修订稿' },
      { kind: 'quote', text: '有效引用', raw: '> 有效引用' },
    ])
  })

  it('closes an unclosed list-item fence when a following line leaves the list item', () => {
    const text = '# 标题\n2. ~~~\n   示例\n\n> 有效引用'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 有效引用'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '# 标题\n2. ~~~\n   示例' },
      { kind: 'quote', text: '有效引用', raw: '> 有效引用' },
    ])
  })

  it('uses CommonMark tab stops so tab-indented list fences keep inner > as code', () => {
    const text = '- ~~~\n\t示例\n  > 代码原文\n  ~~~\n\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- ~~~\n\t示例\n  > 代码原文\n  ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })

  it('does not treat an independent fence after a wide list marker as list content', () => {
    const text = '-   说明\n\n  ~~~\n> 代码原文\n  ~~~\n\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '-   说明\n\n  ~~~\n> 代码原文\n  ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })

  it('does not treat a thematic break as a list item that swallows a following fence', () => {
    const text = '- - -\n\n  ~~~\n> 代码原文\n  ~~~\n\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- - -\n\n  ~~~\n> 代码原文\n  ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })

  it('keeps the outer list when a nested fence dedents and still quotes after the outer fence', () => {
    const text = '- 外层\n  - ~~~\n    内层代码\n  ~~~\n  外层代码\n\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- 外层\n  - ~~~\n    内层代码\n  ~~~\n  外层代码' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })

  it('opens a non-1 ordered fence after a thematic break and still quotes the following blockquote', () => {
    const text = '- - -\n2. ~~~text\n   示例\n   ~~~\n\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- - -\n2. ~~~text\n   示例\n   ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })

  it('opens a nested non-1 ordered fence after a list-item ATX heading and still quotes after it', () => {
    const text = '- # 标题\n  2. ~~~text\n     示例\n     ~~~\n\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- # 标题\n  2. ~~~text\n     示例\n     ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })

  it('does not treat a setext underline with trailing space as a list that swallows an indented quote', () => {
    const text = '说明\n- \n    ~~~\n  > 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('  > 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '说明\n- \n    ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '  > 待修改段落' },
    ])
  })

  it('keeps a fenced > line inside an empty list that immediately follows a quote', () => {
    const text = '> 引用\n- \n    ~~~\n  > 代码原文\n    ~~~'
    expect(messageQuoteRanges(text)).toEqual([{ start: 0, end: text.indexOf('\n') }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'quote', text: '引用', raw: '> 引用' },
      { kind: 'text', text: '- \n    ~~~\n  > 代码原文\n    ~~~' },
    ])
  })

  it('still treats a real setext underline after a paragraph as distinct from a list after a quote', () => {
    const afterQuote = '> 引用\n- \n    ~~~\n  > 代码原文\n    ~~~'
    const afterParagraph = '说明\n- \n    ~~~\n  > 待修改段落'
    expect(parseQuotedUserText(afterQuote).some((segment) => (
      segment.kind === 'text' && segment.text.includes('> 代码原文')
    ))).toBe(true)
    expect(parseQuotedUserText(afterParagraph)).toEqual([
      { kind: 'text', text: '说明\n- \n    ~~~' },
      { kind: 'quote', text: '待修改段落', raw: '  > 待修改段落' },
    ])
  })

  it('keeps a following flush quote when a list fence closes by dedent without a blank line', () => {
    const text = '- 外层\n    ~~~\n  > 代码原文\n> 待修改段落'
    expect(messageQuoteRanges(text)).toEqual([{ start: text.indexOf('> 待修改段落'), end: text.length }])
    expect(parseQuotedUserText(text)).toEqual([
      { kind: 'text', text: '- 外层\n    ~~~\n  > 代码原文' },
      { kind: 'quote', text: '待修改段落', raw: '> 待修改段落' },
    ])
  })
})

describe('formatQuoteMarkdown and prependQuoteToDraft', () => {
  it('formats single-line and multi-line excerpts as Markdown blockquotes', () => {
    expect(formatQuoteMarkdown('  第一句  ')).toBe('>   第一句')
    expect(formatQuoteMarkdown('第一段\r\n\r\n第二段')).toBe('> 第一段\n>\n> 第二段')
    expect(formatQuoteMarkdown('   \n\t  ')).toBe('')
  })

  it('preserves relative indent when quoting indented code through to the draft', () => {
    const selected = '    step_one()\n    step_two()'
    const excerpt = normalizeSelectedExcerpt(selected)
    expect(excerpt).toBe(selected)
    expect(formatQuoteMarkdown(excerpt!)).toBe('>     step_one()\n>     step_two()')
    expect(prependQuoteToDraft('', excerpt!)).toBe('>     step_one()\n>     step_two()\n\n')
    expect(prependQuoteToDraft('请解释这两步', excerpt!)).toBe(
      '>     step_one()\n>     step_two()\n\n请解释这两步',
    )
  })

  it('prefixes quotes to empty or existing drafts without overwriting author text', () => {
    expect(prependQuoteToDraft('', '这段对话节奏太慢')).toBe('> 这段对话节奏太慢\n\n')
    expect(prependQuoteToDraft('   \n ', '这段对话节奏太慢')).toBe('> 这段对话节奏太慢\n\n')
    expect(prependQuoteToDraft('帮我改成短句', '第一句\n第二句')).toBe('> 第一句\n> 第二句\n\n帮我改成短句')
    expect(prependQuoteToDraft('\n\n帮我改成短句', '第一句')).toBe('> 第一句\n\n帮我改成短句')
    expect(prependQuoteToDraft('保留原有草稿', '   ')).toBe('保留原有草稿')
  })
})

describe('assistant selection validation and trigger placement', () => {
  it('normalizes selected excerpts and rejects whitespace-only selections', () => {
    expect(normalizeSelectedExcerpt('  a\r\nb  ')).toBe('  a\nb')
    expect(normalizeSelectedExcerpt('\n    step_one()\n    step_two()\n')).toBe(
      '    step_one()\n    step_two()',
    )
    expect(normalizeSelectedExcerpt('  \n\t ')).toBeNull()
  })

  it('accepts selections inside one assistant source and rejects cross-source or excluded selections', () => {
    const makeNode = (opts: { source?: object; excluded?: boolean }) => {
      const node = {
        closest(selector: string) {
          if (selector === '[data-chat-quote-source]') return opts.source ?? null
          if (opts.excluded && selector.includes('[data-chat-quote-exclude]')) return node
          return null
        },
      }
      return node as unknown as Element
    }

    const sourceA = {}
    const sourceB = {}
    const root = {
      contains: (target: unknown) => target === sourceA || target === sourceB,
    } as unknown as Element

    const nodeA1 = makeNode({ source: sourceA })
    const nodeA2 = makeNode({ source: sourceA })
    const nodeB = makeNode({ source: sourceB })
    const nodeExcluded = makeNode({ source: sourceA, excluded: true })

    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({ startContainer: nodeA1, endContainer: nodeA2 }) as unknown as Range,
      toString: () => '  选中一段回复  ',
    })).toEqual({
      source: sourceA,
      range: { startContainer: nodeA1, endContainer: nodeA2 },
      text: '  选中一段回复',
    })

    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({ startContainer: nodeA1, endContainer: nodeA2 }) as unknown as Range,
      toString: () => '    step_one()\n    step_two()',
    })).toEqual({
      source: sourceA,
      range: { startContainer: nodeA1, endContainer: nodeA2 },
      text: '    step_one()\n    step_two()',
    })

    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({ startContainer: nodeA1, endContainer: nodeB }) as unknown as Range,
      toString: () => '跨消息',
    })).toBeNull()

    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({ startContainer: nodeA1, endContainer: nodeExcluded }) as unknown as Range,
      toString: () => '忽略区域',
    })).toBeNull()

    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: true,
      getRangeAt: () => ({ startContainer: nodeA1, endContainer: nodeA2 }) as unknown as Range,
      toString: () => '折叠',
    })).toBeNull()

    const afterSource = makeNode({ source: sourceB })
    ;(afterSource as unknown as { previousSibling: Element }).previousSibling = nodeA2
    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({
        startContainer: nodeA1,
        endContainer: afterSource,
        endOffset: 0,
      }) as unknown as Range,
      toString: () => '最后一段',
    })).toEqual({
      source: sourceA,
      range: { startContainer: nodeA1, endContainer: afterSource, endOffset: 0 },
      text: '最后一段',
    })

    expect(readAssistantSelection(root, {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({
        startContainer: nodeA1,
        endContainer: afterSource,
        endOffset: 1,
      }) as unknown as Range,
      toString: () => '跨到下一条',
    })).toBeNull()
  })

  it('positions the trigger above selection, falls back below near top, and hides offscreen', () => {
    const chatRect = { left: 100, top: 50, width: 360, height: 800 }
    const historyRect = { left: 100, top: 90, right: 460, bottom: 720 }

    expect(computeQuoteTriggerPosition({
      chatRect,
      historyRect,
      anchorRect: { left: 180, top: 240, right: 320, bottom: 260 },
    })).toEqual({ left: 150, top: 150 })

    // Near top edge of history viewport -> flips below the selection.
    expect(computeQuoteTriggerPosition({
      chatRect,
      historyRect,
      anchorRect: { left: 110, top: 96, right: 160, bottom: 116 },
    })).toEqual({ left: 56, top: 74 })

    // Scrolled completely out of view -> null.
    expect(computeQuoteTriggerPosition({
      chatRect,
      historyRect,
      anchorRect: { left: 180, top: 20, right: 320, bottom: 40 },
    })).toBeNull()
  })
})
