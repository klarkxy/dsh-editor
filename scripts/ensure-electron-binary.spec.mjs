import { afterEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronPlatformPath, ensureElectronBinary } from './ensure-electron-binary.mjs'

const dirs = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
})

describe('ensureElectronBinary', () => {
  it('resolves platform executable paths', () => {
    expect(electronPlatformPath('win32')).toBe('electron.exe')
    expect(electronPlatformPath('darwin')).toBe('Electron.app/Contents/MacOS/Electron')
    expect(electronPlatformPath('linux')).toBe('electron')
    expect(() => electronPlatformPath('sunos')).toThrow(/not available/)
  })

  it('repairs missing path.txt without redownloading when dist already matches version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ensure-electron-repair-'))
    dirs.push(root)
    await mkdir(join(root, 'dist'), { recursive: true })
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'electron', version: '42.11.8' }))
    await writeFile(join(root, 'dist', 'version'), 'v42.11.8')
    await writeFile(join(root, 'dist', 'electron.exe'), 'exe')
    let downloadCalls = 0
    const executable = await ensureElectronBinary(root, {
      electronPackageDir: root,
      platform: 'win32',
      arch: 'x64',
      log: () => {},
      downloadArtifact: async () => {
        downloadCalls += 1
        return ''
      },
    })
    expect(downloadCalls).toBe(0)
    expect(executable).toBe(join(root, 'dist', 'electron.exe'))
    expect(await readFile(join(root, 'path.txt'), 'utf8')).toBe('electron.exe')
  })

  it('downloads using electron_config_cache and checksums, extracts into dist, and writes path.txt', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ensure-electron-extract-'))
    dirs.push(root)
    const checksums = { 'electron-v42.11.8-win32-x64.zip': 'abc123' }
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'electron', version: '42.11.8' }))
    await writeFile(join(root, 'checksums.json'), JSON.stringify(checksums))
    let receivedDownloadOptions
    const executable = await ensureElectronBinary(root, {
      electronPackageDir: root,
      platform: 'win32',
      arch: 'x64',
      env: { electron_config_cache: 'H:\\Caches\\electron' },
      log: () => {},
      downloadArtifact: async (opts) => {
        receivedDownloadOptions = opts
        return join(root, 'fake.zip')
      },
      extractZip: async (_zipPath, stageDir) => {
        await writeFile(join(stageDir, 'electron.exe'), 'binary')
        await writeFile(join(stageDir, 'version'), 'v42.11.8')
        await writeFile(join(stageDir, 'electron.d.ts'), 'declare module "electron" {}')
      },
    })
    expect(receivedDownloadOptions).toEqual({
      version: '42.11.8',
      artifactName: 'electron',
      force: false,
      cacheRoot: 'H:\\Caches\\electron',
      checksums,
      platform: 'win32',
      arch: 'x64',
    })
    expect(executable).toBe(join(root, 'dist', 'electron.exe'))
    expect(await readFile(join(root, 'path.txt'), 'utf8')).toBe('electron.exe')
    expect(await readFile(join(root, 'electron.d.ts'), 'utf8')).toBe('declare module "electron" {}')
    expect(existsSync(join(root, 'dist', 'electron.d.ts'))).toBe(false)
  })

  it('cleans up staging directory and keeps existing dist untouched on extraction failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ensure-electron-fail-'))
    dirs.push(root)
    await mkdir(join(root, 'dist'), { recursive: true })
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'electron', version: '42.11.8' }))
    await writeFile(join(root, 'dist', 'version'), 'v41.0.0')
    await writeFile(join(root, 'dist', 'electron.exe'), 'old')
    await expect(ensureElectronBinary(root, {
      electronPackageDir: root,
      platform: 'win32',
      arch: 'x64',
      env: {},
      log: () => {},
      downloadArtifact: async () => join(root, 'fake.zip'),
      extractZip: async () => {
        throw new Error('corrupted archive')
      },
    })).rejects.toThrow(/corrupted archive/)
    expect(await readFile(join(root, 'dist', 'electron.exe'), 'utf8')).toBe('old')
  })
})
