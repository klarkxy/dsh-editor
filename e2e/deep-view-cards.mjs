/** Real DSH shell acceptance for @klarkxy/dsh-deep-view own cards in the editor chat; inference uses a local deterministic provider. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, writeFile, appendFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { deployProfile } from '../apps/desktop/dist/profile.js'
import { DshSupervisor } from '../apps/desktop/dist/supervisor.js'
import { resolveBundledPackageManager } from '../apps/desktop/dist/package-manager.js'
import { nativePluginRpc } from './helpers/plugin-page.mjs'
import { S } from './helpers/selectors.mjs'

const root = resolve(import.meta.dirname, '..')
const runId = String(Date.now())
const home = resolve(root, '.dev', 'deep-view-cards-' + runId)
const output = resolve(root, 'e2e/out/deep-view-cards', runId)
const runtime = resolve(root, '.dev/desktop-dsh-runtime-0.4.0-rc.1')
const DEEP_VIEW = '@klarkxy/dsh-deep-view'
const FENCE_MARKER = '围栏卡片验证'
const PLAIN_FENCE_MARKER = '普通代码围栏验证'
const ASK_MARKER = '阻塞提问验证'
const SHOW_MARKER = '卡片结果验证'
const MATH_MARKER = '数学图像验证'
const MAP_MARKER = '地图视图验证'
const DEEPUI_FENCE = '{"title":"围栏卡片","view":{"type":"metric","label":"合计","value":42,"unit":"元"}}'
const MATH_FENCE = '{"title":"函数图像","view":{"type":"math","mathPoints":[{"id":"P","label":"点甲","x":1,"y":2}],"curves":[{"expression":"x^2"}],"caption":"数学卡片"}}'
const MAP_FENCE = '{"title":"地理位置","view":{"type":"map","center":[116.4,39.9],"zoom":3,"locations":[{"id":"beijing","label":"北京","coordinates":[116.4,39.9]},{"id":"shanghai","label":"上海","coordinates":[121.47,31.23]}]}}'
const MAP_STYLE_STUB = '{"version":8,"name":"isolated-map-style","sources":{},"layers":[]}'
const ASK_ARGS = { title: '选择一项', view: { type: 'options', id: 'pick', options: [{ label: '选项甲' }, { label: '选项乙' }] } }
const SHOW_ARGS = { title: '进度卡片', view: { type: 'metric', label: '完成度', value: 80, unit: '%' } }
const report = { ok: false, checks: [], calls: [], errors: [], mapChunks: [], mapStyleStubbed: true, home, output }
await mkdir(output, { recursive: true })
const delay = ms => new Promise(done => setTimeout(done, ms))
let browser, child, page
let localOrigin = ''
const logs = []
const supervisor = new DshSupervisor({
  spawn(command, args, options) {
    child = spawn(command, args, { ...options, cwd: root })
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => logs.push(String(chunk)))
    return child
  },
  onUnexpectedExit(error) { report.errors.push(error.message) },
})

const textOf = message => typeof message?.content === 'string'
  ? message.content
  : (message?.content ?? []).map(block => typeof block === 'string' ? block : block?.text ?? '').join('\n')

const server = createServer(async (req, res) => {
  if (req.url?.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'fixture', object: 'model', owned_by: 'local-test' }] }))
    return
  }
  let raw = ''
  for await (const chunk of req) raw += chunk
  let request
  try { request = JSON.parse(raw) } catch { res.writeHead(400); res.end(); return }
  const messages = Array.isArray(request.messages) ? request.messages : []
  const system = messages.filter(message => message.role === 'system' || message.role === 'developer').map(textOf).join('\n')
  const input = messages.filter(message => message.role === 'user').map(textOf).join('\n')
  const lastUserIndex = messages.findLastIndex(message => message.role === 'user')
  const lastUserText = lastUserIndex === -1 ? '' : textOf(messages[lastUserIndex])
  const toolResultSinceLastUser = messages.slice(lastUserIndex + 1).some(message => message.role === 'tool')
  let kind = 'chat'
  let text = '已收到。'
  let toolCall
  if (system.includes('Create a concise title for an AI coding-assistant session') || lastUserText.startsWith('Generate the session title')) {
    kind = 'title'; text = 'deep-view 卡片验收'
  }
  else if (input.includes('<handoff>') && input.includes('</handoff>')) {
    kind = 'handoff'
    const turn = report.calls.filter(row => row.kind === 'handoff').length + 1
    text = `<recap>后台回顾${turn}</recap>\n<handoff>后台交接${turn}</handoff>`
  }
  else if (system.includes('文稿行内补全引擎')) { kind = 'completion'; text = '雨'.repeat(300) }
  else if (system.includes('你是小说编辑')) { kind = 'rewrite'; text = '她将旧信收进抽屉，轻轻合上。' }
  else if (system.includes('Name the current task')) { kind = 'title'; text = JSON.stringify({ type: 'discuss', summary: 'deep-view 卡片验收' }) }
  else if (system.includes('确认写作任务需求')) { kind = 'mood'; text = JSON.stringify({ goal: '验收卡片', deliverables: ['建议'], inScope: ['表达'], outOfScope: ['剧情'], constraints: ['保留人物'], acceptance: ['可读'], assumptions: [], questions: ['是否继续？'] }) }
  else if (system.includes('Consolidate the supplied memory')) { kind = 'dream'; text = JSON.stringify({ proposals: [] }) }
  else if (system.includes('Extract at most one durable lesson')) { kind = 'lesson'; text = JSON.stringify({ title: '保留剧情', content: '调整语言时保留已有剧情。', tags: ['writing'], exceptions: [] }) }
  else if (system.includes('根据给定事实写一段简短回顾')) { kind = 'recap'; text = '已确认当前任务范围。' }
  else {
    // A chat request may place the skill-catalog reminder after the author's
    // message, so the scenario marker is found in the conversation input; the
    // last occurrence selects the turn that is running now.
    const [current] = [
      [PLAIN_FENCE_MARKER, 'plain-fence'],
      [FENCE_MARKER, 'deepui-fence'],
      [MATH_MARKER, 'math-fence'],
      [MAP_MARKER, 'map-fence'],
      [ASK_MARKER, 'ask'],
      [SHOW_MARKER, 'show'],
    ]
      .map(([marker, id]) => ({ id, at: input.lastIndexOf(marker) }))
      .filter(hit => hit.at !== -1)
      .sort((left, right) => right.at - left.at)
    if (current?.id === 'plain-fence') {
      kind = 'plain-fence'
      text = '普通围栏内容：\n\n```not-a-deep-view-lang\nplain fence body\n```\n'
    }
    else if (current?.id === 'deepui-fence') {
      kind = 'deepui-fence'
      text = '以下是统计卡片：\n\n```deepui\n' + DEEPUI_FENCE + '\n```\n\n卡片已展示。'
    }
    else if (current?.id === 'math-fence') {
      kind = 'math-fence'
      text = '以下是数学卡片：\n\n```deepui\n' + MATH_FENCE + '\n```\n\n卡片已展示。'
    }
    else if (current?.id === 'map-fence') {
      kind = 'map-fence'
      text = '以下是地图卡片：\n\n```deepui\n' + MAP_FENCE + '\n```\n\n卡片已展示。'
    }
    else if (current?.id === 'ask') {
      if (!toolResultSinceLastUser) { kind = 'ask-tool'; toolCall = { name: 'ask_view', args: ASK_ARGS } }
      else { kind = 'ask-final'; text = '已收到选择并完成。' }
    }
    else if (current?.id === 'show') {
      if (!toolResultSinceLastUser) { kind = 'show-tool'; toolCall = { name: 'show_view', args: SHOW_ARGS } }
      else { kind = 'show-final'; text = '卡片已展示并完成。' }
    }
  }
  const tools = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name)
  report.calls.push({ kind, model: request.model, tools, hasToolResult: toolResultSinceLastUser, input: input.slice(-600), lastUser: lastUserText.slice(0, 300) })
  const callNumber = report.calls.length
  const usage = { prompt_tokens: 32, completion_tokens: 16, total_tokens: 48 }
  const completion = { id: 'local-' + callNumber, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'fixture' }
  if (toolCall) {
    const call = { id: 'call_' + callNumber, type: 'function', function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }
    if (!request.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...completion, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }], usage }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const event = (delta, finish_reason = null, withUsage) => ({ ...completion, choices: [{ index: 0, delta, finish_reason }], ...(withUsage ? { usage } : {}) })
    res.write('data: ' + JSON.stringify(event({ role: 'assistant', tool_calls: [{ index: 0, ...call }] })) + '\n\n')
    res.write('data: ' + JSON.stringify(event({}, 'tool_calls', usage)) + '\n\n')
    res.end('data: [DONE]\n\n')
    return
  }
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ...completion, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const event = (delta, finish_reason = null, withUsage) => ({ ...completion, choices: [{ index: 0, delta, finish_reason }], ...(withUsage ? { usage } : {}) })
  res.write('data: ' + JSON.stringify(event({ role: 'assistant', content: text })) + '\n\n')
  res.write('data: ' + JSON.stringify(event({}, 'stop', usage)) + '\n\n')
  res.end('data: [DONE]\n\n')
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const providerPort = server.address().port
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_EDITOR_PROJECTS_ROOT: resolve(home, 'projects'), SSH_CONNECTION: 'dsh-deep-view-cards-acceptance' }
for (const key of Object.keys(env)) if (/API_KEY|ACCESS_SECRET|ELECTRON_RUN_AS_NODE/.test(key)) delete env[key]
env.DSH_AI_TEST_KEY = 'local-fixture'
await mkdir(home, { recursive: true })
await writeFile(resolve(home, 'settings.yaml'), 'ui-theme:\n  preference: light\ndsh-editor-writing:\n  completionModel:\n    provider: local-test\n    model: fixture-legacy\n  rewriteModel:\n    provider: local-test\n    model: fixture-legacy\n')
await deployProfile(home, resolve(root, '.dev/desktop-profile-template'), resolve(runtime, 'node_modules'))
const patch = resolve(home, 'profiles/dsh-editor/cordis.patch.yml')
await appendFile(patch, [
  '\n- id: llm-deepseek', '  disabled: true',
  '- id: llm-pi-ai', '  config:', '    providers:', '      local-test:', '        displayName: Local acceptance',
  '        api: openai-completions', '        baseURL: http://127.0.0.1:' + providerPort + '/v1',
  '        apiKeyEnv: DSH_AI_TEST_KEY', '        models:', '          - id: fixture', '            name: Fixture',
  '            contextWindow: 32768', '            maxTokens: 4096', '            reasoningEfforts:', '              off: null', '              low: low', '              high: high',
  '          - id: fixture-legacy', '            name: Legacy', '            contextWindow: 32768', '            maxTokens: 4096', '            reasoningEfforts:', '              off: null', '              low: low', '              high: high',
  '- id: agent-default-model', '  config:', '    provider: local-test', '    model: fixture', '',
].join('\n'))

async function stopHost() {
  const stopping = child
  await supervisor.stop()
  assert.ok(!stopping || stopping.exitCode !== null || stopping.signalCode !== null, 'host must exit before restart or cleanup')
  child = undefined
}

async function stop() {
  try {
    await browser?.close().catch(() => {})
    await stopHost()
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}

async function startHost() {
  const { command, args } = resolveBundledPackageManager(process.execPath, env)
  report.packageManagerInvocation = { command, args }
  const url = await supervisor.start({ nodePath: process.execPath, cliPath: resolve(runtime, 'lib/bin.js'), home, env, timeoutMs: 60000 })
  localOrigin = url.origin
  return url.href
}

async function waitForCall(kind, after = 0) {
  const end = Date.now() + 30000
  while (Date.now() < end) {
    if (report.calls.slice(after).some(call => call.kind === kind)) return
    await delay(100)
  }
  throw new Error('No expected inference: ' + kind)
}

async function screenshot(name) { await page.screenshot({ path: resolve(output, name + '.png'), fullPage: true }) }

const hasTool = (tools, name) => tools.some(tool => tool === name || tool.endsWith('.' + name))

async function assertMathCard(root) {
  const figure = root.locator('.dvui-math')
  await figure.locator('.MafsView svg').waitFor({ timeout: 15000 })
  await figure.locator('.dvui-math-readout').filter({ hasText: '点甲 (1, 2)' }).waitFor({ timeout: 10000 })
  await figure.locator('.dvui-caption').filter({ hasText: '数学卡片' }).waitFor({ timeout: 10000 })
}

async function assertMapCard(root) {
  const card = root.locator('.dvui-map')
  await card.locator('.maplibregl-canvas').waitFor({ timeout: 20000 })
  assert.equal(await card.locator('.dvui-map-frame[data-unavailable]').count(), 0, 'the map frame must stay available')
  assert.equal(await card.locator('.dvui-map-notice').count(), 0, 'the map shows no unavailable or load-failure notice')
  const locations = card.locator('.dvui-map-location')
  await locations.filter({ hasText: '北京' }).waitFor({ timeout: 10000 })
  assert.equal(await locations.count(), 2, 'both map locations render as controls')
  assert.equal(await locations.filter({ hasText: '上海' }).count(), 1)
  assert.equal(await card.locator('.dvui-map-pin').count(), 2, 'both map markers mount on the maplibre map')
  await card.locator('.dvui-map-attribution').filter({ hasText: 'OpenStreetMap' }).waitFor({ timeout: 10000 })
}

try {
  let url = await startHost()
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
  page = await context.newPage(); page.setDefaultTimeout(20000)
  page.on('pageerror', error => report.errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') report.errors.push('console: ' + message.text()) })
  page.on('response', response => {
    const responseUrl = response.url()
    if (responseUrl.includes('client.map.js')) report.mapChunks.push({ url: responseUrl, status: response.status() })
    if (localOrigin && responseUrl.startsWith(localOrigin) && response.status() >= 400) report.errors.push('http ' + response.status() + ': ' + responseUrl)
  })
  await page.route('https://tiles.openfreemap.org/**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*' },
    body: MAP_STYLE_STUB,
  }))
  await page.goto(url); await page.locator(S.shell).waitFor({ timeout: 60000 })
  for (let n = 0; n < 5; n++) { const next = page.getByRole('button', { name: '继续', exact: true }); if (!await next.isVisible()) break; await next.click() }
  const later = page.getByRole('button', { name: '稍后配置', exact: true }); if (await later.isVisible()) await later.click()

  const native = (method, args = {}) => nativePluginRpc(page, method, args)
  const bundle = (await native('listBundles')).find(row => row.name === DEEP_VIEW)
  report.preinstalled = { name: DEEP_VIEW, installed: bundle?.installed, enabled: bundle?.enabled }
  assert.equal(bundle?.installed, true, DEEP_VIEW)
  assert.equal(bundle?.enabled, true, DEEP_VIEW)
  // Restart the isolated host so the preinstalled bundle's client entry loads into a fresh page.
  await page.goto('about:blank'); await stopHost()
  await deployProfile(home, resolve(root, '.dev/desktop-profile-template'), resolve(runtime, 'node_modules'))
  url = await startHost(); await page.goto(url); await page.locator(S.shell).waitFor({ timeout: 60000 })
  const pluginRows = (await native('listPlugins')).filter(row => String(row.moduleName ?? '').includes(DEEP_VIEW))
  const active = pluginRows.find(row => row.enabled && row.fiberPhase === 'active')
  report.deepViewPlugins = pluginRows.map(row => ({ entryId: row.entryId, moduleName: row.moduleName, enabled: row.enabled, fiberPhase: row.fiberPhase }))
  assert.ok(active, 'deep-view runtime components are active after restart: ' + JSON.stringify(report.deepViewPlugins))
  report.checks.push('the preinstalled @klarkxy/dsh-deep-view bundle is installed and enabled and its runtime components activate after restart')

  await page.getByRole('button', { name: '新建作品' }).first().click()
  const project = page.getByRole('dialog', { name: '新建作品', exact: true }); await project.getByLabel('作品名称').fill('deep-view 卡片验收'); await project.getByRole('button', { name: '创建', exact: true }).click(); await project.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '写第一篇', exact: true }).click()
  const create = page.getByRole('dialog', { name: '新建文件', exact: true }); await create.getByLabel('文件名称（无扩展名时按 .md 创建）').fill('001'); await create.getByRole('button', { name: '创建', exact: true }).click(); await create.waitFor({ state: 'detached' })
  const editor = page.locator(S.paperEditor).locator(S.cmContent); await editor.click(); await editor.pressSequentially('夜雨落在窗沿。她把旧信放回抽屉。'); await editor.filter({ hasText: '她把旧信放回抽屉。' }).waitFor(); await page.keyboard.press('Control+s'); await page.locator(S.paperSaveState).filter({ hasText: '已保存' }).waitFor()
  const launcher = page.getByRole('button', { name: '打开写作搭档' }); if (await launcher.isVisible().catch(() => false)) await launcher.click()
  const composer = page.getByRole('textbox', { name: '输入消息' }); await composer.waitFor()
  const rail = page.locator(S.chatRail)

  // (a) A ```deepui fence in an assistant reply renders the deep-view card, not a raw code block.
  const fenceAt = report.calls.length
  await page.locator(S.chatHistoryIdle).waitFor()
  await composer.fill(FENCE_MARKER); await composer.press('Enter')
  await waitForCall('deepui-fence', fenceAt)
  await page.locator(S.chatHistoryIdle).waitFor()
  const fenceCall = report.calls.slice(fenceAt).find(call => call.kind === 'deepui-fence')
  report.tools = fenceCall?.tools ?? []
  assert.ok(hasTool(report.tools, 'ask_view'), 'deep-view ask_view tool is advertised: ' + JSON.stringify(report.tools))
  assert.ok(hasTool(report.tools, 'show_view'), 'deep-view show_view tool is advertised: ' + JSON.stringify(report.tools))
  const fenceTitle = rail.locator('.dvui-title').filter({ hasText: '围栏卡片' })
  await fenceTitle.first().waitFor({ timeout: 15000 })
  const fenceMetric = rail.locator('.dvui-metric').filter({ hasText: '合计' })
  await fenceMetric.locator('.dvui-metric-value').filter({ hasText: '42' }).first().waitFor({ timeout: 10000 })
  assert.equal(await rail.locator('.chat-assistant-body pre code.language-deepui').count(), 0, 'a deepui fence must not fall back to a raw code block')
  await screenshot('01-deepui-fence-card')
  report.checks.push('a deepui markdown fence in the editor chat renders the deep-view card through the host fence slot')

  // (a.2) A fence whose language has no registered layer keeps the plain code block.
  const plainAt = report.calls.length
  await composer.fill(PLAIN_FENCE_MARKER); await composer.press('Enter')
  await waitForCall('plain-fence', plainAt)
  await page.locator(S.chatHistoryIdle).waitFor()
  const plainCode = rail.locator('.chat-assistant-body pre code.language-not-a-deep-view-lang')
  await plainCode.first().waitFor({ timeout: 15000 })
  assert.equal((await plainCode.first().innerText()).trim(), 'plain fence body')
  assert.equal(await rail.locator('.dvui-title').filter({ hasText: '围栏卡片' }).count(), 1, 'an unregistered fence adds no deep-view card')
  report.checks.push('an unregistered fence language still renders as a plain code block')

  // (a.3) A math view in a deepui fence renders a Mafs plane through the preinstalled client bundle.
  const mathAt = report.calls.length
  await composer.fill(MATH_MARKER); await composer.press('Enter')
  await waitForCall('math-fence', mathAt)
  await page.locator(S.chatHistoryIdle).waitFor()
  await rail.locator('.dvui-title').filter({ hasText: '函数图像' }).first().waitFor({ timeout: 15000 })
  await assertMathCard(rail)
  assert.equal(await rail.locator('.chat-assistant-body pre code.language-deepui').count(), 0, 'a math deepui fence must not fall back to a raw code block')
  await screenshot('05-math-view')
  report.checks.push('a math view in a deepui fence renders the Mafs plane with its readout through the preinstalled plugin')

  // (a.4) A map view mounts the lazy maplibre chunk and renders its canvas, markers and locations.
  const mapAt = report.calls.length
  await composer.fill(MAP_MARKER); await composer.press('Enter')
  await waitForCall('map-fence', mapAt)
  await page.locator(S.chatHistoryIdle).waitFor()
  await rail.locator('.dvui-title').filter({ hasText: '地理位置' }).first().waitFor({ timeout: 15000 })
  await assertMapCard(rail)
  for (let n = 0; n < 50 && !report.mapChunks.some(chunk => chunk.status === 200); n++) await delay(100)
  assert.ok(report.mapChunks.some(chunk => chunk.status === 200), 'the lazy maplibre chunk client.map.js loads with HTTP 200: ' + JSON.stringify(report.mapChunks))
  assert.ok(report.mapChunks.every(chunk => chunk.status === 200), 'every lazy maplibre chunk response succeeds: ' + JSON.stringify(report.mapChunks))
  assert.equal(await rail.locator('.chat-assistant-body pre code.language-deepui').count(), 0, 'a map deepui fence must not fall back to a raw code block')
  await screenshot('06-map-view')
  report.checks.push('a map view in a deepui fence loads its lazy maplibre chunk and renders the canvas, markers and locations')

  // (b) A running ask_view mounts the live deep-view card; answering it resolves the tool and resumes the turn.
  const askAt = report.calls.length
  await composer.fill(ASK_MARKER); await composer.press('Enter')
  await waitForCall('ask-tool', askAt)
  const askTitle = rail.locator('.dvui-title').filter({ hasText: '选择一项' })
  await askTitle.first().waitFor({ timeout: 20000 })
  assert.equal(await page.locator(S.chatHistory).getAttribute('data-running'), 'true', 'the ask_view card mounts while its turn is still running')
  const askOption = rail.locator('.dvui-option').filter({ hasText: '选项甲' })
  await askOption.first().waitFor({ timeout: 10000 })
  await screenshot('02-ask-view-live')
  await askOption.first().click()
  await waitForCall('ask-final', askAt)
  await page.locator(S.chatHistoryIdle).waitFor()
  await rail.getByText('已收到选择并完成。', { exact: true }).first().waitFor({ timeout: 15000 })
  await rail.locator('.dvui-settled-bar').filter({ hasText: '选择一项' }).first().waitFor({ timeout: 15000 })
  assert.match(await rail.locator('.dvui-settled-bar').filter({ hasText: '选择一项' }).first().innerText(), /选项甲/, 'the settled card keeps the chosen answer')
  report.checks.push('a blocking ask_view tool call mounts its live card while running, and choosing an option resumes the turn and settles the card')

  // (b.2) A settled show_view tool result renders its deep-view card from the dshDeepView service.
  const showAt = report.calls.length
  await composer.fill(SHOW_MARKER); await composer.press('Enter')
  await waitForCall('show-tool', showAt)
  await waitForCall('show-final', showAt)
  await page.locator(S.chatHistoryIdle).waitFor()
  await rail.getByText('卡片已展示并完成。', { exact: true }).first().waitFor({ timeout: 15000 })
  const showTitle = rail.locator('.dvui-title').filter({ hasText: '进度卡片' })
  await showTitle.first().waitFor({ timeout: 15000 })
  const showMetric = rail.locator('.dvui-metric').filter({ hasText: '完成度' })
  await showMetric.locator('.dvui-metric-value').filter({ hasText: '80' }).first().waitFor({ timeout: 10000 })
  await screenshot('03-show-view-card')
  report.checks.push('a show_view tool result renders its deep-view card in the editor chat')

  // (c) History reload restores every card from persisted tool results and fences.
  await page.reload()
  await page.locator(S.shell).waitFor({ timeout: 60000 })
  const reloaded = page.locator(S.chatRail)
  await reloaded.locator('.dvui-title').filter({ hasText: '围栏卡片' }).first().waitFor({ timeout: 20000 })
  await reloaded.locator('.dvui-settled-bar').filter({ hasText: '选择一项' }).first().waitFor({ timeout: 20000 })
  await reloaded.locator('.dvui-title').filter({ hasText: '进度卡片' }).first().waitFor({ timeout: 20000 })
  await reloaded.locator('.dvui-title').filter({ hasText: '函数图像' }).first().waitFor({ timeout: 20000 })
  await assertMathCard(reloaded)
  await reloaded.locator('.dvui-title').filter({ hasText: '地理位置' }).first().waitFor({ timeout: 20000 })
  await assertMapCard(reloaded)
  await reloaded.locator('.chat-assistant-body pre code.language-not-a-deep-view-lang').first().waitFor({ timeout: 15000 })
  await screenshot('04-history-reload')
  report.checks.push('reloading history restores the fence card, the answered ask_view card and the settled show_view card')
  report.checks.push('reloading history restores the math card and the map card through the preinstalled plugin')

  assert.equal(report.errors.length, 0, report.errors.join('\n'))
  report.ok = true
} catch (error) {
  report.failure = String(error); process.exitCode = 1
  if (page) {
    await screenshot('failure').catch(() => {})
    await writeFile(resolve(output, 'failure-dom.txt'), await page.locator(S.body).innerText()).catch(() => {})
  }
} finally {
  try { await stop() } catch (error) { report.ok = false; report.failure ??= String(error); process.exitCode = 1 }
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2))
  await writeFile(resolve(output, 'host.log'), logs.join('').replace(/\?token=[A-Za-z0-9._~-]+/g, '?token=<redacted>'))
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks, output, failure: report.failure }))
}
