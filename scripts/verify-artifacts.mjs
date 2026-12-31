import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PUBLIC_PLUGIN_PACKAGES, workspacePackageDir } from './desktop-compositions.mjs'
import { loadPluginManifests } from './plugin-manifest.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packDir = path.join(root, '.pack')
const pluginManifests = loadPluginManifests(root)
const packageNames = PUBLIC_PLUGIN_PACKAGES
const desktopOnlyNames = pluginManifests.filter((item) => item.visibility === 'desktop').map((item) => item.name)

function expectedEntries(name) {
  const dir = workspacePackageDir(name)
  const files = readManifest(name).files
  const packedWholeLib = Array.isArray(files) && files.includes('lib')
  const output = fs.readdirSync(path.join(dir, 'lib')).filter(file =>
    /\.(?:js|js\.map|d\.ts)$/.test(file) || (packedWholeLib && /\.cjs(?:\.map)?$/.test(file))
  )
  if (name === 'dsh-manuscript') output.push('client-editor-core.cjs')
  const localizedReadme = files?.includes('docs/README.zh-CN.md') ? ['package/docs/README.zh-CN.md'] : []
  const icons = files?.includes('icon.svg') ? ['package/icon.svg'] : []
  const locales = files?.includes('locale/*.json')
    ? fs.readdirSync(path.join(dir, 'locale')).filter(file => file.endsWith('.json')).map(file => 'package/locale/' + file)
    : []
  const expected = ['package/LICENSE', 'package/README.md', ...localizedReadme, ...icons, ...locales, 'package/cordis.patch.yml', 'package/package.json', ...output.map(file => 'package/lib/' + file)]
  // Root-level files declared by the package's own `files` field (for example
  // an English README or NOTICE) belong to the tarball as well.
  const declaredRootFiles = Array.isArray(files)
    ? files.filter(file => typeof file === 'string' && !file.includes('/') && !file.includes('*')
      && fs.existsSync(path.join(dir, file)) && fs.statSync(path.join(dir, file)).isFile())
    : []
  for (const file of declaredRootFiles) {
    const entry = 'package/' + file
    if (!expected.includes(entry)) expected.push(entry)
  }
  return expected
}

function readManifest(name) {
  return JSON.parse(fs.readFileSync(path.join(workspacePackageDir(name), 'package.json'), 'utf8'))
}

function tar(args) {
  const result = spawnSync('tar', args, {
    cwd: packDir,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    const detail = result.stderr || result.error?.message || `tar ${args.join(' ')} failed`
    throw new Error(result.error?.code ? `${detail} (${result.error.code})` : detail)
  }
  return result.stdout
}

function git(args) {
  const result = spawnSync('git', ['-c', `safe.directory=${root.replaceAll('\\', '/')}`, ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`)
  return result.stdout.trim()
}

function assertExact(label, actual, expected) {
  const left = [...actual].sort()
  const right = [...expected].sort()
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    throw new Error(`${label} mismatch\nactual: ${left.join(', ')}\nexpected: ${right.join(', ')}`)
  }
}

const manifests = Object.fromEntries(packageNames.map((name) => [name, readManifest(name)]))
const expectedTarballs = packageNames.map((name) => `${name.replace(/^@/, '').replaceAll('/', '-')}-${manifests[name].version}.tgz`)
const actualTarballs = fs.readdirSync(packDir).filter((name) => name.endsWith('.tgz'))
assertExact('tarball set', actualTarballs, expectedTarballs)

const artifacts = []
for (const name of packageNames) {
  const filename = `${name.replace(/^@/, '').replaceAll('/', '-')}-${manifests[name].version}.tgz`
  const absolute = path.join(packDir, filename)
  const entries = tar(['-tf', filename]).trim().split(/\r?\n/).filter(Boolean)
  assertExact(`${name} archive contents`, entries, expectedEntries(name))

  const packageJson = JSON.parse(tar(['-xOf', filename, 'package/package.json']))
  if (packageJson.name !== name || packageJson.version !== manifests[name].version) {
    throw new Error(`${name} packed manifest identity mismatch`)
  }
  if (packageJson.dsh?.bundle?.patch !== './cordis.patch.yml') {
    throw new Error(`${name} does not declare its DSH bundle patch`)
  }

  for (const value of Object.values(packageJson.exports ?? {})) {
    const targets = typeof value === 'string' ? [value] : Object.values(value)
    for (const target of targets) {
      if (typeof target === 'string' && target.startsWith('./')) {
        const expected = 'package/' + target.slice(2)
        const present = target.includes('*')
          ? entries.some(entry => entry.startsWith(expected.slice(0, expected.indexOf('*'))) && entry.endsWith(expected.slice(expected.indexOf('*') + 1)))
          : entries.includes(expected)
        if (!present) throw new Error(`${name} exports a missing file: ${target}`)
      }
    }
  }
  if (Object.values(packageJson.dependencies ?? {}).some(version => version.startsWith('workspace:'))) {
    throw new Error(`${name} contains unresolved workspace runtime dependencies`)
  }
  const codeEntries = entries.filter((entry) => /package\/lib\/.*\.(?:js|cjs)$/.test(entry))
  const code = codeEntries.map((entry) => tar(['-xOf', filename, entry])).join('\n')
  for (const entry of codeEntries.filter(file => /client(?:\.inner)?\.(?:js|cjs)$/.test(file))) {
    const browserCode = tar(['-xOf', filename, entry])
    if (/(?:require\(|from\s+)["']@klarkxy\/dsh-(?:ai-services|model-center|memory|self-improvement|fusion)(?:\/|["'])/.test(browserCode)) {
      throw new Error(name + ' client must not import a retired plugin: ' + entry)
    }
  }
  const runtimeForbidden = name === 'dsh-manuscript'
    ? ['proposal.list', 'proposal.accept', 'proposal.reject']
    : [
      ...desktopOnlyNames.filter((item) => item !== name),
      ...(name === '@klarkxy/dsh-zhihu' ? ['dsh-manuscript'] : []),
    ]
  for (const token of runtimeForbidden) {
    if (code.includes(token)) throw new Error(`${name} packed code contains forbidden coupling: ${token}`)
  }
  if (name === 'dsh-manuscript') {
    const archiveText = entries.map((entry) => tar(['-xOf', filename, entry])).join('\n')
    const archiveForbidden = [
      ...desktopOnlyNames.filter((item) => item === 'dsh-editor-workbench' || item === 'dsh-editor-novel-kernel'),
      '/dsh-editor-workbench',
      'novel_knowledge',
      'novel_propose',
      'novel-knowledge',
      'node:fs',
    ]
    for (const token of archiveForbidden) {
      if (archiveText.includes(token)) throw new Error(`${name} tarball contains private implementation token: ${token}`)
    }
  }

  const bytes = fs.readFileSync(absolute)
  artifacts.push({
    name,
    version: manifests[name].version,
    filename,
    bytes: bytes.byteLength,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  })
}

const releaseManifest = {
  schemaVersion: 1,
  source: {
    revision: git(['rev-parse', 'HEAD']),
    dirty: Boolean(git(['status', '--porcelain', '--untracked-files=normal'])),
  },
  compatibility: {
    dsh: '0.4.0-rc.1',
    node: '>=22',
    pnpm: '10.14.0',
  },
  artifacts,
}

fs.writeFileSync(
  path.join(packDir, 'release-manifest.json'),
  `${JSON.stringify(releaseManifest, null, 2)}\n`,
  'utf8',
)
fs.writeFileSync(
  path.join(packDir, 'SHA256SUMS'),
  `${artifacts.map((item) => `${item.sha256}  ${item.filename}`).join('\n')}\n`,
  'utf8',
)

console.log(`verified ${artifacts.length} artifacts`)
for (const artifact of artifacts) console.log(`${artifact.sha256}  ${artifact.filename}`)
