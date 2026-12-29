/** Shared matching for leftover `pnpm run dev` processes, watcher waves, and first-compile logs. */

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g
const ENTRY_LINE = /^(?:\S+\s+)?entry:\s+/
const BUILD_START_LINE = /^(?:\S+\s+)?Build start\b/

export function normalizeCommand(value) {
  return String(value ?? '').replaceAll('/', '\\').toLowerCase()
}

export function isLeftoverDevCommand(commandLine, root) {
  const command = normalizeCommand(commandLine)
  const rootKey = normalizeCommand(root)
  if (!command || !rootKey || !command.includes(rootKey)) return false
  if (command.includes('tsdown') && command.includes('--watch')) return true
  if (command.includes('apps\\desktop\\dist\\main.js')) return true
  if (command.includes('desktop-dsh-runtime-0.4.0-rc.1\\lib\\bin.js')) return true
  return false
}

export function firstCompilePattern(packageName, wrapClient, sync) {
  if (sync) return new RegExp(`desktop-dev-sync:\\s+${escapeRegExp(packageName)}(?:\\s|$)`)
  if (wrapClient) return new RegExp(`wrapped\\s+${escapeRegExp(packageName)}\\s+->`)
  return /Rebuilt in \d+ms/
}

/**
 * Group watcher packages into dependency-first topological waves (bounded by maxBatchSize)
 * so leaf libraries finish their initial build before downstream consumers start watching.
 */
export function planWatcherWaves(names, depsByName = {}, maxBatchSize = 4) {
  const limit = Math.max(1, Math.floor(maxBatchSize) || 1)
  const ordered = [...new Set(names)]
  const included = new Set(ordered)
  const depsOf = (name) => {
    const raw = depsByName instanceof Map ? depsByName.get(name) : depsByName?.[name]
    const filtered = new Set()
    for (const dep of raw ?? []) {
      if (dep !== name && included.has(dep)) filtered.add(dep)
    }
    return filtered
  }
  const deps = new Map(ordered.map((name) => [name, depsOf(name)]))
  const remaining = new Set(ordered)
  const placed = new Set()
  const waves = []

  while (remaining.size > 0) {
    const ready = ordered.filter((name) => {
      if (!remaining.has(name)) return false
      for (const dep of deps.get(name)) {
        if (!placed.has(dep)) return false
      }
      return true
    })
    const layer = ready.length > 0 ? ready : ordered.filter((name) => remaining.has(name))
    for (const name of layer) {
      remaining.delete(name)
      placed.add(name)
    }
    for (let offset = 0; offset < layer.length; offset += limit) {
      waves.push(layer.slice(offset, offset + limit))
    }
  }
  return waves
}

/**
 * Track tsdown --watch output for one package, waiting until all configured
 * build entries (one `entry:` line per config before `Build start`) finish
 * their initial compile/sync. Maintains separate partial-line buffers per stream
 * so interleaved stdout/stderr chunks cannot corrupt line matching.
 */
export function createFirstCompileTracker(packageName, wrapClient, sync = true) {
  const pattern = firstCompilePattern(packageName, wrapClient, sync)
  const pendingByStream = new Map()
  let entryCount = 0
  let buildStarted = false
  let compileCount = 0

  function consumeLine(rawLine) {
    const clean = rawLine.replace(ANSI_ESCAPE, '').trim()
    if (!clean) return
    if (!buildStarted) {
      if (ENTRY_LINE.test(clean)) {
        entryCount += 1
        return
      }
      if (BUILD_START_LINE.test(clean)) {
        buildStarted = true
        return
      }
    }
    if (pattern.test(clean)) {
      buildStarted = true
      compileCount += 1
    }
  }

  return {
    push(chunk, stream = 'stdout') {
      const pending = (pendingByStream.get(stream) ?? '') + String(chunk)
      const lines = pending.split(/\r?\n/)
      pendingByStream.set(stream, lines.pop() ?? '')
      for (const line of lines) consumeLine(line)
      return compileCount >= Math.max(1, entryCount)
    },
    get expectedCompiles() {
      return Math.max(1, entryCount)
    },
    get completedCompiles() {
      return compileCount
    },
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
