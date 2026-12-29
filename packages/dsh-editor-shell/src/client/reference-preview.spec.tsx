import {
  createElement,
  isValidElement,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../i18n/index.ts'
import { classifyReferenceDocument } from '../model/reference-preview.ts'
import {
  ReferencePreview,
  ReferencePreviewSurface,
  referencePreviewErrorMessage,
  resolveReferencePreviewPath,
} from './reference-preview.tsx'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useCallback: vi.fn((fn: unknown) => fn),
  useEffect: vi.fn(),
  useSyncExternalStore: vi.fn(),
}))

let slots: unknown[] = []
let cursor = 0
let pendingEffects: Array<{ fn: () => void | (() => void); deps: unknown[] | undefined }> = []
const mountedEffects: Array<{ deps: unknown[] | undefined; cleanup?: () => void } | undefined> = []

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

vi.mocked(useState).mockImplementation(((initial: unknown) => {
  const index = cursor++
  if (!(index in slots)) slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
  return [slots[index], (next: SetStateAction<unknown>) => {
    slots[index] = typeof next === 'function' ? (next as (previous: unknown) => unknown)(slots[index]) : next
  }]
}) as typeof useState)

vi.mocked(useEffect).mockImplementation(((fn: () => void | (() => void), deps?: unknown[]) => {
  pendingEffects.push({ fn, deps })
}) as typeof useEffect)

vi.mocked(useSyncExternalStore).mockImplementation(((_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()) as unknown as typeof useSyncExternalStore)

function renderHookTree(fn: () => ReactNode): ReactElement {
  cursor = 0
  pendingEffects = []
  const node = fn()
  for (let i = 0; i < pendingEffects.length; i++) {
    const next = pendingEffects[i]!
    const prev = mountedEffects[i]
    if (!prev || !depsEqual(prev.deps, next.deps)) {
      prev?.cleanup?.()
      const cleanup = next.fn()
      mountedEffects[i] = { deps: next.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  }
  expect(isValidElement(node)).toBe(true)
  return node as ReactElement
}

function unmountHookTree(): void {
  for (const entry of mountedEffects) entry?.cleanup?.()
  mountedEffects.length = 0
}

async function flushAsync(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('ReferencePreviewSurface', () => {
  afterEach(() => {
    resetLocaleForTests()
  })

  it('renders header with filename, read-only badge, reload, and close back to manuscript', () => {
    const descriptor = classifyReferenceDocument('资料/世界观设定.docx')!
    const html = renderToStaticMarkup(createElement(ReferencePreviewSurface, {
      descriptor,
      status: 'ready',
      blobUrl: 'blob:dsh/ready-1',
      missingFonts: ['SimSun'],
      hasManuscript: true,
      onReload() {},
      onClose() {},
    }))
    expect(html).toContain('data-testid="dsh-reference-preview"')
    expect(html).toContain('世界观设定.docx')
    expect(html).toContain('资料/世界观设定.docx')
    expect(html).toContain('只读预览')
    expect(html).toContain('重新加载')
    expect(html).toContain('返回稿纸')
    expect(html).toContain('blob:dsh/ready-1')
    expect(html).toContain('data-testid="dsh-reference-preview-frame"')
    expect(html).toContain('SimSun')
  })

  it('renders loading and error states in Chinese and English', () => {
    const pdf = classifyReferenceDocument('参考.pdf')!
    const loadingHtml = renderToStaticMarkup(createElement(ReferencePreviewSurface, {
      descriptor: pdf,
      status: 'loading',
      blobUrl: null,
      onReload() {},
      onClose() {},
    }))
    expect(loadingHtml).toContain('data-testid="dsh-reference-preview-loading"')
    expect(loadingHtml).toContain('正在读取文档')

    setLocale('en')
    const errorHtml = renderToStaticMarkup(createElement(ReferencePreviewSurface, {
      descriptor: pdf,
      status: 'error',
      blobUrl: null,
      errorMessage: referencePreviewErrorMessage('tooLarge'),
      hasManuscript: false,
      onReload() {},
      onClose() {},
    }))
    expect(errorHtml).toContain('data-testid="dsh-reference-preview-error"')
    expect(errorHtml).toContain('Read-only')
    expect(errorHtml).toContain('Reload')
    expect(errorHtml).toContain('Close preview')
    expect(errorHtml).toContain('exceeds the preview size limit')
  })
})

describe('resolveReferencePreviewPath', () => {
  it('resolves relative paths against POSIX workspace roots and blocks traversal', () => {
    expect(resolveReferencePreviewPath('/work/novel', '资料/大纲.docx')).toBe('/work/novel/资料/大纲.docx')
    expect(resolveReferencePreviewPath('/work/novel/', './资料//sub/../大纲.docx')).toBe('/work/novel/资料/大纲.docx')
    expect(resolveReferencePreviewPath('/', '参考.pdf')).toBe('/参考.pdf')
    expect(resolveReferencePreviewPath('/work/novel', ' 设定.pdf')).toBe('/work/novel/ 设定.pdf')
    expect(resolveReferencePreviewPath('/work/novel', '../secret.pdf')).toBeNull()
    expect(resolveReferencePreviewPath('/work/novel', '资料/../../secret.pdf')).toBeNull()
    expect(resolveReferencePreviewPath('/work/novel', '.')).toBeNull()
    expect(resolveReferencePreviewPath('/work/novel', '资料/bad\0.pdf')).toBeNull()
    expect(resolveReferencePreviewPath(undefined, '资料/大纲.docx')).toBeNull()
    expect(resolveReferencePreviewPath('relative/root', '资料/大纲.docx')).toBeNull()
  })

  it('resolves relative paths against Windows drive and UNC roots while blocking traversal and drive-relative inputs', () => {
    expect(resolveReferencePreviewPath('C:\\Users\\writer\\book', '资料/大纲.docx')).toBe('C:\\Users\\writer\\book\\资料\\大纲.docx')
    expect(resolveReferencePreviewPath('C:\\Users\\writer\\book\\', '资料\\参考.pdf')).toBe('C:\\Users\\writer\\book\\资料\\参考.pdf')
    expect(resolveReferencePreviewPath('C:\\', '参考.pdf')).toBe('C:\\参考.pdf')
    expect(resolveReferencePreviewPath('C:/Users/writer/book', '资料\\参考.pdf')).toBe('C:/Users/writer/book/资料/参考.pdf')
    expect(resolveReferencePreviewPath('C:\\Users\\writer\\book', '资料\\..\\参考.pdf')).toBe('C:\\Users\\writer\\book\\参考.pdf')
    expect(resolveReferencePreviewPath('C:\\Users\\writer\\book', '..\\secret.pdf')).toBeNull()
    expect(resolveReferencePreviewPath('\\\\server\\share\\book', '资料/参考.pdf')).toBe('\\\\server\\share\\book\\资料\\参考.pdf')
    expect(resolveReferencePreviewPath('\\\\server\\share\\book', '..\\other.pdf')).toBeNull()
    expect(resolveReferencePreviewPath('C:\\Users\\writer\\book', 'C:relative.pdf')).toBeNull()
    expect(resolveReferencePreviewPath('C:\\Users\\writer\\book', '\\rooted.pdf')).toBeNull()
  })

  it('preserves already-absolute POSIX, Windows drive, and UNC paths verbatim', () => {
    expect(resolveReferencePreviewPath('/work/novel', '/abs/other/file.pdf')).toBe('/abs/other/file.pdf')
    expect(resolveReferencePreviewPath('C:\\work\\novel', 'D:\\other\\file.pdf')).toBe('D:\\other\\file.pdf')
    expect(resolveReferencePreviewPath('C:\\work\\novel', '\\\\server\\share\\doc.docx')).toBe('\\\\server\\share\\doc.docx')
    expect(resolveReferencePreviewPath('/work/novel', '/abs/bad\0.pdf')).toBeNull()
  })
})

describe('ReferencePreview lifecycle and Blob URL cleanup', () => {
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  let nextBlobId = 0
  let createdUrls: string[] = []
  let revokedUrls: string[] = []

  beforeEach(() => {
    slots = []
    cursor = 0
    pendingEffects = []
    mountedEffects.length = 0
    nextBlobId = 0
    createdUrls = []
    revokedUrls = []
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:test/${++nextBlobId}`
      createdUrls.push(url)
      return url
    })
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url)
    })
  })

  afterEach(() => {
    unmountHookTree()
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    resetLocaleForTests()
  })

  it('renders Office documents via officeKit.render and revokes Blob URL on path change and unmount', async () => {
    const render = vi.fn(async (_sid: string, _path: string) => ({
      ok: true as const,
      value: {
        absolutePath: '/work/a.docx',
        version: 'v1',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
        missingFonts: [],
        generation: 'gen-1',
      },
    }))
    const readBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: '/work/b.pdf',
        version: 'v2',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      },
    }))
    const ctx = { remote: { officeKit: { generation: vi.fn(), render }, workspaceFiles: { readBytes } } } as never

    let element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '资料/大纲.docx', onClose() {} }))
    expect(element.props.status).toBe('loading')
    await flushAsync()

    element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '资料/大纲.docx', onClose() {} }))
    expect(render).toHaveBeenCalledWith('s1', '/work/资料/大纲.docx', 'foreground', expect.any(AbortSignal))
    expect(element.props.status).toBe('ready')
    expect(element.props.blobUrl).toBe('blob:test/1')
    expect(revokedUrls).toEqual([])

    // Switching to PDF revokes the previous Office Blob URL and loads via workspaceFiles.readBytes with WorkspaceLocation.
    element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '资料/参考.pdf', onClose() {} }))
    expect(revokedUrls).toEqual(['blob:test/1'])
    expect(element.props.status).toBe('loading')
    await flushAsync()

    element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '资料/参考.pdf', onClose() {} }))
    expect(readBytes).toHaveBeenCalledWith('s1', { path: '/work/资料/参考.pdf' }, {}, expect.any(AbortSignal))
    expect(element.props.status).toBe('ready')
    expect(element.props.blobUrl).toBe('blob:test/2')

    // Unmounting revokes the active PDF Blob URL.
    unmountHookTree()
    expect(revokedUrls).toEqual(['blob:test/1', 'blob:test/2'])
  })

  it('resolves Windows workspace paths and preserves already-absolute paths for both services', async () => {
    const render = vi.fn(async (_sid: string, _path: string) => ({
      ok: true as const,
      value: {
        absolutePath: 'C:\\Users\\writer\\book\\资料\\大纲.docx',
        version: 'v1',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
        missingFonts: [],
        generation: 'gen-1',
      },
    }))
    const readBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: 'D:\\refs\\外部.pdf',
        version: 'v2',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      },
    }))
    const ctx = { remote: { officeKit: { generation: vi.fn(), render }, workspaceFiles: { readBytes } } } as never

    renderHookTree(() => ReferencePreview({
      ctx,
      sessionId: 's1',
      workspaceRoot: 'C:\\Users\\writer\\book',
      path: '资料/大纲.docx',
      onClose() {},
    }))
    await flushAsync()
    expect(render).toHaveBeenCalledWith('s1', 'C:\\Users\\writer\\book\\资料\\大纲.docx', 'foreground', expect.any(AbortSignal))

    renderHookTree(() => ReferencePreview({
      ctx,
      sessionId: 's1',
      workspaceRoot: 'C:\\Users\\writer\\book',
      path: 'D:\\refs\\外部.pdf',
      onClose() {},
    }))
    await flushAsync()
    expect(readBytes).toHaveBeenCalledWith('s1', { path: 'D:\\refs\\外部.pdf' }, {}, expect.any(AbortSignal))
  })

  it('fails cleanly without calling host services when workspaceRoot is missing or path escapes root', async () => {
    const render = vi.fn()
    const readBytes = vi.fn()
    const ctx = { remote: { officeKit: { generation: vi.fn(), render }, workspaceFiles: { readBytes } } } as never

    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', path: '资料/大纲.docx', onClose() {} }))
    let element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', path: '资料/大纲.docx', onClose() {} }))
    expect(element.props.status).toBe('error')
    expect(element.props.errorMessage).toBe(referencePreviewErrorMessage('invalid'))
    expect(render).not.toHaveBeenCalled()

    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '../secret.pdf', onClose() {} }))
    element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '../secret.pdf', onClose() {} }))
    expect(element.props.status).toBe('error')
    expect(element.props.errorMessage).toBe(referencePreviewErrorMessage('invalid'))
    expect(readBytes).not.toHaveBeenCalled()
  })

  it('aborts in-flight Office conversion on path change without creating or leaking stale Blob URLs', async () => {
    let resolveFirst!: (value: unknown) => void
    const render = vi.fn(() => new Promise((resolve) => { resolveFirst = resolve })) as never
    const readBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: '/work/next.pdf',
        version: 'v1',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 1, 2, 3]),
      },
    }))
    const ctx = { remote: { officeKit: { generation: vi.fn(), render }, workspaceFiles: { readBytes } } } as never

    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: 'slow.pptx', onClose() {} }))
    const firstSignal = (render as ReturnType<typeof vi.fn>).mock.calls[0]![3] as AbortSignal
    expect(firstSignal.aborted).toBe(false)

    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: 'fast.pdf', onClose() {} }))
    expect(firstSignal.aborted).toBe(true)

    resolveFirst({
      ok: true,
      value: {
        absolutePath: '/work/slow.pptx',
        version: 'v1',
        offset: 0,
        eof: true,
        data: new Uint8Array([9, 9, 9]),
        missingFonts: [],
        generation: 'gen-1',
      },
    })
    await flushAsync()

    const element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: 'fast.pdf', onClose() {} }))
    expect(createdUrls).toEqual(['blob:test/1'])
    expect(element.props.blobUrl).toBe('blob:test/1')
  })

  it('sends leading-space filenames to the host unchanged', async () => {
    const readBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: '/work/ 设定.pdf',
        version: 'v1',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      },
    }))
    const ctx = { remote: { workspaceFiles: { readBytes } } } as never
    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: ' 设定.pdf', onClose() {} }))
    await flushAsync()
    expect(readBytes).toHaveBeenCalledWith('s1', { path: '/work/ 设定.pdf' }, {}, expect.any(AbortSignal))

    const element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: ' 设定.pdf', onClose() {} }))
    expect(element.props.descriptor.path).toBe(' 设定.pdf')
    expect(element.props.descriptor.filename).toBe(' 设定.pdf')
    expect(element.props.status).toBe('ready')
  })

  it('previews PDFs whose %PDF- header sits after leading bytes', async () => {
    const leadingPdf = new Uint8Array(13)
    leadingPdf.set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07])
    leadingPdf.set([0x25, 0x50, 0x44, 0x46, 0x2d], 8)
    const readBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: '/work/leading.pdf',
        version: 'v1',
        offset: 0,
        eof: true,
        data: leadingPdf,
      },
    }))
    const ctx = { remote: { workspaceFiles: { readBytes } } } as never
    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '参考/leading.pdf', onClose() {} }))
    await flushAsync()
    const element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '参考/leading.pdf', onClose() {} }))
    expect(element.props.status).toBe('ready')
    expect(element.props.blobUrl).toBe('blob:test/1')
    expect(createdUrls).toEqual(['blob:test/1'])
  })

  it('rejects non-PDF bytes even when the path says .pdf', async () => {
    const readBytes = vi.fn(async () => ({
      ok: true as const,
      value: {
        absolutePath: '/work/junk.pdf',
        version: 'v1',
        offset: 0,
        eof: true,
        data: new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]),
      },
    }))
    const ctx = { remote: { workspaceFiles: { readBytes } } } as never
    renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '参考/junk.pdf', onClose() {} }))
    await flushAsync()
    const element = renderHookTree(() => ReferencePreview({ ctx, sessionId: 's1', workspaceRoot: '/work', path: '参考/junk.pdf', onClose() {} }))
    expect(element.props.status).toBe('error')
    expect(element.props.errorMessage).toBe(referencePreviewErrorMessage('invalid'))
    expect(createdUrls).toEqual([])
  })

  it('surfaces unavailable service and reloads cleanly on retry', async () => {
    const ctxWithoutOffice = { remote: {} } as never
    renderHookTree(() => ReferencePreview({ ctx: ctxWithoutOffice, sessionId: 's1', workspaceRoot: '/work', path: '资料/表格.xlsx', onClose() {} }))
    await flushAsync()

    const errElement = renderHookTree(() => ReferencePreview({ ctx: ctxWithoutOffice, sessionId: 's1', workspaceRoot: '/work', path: '资料/表格.xlsx', onClose() {} }))
    expect(errElement.props.status).toBe('error')
    expect(errElement.props.errorMessage).toBe(referencePreviewErrorMessage('unavailable'))

    // Reload bumps reloadTick and retries.
    errElement.props.onReload()
    const reloaded = renderHookTree(() => ReferencePreview({ ctx: ctxWithoutOffice, sessionId: 's1', workspaceRoot: '/work', path: '资料/表格.xlsx', onClose() {} }))
    expect(reloaded.props.status).toBe('loading')
  })
})
