import { describe, expect, it } from 'vitest'
import { createFirstCompileTracker, firstCompilePattern, isLeftoverDevCommand, planWatcherWaves } from './dev-process.mjs'

const root = 'D:\\0 code\\dsh-editor'

describe('leftover dev process matching', () => {
  it('matches this repo\'s tsdown watchers, Electron main, and DSH runtime', () => {
    expect(isLeftoverDevCommand(`node D:\\0 code\\dsh-editor\\node_modules\\tsdown\\dist\\run.mjs --watch --no-clean`, root)).toBe(true)
    expect(isLeftoverDevCommand('node D:/0 code/dsh-editor/apps/desktop/node_modules/electron/cli.js D:/0 code/dsh-editor/apps/desktop/dist/main.js', root)).toBe(true)
    expect(isLeftoverDevCommand('node D:/0 code/dsh-editor/.dev/desktop-dsh-runtime-0.4.0-rc.1/lib/bin.js --profile dsh-editor', root)).toBe(true)
  })

  it('ignores other commands in this repo and the same tools in another tree', () => {
    expect(isLeftoverDevCommand(`node D:\\0 code\\dsh-editor\\node_modules\\vitest\\dist\\cli.js run`, root)).toBe(false)
    expect(isLeftoverDevCommand('node C:\\other\\project\\node_modules\\tsdown\\dist\\run.mjs --watch', root)).toBe(false)
    expect(isLeftoverDevCommand('', root)).toBe(false)
    expect(isLeftoverDevCommand('node --watch', root)).toBe(false)
  })
})

describe('first compile logs', () => {
  it('waits for wrap-client output on browser packages and tsdown rebuild on host packages', () => {
    expect(firstCompilePattern('dsh-editor-shell', true).test('wrapped dsh-editor-shell -> lib/client.js')).toBe(true)
    expect(firstCompilePattern('dsh-editor-shell', true).test('Rebuilt in 16ms.')).toBe(false)
    expect(firstCompilePattern('dsh-editor-workbench', false).test('\u001b[32mRebuilt in 16ms.\u001b[0m')).toBe(true)
    expect(firstCompilePattern('dsh-editor-workbench', false).test('Build start')).toBe(false)
    expect(firstCompilePattern('dsh-editor-shell', true, true).test('desktop-dev-sync: dsh-editor-shell\n')).toBe(true)
    expect(firstCompilePattern('dsh-editor-workbench', false, true).test('desktop-dev-sync: dsh-editor-workbench')).toBe(true)
    expect(firstCompilePattern('dsh-editor-shell', true, true).test('wrapped dsh-editor-shell -> lib/client.js')).toBe(false)
    expect(firstCompilePattern('dsh-editor-workbench', false, true).test('Rebuilt in 16ms.')).toBe(false)
  })

  it('waits for every configured tsdown entry before reporting a multi-config package ready', () => {
    const tracker = createFirstCompileTracker('dsh-editor-workbench', false, true)
    expect(tracker.push('ℹ config file: tsdown.config.ts\n')).toBe(false)
    expect(tracker.push('\u001b[34mℹ\u001b[0m entry: src/index.ts, src/tools/tools.ts\n')).toBe(false)
    expect(tracker.push('i entry: src/contracts.ts\n')).toBe(false)
    expect(tracker.push('ℹ Build start\n')).toBe(false)
    expect(tracker.expectedCompiles).toBe(2)
    expect(tracker.push('desktop-dev-sync: dsh-editor-work')).toBe(false)
    expect(tracker.push('bench\n')).toBe(false)
    expect(tracker.completedCompiles).toBe(1)
    expect(tracker.push('desktop-dev-sync: dsh-editor-workbench\n')).toBe(true)
    expect(tracker.completedCompiles).toBe(2)
  })

  it('defaults to one expected compile when tsdown prints no entry header', () => {
    const tracker = createFirstCompileTracker('dsh-editor-seats', false, true)
    expect(tracker.push('✔ Rebuilt in 120ms.\n')).toBe(false)
    expect(tracker.push('desktop-dev-sync: dsh-editor-seats\n')).toBe(true)
    expect(tracker.expectedCompiles).toBe(1)
  })

  it('buffers stdout and stderr independently so interleaved chunks never corrupt a sync line', () => {
    const tracker = createFirstCompileTracker('dsh-editor-seats', false, true)
    expect(tracker.push('desktop-dev-sync: dsh-editor-', 'stdout')).toBe(false)
    expect(tracker.push('warning: noisy stderr line\n', 'stderr')).toBe(false)
    expect(tracker.push('seats\n', 'stdout')).toBe(true)
    expect(tracker.completedCompiles).toBe(1)
  })
})

describe('watcher wave planning', () => {
  it('orders leaf dependencies before downstream consumers and respects maxBatchSize', () => {
    const names = [
      'dsh-manuscript',
      'dsh-editor-workbench',
      'dsh-editor-novel-kernel',
      'dsh-editor-shell',
      'dsh-editor-plugins',
      'dsh-editor-cards',
      'dsh-editor-memory-panel',
      'dsh-editor-overview-panel',
      'dsh-editor-seats',
      'dsh-editor-workspace-kit',
    ]
    const deps = {
      'dsh-editor-seats': [],
      'dsh-manuscript': ['dsh-editor-seats'],
      'dsh-editor-cards': ['dsh-editor-seats'],
      'dsh-editor-workspace-kit': ['dsh-manuscript'],
      'dsh-editor-plugins': ['dsh-manuscript', 'dsh-editor-seats'],
      'dsh-editor-workbench': ['dsh-editor-workspace-kit', 'dsh-manuscript'],
      'dsh-editor-novel-kernel': ['dsh-editor-workbench'],
      'dsh-editor-memory-panel': ['dsh-editor-panel-base', 'dsh-editor-seats', 'dsh-editor-workbench'],
      'dsh-editor-overview-panel': ['dsh-editor-panel-base', 'dsh-editor-seats', 'dsh-editor-workbench'],
      'dsh-editor-shell': ['dsh-editor-novel-kernel', 'dsh-editor-seats', 'dsh-editor-workbench', 'dsh-editor-workspace-kit', 'dsh-manuscript'],
    }
    expect(planWatcherWaves(names, deps, 4)).toEqual([
      ['dsh-editor-seats'],
      ['dsh-manuscript', 'dsh-editor-cards'],
      ['dsh-editor-plugins', 'dsh-editor-workspace-kit'],
      ['dsh-editor-workbench'],
      ['dsh-editor-novel-kernel', 'dsh-editor-memory-panel', 'dsh-editor-overview-panel'],
      ['dsh-editor-shell'],
    ])
    expect(planWatcherWaves(['a', 'b', 'c', 'd', 'e'], {}, 2)).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e'],
    ])
  })

  it('falls back cleanly if a cycle exists instead of hanging', () => {
    expect(planWatcherWaves(['a', 'b'], { a: ['b'], b: ['a'] }, 4)).toEqual([['a', 'b']])
  })
})
