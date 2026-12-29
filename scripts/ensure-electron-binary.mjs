/** Ensure the Electron binary and path.txt are materialized without relying on extract-zip. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'

const RM_RETRY = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }
const lockfile = createRequire(import.meta.url)('proper-lockfile')
const LOCK_OPTIONS = {
  realpath: false,
  stale: 120_000,
  update: 5_000,
  retries: {
    retries: 600,
    factor: 1,
    minTimeout: 200,
    maxTimeout: 200,
  },
}

export function electronPlatformPath(platform = process.platform) {
  switch (platform) {
    case 'mas':
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron'
    case 'freebsd':
    case 'openbsd':
    case 'linux':
      return 'electron'
    case 'win32':
      return 'electron.exe'
    default:
      throw new Error(`Electron builds are not available on platform: ${platform}`)
  }
}

async function renameWithWindowsRetry(source, target, platform) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      const retryable = platform === 'win32'
        && (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY')
        && attempt < 5
      if (!retryable) throw error
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50 * (attempt + 1)))
    }
  }
}

async function defaultExtractZip(zipPath, targetDir, platform, env) {
  if (platform === 'win32') {
    // Use Windows' built-in System32 bsdtar instead of extract-zip or PowerShell Expand-Archive:
    // pinning System32 avoids Git's GNU tar on PATH, and passing basename with cwd avoids
    // drive-letter colon misparsing.
    const systemTar = resolve(env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    await new Promise((resolvePromise, reject) => {
      const child = spawn(systemTar, ['-xf', basename(zipPath), '-C', targetDir], {
        cwd: dirname(zipPath),
        stdio: 'inherit',
        windowsHide: true,
      })
      child.on('error', reject)
      child.on('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`tar.exe exited ${code}`)))
    })
    return
  }
  await new Promise((resolvePromise, reject) => {
    const child = spawn('unzip', ['-q', zipPath, '-d', targetDir], { stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`unzip exited ${code}`)))
  })
}

async function isNonEmptyFile(filePath) {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

async function hasMatchingInstall(distDir, executable, version) {
  if (!(await isNonEmptyFile(executable))) return false
  try {
    const installedVersion = (await readFile(join(distDir, 'version'), 'utf8')).trim().replace(/^v/, '')
    return installedVersion === version
  } catch {
    return false
  }
}

async function ensurePathFile(pathFile, platformPath) {
  let recordedPath = ''
  try {
    recordedPath = await readFile(pathFile, 'utf8')
  } catch {
    recordedPath = ''
  }
  if (recordedPath !== platformPath) {
    await writeFile(pathFile, platformPath, 'utf8')
  }
}

async function withElectronInstallLock(electronPackageDir, work) {
  const lockfilePath = join(electronPackageDir, '.ensure-electron.lock')
  const release = await lockfile.lock(electronPackageDir, { ...LOCK_OPTIONS, lockfilePath })
  try {
    return await work()
  } finally {
    await release()
  }
}

export async function ensureElectronBinary(root, options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const env = options.env ?? process.env
  const log = options.log ?? console.log
  const logPrefix = options.logPrefix ?? 'dev:'
  const electronPackageDir = options.electronPackageDir
    ? resolve(options.electronPackageDir)
    : await realpath(resolve(root, 'apps', 'desktop', 'node_modules', 'electron'))
  const pkg = JSON.parse(await readFile(join(electronPackageDir, 'package.json'), 'utf8'))
  const version = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : ''
  if (!version) throw new Error(`Electron package.json is missing version in ${electronPackageDir}`)

  const platformPath = electronPlatformPath(platform)
  const distDir = join(electronPackageDir, 'dist')
  const executable = join(distDir, platformPath)
  const pathFile = join(electronPackageDir, 'path.txt')

  if (await hasMatchingInstall(distDir, executable, version)) {
    await ensurePathFile(pathFile, platformPath)
    return executable
  }

  return await withElectronInstallLock(electronPackageDir, async () => {
    if (await hasMatchingInstall(distDir, executable, version)) {
      await ensurePathFile(pathFile, platformPath)
      return executable
    }

    log(`${logPrefix} Electron binary missing (${executable}); preparing v${version}`)
    const electronRequire = createRequire(join(electronPackageDir, 'install.js'))
    const downloadArtifact = options.downloadArtifact ?? electronRequire('@electron/get').downloadArtifact
    const useRemoteChecksums = Boolean(env.electron_use_remote_checksums || env.npm_config_electron_use_remote_checksums)
    const checksumsPath = join(electronPackageDir, 'checksums.json')
    const checksums = !useRemoteChecksums && existsSync(checksumsPath)
      ? JSON.parse(await readFile(checksumsPath, 'utf8'))
      : undefined

    const zipPath = await downloadArtifact({
      version,
      artifactName: 'electron',
      force: env.force_no_cache === 'true',
      cacheRoot: env.electron_config_cache || undefined,
      checksums,
      platform,
      arch,
    })

    const stageDir = join(electronPackageDir, `.dist.stage-${process.pid}-${randomUUID()}`)
    await mkdir(stageDir, { recursive: true })
    try {
      const extractZip = options.extractZip ?? ((zip, dir) => defaultExtractZip(zip, dir, platform, env))
      await extractZip(zipPath, stageDir)
      const stagedExecutable = join(stageDir, platformPath)
      if (!(await isNonEmptyFile(stagedExecutable))) {
        throw new Error(`Electron binary still missing after extraction: ${stagedExecutable}`)
      }
      const stagedTypeDef = join(stageDir, 'electron.d.ts')
      const hasTypeDef = existsSync(stagedTypeDef)
      await rm(distDir, RM_RETRY)
      await renameWithWindowsRetry(stageDir, distDir, platform)
      if (hasTypeDef) {
        const extractedTypeDef = join(distDir, 'electron.d.ts')
        await rm(join(electronPackageDir, 'electron.d.ts'), { force: true })
        await renameWithWindowsRetry(extractedTypeDef, join(electronPackageDir, 'electron.d.ts'), platform)
      }
      await writeFile(pathFile, platformPath, 'utf8')
    } catch (error) {
      await rm(stageDir, RM_RETRY).catch(() => {})
      throw error
    }

    if (!(await isNonEmptyFile(executable))) {
      throw new Error(`Electron dist still missing after manual download: ${executable}`)
    }
    return executable
  })
}
