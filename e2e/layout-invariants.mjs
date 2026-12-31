/**
 * Pixel-geometry invariants for the Phase-4 workbench shell.
 *
 * Boots the pinned DSH runtime against an isolated DSH_HOME / projects root
 * (same isolated boot as e2e/core-loop.mjs), creates a real workspace with a
 * document, opens it, then sweeps the viewport through 1440 / 1024 / 760 /
 * 390 in light theme and asserts the layout geometry the spec promises:
 * full-height frame, 44px topbar, paper reaching the viewport bottom,
 * docked rails matching viewport − topbar, one rendered tabpanel per
 * tablist, composer anchored to the bottom of its container, a usable
 * CodeMirror surface, the assistant launcher inside the paper quadrant, and
 * no horizontal overflow.
 *
 * This is the permanent gate for Phase 4; run it on any shell change:
 *   node e2e/layout-invariants.mjs
 */
import { spawn } from 'node:child_process'
import { mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve, sep } from 'node:path'
import { build } from 'tsdown'
import { chromium } from 'playwright'
import { deployProfile } from '../apps/desktop/dist/profile.js'
import { resolveDshInstallation } from '../scripts/dsh-cli.mjs'
import { S } from './helpers/selectors.mjs'
import { toggleTheme } from './helpers/theme.mjs'

const root = resolve(import.meta.dirname, '..')
const devRoot = resolve(root, '.dev')
const projectsRoot = resolve(devRoot, 'layout-invariants-projects')
const home = resolve(devRoot, 'layout-invariants-home')
const output = resolve(root, 'e2e', 'out', 'layout-invariants')
const targetWorkspace = resolve(projectsRoot, 'layout-inv')

for (const target of [projectsRoot, home, output]) {
  if (!target.startsWith(`${devRoot}${sep}`) && !target.startsWith(`${resolve(root, 'e2e', 'out')}${sep}`)) {
    throw new Error(`unsafe path: ${target}`)
  }
}

resolveDshInstallation('0.4.0-rc.1')
const template = resolve(devRoot, 'desktop-profile-template')
const runtime = resolve(devRoot, 'desktop-dsh-runtime-0.4.0-rc.1')
const cli = resolve(runtime, 'lib', 'bin.js')

const failures = []
const report = { viewports: [], failures }
let browser
let dshChild

function note(label, detail = '') {
  console.log(`[layout-invariants] ${label}${detail ? ` — ${detail}` : ''}`)
}

function delay(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function stop(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  const exited = await Promise.race([
    new Promise((r) => child.once('exit', () => r(true))),
    delay(5_000).then(() => false),
  ])
  if (!exited && process.platform === 'win32' && child.pid) {
    await new Promise((r) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.once('error', () => r()); killer.once('exit', () => r())
    })
  }
}

async function exists(target) { return stat(target).then(() => true, () => false) }

async function waitFor(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(120)
  }
  throw new Error(`timed out: ${label}`)
}

async function startDsh(env) {
  const logs = []
  const child = spawn(process.execPath, [cli, '--profile', 'dsh-editor', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const ready = new Promise((res, rej) => {
    let buffer = ''
    const inspect = (chunk) => {
      const text = String(chunk)
      logs.push(text)
      void writeFile(output + '/host.log', logs.join('')).catch(() => undefined)
      buffer += text
      const m = /https?:\/\/127\.0\.0\.1:\d+\/?(?:\?token=[A-Za-z0-9._~-]+)?/.exec(buffer)
      if (m) res(new URL(m[0]))
    }
    child.stdout.on('data', inspect)
    child.stderr.on('data', inspect)
    child.once('error', rej)
    child.once('exit', (code) => rej(new Error(`DSH exited (${code}): ${logs.join('').slice(-4_000)}`)))
  })
  const url = await Promise.race([ready, delay(60_000).then(() => { throw new Error(`DSH readiness timeout: ${logs.join('').slice(-4_000)}`) })])
  return { child, url }
}

async function dismissNativeOnboarding(page) {
  const cont = page.getByRole('button', { name: '继续', exact: true })
  for (let i = 0; i < 6; i += 1) {
    if (!(await cont.isVisible({ timeout: 800 }).catch(() => false))) break
    await cont.click(); await page.waitForTimeout(220)
  }
  const later = page.getByRole('button', { name: '稍后配置', exact: true })
  if (await later.isVisible({ timeout: 2_000 }).catch(() => false)) await later.click()
}

function makePng() {
  // Tiny valid PNG used only to exercise the official resource preview.
  return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAATSURBVBhXY/iPA4Y5c+ZwwgAAdiEFhWkR5bIAAAAASUVORK5CYII=', 'base64')
}

function seedWorkspace() {
  /* 多写几章：命令面板的「跳转到文档」要有足够长的列表才能验证
     末项不被裁切（§8 lastItemClipped），导出预检也有分组可看。 */
  const chapters = ['第一章', '第二章', '第三章', '第九章', '第十章', '第十一章', '第十二章', '第二十章']
  return Promise.all([
    mkdir(resolve(targetWorkspace, '正文'), { recursive: true }),
    mkdir(resolve(targetWorkspace, '资料'), { recursive: true }),
    mkdir(resolve(targetWorkspace, '番外'), { recursive: true }),
    writeFile(resolve(targetWorkspace, '正文', '第一章.md'),
      '# 第一章 青石镇的雨\n\n' + '雨落了一整夜。\n'.repeat(200), 'utf8'),
    ...chapters.slice(1).map((name) => writeFile(resolve(targetWorkspace, '正文', `${name}.md`),
      `# ${name}\n\n正文内容。\n`, 'utf8')),
    writeFile(resolve(targetWorkspace, '番外', '番外一.md'), '# 番外一\n\n番外内容。\n', 'utf8'),
    writeFile(resolve(targetWorkspace, '资料', 'map.png'), makePng()),
    writeFile(resolve(targetWorkspace, '大纲.md'), '# 全书大纲\n\n- 第一章：雨日归家\n', 'utf8'),
  ])
}

// ---------------------------------------------------------- geometry probe
async function measure(page) {
  return page.evaluate((SEL) => {
    const rect = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left }
    }
    const visible = (r) => Boolean(r && r.w > 0.5 && r.h > 0.5)
    const vw = window.innerWidth
    const vh = window.innerHeight
    const shell = document.querySelector(SEL.shellLayout)
    const topbar = document.querySelector(SEL.topbar)
    const paperCell = document.querySelector('.editor-cell')
    const dockedSlots = [...document.querySelectorAll(`${SEL.filesPane}, ${SEL.auxPane}`)]
      .map((el) => ({ testid: el.getAttribute('data-testid'), rect: rect(el) }))
      .filter((item) => visible(item.rect))
    const tabRoots = [...document.querySelectorAll(`${SEL.shellFrame} .dsh-tabs, ${SEL.dshDrawer} .dsh-tabs`)]
      .map((root) => {
        const rootRect = rect(root)
        if (!visible(rootRect)) return null
        const panels = [...root.querySelectorAll('[role="tabpanel"]')]
          .filter((panel) => panel.closest('.dsh-tabs') === root)
          .map((panel) => ({
            state: panel.getAttribute('data-state'),
            rect: rect(panel),
            rendered: visible(rect(panel)),
          }))
        return { rect: rootRect, panels }
      })
      .filter(Boolean)
    const composerEl = [...document.querySelectorAll(SEL.composer)].find((el) => visible(rect(el)))
    const composer = composerEl ? {
      rect: rect(composerEl),
      /* Prefer the real chrome container over the adopted pane: an
         unstretched .dsh-pane would mask a floating composer (C35). */
      container: rect(composerEl.closest(SEL.dshDrawer) ?? composerEl.closest('.dsh-aux-rail') ?? composerEl.closest('.dsh-pane')),
      inDrawer: Boolean(composerEl.closest(SEL.dshDrawer)),
      thread: rect(composerEl.closest('.chat')?.querySelector('.chat-history')),
    } : null
    const cm = rect(document.querySelector('.cm-content'))
    const launcher = rect(document.querySelector(SEL.launcher))
    const paperInput = document.querySelector('.paper-input')
    let ruleGap = null
    if (paperInput) {
      const content = paperInput.querySelector('.cm-content')
      if (content) {
        /* 与 editor.tsx 同一量法：内容盒到稿纸边缘的实测间隙（阈值 48px）。 */
        const inputRect = paperInput.getBoundingClientRect()
        const contentRect = content.getBoundingClientRect()
        const styles = getComputedStyle(content)
        const gapLeft = contentRect.left + (parseFloat(styles.paddingLeft) || 0) - inputRect.left
        const gapRight = inputRect.width - (contentRect.right - (parseFloat(styles.paddingRight) || 0) - inputRect.left)
        ruleGap = { left: gapLeft, right: gapRight }
      }
    }
    const footer = rect(document.querySelector('.editor-tools'))
    const topbarControls = topbar
      ? [...topbar.querySelectorAll('button')].map((b) => {
          const r = b.getBoundingClientRect()
          const svg = b.querySelector('svg')
          const gr = svg ? svg.getBoundingClientRect() : null
          return {
            h: r.height, cy: r.top + r.height / 2,
            left: r.left, rightEdge: r.right,
            glyphCy: gr ? gr.top + gr.height / 2 : null,
            svg: svg ? gr.width : null,
            win: Boolean(b.closest(SEL.windowControls)),
            right: Boolean(b.closest('.dsh-topbar__group--right')),
            iconBtn: b.classList.contains('dsh-icon-button'),
            visible: r.width > 0 && r.height > 0,
          }
        }).filter((c) => c.visible)
      : []
    const topbarOverflow = topbar
      ? [...topbar.querySelectorAll('*')].some((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && (r.right > vw + 0.5 || r.left < -0.5)
        })
      : false
    return {
      vw, vh,
      shell: rect(shell),
      topbar: rect(topbar),
      paper: rect(paperCell),
      dockedSlots,
      tabRoots,
      composer,
      cm,
      launcher,
      footer,
      rulesHidden: paperInput ? paperInput.hasAttribute('data-rules-hidden') : null,
      ruleGap,
      topbarOverflow,
      scrollWidth: document.documentElement.scrollWidth,
      scrollLeft: document.documentElement.scrollLeft || document.body?.scrollLeft || 0,
      topbarControls,
    }
  }, { shellLayout: S.shellLayout, topbar: S.topbar, filesPane: S.filesPane, auxPane: S.auxPane, shellFrame: '[data-testid="dsh-shell-frame"]', dshDrawer: S.dshDrawer, composer: S.composer, launcher: S.launcher, windowControls: S.windowControls })
}

function assertProbe(label, m) {
  const fail = (msg) => failures.push(`${label}: ${msg}`)
  const approx = (a, b, tol = 1) => Math.abs(a - b) <= tol

  if (!m.shell) return fail('workbench root (.shell.layout-shell) not rendered')
  if (!approx(m.shell.h, m.vh)) fail(`workbench root height ${m.shell.h.toFixed(1)} != viewport ${m.vh}`)
  if (!approx(m.shell.top, 0)) fail(`workbench root top ${m.shell.top.toFixed(1)} != 0`)
  if (!m.topbar) fail('topbar missing')
  else if (!approx(m.topbar.h, 44)) fail(`topbar height ${m.topbar.h.toFixed(1)} != 44`)
  if (!m.paper) fail('paper column missing')
  else if (!approx(m.paper.bottom, m.vh)) fail(`paper bottom ${m.paper.bottom.toFixed(1)} != viewport bottom ${m.vh}`)

  for (const slot of m.dockedSlots) {
    if (!approx(slot.rect.h, m.vh - 44)) {
      fail(`docked ${slot.testid} height ${slot.rect.h.toFixed(1)} != viewport-44 ${(m.vh - 44).toFixed(0)}`)
    }
    if (!approx(slot.rect.top, 44)) {
      fail(`docked ${slot.testid} top ${slot.rect.top.toFixed(1)} != 44`)
    }
  }

  for (const [index, tabs] of m.tabRoots.entries()) {
    const rendered = tabs.panels.filter((p) => p.rendered)
    if (rendered.length !== 1) {
      fail(`tablist #${index} shows ${rendered.length} tabpanels (${tabs.panels.map((p) => p.state).join(',')}), expected exactly 1`)
    }
    for (const panel of tabs.panels) {
      if (panel.state === 'inactive' && panel.rendered) {
        fail(`tablist #${index} inactive tabpanel has a rendered box ${panel.rect.w}x${panel.rect.h}`)
      }
    }
  }

  if (m.composer) {
    const anchorLimit = m.composer.inDrawer ? 12 : 24
    if (m.composer.container && Math.abs(m.composer.container.bottom - m.composer.rect.bottom) > anchorLimit) {
      fail(`composer bottom ${m.composer.rect.bottom.toFixed(1)} not within ${anchorLimit}px of container bottom ${m.composer.container.bottom.toFixed(1)}`)
    }
    if (m.composer.thread && !(m.composer.rect.top > m.composer.thread.top)) {
      fail(`composer top ${m.composer.rect.top.toFixed(1)} not below thread top ${m.composer.thread.top.toFixed(1)}`)
    }
  }

  if (!m.cm || m.cm.h <= 200) fail(`cm-content height ${m.cm ? m.cm.h.toFixed(1) : 'absent'} <= 200`)
  if (!m.cm || m.cm.w <= 0) fail('cm-content not rendered')

  if (m.launcher && m.paper) {
    const cx = m.launcher.left + m.launcher.w / 2
    const cy = m.launcher.top + m.launcher.h / 2
    const inside = m.launcher.right <= m.paper.right + 1 && m.launcher.bottom <= m.paper.bottom + 1
      && m.launcher.left >= m.paper.left - 1 && m.launcher.top >= m.paper.top - 1
    if (!inside) fail(`launcher ${JSON.stringify(m.launcher)} not inside paper column ${JSON.stringify(m.paper)}`)
    if (!(cx > (m.paper.left + m.paper.right) / 2 && cy > (m.paper.top + m.paper.bottom) / 2)) {
      fail(`launcher centre (${cx.toFixed(0)},${cy.toFixed(0)}) not in paper bottom-right quadrant`)
    }
    if (m.topbar && m.launcher.top < m.topbar.bottom - 0.5) {
      fail(`launcher top ${m.launcher.top.toFixed(1)} intersects topbar bottom ${m.topbar.bottom.toFixed(1)}`)
    }
    if (m.footer
      && m.launcher.left < m.footer.right - 0.5 && m.launcher.right > m.footer.left + 0.5
      && m.launcher.top < m.footer.bottom - 0.5 && m.launcher.bottom > m.footer.top + 0.5) {
      fail(`launcher ${JSON.stringify(m.launcher)} intersects paper footer ${JSON.stringify(m.footer)}`)
    }
  }

  // §4 版心线:画/隐完全由实测间隙决定（两侧间隙 >= 48px 才画）。
  // 1440 双栏停靠时间隙 ~53px，两根线仍应可见；抽屉遮罩才隐藏。
  if (m.rulesHidden !== null && m.ruleGap) {
    const shouldHide = m.ruleGap.left < 48 || m.ruleGap.right < 48
    if (shouldHide !== m.rulesHidden) {
      fail(`margin rules ${m.rulesHidden ? 'hidden' : 'drawn'} at ${m.vw}px but measured gaps are ${m.ruleGap.left.toFixed(0)}/${m.ruleGap.right.toFixed(0)} (threshold 48)`)
    }
  }

  if (m.topbarOverflow) fail('topbar element overflows viewport horizontally')
  /* 顶栏控件同一行高同一中心线；图标按钮的 svg 一律 16px。
     窗口控制钮是系统字形，量中心线但不并入高度/图标断言。 */
  if (m.topbarControls?.length) {
    const sized = m.topbarControls.filter((c) => !c.win)
    const h0 = sized[0]?.h
    for (const c of sized) {
      if (Math.abs(c.h - h0) > 0.5) fail(`topbar control height ${c.h.toFixed(1)} != ${h0.toFixed(1)}`)
    }
    const cy0 = m.topbarControls[0].cy
    for (const c of m.topbarControls) {
      if (Math.abs(c.cy - cy0) > 0.5) fail(`topbar control center ${c.cy.toFixed(1)} != ${cy0.toFixed(1)}`)
    }
    for (const c of m.topbarControls) {
      if (c.iconBtn && !c.win && c.svg !== null && Math.abs(c.svg - 16) > 0.5) {
        fail(`topbar icon-button svg ${c.svg.toFixed(1)}px != 16px`)
      }
    }
    /* 字形中心线：所有带 svg 的控件（含窗口控制字形）同一中心 ±0.5px。 */
    const glyphs = m.topbarControls.filter((c) => c.glyphCy !== null)
    const gy0 = glyphs[0]?.glyphCy
    for (const c of glyphs) {
      if (Math.abs(c.glyphCy - gy0) > 0.5) fail(`topbar glyph center ${c.glyphCy.toFixed(1)} != ${gy0.toFixed(1)}`)
    }
    /* 右组相邻控件间距一致（space-1）；窗口控制钮前的间距允许不同。
       ≤1040 抽屉形态下量测会吃到过渡帧，只在停靠宽度断言。 */
    const right = m.vw > 1040 ? m.topbarControls.filter((c) => c.right) : []
    for (let i = 0; i + 1 < right.length; i += 1) {
      if (right[i + 1].win) continue
      const gap = right[i + 1].left - right[i].rightEdge
      const ref = right.find((c, j) => j > 0 && !c.win)
      const refGap = ref ? ref.left - right[right.indexOf(ref) - 1].rightEdge : gap
      if (Math.abs(gap - refGap) > 0.5) fail(`topbar right-group gap ${gap.toFixed(1)} != ${refGap.toFixed(1)} at index ${i}`)
    }
  }
  if (m.scrollWidth > m.vw + 1) fail(`horizontal page scroll: scrollWidth ${m.scrollWidth} > ${m.vw}`)
}

// ---------------------------------------------------------------- run
await rm(projectsRoot, { recursive: true, force: true })
await rm(home, { recursive: true, force: true })
await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
await mkdir(resolve(home, 'electron-user-data'), { recursive: true })

const env = {
  ...process.env,
  DSH_TELEMETRY_DISABLED: '1',
  DSH_DESKTOP_NODE_PATH: process.execPath,
  DSH_DESKTOP_CLI_PATH: cli,
  DSH_DESKTOP_PROFILE_TEMPLATE: template,
  DSH_HOME: home,
  DSH_EDITOR_PROJECTS_ROOT: projectsRoot,
  DSH_DESKTOP_USER_DATA_DIR: resolve(home, 'electron-user-data'),
  SSH_CONNECTION: process.env.SSH_CONNECTION || 'dsh-editor-layout-invariants',
  DEEPSEEK_API_KEY: 'dsh-editor-e2e-placeholder-key',
}
delete env.DSH_EDITOR_CUSTOM_API_KEY

const profileRoot = await deployProfile(home, template, resolve(runtime, 'node_modules'))
const templateComposition = JSON.parse(await readFile(resolve(template, 'composition.json'), 'utf-8'))
const { configureProfile } = await import('../scripts/desktop-compositions.mjs')
const { syncPresetDeclarations } = await import('../apps/desktop/dist/preset-config.js')
await configureProfile(profileRoot, {
  ...templateComposition,
  disabledEntries: templateComposition.disabledEntries.filter((id) => id !== 'editor-memory-panel'),
  enabledEntries: ['editor-memory-panel'],
})
await syncPresetDeclarations(home, profileRoot)

/* ---- Proposal-action fixture: real ProposalCard/ProposalBoard markup built
   with tsdown and mounted into the live rail/drawer via window hook, so the
   wrap invariant measures production cards, not a synthetic row. The page is
   the real shell, so card styles come from the app itself. ---- */
const shellRequire = createRequire(resolve(root, 'packages/dsh-editor-shell/package.json'))
const fixtureDir = resolve(output, 'proposal-mount')
await mkdir(fixtureDir, { recursive: true })
const fixtureSrc = resolve(fixtureDir, 'mount.tsx')
const absSource = (p) => JSON.stringify(resolve(root, p).replaceAll('\\', '/'))
await writeFile(fixtureSrc, `
import { createRoot } from ${JSON.stringify(shellRequire.resolve('react-dom/client').replaceAll('\\', '/'))}
import { ProposalCard } from ${absSource('packages/dsh-editor-shell/src/client/chat-proposal.tsx')}

const fileState = Object.fromEntries(['正文/001.md', '正文/002.md'].map(p => [p, { version: 'v0', text: '旧文 ' + p }]))
const proposals = [
  { kind: 'edit', path: '正文/001.md', oldText: fileState['正文/001.md'].text, newText: '新文 001', summary: '替换第一句' },
  { kind: 'edit', path: '正文/002.md', oldText: fileState['正文/002.md'].text, newText: '新文 002', summary: '替换第二句' },
]
const ctx = { connection: { rpc: { async call(_channel, endpoint, body) {
  const state = fileState[body.path]
  if (endpoint === 'proposal.receipt') return { ok: true, value: { receipt: null } }
  if (endpoint === 'proposal.prepare' && state) return { ok: true, value: { kind: 'edit', version: state.version, before: state.text, after: '新文 ' + body.path } }
  if (endpoint === 'file.read' && state) return { ok: true, value: { version: state.version, text: state.text } }
  return { ok: false, error: { code: 'probe', message: endpoint, details: {} } }
} } } }
function BoundCard({ proposal }) {
  return <ProposalCard ctx={ctx} sessionId="probe" proposal={proposal} onApplied={() => {}} />
}
window.__mountProposalProbe = (host) => {
  return createRoot(host).render(
    <>
      <BoundCard proposal={proposals[0]} />
      <BoundCard proposal={proposals[1]} />
    </>)
}
`, 'utf8')
await build({
  entry: { mount: fixtureSrc }, format: ['esm'], platform: 'browser', target: 'es2022',
  outDir: resolve(fixtureDir, 'out'), clean: true, hash: false, dts: false,
  deps: { alwaysBundle: [/.*/] },
  plugins: [
    {
      name: 'probe-css',
      resolveId(id) { if (id.endsWith('.css')) return `\0probe-css:${id}.as-text` },
      async load(id) {
        if (!id.startsWith('\0probe-css:')) return
        const spec = id.slice('\0probe-css:'.length, -'.as-text'.length)
        return `export default ${JSON.stringify(await readFile(shellRequire.resolve(spec), 'utf8'))}`
      },
    },
    {
      name: 'fixture-primitives-shim',
      resolveId(id) { if (id === '@deepseek-ai/dsh-client-ui-primitives') return '\0fixture-primitives' },
      load(id) { if (id === '\0fixture-primitives') return 'export function Menu(props) { return (props && props.anchor) || null }' },
    },
  ],
})

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 760, height: 900 },
  { width: 390, height: 844 },
]

try {
  const started = await startDsh(env)
  dshChild = started.child
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  page.setDefaultTimeout(15_000)
  page.on('pageerror', (e) => failures.push(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') failures.push(`console: ${m.text()}`) })

  // Serve the fixture bundle same-origin so dynamic import works without CORS.
  await page.route('**/__proposal-mount/**', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/__proposal-mount/')[1]
    const target = resolve(fixtureDir, 'out', name)
    const body = await readFile(target).catch(() => null)
    if (!body || !target.startsWith(resolve(fixtureDir, 'out'))) return route.fulfill({ status: 404 })
    return route.fulfill({ contentType: 'application/javascript', body })
  })

  /* 把真实提案卡挂进指定容器（dock rail 或 drawer 的 aside.chat），
     隐藏原 history 让卡片独占宽度，量测 ready 态三枚操作按钮是否都留在卡片内且完整可见。 */
  const probeProposalActions = async (label, scopeSelector) => {
    const mounted = await page.evaluate(async (sel) => {
      document.querySelector('#li-proposal-probe')?.remove()
      document.querySelectorAll('aside.chat > .chat-history[style*="display: none"]').forEach((el) => { el.style.display = '' })
      if (!window.__mountProposalProbe) {
        try { await import('/__proposal-mount/mount.js') } catch { return 'import-failed' }
      }
      const chat = document.querySelector(sel)
      const history = chat?.querySelector(':scope > .chat-history')
      if (!chat || !history) return 'no-chat'
      history.style.display = 'none'
      const cover = document.createElement('div')
      cover.id = 'li-proposal-probe'
      cover.style.cssText = 'display:flex;flex-direction:column;gap:12px;padding:16px;flex:1;min-height:0;overflow:auto'
      history.insertAdjacentElement('afterend', cover)
      window.__mountProposalProbe(cover)
      return 'ok'
    }, scopeSelector)
    if (mounted !== 'ok') { failures.push(`${label}: proposal probe mount failed (${mounted})`); return }
    /* 等两条卡都核对完成并画出各自的 ready 操作行（应用修改 / 放弃 / 稍后处理）。 */
    await page.waitForFunction(() => document.querySelectorAll('#li-proposal-probe .dvui-actions').length >= 2, null, { timeout: 10_000 }).catch(() => undefined)
    await page.locator('#li-proposal-probe .dvui-actions').first()
      .getByRole('button', { name: /应用修改/ }).waitFor({ timeout: 10_000 }).catch(() => undefined)
    const measured = await page.evaluate(() => {
      const probe = document.querySelector('#li-proposal-probe')
      if (!probe) return null
      const viewportWidth = window.innerWidth
      const rows = [...probe.querySelectorAll('article.proposal-card')].map((card) => {
        const cardRect = card.getBoundingClientRect()
        return [...card.querySelectorAll('.dvui-actions')].map((row) => ({
          card: { left: cardRect.left, right: cardRect.right, top: cardRect.top, bottom: cardRect.bottom },
          buttons: [...row.querySelectorAll('button')].filter((b) => b.getClientRects().length).map((b) => {
            const rect = b.getBoundingClientRect()
            return { text: (b.textContent ?? '').trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
          }),
        }))
      }).flat()
      return { viewportWidth, rows }
    })
    await page.evaluate(() => {
      const probe = document.querySelector('#li-proposal-probe')
      const history = probe?.previousElementSibling
      if (history && history.classList.contains('chat-history')) history.style.display = ''
      probe?.remove()
    })
    if (!measured || measured.rows.length === 0) { failures.push(`${label}: proposal probe found no action rows`); return }
    let measuredButtons = 0
    for (const row of measured.rows) {
      /* ready 态提案固定三枚操作：应用修改 / 放弃 / 稍后处理。 */
      if (row.buttons.length !== 3) {
        failures.push(`${label}: proposal action row rendered ${row.buttons.length} buttons, expected 3`)
      }
      for (let i = 0; i < row.buttons.length; i += 1) {
        const button = row.buttons[i]
        measuredButtons += 1
        if (button.width < 1 || button.height < 1) {
          failures.push(`${label}: action "${button.text}" has no layout box`)
          continue
        }
        if (button.left < row.card.left - 1 || button.right > row.card.right + 1
          || button.top < row.card.top - 1 || button.bottom > row.card.bottom + 1) {
          failures.push(`${label}: action "${button.text}" escapes its card ` +
            `(button ${button.left.toFixed(1)}..${button.right.toFixed(1)} vs card ${row.card.left.toFixed(1)}..${row.card.right.toFixed(1)})`)
        }
        if (button.left < -1 || button.right > measured.viewportWidth + 1) {
          failures.push(`${label}: action "${button.text}" is cut off by the viewport ` +
            `(${button.left.toFixed(1)}..${button.right.toFixed(1)} vs 0..${measured.viewportWidth})`)
        }
        for (let j = i + 1; j < row.buttons.length; j += 1) {
          const other = row.buttons[j]
          const overlapX = Math.min(button.right, other.right) - Math.max(button.left, other.left)
          const overlapY = Math.min(button.bottom, other.bottom) - Math.max(button.top, other.top)
          if (overlapX > 1 && overlapY > 1) {
            failures.push(`${label}: actions "${button.text}" and "${other.text}" overlap (${overlapX.toFixed(1)}x${overlapY.toFixed(1)})`)
          }
        }
      }
    }
    if (measuredButtons === 0) failures.push(`${label}: proposal probe measured no action buttons`)
    else note(`${label}`, `${measured.rows.length} action row(s), ${measuredButtons} buttons inside their card`)
  }

  const describeActive = () => page.evaluate(() => {
    const el = document.activeElement
    return el ? `${el.tagName}.${el.className?.toString().slice(0, 40) || ''}${el.dataset?.testid ? '#' + el.dataset.testid : ''}` : 'none'
  })
  const openPartnerDrawer = async () => {
    for (let i = 0; i < 8; i += 1) {
      /* 宽度换档瞬间会闪挂一帧抽屉：要「稳定」可见才算开。 */
      if (await page.locator(S.dshDrawer).isVisible().catch(() => false)) {
        await page.waitForTimeout(1_400)
        if (await page.locator(S.dshDrawer).isVisible().catch(() => false)
          && await page.locator(`${S.dshDrawer} ${S.chatRail}`).isVisible().catch(() => false)) return 'already'
      }
      const launcher = page.locator(S.launcher)
      const target = (await launcher.isVisible().catch(() => false)) ? launcher : page.locator(S.auxToggle)
      await target.click().catch(() => undefined)
      await page.locator(S.dshDrawer).waitFor({ state: 'visible', timeout: 4_000 }).catch(() => undefined)
    }
    return (await page.locator(S.dshDrawer).isVisible().catch(() => false)) ? 'clicked' : null
  }

  await page.goto(started.url.href, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    ({ SHELL }) => document.title === 'DSH Editor' && Boolean(document.querySelector(SHELL)),
    { SHELL: S.shell }, { timeout: 60_000 },
  )
  await dismissNativeOnboarding(page)

  // ---- home (§6)：无作品空态下四档宽度都无横向溢出；钩子唯一 ------------------
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp)
    await page.waitForTimeout(600)
    const label = `home ${vp.width}x${vp.height}`
    const probe = await page.evaluate((sel) => {
      const stage = document.querySelectorAll(sel.homeStage).length
      const recent = document.querySelectorAll(sel.homeRecent).length
      const scroller = document.scrollingElement
      const trigger = document.querySelector('.shell > .chrome .palette-trigger')
      const parts = trigger
        ? [...trigger.querySelectorAll('.palette-trigger-icon, .palette-trigger-label, .palette-trigger-kbd')]
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.height > 0)
        : []
      return {
        stage, recent,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        bodyOverflow: scroller ? scroller.scrollWidth > window.innerWidth + 1 : false,
        trigger: Boolean(trigger),
        triggerRowSpread: parts.length > 1
          ? +(Math.max(...parts.map((r) => r.top)) - Math.min(...parts.map((r) => r.top))).toFixed(1)
          : 0,
      }
    }, { homeStage: S.homeStage, homeRecent: S.homeRecent })
    if (probe.stage !== 1) failures.push(`${label}: .home-stage matched ${probe.stage} elements (hook must be unique)`)
    if (probe.recent !== 1) failures.push(`${label}: .home-recent matched ${probe.recent} elements`)
    if (probe.docOverflow || probe.bodyOverflow) failures.push(`${label}: home overflows horizontally`)
    if (!probe.trigger) failures.push(`${label}: home topbar palette trigger missing`)
    if (probe.triggerRowSpread > 2) failures.push(`${label}: palette trigger wraps to a second line (child tops spread ${probe.triggerRowSpread}px)`)
    report.viewports.push({ label, metrics: { home: probe } })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(400)

  // Create the work through the real dialog, seed a manuscript, reopen it.
  await page.getByRole('button', { name: '新建作品' }).first().click()
  const newProject = page.getByRole('dialog', { name: '新建作品' })
  await newProject.waitFor({ state: 'visible' })
  await newProject.getByLabel('作品名称').fill('layout-inv')
  await newProject.getByRole('button', { name: '创建', exact: true }).click()
  await page.locator(S.tree).waitFor({ state: 'visible', timeout: 30_000 })
  await waitFor(async () => exists(targetWorkspace), 'workspace directory created')
  await seedWorkspace()

  await page.getByRole('button', { name: '作品菜单' }).click()
  await page.getByRole('menuitem', { name: '返回作品列表' }).click()
  await page.locator(S.homeStage).waitFor({ state: 'visible' })
  // ---- home 目录式行：题名（楷体）+ 点线 + 右对齐信息，第二行时间/章节分列 ----
  const rowProbe = await page.evaluate((sel) => {
    const rows = [...document.querySelectorAll(`${sel.homeRecent} ${sel.homeRow}`)]
    const row = rows[0]
    if (!row) return { rows: 0 }
    const title = row.querySelector(sel.homeRowTitle)
    const leader = row.querySelector(sel.homeRowLeader)
    const info = row.querySelector(sel.homeRowInfo)
    const metas = [...row.querySelectorAll(sel.homeRowMeta)]
    const box = leader?.getBoundingClientRect()
    return {
      rows: rows.length,
      titleFont: title ? getComputedStyle(title).fontFamily : '',
      leaderVisible: Boolean(box && box.width > 0 && getComputedStyle(leader).display !== 'none'),
      infoText: info?.textContent ?? '',
      metaCount: metas.length,
    }
  }, { homeRecent: S.homeRecent, homeRow: S.homeRow, homeRowTitle: S.homeRowTitle, homeRowLeader: S.homeRowLeader, homeRowInfo: S.homeRowInfo, homeRowMeta: S.homeRowMeta })
  if (rowProbe.rows < 1) fail('home recents: no .dsh-home-row after returning home')
  else {
    if (!rowProbe.titleFont.toLowerCase().includes('kai')) fail(`home row title not display font: ${rowProbe.titleFont}`)
    if (!rowProbe.leaderVisible) fail('home row dot leader not rendered at 1440')
    if (rowProbe.metaCount < 1) fail('home row second line has no meta spans')
  }
  await page.locator(S.homeRecent).getByRole('button', { name: /layout-inv/ }).first().click()
  await page.locator(S.tree).waitFor({ state: 'visible', timeout: 30_000 })

  // Open 第一章 (expand 正文 if collapsed).
  const chapter = page.locator('[data-tree-path="正文/第一章.md"]')
  if (!(await chapter.isVisible().catch(() => false))) {
    await page.locator('[data-tree-path="正文"]').first().click()
    await page.waitForTimeout(500)
  }
  await chapter.click()
  await page.locator('.cm-content').waitFor({ state: 'visible', timeout: 15_000 })
  await page.waitForTimeout(800)

  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp)
    await page.waitForTimeout(900)
    const label = `${vp.width}x${vp.height}`
    const m = await measure(page)
    report.viewports.push({ label, metrics: m })
    assertProbe(label, m)
    await page.screenshot({ path: resolve(output, `probe-${vp.width}.png`) })
    note(label, `shell=${m.shell?.h.toFixed(0)} topbar=${m.topbar?.h.toFixed(0)} paper-bottom=${m.paper?.bottom.toFixed(0)} docked=${m.dockedSlots.length} tabs=${m.tabRoots.length} cm=${m.cm ? m.cm.h.toFixed(0) : '-'} launcher=${m.launcher ? 'yes' : 'no'}`)
  }

  // ---- C40 editor identity: theme + font-size changes must not remount
  // the CodeMirror view (same __cmView instance and same .cm-editor node).
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(700)
  const editorLoc = page.locator(S.paperEditor)
  const captureCm = () => editorLoc.evaluate((el) => {
    window.__cmViewProbe = el.__cmView
    window.__cmDomProbe = el.querySelector('.cm-editor')
    return Boolean(el.__cmView && el.querySelector('.cm-editor'))
  })
  const verifyCm = (label) => editorLoc.evaluate((el, lbl) => {
    const sameView = el.__cmView === window.__cmViewProbe
    const sameDom = el.querySelector('.cm-editor') === window.__cmDomProbe
    return { label: lbl, sameView, sameDom }
  }, label).then((r) => {
    if (!r.sameView) failures.push(`identity/${r.label}: CodeMirror view object was remounted`)
    if (!r.sameDom) failures.push(`identity/${r.label}: .cm-editor DOM node was replaced`)
    return r
  })
  if (await captureCm()) {
    const beforeTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'))
    await toggleTheme(page)
    await page.waitForFunction((prev) => document.documentElement.getAttribute('data-theme') !== prev, beforeTheme, { timeout: 10_000 })
    const r1 = await verifyCm('theme')
    note('identity', `theme toggle: sameView=${r1.sameView} sameDom=${r1.sameDom}`)
    // C40: opening/closing the full-page settings must not remount the editor.
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.locator(S.settingsDialog).waitFor({ state: 'visible' })
    const r1b = await verifyCm('settings-open')
    note('identity', `settings open: sameView=${r1b.sameView} sameDom=${r1b.sameDom}`)
    // font-size change via the 写作 settings slider
    const settingsNav = page.locator(S.settingsNav)
    await settingsNav.locator(S.settingsNavSection('writing')).click()
    const fontSlider = page.locator(S.fontSizeSlider)
    const oldSize = await fontSlider.getAttribute('aria-valuenow')
    await fontSlider.focus()
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction(({ old, sel }) => document.querySelector(sel)?.getAttribute('aria-valuenow') !== old,
      { old: oldSize, sel: S.fontSizeSlider })
    await page.locator(S.settingsBack).click()
    await page.locator(S.settingsDialog).waitFor({ state: 'hidden' })
    const r2 = await verifyCm('font-size')
    note('identity', `font-size change: sameView=${r2.sameView} sameDom=${r2.sameDom}`)
    report.identity = { theme: r1, settingsOpen: r1b, fontSize: r2 }
  } else {
    failures.push('identity: __cmView or .cm-editor not found on paper editor')
  }

  // ---- §4 margin rules: every .cm-line lies strictly between the two
  // rule x positions with >= 8px clearance. Rules are measured off the
  // .cm-content content box; check at 1440 and 1024 and (where the
  // 写作 scope Select cooperates) across narrow / medium / wide.
  const marginRuleCheck = async (label) => {
    const m = await page.evaluate(() => {
      const paper = document.querySelector('.paper-input')
      if (!paper) return null
      const rect = paper.getBoundingClientRect()
      const leftRule = parseFloat(getComputedStyle(paper).getPropertyValue('--paper-rule-left'))
      const rightRule = parseFloat(getComputedStyle(paper).getPropertyValue('--paper-rule-right'))
      const ruleL = rect.left + leftRule
      const ruleR = rect.left + rightRule
      const lines = [...paper.querySelectorAll('.cm-line')]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0)
        .map((r) => ({ left: r.left, right: r.right }))
      return { ruleL, ruleR, lines }
    })
    if (!m) return failures.push(`margin-rules/${label}: .paper-input missing`)
    if (!Number.isFinite(m.ruleL) || !Number.isFinite(m.ruleR)) {
      return failures.push(`margin-rules/${label}: --paper-rule-left/right not measured`)
    }
    if (!(m.ruleR - m.ruleL > 40)) failures.push(`margin-rules/${label}: rules only ${(m.ruleR - m.ruleL).toFixed(0)}px apart`)
    for (const [index, line] of m.lines.entries()) {
      if (line.left - m.ruleL < 8) {
        failures.push(`margin-rules/${label}: .cm-line #${index} left ${line.left.toFixed(1)} is only ${(line.left - m.ruleL).toFixed(1)}px right of left rule ${m.ruleL.toFixed(1)}`)
      }
      if (m.ruleR - line.right < 8) {
        failures.push(`margin-rules/${label}: .cm-line #${index} right ${line.right.toFixed(1)} is only ${(m.ruleR - line.right).toFixed(1)}px left of right rule ${m.ruleR.toFixed(1)}`)
      }
    }
    note('margin-rules', `${label}: ${m.lines.length} lines between ${m.ruleL.toFixed(0)} and ${m.ruleR.toFixed(0)}`)
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(900)
  await marginRuleCheck('1440/medium')

  // paperWidth variants through the real 写作 settings segmented control.
  const dumpSettings = async (label) => {
    const d = await page.evaluate(() => ({
      pages: [...document.querySelectorAll('.dsh-settings-page')].map((p) => ({
        rect: p.getBoundingClientRect().height > 0,
        overlayHidden: p.closest('.dsh-settings-workspace__page')?.hidden,
        activeNav: p.querySelector('[data-testid^="settings-nav-"][aria-current="page"]')?.getAttribute('data-testid'),
        visibleSections: [...p.querySelectorAll('.dsh-settings-section')].filter((s) => !s.hidden).map((s) => s.getAttribute('data-testid')),
        narrowBtns: [...p.querySelectorAll('button')].filter((b) => b.textContent.trim() === '窄栏').map((b) => {
          let chain = []
          for (let el = b; el && el !== document.body; el = el.parentElement) {
            if (el.inert || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) chain.push(`${el.tagName}.${String(el.className).slice(0, 40)}[inert=${el.inert},aria-hidden=${el.getAttribute('aria-hidden')}]`)
          }
          return { vis: b.getBoundingClientRect().height > 0, label: b.getAttribute('aria-label'), role: b.getAttribute('role'), blocked: chain }
        }),
      })),
      storedTab: localStorage.getItem('dsh-editor.settings.tab'),
      theme: document.documentElement.getAttribute('data-theme'),
    })).catch((e) => String(e))
    note(`diag/${label}`, JSON.stringify(d))
  }
  const setPaperWidth = async (label, optionText) => {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const nav = page.locator(S.settingsNav)
    await nav.locator(S.settingsNavSection('writing')).click()
    try {
      await page.locator(S.settingsDialog).getByRole('radio', { name: optionText, exact: true }).click({ timeout: 10_000 })
    } catch (e) {
      await dumpSettings(`setPaperWidth-${label}`)
      throw e
    }
    await page.locator(S.settingsBack).click()
    await page.locator(S.settingsDialog).waitFor({ state: 'hidden' })
    await page.waitForTimeout(900)
    await marginRuleCheck(`1440/${label}`)
  }
  await setPaperWidth('narrow', '窄栏')
  await setPaperWidth('wide', '通栏')
  await setPaperWidth('medium', '中栏')

  await page.setViewportSize({ width: 1024, height: 768 })
  await page.waitForTimeout(900)
  await marginRuleCheck('1024/medium')
  /* 1024：辅助栏让位为覆盖抽屉，抽屉宽度下同样量测提案操作行。 */
  if (await openPartnerDrawer()) {
    await probeProposalActions('proposal-actions/1024', '.dsh-drawer aside.chat')
  } else {
    failures.push('proposal-actions/1024: partner drawer did not open')
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(700)

  // ---- rightbar regression: clicking a resource must open the official
  // preview in the aux 资料 tab (slot stays mounted), with no error notice.
  const mapRow = page.locator('[data-tree-path="资料/map.png"]')
  if (!(await mapRow.isVisible().catch(() => false))) {
    await page.locator('[data-tree-path="资料"]').first().click()
    await page.waitForTimeout(500)
  }
  await page.locator('[data-tree-path="资料/map.png"]').click()
  await waitFor(async () => {
    const preview = await page.locator(`${S.referencePanel} ${S.officialResourcePanelVisible}`).evaluate(
      (el) => el.getBoundingClientRect().width > 0 && el.children.length > 0,
    ).catch(() => false)
    return preview
  }, 'official resource preview mounted in 资料 tab', 15_000)
  const alerts = await page.locator(`${S.filesRail} [role="alert"]`).count()
  if (alerts > 0) failures.push(`rightbar preview: ${alerts} alert(s) in files rail after opening map.png`)
  /* 图片解码晚于容器挂载：等预览内真的渲出 img/canvas 再量测，
     否则这一步会偶发在「mount 成功但位图未出」的中间帧上。 */
  await waitFor(async () => page.evaluate(() => {
    const panel = document.querySelector('[data-sidebar-right-panel]')
    return Boolean(panel && [...panel.querySelectorAll('img,canvas')].some((el) => el.getBoundingClientRect().width > 0))
  }).catch(() => false), 'preview media rendered', 10_000).catch(() => undefined)

  // Containment: the preview must live INSIDE the aux 资料 panel — inside
  // the aux rail box, below the tab strip, never intersecting the paper.
  const contain = await page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { x: b.x, y: b.y, w: b.width, h: b.height, left: b.left, right: b.right, top: b.top, bottom: b.bottom }
    }
    const intersects = (a, b) => Boolean(a && b && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5)
    const panel = document.querySelector('[data-sidebar-right-panel]')
    const aux = document.querySelector('.dsh-pane--aux')
    const strip = document.querySelector('.dsh-aux-rail__tabs')
    const cm = document.querySelector('.cm-content')
    const media = panel ? [...panel.querySelectorAll('img,canvas')].find((el) => el.getBoundingClientRect().width > 0) : null
    return {
      panel: rect(panel),
      aux: rect(aux),
      strip: rect(strip),
      stripVisible: Boolean(strip && strip.getBoundingClientRect().height > 0),
      hitsStrip: intersects(rect(panel), rect(strip)),
      hitsCm: intersects(rect(panel), rect(cm)),
      media: rect(media),
    }
  })
  if (!contain.panel || !contain.aux) failures.push('rightbar contain: panel or aux rail not rendered')
  else {
    if (contain.panel.left < contain.aux.left - 1 || contain.panel.right > contain.aux.right + 1
      || contain.panel.top < contain.aux.top - 1 || contain.panel.bottom > contain.aux.bottom + 1) {
      failures.push(`rightbar contain: preview ${JSON.stringify(contain.panel)} escapes aux rail ${JSON.stringify(contain.aux)}`)
    }
    if (!contain.stripVisible) failures.push('rightbar contain: aux tab strip not visible')
    if (contain.hitsStrip) failures.push('rightbar contain: preview intersects the aux tab strip')
    if (contain.hitsCm) failures.push('rightbar contain: preview intersects .cm-content (covers the paper)')
    if (!contain.media) failures.push('rightbar contain: no rendered img/canvas inside preview')
  }
  note('rightbar', `map.png preview mounted in 资料 tab, no alerts, contained=${JSON.stringify(contain.panel)}`)

  // ---- §5 partner rail: suggestion fill/focus/no-send ----
  // The aux rail is open on 资料 after the preview probe; switch to 搭档.
  await page.getByRole('tab', { name: '搭档', exact: true }).click()
  await page.locator(S.chatRail).waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined)
  await page.waitForTimeout(600)

  const suggest = page.locator(`${S.chatRail} .dsh-partner__suggest`)
  const suggestCount = await suggest.count()
  if (suggestCount !== 3) failures.push(`partner-empty: expected 3 suggestions, found ${suggestCount}`)
  const nodesBefore = await page.locator(S.chatRail).getAttribute('data-chat-nodes')
  if (suggestCount > 0) {
    const wanted = (await suggest.first().innerText()).trim()
    await suggest.first().click()
    await page.waitForTimeout(400)
    const composerEl = page.locator(S.composerInputInner).first()
    const filled = await composerEl.inputValue().catch(() => '')
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
    if (filled !== wanted) failures.push(`partner-empty: suggestion click filled '${filled}' != '${wanted}'`)
    if (focused !== '输入消息') failures.push(`partner-empty: suggestion click did not focus composer (active=${focused})`)
    const nodesAfter = await page.locator(S.chatRail).getAttribute('data-chat-nodes')
    if (nodesAfter !== nodesBefore) failures.push('partner-empty: suggestion click sent a message (transcript changed)')
    const userRows = await page.locator(`${S.chatRail} .chat-row.user`).count()
    if (userRows !== 0) failures.push('partner-empty: suggestion click produced a user row (sent)')
  }

  // §5 send affordance: filled draft → enabled filled-accent button.
  const sendState = await page.evaluate(() => {
    const btn = document.querySelector('aside.chat .composer-actions .send')
    if (!btn) return null
    /* 探针必须挂在 token 作用域内（html[data-dsh-ui] 下的 .radix-themes/
       [data-dsh-theme] 子树）；挂 document.body 上 var() 无法解析，会得到
       transparent，和坏按钮的透明背景"相等"造成空断言。 */
    const scope = document.querySelector('.radix-themes, [data-dsh-theme]') ?? document.documentElement
    const probe = document.createElement('div')
    probe.style.backgroundColor = 'var(--dsh-ui-accent)'
    probe.style.display = 'none'
    scope.appendChild(probe)
    const accent = getComputedStyle(probe).backgroundColor
    probe.remove()
    const glyph = getComputedStyle(btn).color
    return { disabled: btn.disabled, bg: getComputedStyle(btn).backgroundColor, accent, glyph }
  })
  const WHITEISH = /rgba?\(25[0-9],\s*25[0-9],\s*25[0-9]/
  const TRANSPARENT = 'rgba(0, 0, 0, 0)'
  if (!sendState) failures.push('partner-send: .send button missing')
  else {
    if (sendState.disabled) failures.push('partner-send: disabled while a filled draft is submittable')
    if (sendState.accent === TRANSPARENT) failures.push('partner-send: --dsh-ui-accent probe did not resolve (scoped to body?)')
    if (sendState.bg !== sendState.accent) failures.push(`partner-send: bg ${sendState.bg} != accent ${sendState.accent}`)
    if (sendState.bg === TRANSPARENT || WHITEISH.test(sendState.bg)) failures.push(`partner-send: enabled bg is transparent/white (${sendState.bg})`)
  }


  // §4 margin rules: both 版心竖线 must draw in the same margin-rule colour
  // (a stray grey/different element over the right rule once showed up).
  const ruleColors = await page.evaluate(() => {
    const paper = document.querySelector('.paper-input')
    if (!paper) return null
    return {
      left: getComputedStyle(paper, '::before').backgroundColor,
      right: getComputedStyle(paper, '::after').backgroundColor,
    }
  })
  if (!ruleColors) failures.push('margin-rules/color: .paper-input missing')
  else if (ruleColors.left !== ruleColors.right) {
    failures.push(`margin-rules/color: left rule ${ruleColors.left} != right rule ${ruleColors.right}`)
  } else {
    note('margin-rules/color', `both rules ${ruleColors.left}`)
  }

  // ---- §5 composer toolbar stays one row at 1440 (rail still open). ----
  {
    const t = await page.evaluate(() => {
      const toolbar = document.querySelector('aside.chat .composer-toolbar')
      const send = document.querySelector('aside.chat .composer-actions .send')
      if (!toolbar || !send) return null
      const ts = toolbar.getBoundingClientRect()
      /* 单行判定：所有可见子项共享同一条横向带（align=center 下不同高度
         的子项 top 本来就不同，不能比 top）。换行时新行子项的 top 会
         越过其他子项的 bottom。 */
      const kids = [...toolbar.children].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0)
      return {
        wrap: kids.length > 1 && Math.max(...kids.map((k) => k.top)) >= Math.min(...kids.map((k) => k.bottom)) - 1,
        rightGap: ts.right - send.getBoundingClientRect().right,
      }
    })
    if (!t) failures.push('toolbar/1440: composer toolbar missing')
    else {
      if (t.wrap) failures.push('toolbar/1440: composer toolbar wrapped to a second row')
      if (Math.abs(t.rightGap) > 2) failures.push(`toolbar/1440: send right edge ${t.rightGap.toFixed(1)}px off toolbar right`)
    }
  }

  // ---- proposal action rows at 1440 rail (~380px): the three ready-state
  // actions (apply / dismiss / defer) stay inside the card and fully visible.
  // The same invariant is checked at 1024 / 760 / 390 in the drawer. ----
  await probeProposalActions('proposal-actions/1440', '.dsh-pane--aux aside.chat')

  // ---- Partner Drawer at 760 / 390: C35 anchor (empty state), one-row
  // toolbar, tab strip as the top row with the close button at its end,
  // accessible name kept, no horizontal overflow. The long-thread variant
  // is covered by the fixture shots (.dev/redesign/shoot-p44.mjs). ----
  const drawerProbe = async (label) => {
    const d = await page.evaluate(() => {
      const drawer = document.querySelector('.dsh-drawer')
      if (!drawer) return null
      const chat = drawer.querySelector('aside.chat')
      const composer = chat?.querySelector(':scope > .composer')
      const toolbar = chat?.querySelector('.composer-toolbar')
      const send = chat?.querySelector('.composer-actions .send')
      const strip = drawer.querySelector('.dsh-aux-rail__tabs')
      const header = drawer.querySelector('.dsh-drawer__header')
      const close = drawer.querySelector('.dsh-drawer__close')
      const dr = drawer.getBoundingClientRect()
      const stripRect = strip?.getBoundingClientRect()
      const closeRect = close?.getBoundingClientRect()
      return {
        drawerBottom: dr.bottom, drawerRight: dr.right, innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        composerBottom: composer ? composer.getBoundingClientRect().bottom : null,
        toolbarWrap: toolbar
          ? (() => {
              const kids = [...toolbar.children].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0)
              return kids.length > 1 && Math.max(...kids.map((k) => k.top)) >= Math.min(...kids.map((k) => k.bottom)) - 1
            })()
          : null,
        sendRightGap: toolbar && send ? toolbar.getBoundingClientRect().right - send.getBoundingClientRect().right : null,
        stripTop: stripRect ? stripRect.top - dr.top : null,
        closeInStrip: Boolean(stripRect && closeRect
          && closeRect.top >= stripRect.top - 1 && closeRect.bottom <= stripRect.bottom + 1
          && closeRect.right <= dr.right + 1),
        headerVisible: Boolean(header && header.getBoundingClientRect().height > 0),
        named: Boolean(drawer.getAttribute('aria-label') || drawer.getAttribute('aria-labelledby')),
      }
    })
    if (!d) return failures.push(`drawer/${label}: .dsh-drawer not mounted`)
    if (d.composerBottom == null) failures.push(`drawer/${label}: composer not rendered`)
    else if (Math.abs(d.drawerBottom - d.composerBottom) > 12) {
      failures.push(`drawer/${label}: composer bottom ${d.composerBottom.toFixed(1)} not within space-3 of drawer bottom ${d.drawerBottom.toFixed(1)} (C35)`)
    }
    if (d.toolbarWrap) failures.push(`drawer/${label}: composer toolbar wrapped to a second row`)
    if (d.sendRightGap == null) failures.push(`drawer/${label}: send button missing`)
    else if (Math.abs(d.sendRightGap) > 2) failures.push(`drawer/${label}: send right edge ${d.sendRightGap.toFixed(1)}px off toolbar right`)
    if (d.scrollWidth > d.innerWidth) failures.push(`drawer/${label}: scrollWidth ${d.scrollWidth} > innerWidth ${d.innerWidth}`)
    if (d.drawerRight > d.innerWidth + 1) failures.push(`drawer/${label}: drawer right ${d.drawerRight.toFixed(1)} > innerWidth ${d.innerWidth}`)
    if (d.headerVisible) failures.push(`drawer/${label}: visible .dsh-drawer__header still rendered`)
    if (d.stripTop == null || d.stripTop > 4) failures.push(`drawer/${label}: tab strip is not the drawer top row (offset ${d.stripTop})`)
    if (!d.closeInStrip) failures.push(`drawer/${label}: close button not on the tab-strip row`)
    if (!d.named) failures.push(`drawer/${label}: dialog has no accessible name`)
  }
  for (const width of [760, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await page.waitForTimeout(1_000)
    /* 换档时 aux.open 可能让抽屉自动挂载——那时焦点捕到的不是触发控件。
       先确保关干净，再由「搭档」launcher 点开，焦点返回才有确定目标。 */
    if (await page.locator(S.dshDrawer).isVisible().catch(() => false)) {
      await page.keyboard.press('Escape').catch(() => undefined)
      await page.waitForTimeout(800)
    }
    const openHow = await openPartnerDrawer()
    if (openHow) {
      note(`drawer/${width}`, `open=${openHow} activeAfterOpen=${await describeActive()}`)
      await drawerProbe(String(width))
      /* 抽屉宽度（760 / 390）下的提案操作行：同一不变量，容器换成 .dsh-drawer。 */
      await probeProposalActions(`proposal-actions/${width}`, '.dsh-drawer aside.chat')
      /* Escape 仍要关闭并把焦点还给触发它的控件。 */
      await page.keyboard.press('Escape').catch(() => undefined)
      await page.waitForTimeout(700)
      if (await page.locator(S.dshDrawer).isVisible().catch(() => false)) {
        failures.push(`drawer/${width}: Escape did not close the drawer`)
      }
      const focusBack = await page.evaluate(() => {
        const el = document.activeElement
        return el?.closest?.('[data-testid="dsh-shell-launcher"], [data-testid="dsh-shell-aux-toggle"]') ? 'control' : (el?.tagName ?? 'none')
      })
      if (focusBack !== 'control') failures.push(`drawer/${width}: focus returned to ${await describeActive()}, not the launcher/toggle (open=${openHow})`)
    } else {
      failures.push(`drawer/${width}: partner drawer did not open`)
    }
  }

  // ---- §8 command palette: long list scrolled to the end must not clip the
  // last item, at 1440 and 390. Opens via the real topbar trigger. ----
  const paletteClipProbe = async (label) => {
    await page.locator(S.paletteTriggerButton).first().click()
    await page.locator(S.paletteContent).waitFor({ state: 'visible', timeout: 8_000 })
    await page.waitForTimeout(400)
    const probe = await page.evaluate(() => {
      const list = document.querySelector('.palette-list')
      const items = [...document.querySelectorAll('.palette-item')]
      if (!list || !items.length) return { items: items.length }
      list.scrollTop = list.scrollHeight
      const lr = list.getBoundingClientRect()
      const last = items[items.length - 1].getBoundingClientRect()
      return {
        items: items.length,
        scrollable: list.scrollHeight > list.clientHeight + 1,
        lastBottom: +last.bottom.toFixed(1),
        listBottom: +lr.bottom.toFixed(1),
        lastItemClipped: last.bottom > lr.bottom + 1,
      }
    })
    report.palette = { ...(report.palette ?? {}), [label]: probe }
    if (!probe.items) failures.push(`palette/${label}: no palette items rendered`)
    else {
      if (probe.scrollable !== true) failures.push(`palette/${label}: list not scrollable — last-item clip check needs a long list`)
      if (probe.lastItemClipped) failures.push(`palette/${label}: lastItemClipped=true (item bottom ${probe.lastBottom} > list bottom ${probe.listBottom}, ${probe.items} items)`)
    }
    await page.keyboard.press('Escape')
    await page.locator(S.paletteContent).waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => undefined)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(600)
  await paletteClipProbe('1440')
  /* 主题命令:当前模式的条目不出现,其余两条在「视图」组里。 */
  {
    await page.locator(S.paletteTriggerButton).first().click()
    await page.locator(S.paletteContent).waitFor({ state: 'visible', timeout: 8_000 })
    const themeItems = await page.evaluate(() =>
      [...document.querySelectorAll('.palette-item')]
        .map((el) => el.textContent?.trim() ?? '')
        .filter((text) => /浅色|深色|系统/.test(text)))
    if (themeItems.length !== 2) failures.push(`palette/theme: expected 2 theme commands (current mode hidden), got ${JSON.stringify(themeItems)}`)
    await page.keyboard.press('Escape')
    await page.locator(S.paletteContent).waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => undefined)
  }
  // The web chord is Ctrl+Alt+K (the desktop chord Ctrl+K is owned by the
  // native before-input-event bridge and is covered by e2e/desktop.mjs).
  {
    await page.keyboard.press('Control+Alt+K')
    const opened = await page.locator(S.paletteContent).waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false)
    if (!opened) failures.push('palette/chord: Control+Alt+K did not open the command palette')
    await page.keyboard.press('Escape')
    await page.locator(S.paletteContent).waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => undefined)
  }
  // ---- §8 dialog focus return: the migrated export precheck dialog must
  // Escape-close and return focus to the 作品菜单 invoker. ----
  await page.getByRole('button', { name: '作品菜单' }).click()
  await page.getByRole('menuitem', { name: '导出稿件' }).click()
  const exportDialog = page.getByRole('dialog', { name: '导出稿件' })
  await exportDialog.waitFor({ state: 'visible', timeout: 15_000 })
  /* 收集完成后预检才出现勾选与格式控件;busy 期间 Escape 是屏蔽的。 */
  await exportDialog.locator('.dsh-segmented').waitFor({ state: 'visible', timeout: 15_000 })
  await page.keyboard.press('Escape')
  await exportDialog.waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => undefined)
  if (await exportDialog.isVisible().catch(() => false)) failures.push('export-dialog: Escape did not close the precheck')
  const exportFocus = await page.evaluate(() => {
    const el = document.activeElement
    return el ? `${el.getAttribute('aria-label') ?? ''}|${el.textContent?.trim() ?? ''}` : 'none'
  })
  if (!exportFocus.includes('作品菜单')) failures.push(`export-dialog: focus did not return to 作品菜单 (active: ${exportFocus.slice(0, 80)})`)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(800)
  await paletteClipProbe('390')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(600)

  // ---- Settings full page: no horizontal overflow at the 4 widths, and
  // Escape closes the page returning focus to the invoker. ----
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(700)
  if (await page.locator(S.dshDrawer).isVisible().catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => undefined)
    await page.waitForTimeout(600)
  }
  const settingsTrigger = page.getByRole('button', { name: '设置', exact: true })
  await settingsTrigger.click()
  await page.locator(S.settingsDialog).waitFor({ state: 'visible', timeout: 10_000 })
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp)
    await page.waitForTimeout(600)
    const so = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      pageRight: document.querySelector('.dsh-settings-page')?.getBoundingClientRect().right ?? null,
    }))
    if (so.scrollWidth > so.innerWidth) failures.push(`settings/${vp.width}: scrollWidth ${so.scrollWidth} > innerWidth ${so.innerWidth}`)
    if (so.pageRight != null && so.pageRight > so.innerWidth + 1) failures.push(`settings/${vp.width}: page right ${so.pageRight.toFixed(1)} > innerWidth ${so.innerWidth}`)
    note(`settings/${vp.width}`, `scrollWidth=${so.scrollWidth} innerWidth=${so.innerWidth}`)
  }

  // ---- Settings blocks stay flat and flush with the section column; any
  // visibly bordered/filled surface (such as the manuscript paper preview)
  // carries >=12px inner padding inside its side borders. ----
  const cardPaddingCheck = async (label) => {
    const bad = await page.evaluate(() => {
      const out = []
      const activeSection = document.querySelector('.dsh-settings-section:not([hidden])')
      const sectionTitle = activeSection?.querySelector('.dsh-settings-section__title')
      const titleLeft = sectionTitle ? sectionTitle.getBoundingClientRect().left : null
      const cards = [...document.querySelectorAll('.dsh-settings-section:not([hidden]) .settings-block')]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
      for (const card of cards) {
        const kids = [...card.children].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
        if (!kids.length) continue
        const cs = getComputedStyle(card)
        const hasBox = parseFloat(cs.borderLeftWidth || '0') > 0
          || parseFloat(cs.borderRightWidth || '0') > 0
          || (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent')
        const cr = card.getBoundingClientRect()
        const first = kids[0].getBoundingClientRect()
        const last = kids[kids.length - 1].getBoundingClientRect()
        const gaps = [
          first.left - cr.left, cr.right - first.right,
          last.left - cr.left, cr.right - last.right,
        ]
        if (hasBox) {
          if (Math.min(...gaps) < 11.5) out.push({ cls: card.className.slice(0, 80), gaps: gaps.map((g) => +g.toFixed(1)) })
        } else {
          if (parseFloat(cs.borderTopLeftRadius || '0') > 0) {
            out.push({ cls: card.className.slice(0, 80), radius: cs.borderTopLeftRadius })
          }
          if (titleLeft !== null && Math.abs(cr.left - titleLeft) > 2) {
            out.push({ cls: card.className.slice(0, 80), alignDelta: +(cr.left - titleLeft).toFixed(1) })
          }
          if (Math.min(...gaps) < -1) {
            out.push({ cls: card.className.slice(0, 80), overflowGaps: gaps.map((g) => +g.toFixed(1)) })
          }
        }
        // 第一列内容左缘对齐：落在内容边缘（±2px）的链接/ghost 型控件，其
        // 首个文字必须同样落在内容边缘上（ghost 内边距把文字挤右是缺陷）。
        const contentLeft = cr.left + parseFloat(cs.paddingLeft || '0')
        const textLeft = (el) => {
          const range = document.createRange()
          let best = null
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            if (!n.textContent.trim()) continue
            range.selectNodeContents(n)
            const r = range.getBoundingClientRect()
            if (r.width <= 0) continue
            if (best === null || r.left < best) best = r.left
          }
          return best
        }
        for (const el of card.querySelectorAll('.settings-link-button, [data-variant="ghost"]')) {
          if (!(el instanceof HTMLElement) || el.offsetParent === null) continue
          const er = el.getBoundingClientRect()
          if (Math.abs(er.left - contentLeft) > 2) continue
          const tl = textLeft(el)
          if (tl !== null && tl - contentLeft > 2) {
            out.push({ cls: `${card.className.slice(0, 40)} > ${el.className.slice(0, 40)}`, firstColumnText: +(tl - contentLeft).toFixed(1) })
          }
        }
      }
      for (const box of document.querySelectorAll('.dsh-settings-section:not([hidden]) .dsh-settings-preview__paper')) {
        const br = box.getBoundingClientRect()
        if (br.width <= 0 || br.height <= 0) continue
        const kids = [...box.children].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
        if (!kids.length) continue
        const first = kids[0].getBoundingClientRect()
        const last = kids[kids.length - 1].getBoundingClientRect()
        const gaps = [first.left - br.left, br.right - first.right, last.left - br.left, br.right - last.right]
        if (Math.min(...gaps) < 11.5) out.push({ cls: 'dsh-settings-preview__paper', gaps: gaps.map((g) => +g.toFixed(1)) })
      }
      return out
    })
    for (const b of bad) failures.push(`settings-cards/${label}: child flush with card border or first-column text misaligned ${JSON.stringify(b)}`)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(600)
  for (const id of ['writing', 'advanced']) {
    await page.locator(S.settingsNav).locator(S.settingsNavSection(id)).click()
    await page.waitForTimeout(500)
    await cardPaddingCheck(`${id}@1440`)
  }

  // ---- Narrow nav (<760): trigger row replaces the column; the drawer holds
  // the same nav tree, closes on select, and focuses the section title. ----
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(600)
  const navChrome = await page.evaluate(() => {
    const col = document.querySelector('.dsh-settings-page__nav')
    const trigger = document.querySelector('[data-testid="settings-mobile-nav-trigger"]')
    const content = document.querySelector('.dsh-settings-page__content')
    const colStyle = col ? getComputedStyle(col) : null
    const tr = trigger?.getBoundingClientRect()
    const cr = content?.getBoundingClientRect()
    return {
      colHidden: !col || colStyle.display === 'none',
      triggerVisible: Boolean(tr && tr.width > 0 && tr.height > 0),
      triggerLabel: trigger?.textContent?.trim() ?? '',
      noOverlap: tr && cr ? tr.bottom <= cr.top + 1 : false,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }
  })
  if (!navChrome.colHidden) failures.push('settings/390: nav column still visible below 760px')
  if (!navChrome.triggerVisible || !navChrome.triggerLabel) {
    failures.push(`settings/390: nav trigger missing/empty ${JSON.stringify(navChrome)}`)
  }
  if (!navChrome.noOverlap) failures.push(`settings/390: nav trigger overlaps content ${JSON.stringify(navChrome)}`)
  if (navChrome.scrollWidth > navChrome.innerWidth) failures.push(`settings/390: horizontal overflow ${navChrome.scrollWidth}`)
  await page.locator(S.settingsNavTrigger).click()
  const navDrawer = page.locator(S.settingsNavDrawer)
  await navDrawer.waitFor({ state: 'visible', timeout: 8_000 }).catch(() => undefined)
  if (!(await navDrawer.isVisible().catch(() => false))) {
    failures.push('settings/390: nav drawer did not open')
  } else {
    const drawerState = await navDrawer.evaluate((el) => ({
      groups: [...el.querySelectorAll('.dsh-settings-nav-group__label')].map((g) => g.textContent.trim()),
      items: el.querySelectorAll('[data-testid^="settings-nav-"]').length,
      configGroup: Boolean(el.querySelector('.dsh-settings-config')),
    }))
    if (drawerState.groups.length < 4) failures.push(`settings/390: drawer nav groups ${JSON.stringify(drawerState.groups)}`)
    if (drawerState.items < 10) failures.push(`settings/390: drawer nav incomplete (${drawerState.items} items)`)
    if (drawerState.configGroup) failures.push('settings/390: drawer nav still renders the removed 插件配置 group')
    await navDrawer.locator(S.settingsNavSection('writing')).click()
    await navDrawer.waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => undefined)
    if (await navDrawer.isVisible().catch(() => false)) failures.push('settings/390: nav drawer did not close after selecting a section')
    const headFocus = await page.evaluate(() => ({
      isTitle: document.activeElement?.classList?.contains('dsh-settings-section__title') ?? false,
      inWriting: Boolean(document.activeElement?.closest?.('[data-testid="settings-section-writing"]')),
      active: `${document.activeElement?.tagName}.${document.activeElement?.className ?? ''}`.slice(0, 120),
      titles: [...document.querySelectorAll('.dsh-settings-section:not([hidden]) .dsh-settings-section__title')]
        .map((el) => `${el.textContent.trim()}|ti=${el.tabIndex}`).join(';'),
    }))
    if (!(headFocus.isTitle && headFocus.inWriting)) {
      failures.push(`settings/390: section title not focused after drawer select ${JSON.stringify(headFocus)}`)
    }
    await cardPaddingCheck('writing@390')
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(500)
  await page.keyboard.press('Escape')
  await page.locator(S.settingsDialog).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined)
  if (await page.locator(S.settingsDialog).isVisible().catch(() => false)) {
    failures.push('settings: Escape did not close the page')
  }
  const settingsFocus = await page.evaluate(() => {
    const el = document.activeElement
    const label = el?.getAttribute?.('aria-label') ?? el?.textContent?.trim() ?? ''
    return { tag: el?.tagName ?? 'none', label }
  })
  if (!settingsTrigger) failures.push('settings: focus check skipped (trigger missing)')
  else if (!(settingsFocus.tag === 'BUTTON' && settingsFocus.label.includes('设置'))) {
    failures.push(`settings: Escape focus returned to ${settingsFocus.tag} '${settingsFocus.label.slice(0, 40)}', not the settings button`)
  }
} catch (error) {
  failures.push(`fatal: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  await browser?.close().catch(() => undefined)
  await stop(dshChild)
}

await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2), 'utf8')

if (failures.length) {
  console.error(`[layout-invariants] ${failures.length} failure(s):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
note(`all invariants hold across ${VIEWPORTS.length} viewports`)
