// Real desktop UI with upstream style ownership/disposal replay; this does not test SSE transport.
// Self-contained regression: no historical report or pre-fix DOM mutation is required.
import assert from 'node:assert/strict'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { _electron as electron } from 'playwright'
import { assertDefaultPluginPage, closePluginsPage, openPluginsPage } from './helpers/plugin-page.mjs'
import { S } from './helpers/selectors.mjs'

const root = resolve(import.meta.dirname, '..')
const stage = process.env.SETTINGS_LIFECYCLE_STAGE || 'lifecycle-after'
const output = resolve(root, 'e2e/out/settings-ui', stage)
const home = resolve(root, '.dev', 'settings-ui-' + Date.now())
const env = { ...process.env, DSH_TELEMETRY_DISABLED: '1', DSH_HOME: home,
  DSH_DESKTOP_NODE_PATH: process.execPath,
  DSH_DESKTOP_CLI_PATH: resolve(root, '.dev/desktop-dsh-runtime-0.4.0-rc.1/lib/bin.js'),
  DSH_DESKTOP_PROFILE_TEMPLATE: resolve(root, '.dev/desktop-profile-template'),
  DSH_DESKTOP_USER_DATA_DIR: resolve(home, 'electron-user-data'),
  DSH_EDITOR_PROJECTS_ROOT: resolve(home, 'projects'),
}
for (const key of Object.keys(env)) if (/API_KEY|ACCESS_SECRET|ELECTRON_RUN_AS_NODE/.test(key)) delete env[key]
await mkdir(output, { recursive: true })
let app
const report = { stage, pages: [], errors: [] }
try {
  app = await electron.launch({ executablePath: resolve(root, 'apps/desktop/node_modules/electron/dist/electron.exe'),
    args: [resolve(root, 'apps/desktop/dist/main.js')], env })
  const page = await app.firstWindow()
  page.on('pageerror', error => report.errors.push(error.message))
  await page.waitForSelector(S.shell, { timeout: 90000 })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
  for (let i = 0; i < 5; i++) {
    const button = page.getByRole('button', { name: '继续', exact: true })
    if (!await button.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false)) break
    await button.click()
  }
  const later = page.getByRole('button', { name: '稍后配置', exact: true })
  if (await later.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false)) await later.click()
  await app.evaluate(({ipcMain})=>{
    ipcMain.removeHandler('dsh-window:check-update')
    ipcMain.handle('dsh-window:check-update',()=>({status:'latest',currentVersion:'0.3.6'}))
  })

  const sample = async label => {
    const plugins = await openPluginsPage(page)
    await assertDefaultPluginPage(page, plugins)
    const styles = await page.locator(S.dshPluginStyles).evaluateAll(elements => elements.map(element => ({
      owner: element.getAttribute('data-plugin'), length: element.textContent.length,
    })))
    report.pages.push({ label, styles })
    await plugins.screenshot({ path: resolve(output, label + '.jpg'), quality: 85 })
    await closePluginsPage(page)
  }
  await sample('home')
  await page.getByRole('button',{name:'新建作品'}).first().click()
  const create=page.getByRole('dialog',{name:'新建作品'});await create.getByLabel('作品名称').fill('settings-lifecycle');await create.getByRole('button',{name:'创建',exact:true}).click();await page.locator(S.tree).waitFor({timeout:30000})
  await sample('project')

  // DSH 0.4.0-rc.1 moved stylesheet ownership out of dsh-client-modules
  // (removing removeOwnedStyles / claimStyles / untaggedStyles) into the
  // internal DocumentStyles class in dsh-client-ui-renderer, which manages
  // only <style data-plugin data-path> elements driven by module records.
  // Extract the real DocumentStyles implementation from the installed runtime
  // bundle and exercise mount, in-place update, module unload, and dispose
  // against the live document.head alongside dsh-editor-plugins styles.
  const runtimeModules = resolve(root, '.dev/desktop-dsh-runtime-0.4.0-rc.1/node_modules')
  const modulesSource = await readFile(resolve(runtimeModules, '@deepseek-ai/dsh-client-modules/lib/client.js'), 'utf8')
  assert.ok(!modulesSource.includes('removeOwnedStyles') && !modulesSource.includes('claimStyles') && !modulesSource.includes('untaggedStyles'),
    'DSH 0.4.0-rc.1 dsh-client-modules should no longer ship legacy imperative style scraping helpers')
  const rendererSource = await readFile(resolve(runtimeModules, '@deepseek-ai/dsh-client-ui-renderer/lib/client.js'), 'utf8')
  const sliceBalancedBlock = (source, openBraceIndex) => {
    let depth = 0
    for (let index = openBraceIndex; index < source.length; index++) {
      const char = source[index]
      if (char === '"' || char === "'" || char === '`') {
        const quote = char
        index++
        while (index < source.length && source[index] !== quote) {
          index += source[index] === '\\' ? 2 : 1
        }
        continue
      }
      if (char === '{') depth++
      else if (char === '}' && --depth === 0) return source.slice(openBraceIndex, index + 1)
    }
    return undefined
  }
  const extractDecl = (pattern, label) => {
    const match = pattern.exec(rendererSource)
    assert.ok(match, `DSH 0.4.0-rc.1 dsh-client-ui-renderer is missing ${label}`)
    const body = sliceBalancedBlock(rendererSource, match.index + match[0].length - 1)
    assert.ok(body, `failed to extract balanced body for ${label}`)
    return match[0].slice(0, -1) + body
  }
  const cssStringDecl = extractDecl(/\bfunction cssString\([^)]*\)\{/, 'cssString')
  const scopeStylesheetDecl = extractDecl(/\bfunction scopeStylesheet\([^)]*\)\{/, 'scopeStylesheet')
  const documentStylesDecl = extractDecl(/\bvar DocumentStyles=class\{/, 'DocumentStyles')
  const styleHelpersMatch = /\bconst styleKey=[^;]+;const NO_STYLES=[^;]+;/.exec(rendererSource)
  assert.ok(styleHelpersMatch, 'DSH 0.4.0-rc.1 dsh-client-ui-renderer is missing styleKey/NO_STYLES helpers')
  assert.ok(
    documentStylesDecl.includes('data-plugin') && documentStylesDecl.includes('data-path') && documentStylesDecl.includes('.remove()'),
    'extracted DocumentStyles must manage data-plugin/data-path elements and remove stale styles',
  )
  const documentStylesCode = `${cssStringDecl};${scopeStylesheetDecl};${styleHelpersMatch[0]}${documentStylesDecl};return DocumentStyles;`
  const ids = ['dsh-editor-plugins']
  const selectors = [S.stylePlugins]
  const ownership = await page.evaluate(({ selectors, documentStylesCode }) => {
    const DocumentStyles = new Function(documentStylesCode)()
    const before = selectors.map(selector => {
      const matches = document.querySelectorAll(selector)
      if (matches.length !== 1) throw Error(selector + ': expected exactly one style')
      return { node: matches[0], owner: matches[0].getAttribute('data-plugin'), text: matches[0].textContent }
    })
    const untagged = document.createElement('style')
    untagged.textContent = '.test-unrelated-style { display: block; }'
    document.head.append(untagged)

    const listeners = new Set()
    let records = []
    const notify = () => { for (const listener of listeners) listener() }
    const makeRecord = css => ({
      id: 'unrelated-late-plugin',
      ownerId: 'unrelated-late-plugin',
      edges: [],
      isolation: { style: false },
      meta: () => ({ stylesheets: { 'test.css': { text: () => css } } }),
    })
    const modules = {
      subscribeModules(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      activeRecords() { return records },
      resolveAsset(reference) { return reference },
    }
    const styles = new DocumentStyles(document.head, modules)
    const cssV1 = '.test-unrelated-owned-style { display: block; }'
    const cssV2 = '.test-unrelated-owned-style { display: grid; }'
    records = [makeRecord(cssV1)]
    styles.mount()
    const ownedV1Nodes = [...document.querySelectorAll('style[data-plugin="unrelated-late-plugin"][data-path="test.css"]')]
    const ownedV1 = ownedV1Nodes[0]
    const mountedOk = ownedV1Nodes.length === 1 && ownedV1.textContent === cssV1

    records = [makeRecord(cssV2)]
    notify()
    const ownedV2Nodes = [...document.querySelectorAll('style[data-plugin="unrelated-late-plugin"][data-path="test.css"]')]
    const updatedInPlace = ownedV2Nodes.length === 1 && ownedV2Nodes[0] === ownedV1 && ownedV1.textContent === cssV2

    records = []
    notify()
    const unloadedOk = !ownedV1.isConnected
      && document.querySelectorAll('style[data-plugin="unrelated-late-plugin"]').length === 0

    records = [makeRecord(cssV1)]
    notify()
    const remountedNodes = [...document.querySelectorAll('style[data-plugin="unrelated-late-plugin"][data-path="test.css"]')]
    const remountedOk = remountedNodes.length === 1 && remountedNodes[0].textContent === cssV1
    styles.dispose()
    const disposedOk = !remountedNodes[0].isConnected
      && document.querySelectorAll('style[data-plugin="unrelated-late-plugin"]').length === 0
      && listeners.size === 0
    notify()
    const staysDisposed = document.querySelectorAll('style[data-plugin="unrelated-late-plugin"]').length === 0

    const untaggedSurvived = untagged.isConnected
    untagged.remove()
    return {
      owners: before.map(entry => entry.owner),
      mountedOk,
      updatedInPlace,
      unloadedOk,
      remountedOk,
      disposedOk,
      staysDisposed,
      untaggedSurvived,
      retained: before.map((entry, index) => document.querySelector(selectors[index]) === entry.node && entry.node.isConnected
        && entry.node.getAttribute('data-plugin') === entry.owner && entry.node.textContent === entry.text),
    }
  }, { selectors, documentStylesCode })
  assert.deepEqual(ownership.owners, ids)
  assert.equal(ownership.mountedOk, true)
  assert.equal(ownership.updatedInPlace, true)
  assert.equal(ownership.unloadedOk, true)
  assert.equal(ownership.remountedOk, true)
  assert.equal(ownership.disposedOk, true)
  assert.equal(ownership.staysDisposed, true)
  assert.equal(ownership.untaggedSurvived, true)
  assert.deepEqual(ownership.retained, [true])
  report.ownership = ownership
  await sample('after-owner-cleanup')
  await sample('reopen')
  assert.deepEqual(report.errors, [])
  report.ok=true
}catch(error){report.failure=String(error);console.error(error);process.exitCode=1}
finally{await writeFile(resolve(output,'report.json'),JSON.stringify(report,null,2));await app?.close()}
