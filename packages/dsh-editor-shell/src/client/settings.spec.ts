import { describe, expect, it } from 'vitest'
import {
  composeSettingsNavGroups,
  isPluginsEntrySection,
  isPluginsSection,
  normalizeSettingsSection,
  preservePluginsEntrySection,
} from '../model/settings.ts'

describe('application settings navigation', () => {
  it('lists the fixed sections in the spec order with plugin sub-sections', () => {
    const groups = composeSettingsNavGroups(true)
    expect(groups.map(group => group.label)).toEqual([
      'settings.groupWriting',
      'settings.groupApp',
      'settings.plugins',
      'settings.groupMore',
    ])
    expect(groups.flatMap(group => group.items.map(item => item.id))).toEqual([
      'writing', 'models', 'assistant',
      'appearance', 'shortcuts',
      'plugins-installed', 'plugins-discovery', 'connectors', 'mcp',
      'usage', 'about', 'advanced',
    ])
    expect(groups[3]!.items.at(-1)).toMatchObject({ id: 'advanced', warn: true })
  })

  it('keeps settings usable without assistant capabilities', () => {
    const groups = composeSettingsNavGroups(false)
    const ids = groups.flatMap(group => group.items.map(item => item.id))
    expect(ids).toEqual([
      'writing',
      'appearance', 'shortcuts',
      'plugins-installed', 'plugins-discovery', 'connectors', 'mcp',
      'usage', 'about', 'advanced',
    ])
    expect(ids).not.toContain('models')
    expect(ids).not.toContain('assistant')
  })

  it('migrates legacy tab names and stored values to section ids', () => {
    expect(normalizeSettingsSection('general')).toBe('appearance')
    expect(normalizeSettingsSection('plugins')).toBe('plugins-installed')
    expect(normalizeSettingsSection('about')).toBe('about')
    expect(normalizeSettingsSection(undefined)).toBe('writing')
    expect(normalizeSettingsSection('official:plugins.item:x')).toBe('official:plugins.item:x')
  })

  it('classifies plugin sub-sections and dynamic configuration pages', () => {
    expect(isPluginsSection('plugins-installed')).toBe(true)
    expect(isPluginsSection('plugins-discovery')).toBe(true)
    expect(isPluginsSection('plugin:some-pack')).toBe(true)
    expect(isPluginsSection('official:plugins.item:terminal')).toBe(true)
    expect(isPluginsSection('model:assistant')).toBe(true)
    expect(isPluginsSection('zhihu')).toBe(true)
    expect(isPluginsSection('plugin:custom')).toBe(true)
    expect(isPluginsSection('writing')).toBe(false)
    expect(isPluginsSection('appearance')).toBe(false)
    expect(isPluginsSection('mcp')).toBe(false)
  })

  it('keeps MCP servers when the plugins entry is closed and reopened', () => {
    expect(isPluginsEntrySection('mcp')).toBe(true)
    expect(isPluginsEntrySection('plugins-installed')).toBe(true)
    expect(isPluginsEntrySection('plugins-discovery')).toBe(true)
    expect(isPluginsEntrySection('plugin:custom')).toBe(true)
    expect(isPluginsEntrySection('writing')).toBe(false)
    expect(preservePluginsEntrySection('mcp')).toBe('mcp')
    expect(preservePluginsEntrySection('plugins-discovery')).toBe('plugins-discovery')
    expect(preservePluginsEntrySection('official:plugins.item:terminal')).toBe('official:plugins.item:terminal')
    expect(preservePluginsEntrySection('writing')).toBe('plugins-installed')
    expect(preservePluginsEntrySection('appearance')).toBe('plugins-installed')
  })
})
