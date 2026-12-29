import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectNativePackageManifest } from './native-package-artifacts.mjs'
import { packageCopyFilter } from './package-copy.mjs'
import {
  applyDistributionManifestFacets,
  desktopComposition,
  materializedRuntimePackageNames,
  workspacePackageDir,
} from './desktop-compositions.mjs'
import { clientPackages, compositionInstallNames, loadPluginManifests } from './plugin-manifest.mjs'
import { externalPluginPins } from './external-plugins.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wrapClientScript = resolve(repoRoot, 'scripts', 'wrap-client.mjs')
const PROFILE_MARKER = '.dsh-editor-owner.json'
const lockfile = createRequire(import.meta.url)('proper-lockfile')
const COPY_RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }
const SYNC_LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  update: 1_000,
  retries: {
    retries: 600,
    factor: 1,
    minTimeout: 100,
    maxTimeout: 100,
  },
}

function packagePath(root, name) {
  return resolve(root, ...String(name).split('/'))
}

function isInside(root, path) {
  const from = resolve(root)
  const to = resolve(path)
  const rel = relative(from, to).replaceAll('\\', '/')
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

function assertPackageName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('usage: sync-desktop-dev-package.mjs <package-name>')
  if (name.includes('\\') || name.includes('..') || name.startsWith('/') || name.includes('\0')) {
    throw new Error(`invalid package name: ${name}`)
  }
}

async function isOwnedProfile(profilePath) {
  try {
    const marker = JSON.parse(await readFile(join(profilePath, PROFILE_MARKER), 'utf8'))
    return marker?.app === 'dsh-editor' && marker.schema === 1
  } catch {
    return false
  }
}

function baselineSpec(name) {
  return `link:./bundled-packages/node_modules/${name}`
}

function isDistributionSpec(spec, name) {
  return spec === baselineSpec(name) || spec === `file:./bundled-packages/node_modules/${name}`
}

async function readNativeSpec(profileRoot, name) {
  try {
    const manifest = JSON.parse(await readFile(join(profileRoot, 'package.json'), 'utf8'))
    const spec = manifest?.dependencies?.[name]
    return typeof spec === 'string' ? spec : undefined
  } catch {
    return undefined
  }
}

async function isSafePackageDest(dest, treeRoot) {
  if (!isInside(treeRoot, dest) || resolve(dest) === resolve(treeRoot)) return false
  if (!existsSync(dest)) return true
  const info = await lstat(dest)
  if (info.isSymbolicLink()) {
    let target
    try { target = await realpath(dest) } catch { return false }
    return isInside(treeRoot, target)
  }
  return info.isDirectory()
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

function entryKey(name) {
  return CASE_INSENSITIVE_FS ? name.toLowerCase() : name
}

async function lstatOrNull(targetPath) {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function renameReplace(tempPath, destPath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tempPath, destPath)
      return true
    } catch (error) {
      if (error?.code === 'EXDEV') return false
      const retryable = process.platform === 'win32'
        && (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY')
        && attempt < 4
      if (!retryable) {
        if (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY')) {
          return false
        }
        throw error
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25 * (attempt + 1)))
    }
  }
}

async function writeFileIfChanged(destPath, nextContent, stagingRoot) {
  const next = Buffer.isBuffer(nextContent) ? nextContent : Buffer.from(nextContent)
  const info = await lstatOrNull(destPath)
  if (info) {
    if (info.isSymbolicLink() || info.isDirectory()) {
      await rm(destPath, COPY_RM)
    } else {
      try {
        const existing = await readFile(destPath)
        if (existing.equals(next)) return
      } catch {
        // Fall through to write if reading failed.
      }
    }
  }
  await mkdir(dirname(destPath), { recursive: true })
  if (stagingRoot) {
    await mkdir(stagingRoot, { recursive: true })
    const tempPath = join(stagingRoot, `file-${process.pid}-${randomUUID()}`)
    try {
      await writeFile(tempPath, next)
      const replaced = await renameReplace(tempPath, destPath)
      if (replaced) return
    } finally {
      await rm(tempPath, { force: true }).catch(() => {})
    }
  }
  await writeFile(destPath, next)
}

/**
 * Update a shipped artifact directory in place without deleting continuing
 * files first, so concurrent readers (e.g., Electron staging desktop-profile-template)
 * never see a missing directory or ENOENT on unchanged/rebuilt files.
 */
async function syncDirectoryInPlace(sourceDir, destDir, filter, stagingRoot) {
  const info = await lstatOrNull(destDir)
  if (info && (info.isSymbolicLink() || !info.isDirectory())) {
    await rm(destDir, COPY_RM)
  }
  await mkdir(destDir, { recursive: true })
  const existingByKey = new Map()
  for (const entry of await readdir(destDir, { withFileTypes: true })) {
    existingByKey.set(entryKey(entry.name), entry.name)
  }
  const desiredKeys = new Set()
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    const from = join(sourceDir, entry.name)
    if (filter && !filter(from)) continue
    const key = entryKey(entry.name)
    desiredKeys.add(key)
    const to = join(destDir, entry.name)
    const existingName = existingByKey.get(key)
    if (existingName && existingName !== entry.name) {
      await rename(join(destDir, existingName), to)
      existingByKey.set(key, entry.name)
    }
    const srcStat = await stat(from)
    if (srcStat.isDirectory()) {
      await syncDirectoryInPlace(from, to, filter, stagingRoot)
    } else {
      await writeFileIfChanged(to, await readFile(from), stagingRoot)
    }
  }
  for (const entry of await readdir(destDir, { withFileTypes: true })) {
    if (!desiredKeys.has(entryKey(entry.name))) {
      await rm(join(destDir, entry.name), COPY_RM)
    }
  }
}

async function copyShipped(source, dest, stagingRoot) {
  const lib = join(source, 'lib')
  if (!existsSync(lib)) throw new Error(`Missing artifact: ${lib}`)
  await mkdir(dest, { recursive: true })
  await syncDirectoryInPlace(lib, join(dest, 'lib'), packageCopyFilter(lib, { omitMaps: true }), stagingRoot)
  for (const extra of ['cordis.patch.yml', 'resources']) {
    const from = join(source, extra)
    if (!existsSync(from)) continue
    const to = join(dest, extra)
    const info = await stat(from)
    if (info.isDirectory()) {
      await syncDirectoryInPlace(from, to, packageCopyFilter(from, { omitMaps: true }), stagingRoot)
    } else {
      await writeFileIfChanged(to, await readFile(from), stagingRoot)
    }
  }
}

function packageSyncLockPath(root, name) {
  return join(root, '.dev', 'desktop-sync-locks', encodeURIComponent(name))
}

async function withPackageSyncLock(root, name, work) {
  const lockfilePath = packageSyncLockPath(root, name)
  await mkdir(dirname(lockfilePath), { recursive: true })
  const release = await lockfile.lock(lockfilePath, { ...SYNC_LOCK_OPTIONS, lockfilePath })
  try {
    return await work()
  } finally {
    await release()
  }
}

async function runWrapClient(name, cwd) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [wrapClientScript, name], {
      cwd,
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('exit', (code) => (
      code === 0 ? resolvePromise() : reject(new Error(`wrap-client ${name} exited ${code}`))
    ))
  })
}

async function artifactMaps(treeRoot, composition, runtimeRoot) {
  const names = compositionInstallNames(composition)
  const appNames = new Set(names)
  const bundledRoot = resolve(treeRoot, 'bundled-packages', 'node_modules')
  const artifacts = Object.fromEntries(names.map((item) => [item, packagePath(bundledRoot, item)]))
  const runtimes = {}
  for (const item of await materializedRuntimePackageNames(runtimeRoot)) {
    if (appNames.has(item)) continue
    runtimes[item] = packagePath(resolve(treeRoot, 'runtime-links', 'node_modules'), item)
  }
  return { artifacts, runtimes, bundledRoot }
}

async function writeProjected(name, source, dest, artifacts, runtimes, stagingRoot) {
  const projected = await projectNativePackageManifest({ source, destination: dest, artifacts, runtimes })
  const faceted = applyDistributionManifestFacets(name, projected)
  await writeFileIfChanged(join(dest, 'package.json'), `${JSON.stringify(faceted, null, 2)}\n`, stagingRoot)
}

async function syncPackageTree(name, source, treeRoot, runtimeRoot, composition, { createModules, honorNativeSpec, stagingRoot }) {
  const { artifacts, runtimes, bundledRoot } = await artifactMaps(treeRoot, composition, runtimeRoot)
  const bundledDest = packagePath(bundledRoot, name)
  if (await isSafePackageDest(bundledDest, bundledRoot)) {
    await mkdir(dirname(bundledDest), { recursive: true })
    await copyShipped(source, bundledDest, stagingRoot)
    await writeProjected(name, source, bundledDest, artifacts, runtimes, stagingRoot)
  }
  const modulesRoot = resolve(treeRoot, 'node_modules')
  const modulesDest = packagePath(modulesRoot, name)
  const spec = honorNativeSpec ? await readNativeSpec(treeRoot, name) : undefined
  const overridden = honorNativeSpec && composition.packages.includes(name) && spec !== undefined && !isDistributionSpec(spec, name)
  const missing = !createModules && !existsSync(modulesDest)
  if (overridden || missing) return
  if (!(await isSafePackageDest(modulesDest, modulesRoot))) return
  if (existsSync(modulesDest) && (await lstat(modulesDest)).isSymbolicLink()) return
  await mkdir(dirname(modulesDest), { recursive: true })
  await copyShipped(source, modulesDest, stagingRoot)
  await writeProjected(name, source, modulesDest, artifacts, runtimes, stagingRoot)
}

/**
 * Copy one selected workspace package's compiled output into the retained
 * desktop-dev artifact trees. Does not rewrite native root manifests, locks,
 * profile-config, or unowned/removed live modules.
 */
export async function syncDesktopDevPackage(name, options = {}) {
  assertPackageName(name)
  const root = resolve(options.root ?? repoRoot)
  const composition = options.composition ?? await desktopComposition()
  if (!compositionInstallNames(composition).includes(name)) {
    throw new Error(`package ${name} is not in the selected composition`)
  }
  if (name in externalPluginPins(root)) {
    throw new Error(`package ${name} is not a local workspace watcher`)
  }
  const source = resolve(options.source ?? workspacePackageDir(name))
  if (!options.source && resolve(source) !== resolve(workspacePackageDir(name))) {
    throw new Error(`package ${name} source is not the workspace package directory`)
  }
  if (!existsSync(join(source, 'package.json'))) throw new Error(`Missing artifact: ${join(source, 'package.json')}`)
  const wrap = options.wrapClient ?? clientPackages(loadPluginManifests(root)).includes(name)
  const runtimeRoot = resolve(options.runtimeRoot ?? join(root, '.dev', 'desktop-dsh-runtime-0.4.0-rc.1'))
  const templateRoot = resolve(options.templateRoot ?? join(root, '.dev', 'desktop-profile-template'))
  if (!existsSync(templateRoot)) throw new Error(`desktop profile template is missing: ${templateRoot}`)
  const profileRoot = resolve(options.profileRoot ?? join(root, '.dev', 'desktop-home', 'profiles', 'dsh-editor'))
  const stagingRoot = join(root, '.dev', 'desktop-sync-tmp')
  await withPackageSyncLock(root, name, async () => {
    if (wrap) await runWrapClient(name, source)
    await syncPackageTree(name, source, templateRoot, runtimeRoot, composition, { createModules: true, honorNativeSpec: false, stagingRoot })
    if (existsSync(profileRoot) && await isOwnedProfile(profileRoot)) {
      await syncPackageTree(name, source, profileRoot, runtimeRoot, composition, { createModules: false, honorNativeSpec: true, stagingRoot })
    }
  })
  console.log(`desktop-dev-sync: ${name}`)
}

function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(entry).toLowerCase()
  } catch {
    return false
  }
}

if (isDirectRun()) {
  await syncDesktopDevPackage(process.argv[2])
}
