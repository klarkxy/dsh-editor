import { describe, expect, it } from 'vitest'
import { countWords } from 'dsh-manuscript/client/editor-core'
import { collectDocuments } from './client/export-dialog.tsx'
import { buildExport, exportChapterChars, prepareExport } from './export.ts'
import type { ShellContext } from './client/shared.ts'

describe('document export', () => {
  const chapters = [
    { path: '正文/010.md', text: '# 第十章\n\n后。\n' },
    { path: '正文/002.md', text: '# 第二章\n\n前。\n' },
  ]

  it('merges Markdown in numeric chapter order', () => {
    const result = buildExport(chapters, '测试作品', 'markdown')
    expect(result.filename).toBe('测试作品-全文.md')
    expect(result.content.indexOf('第二章')).toBeLessThan(result.content.indexOf('第十章'))
    expect(result.content).toContain('\n---\n')
  })

  it('creates clean text without heading markers', () => {
    const result = buildExport(chapters, '测试作品', 'text')
    expect(result.filename).toBe('测试作品-全文.txt')
    expect(result.content).not.toContain('# ')
    expect(result.content).toContain('第二章\n\n前。')
  })

  it('refuses an empty manuscript', () => {
    expect(() => buildExport([], '空书', 'markdown')).toThrow('没有可导出的文档')
  })

  it('previews nested Markdown and TXT in natural order and keeps 正文 exports compatible', () => {
    const prepared = prepareExport([
      { path: '正文/第一卷/010.txt', text: '第十章\n\n结尾。' },
      { path: '正文/第一卷/002.md', text: '# 第二章\n\n' },
    ], '混合稿', 'text')
    expect(prepared.chapters.map((item) => item.path)).toEqual(['正文/第一卷/002.md', '正文/第一卷/010.txt'])
    expect(prepared.chapters[0]).toMatchObject({ empty: true, chars: 4 })
    expect(prepared.totalChars).toBe(prepared.chapters.reduce((sum, item) => sum + item.chars, 0))
    expect(prepared.content.indexOf('第二章')).toBeLessThan(prepared.content.indexOf('第十章'))
  })

  it('exports every visible document from a root collection and drops hidden paths', () => {
    const prepared = prepareExport([
      { path: '笔记/010.md', text: '# 后\n\n后。\n' },
      { path: '资料/说明.txt', text: '说明。' },
      { path: '笔记/002.md', text: '# 前\n\n前。\n' },
      { path: '.dsh-editor/作品索引.md', text: '隐藏' },
      { path: '笔记/.archive/旧.md', text: '隐藏' },
      { path: 'AGENTS.md', text: '辅助规则' },
    ], '根目录稿', 'markdown')
    expect(prepared.chapters.map((item) => item.path)).toEqual(['笔记/002.md', '笔记/010.md', '资料/说明.txt'])
    expect(prepared.content).toContain('前。')
    expect(prepared.content).toContain('说明。')
    expect(prepared.content).not.toContain('隐藏')
    expect(prepared.content).not.toContain('辅助规则')
  })

  it('strips chapter frontmatter before counting and exporting Markdown, and leaves TXT intact', () => {
    const prepared = prepareExport([
      {
        path: '正文/003.md',
        text: '---\nbeats: [码头]\nstate:\n  now: 黄昏\n---\n# 第三章\n\n正文。\n',
      },
      {
        path: '笔记/备忘.txt',
        text: '---\nkeep: true\n---\n原文。\n',
      },
    ], '有封面', 'markdown')
    expect(prepared.chapters.find((item) => item.path === '正文/003.md')).toMatchObject({ empty: false, chars: 7 })
    expect(prepared.chapters.map((item) => item.path)).toEqual(['笔记/备忘.txt', '正文/003.md'])
    expect(prepared.content).toContain('# 第三章')
    expect(prepared.content).toContain('正文。')
    expect(prepared.content).not.toContain('beats:')
    expect(prepared.content).not.toContain('now: 黄昏')
    expect(prepared.content).toContain('---\nkeep: true\n---\n原文。')
  })

  /* 同一份正文：导出行、导出合计与稿纸页脚（countWords）必须给出同一个数字。
     概览侧在 dsh-editor-workbench 的 overview.spec 里对同一口径断言。 */
  it('counts export rows and totals with the paper-footer countWords on frontmatter-stripped text', () => {
    const raw = '---\nbeats: [码头]\n---\n# 第一章\n\n正文一 句。\n\n第二段。\n'
    const prose = '# 第一章\n\n正文一 句。\n\n第二段。\n'
    const expected = countWords(prose)
    const prepared = prepareExport([
      { path: '正文/001.md', text: raw },
      { path: '资料/说明.txt', text: '笔记 正文。\n' },
    ], '口径', 'markdown')
    const row = prepared.chapters.find((item) => item.path === '正文/001.md')
    expect(row).toMatchObject({ chars: expected })
    expect(exportChapterChars('正文/001.md', raw)).toBe(expected)
    expect(prepared.totalChars).toBe(expected + countWords('笔记 正文。\n'))
  })

  it('emits volume headings once per 正文 volume subfolder and keeps flat chapters clean in TXT export', () => {
    const nested = prepareExport([
      { path: '正文/第一卷/001_雨夜.txt', text: '窗外下着大雨。' },
      { path: '正文/第一卷/002_出发.txt', text: '出发\n\n天亮了。' },
      { path: '正文/第二卷/上册/001_重逢.md', text: '# 重逢\n\n久别重逢。' },
    ], '分卷测试', 'text')
    expect(nested.content).toContain('=== 第一卷 ===')
    expect(nested.content.split('=== 第一卷 ===')).toHaveLength(2)
    expect(nested.content).toContain('=== 第二卷 · 上册 ===')
    // 001_雨夜 lacks heading -> auto-prepends 「雨夜」
    expect(nested.content).toContain('=== 第一卷 ===\n\n雨夜\n\n窗外下着大雨。')
    // 002_出发 already begins with 「出发」 -> no duplicate heading
    expect(nested.content).toContain('出发\n\n天亮了。')
    expect(nested.content).not.toContain('出发\n\n出发')
    // 001_重逢 begins with `# 重逢` -> no duplicate heading
    expect(nested.content).toContain('=== 第二卷 · 上册 ===\n\n重逢\n\n久别重逢。')
    expect(nested.content).not.toContain('重逢\n\n重逢')

    // Flat chapters under 正文/ have no volume separator
    const flat = prepareExport([
      { path: '正文/第一章 启程.txt', text: '清晨的风吹过河岸。' },
      { path: '正文/第二章 远行.txt', text: '第二章 远行\n\n走出山谷。' },
    ], '平铺测试', 'text')
    expect(flat.content).not.toContain('===')
    expect(flat.content).toContain('第一章 启程\n\n清晨的风吹过河岸。')
    expect(flat.content).toContain('第二章 远行\n\n走出山谷。')
    expect(flat.content).not.toContain('第二章 远行\n\n第二章 远行')
  })

  it('anchors chapter heading deduplication strictly to the first non-empty line in TXT export', () => {
    const prepared = prepareExport([
      { path: '正文/001_雨夜.md', text: '引言\n\n# 旁白\n\n窗外有风。' },
      { path: '正文/002_清晨.md', text: '\n\n\n\n# 清晨\n\n天亮了。' },
      { path: '正文/003_黄昏.md', text: '# \n\n落日余晖。' },
    ], '首行锚定测试', 'text')
    // 001_雨夜 starts with plain intro text; later `# 旁白` must NOT suppress the chapter title.
    expect(prepared.content).toContain('雨夜\n\n引言\n\n旁白\n\n窗外有风。')
    // 002_清晨 has leading blank lines before real `# 清晨` heading -> must NOT duplicate.
    expect(prepared.content).toContain('清晨\n\n天亮了。')
    expect(prepared.content).not.toContain('清晨\n\n清晨')
    // 003_黄昏 starts with bare `# ` with no title text -> prepends chapter title.
    expect(prepared.content).toContain('黄昏\n\n落日余晖。')
  })
})

describe('collectDocuments', () => {
  function mockCtx(tree: Record<string, { name: string; type: 'file' | 'directory' }[]>, texts: Record<string, string>): ShellContext {
    return {
      connection: {
        rpc: {
          call: async (_channel: string, method: string, body: { path?: string }) => {
            if (method === 'tree.list') {
              const path = !body.path || body.path === '.' ? '' : body.path
              return { ok: true, value: { entries: tree[path] ?? [] } }
            }
            if (method === 'file.read') {
              return { ok: true, value: { text: texts[body.path ?? ''] ?? '' } }
            }
            return { ok: false, error: { code: 'internal', message: method, details: {} } }
          },
        },
      },
    } as never
  }

  it('recursively collects a nested author folder in natural order and skips hidden segments', async () => {
    const ctx = mockCtx({
      笔记: [
        { name: '卷一', type: 'directory' },
        { name: '.cache', type: 'directory' },
        { name: '.secret.md', type: 'file' },
      ],
      '笔记/卷一': [
        { name: '010.md', type: 'file' },
        { name: '002.md', type: 'file' },
        { name: '封面.jpg', type: 'file' },
      ],
      '笔记/.cache': [{ name: '旧.md', type: 'file' }],
    }, {
      '笔记/卷一/010.md': '后',
      '笔记/卷一/002.md': '前',
    })
    const collected = await collectDocuments(ctx, 's1', '笔记')
    expect(collected.map((item) => item.path)).toEqual(['笔记/卷一/002.md', '笔记/卷一/010.md'])
    expect(collected.map((item) => item.text)).toEqual(['前', '后'])
  })

  it('collects the project root and still exports a 正文 folder as the old novel manuscript', async () => {
    const ctx = mockCtx({
      '': [
        { name: '正文', type: 'directory' },
        { name: '人物卡', type: 'directory' },
        { name: '.dsh-editor', type: 'directory' },
        { name: 'AGENTS.md', type: 'file' },
      ],
      正文: [{ name: '010.md', type: 'file' }, { name: '002.md', type: 'file' }],
      人物卡: [{ name: '主角.md', type: 'file' }],
      '.dsh-editor': [{ name: '作品索引.md', type: 'file' }],
    }, {
      '正文/010.md': '后',
      '正文/002.md': '前',
      '人物卡/主角.md': '卡',
      'AGENTS.md': '规则',
    })
    const root = await collectDocuments(ctx, 's1', '')
    expect(root.map((item) => item.path)).toEqual(['人物卡/主角.md', '正文/002.md', '正文/010.md'])
    const manuscript = await collectDocuments(ctx, 's1', '正文')
    expect(manuscript.map((item) => item.path)).toEqual(['正文/002.md', '正文/010.md'])
  })
})
