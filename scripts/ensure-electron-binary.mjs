/** Ensure the Electron binary and path.txt are materialized without relying on extract-zip. */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'

const RM_RETRY = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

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
  const versionFile = join(distDir, 'version')

  let installedVersion
  if (existsSync(versionFile)) {
    try {
      installedVersion = (await readFile(versionFile, 'utf8')).trim().replace(/^v/, '')
    } catch {
      installedVersion = undefined
    }
  }
  if (existsSync(executable) && (installedVersion === undefined || installedVersion === version)) {
    let recordedPath = ''
    try {
      recordedPath = await readFile(pathFile, 'utf8')
    } catch {
      recordedPath = ''
    }
    if (recordedPath !== platformPath) {
      await writeFile(pathFile, platformPath, 'utf8')
    }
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
    const stagedTypeDef = join(stageDir, 'electron.d.ts')
    if (existsSync(stagedTypeDef)) {
      await rm(join(electronPackageDir, 'electron.d.ts'), { force: true })
      await renameWithWindowsRetry(stagedTypeDef, join(electronPackageDir, 'electron.d.ts'), platform)
    }
    const stagedExecutable = join(stageDir, platformPath)
    if (!existsSync(stagedExecutable)) {
      throw new Error(`Electron binary still missing after extraction: ${stagedExecutable}`)
    }
    await rm(distDir, RM_RETRY)
    await renameWithWindowsRetry(stageDir, distDir, platform)
    await writeFile(pathFile, platformPath, 'utf8')
  } catch (error) {
    await rm(stageDir, RM_RETRY).catch(() => {})
    throw error
  }

  if (!existsSync(executable)) {
    throw new Error(`Electron dist still missing after manual download: ${executable}`)
  }
  return executable
}
