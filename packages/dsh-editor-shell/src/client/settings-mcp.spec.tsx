import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../ui/index.ts'
import { resetLocaleForTests, setLocale, t } from '../i18n/index.ts'
import type { McpManagedServerStatus, McpProbeResult } from '../dsh-compat.ts'
import type { McpServerRow, McpSnapshot } from './settings-mcp-store.ts'
import { emptyMcpFormDraft } from './settings-mcp-store.ts'
import { McpServerFormDialog, McpServerRowView, McpSettingsContent, statusPresentation } from './settings-mcp.tsx'

afterEach(() => {
  resetLocaleForTests()
})

function makeSnapshot(overrides: Partial<McpSnapshot> = {}): McpSnapshot {
  return {
    status: 'ready',
    refreshing: false,
    error: null,
    managerAvailable: true,
    watchError: null,
    writable: true,
    namespace: { ns: 'mcp-manager', revision: 1, value: { servers: {} }, user: {}, base: {} },
    views: [],
    rows: [],
    ...overrides,
  }
}

function makeRow(overrides: Partial<McpServerRow> = {}): McpServerRow {
  return {
    name: 'filesystem',
    source: 'user',
    configured: true,
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@mcp/fs'], enabled: true },
    status: { state: 'connected', toolCount: 5, connectedAt: 1000 },
    removable: true,
    editable: true,
    controllable: true,
    ...overrides,
  }
}

function render(node: ReactNode): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, node))
}

describe('MCP settings UI', () => {
  it('maps every McpManagedServerStatus state to accessible text and tone', () => {
    expect(statusPresentation({ state: 'connected', toolCount: 1, connectedAt: 1 })).toEqual({
      tone: 'success',
      label: t('mcp.statusConnectedOne'),
    })
    expect(statusPresentation({ state: 'connected', toolCount: 3, connectedAt: 1 })).toEqual({
      tone: 'success',
      label: t('mcp.statusConnected', { count: 3 }),
    })
    expect(statusPresentation({ state: 'connecting', attempt: 0 })).toMatchObject({
      tone: 'accent',
      spinning: true,
      label: t('mcp.statusConnecting'),
    })
    expect(statusPresentation({
      state: 'reconnecting',
      attempt: 2,
      maxAttempts: 10,
      nextRetryAtMs: 5000,
      lastError: 'ECONNREFUSED',
    })).toMatchObject({
      tone: 'warning',
      spinning: true,
      detail: 'ECONNREFUSED',
    })
    expect(statusPresentation({ state: 'waiting-credentials', lastError: 'missing TOKEN' })).toMatchObject({
      tone: 'warning',
      detail: 'missing TOKEN',
    })
    expect(statusPresentation({
      state: 'waiting-authorization',
      reason: 'expired',
      lastError: 'Token expired',
    })).toEqual({
      tone: 'warning',
      label: t('mcp.statusWaitingAuthorization'),
      detail: 'Token expired (expired)',
    })
    expect(statusPresentation({ state: 'waiting-authorization', reason: 'missing' })).toEqual({
      tone: 'warning',
      label: t('mcp.statusWaitingAuthorization'),
      detail: `${t('mcp.statusWaitingAuthorizationHint')} (missing)`,
    })
    expect(statusPresentation({ state: 'waiting-authorization' })).toEqual({
      tone: 'warning',
      label: t('mcp.statusWaitingAuthorization'),
      detail: t('mcp.statusWaitingAuthorizationHint'),
    })
    expect(statusPresentation(
      { state: 'waiting-authorization', reason: 'rejected' },
      { id: 'att-1', phase: 'failed', lastError: 'OAuth rejected' },
    )).toEqual({
      tone: 'warning',
      label: t('mcp.statusWaitingAuthorization'),
      detail: 'OAuth rejected (rejected)',
    })
    expect(statusPresentation({ state: 'future-state', lastError: 'boom' } as unknown as McpManagedServerStatus)).toEqual({
      tone: 'neutral',
      label: t('mcp.statusUnknown'),
      detail: 'boom',
    })
    expect(statusPresentation({ state: 'paused' } as unknown as McpManagedServerStatus)).toEqual({
      tone: 'neutral',
      label: t('mcp.statusUnknown'),
      detail: 'paused',
    })
    expect(statusPresentation({ state: 'disabled' })).toEqual({
      tone: 'neutral',
      label: t('mcp.statusDisabled'),
    })
    expect(statusPresentation({ state: 'failed', reason: 'load', lastError: 'spawn ENOENT' })).toEqual({
      tone: 'danger',
      label: t('mcp.statusFailedLoad'),
      detail: 'spawn ENOENT',
    })
    expect(statusPresentation({
      state: 'failed',
      reason: 'cleanup',
      result: { closeConfirmed: false },
    })).toEqual({
      tone: 'danger',
      label: t('mcp.statusFailedCleanup'),
      detail: t('mcp.cleanupUnconfirmed'),
    })
  })

  it('renders loading, error, unavailable, read-only, and empty states', () => {
    const loadingHtml = render(createElement(McpSettingsContent, {
      snapshot: makeSnapshot({ status: 'loading' }),
      actionNote: null,
      togglingName: null,
      probingName: null,
      restartingName: null,
      probeOutcomes: new Map(),
      onRetry() {},
      onAdd() {},
      onEdit() {},
      onDelete() {},
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onDismissProbe() {},
      onDismissNote() {},
    }))
    expect(loadingHtml).toContain('dsh-mcp-section')
    expect(loadingHtml).toContain(t('common.loading'))

    const errorHtml = render(createElement(McpSettingsContent, {
      snapshot: makeSnapshot({ status: 'error', error: 'bridge offline' }),
      actionNote: null,
      togglingName: null,
      probingName: null,
      restartingName: null,
      probeOutcomes: new Map(),
      onRetry() {},
      onAdd() {},
      onEdit() {},
      onDelete() {},
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onDismissProbe() {},
      onDismissNote() {},
    }))
    expect(errorHtml).toContain('bridge offline')
    expect(errorHtml).toContain(t('common.retry'))

    const emptyUnavailableHtml = render(createElement(McpSettingsContent, {
      snapshot: makeSnapshot({ managerAvailable: false, writable: false }),
      actionNote: null,
      togglingName: null,
      probingName: null,
      restartingName: null,
      probeOutcomes: new Map(),
      onRetry() {},
      onAdd() {},
      onEdit() {},
      onDelete() {},
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onDismissProbe() {},
      onDismissNote() {},
    }))
    expect(emptyUnavailableHtml).toContain('dsh-mcp-unavailable')
    expect(emptyUnavailableHtml).toContain(t('mcp.readOnly'))
    expect(emptyUnavailableHtml).toContain(t('mcp.emptyTitle'))
    expect(emptyUnavailableHtml).not.toContain('dsh-mcp-add')
  })

  it('renders user, plugin, and retained rows with probe results and English locale', () => {
    const userRow = makeRow()
    const pluginRow = makeRow({
      name: 'plugin-tools',
      source: 'plugin',
      config: undefined,
      removable: false,
      editable: false,
      controllable: true,
      status: { state: 'connecting', attempt: 1 },
    })
    const retainedRow = makeRow({
      name: 'old-server',
      source: 'retained',
      configured: false,
      config: undefined,
      removable: false,
      editable: false,
      controllable: false,
      status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: 'timeout' } },
    })
    const probeOutcomes = new Map<string, { ok: true; result: McpProbeResult } | { ok: false; message: string }>([
      ['filesystem', {
        ok: true,
        result: {
          ok: true,
          serverInfo: { name: 'fs-srv', version: '1.2.0' },
          toolNames: ['read_file', 'list_dir'],
          truncated: false,
          durationMs: 38,
          closeConfirmed: true,
        },
      }],
    ])

    const html = render(createElement(McpSettingsContent, {
      snapshot: makeSnapshot({ rows: [userRow, pluginRow, retainedRow] }),
      actionNote: null,
      togglingName: null,
      probingName: null,
      restartingName: null,
      probeOutcomes,
      onRetry() {},
      onAdd() {},
      onEdit() {},
      onDelete() {},
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onDismissProbe() {},
      onDismissNote() {},
    }))

    expect(html).toContain('dsh-mcp-row-filesystem')
    expect(html).toContain('npx -y @mcp/fs')
    expect(html).toContain('read_file, list_dir')
    expect(html).toContain('fs-srv 1.2.0')
    expect(html).toContain('dsh-mcp-probe-filesystem')
    expect(html).toContain('dsh-mcp-restart-filesystem')
    expect(html).toContain('dsh-mcp-edit-filesystem')
    expect(html).toContain('dsh-mcp-delete-filesystem')
    expect(html).toContain('dsh-mcp-toggle-filesystem')

    expect(html).toContain('dsh-mcp-row-plugin-tools')
    expect(html).toContain(t('mcp.sourcePlugin'))
    expect(html).not.toContain('dsh-mcp-edit-plugin-tools')
    expect(html).not.toContain('dsh-mcp-delete-plugin-tools')

    expect(html).toContain('dsh-mcp-row-old-server')
    expect(html).toContain(t('mcp.sourceRetained'))
    expect(html).toContain('timeout')
    expect(html).not.toContain('dsh-mcp-probe-old-server')

    setLocale('en')
    const enHtml = render(createElement(McpServerRowView, {
      row: makeRow({
        name: 'remote-api',
        config: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', enabled: false },
        status: { state: 'disabled' },
      }),
      toggling: false,
      probing: false,
      restarting: false,
      probeOutcome: {
        ok: true,
        result: { ok: false, stage: 'connect', message: 'HTTP 401', durationMs: 120, closeConfirmed: true },
      },
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onEdit() {},
      onDelete() {},
      onDismissProbe() {},
    }))
    expect(enHtml).toContain('https://mcp.example.com/mcp')
    expect(enHtml).toContain('Disabled')
    expect(enHtml).toContain('HTTP 401')
  })

  it('renders add/edit dialog fields for stdio and streamable-http transports', () => {
    const stdioHtml = render(createElement(McpServerFormDialog, {
      open: true,
      mode: 'create',
      initialDraft: emptyMcpFormDraft(),
      existingNames: new Set<string>(),
      saving: false,
      serverError: null,
      onOpenChange() {},
      onSubmit: vi.fn(),
    }))
    expect(stdioHtml).toContain('dsh-mcp-form-dialog')
    expect(stdioHtml).toContain('dsh-mcp-field-name')
    expect(stdioHtml).toContain('dsh-mcp-field-command')
    expect(stdioHtml).toMatch(/<textarea[^>]*data-testid="dsh-mcp-field-args"/)
    expect(stdioHtml).toContain('dsh-mcp-field-env')
    expect(stdioHtml).not.toContain('dsh-mcp-field-url')

    const httpHtml = render(createElement(McpServerFormDialog, {
      open: true,
      mode: 'edit',
      initialDraft: { ...emptyMcpFormDraft(), name: 'remote', transport: 'streamable-http', url: 'https://mcp.example.com' },
      existingNames: new Set(['remote']),
      saving: false,
      serverError: 'settings conflict',
      onOpenChange() {},
      onSubmit: vi.fn(),
    }))
    expect(httpHtml).toContain('dsh-mcp-field-url')
    expect(httpHtml).toContain('dsh-mcp-field-headers')
    expect(httpHtml).toContain('settings conflict')
    expect(httpHtml).not.toContain('dsh-mcp-field-command')
    expect(httpHtml).not.toContain('dsh-mcp-form-reload')

    const conflictHtml = render(createElement(McpServerFormDialog, {
      open: true,
      mode: 'edit',
      initialDraft: { ...emptyMcpFormDraft(), name: 'remote', transport: 'streamable-http', url: 'https://mcp.example.com' },
      existingNames: new Set(['remote']),
      saving: false,
      serverError: t('mcp.conflict'),
      onReload() {},
      onOpenChange() {},
      onSubmit: vi.fn(),
    }))
    expect(conflictHtml).toContain('dsh-mcp-form-reload')
    expect(conflictHtml).toContain(t('mcp.reloadConfig'))

    const createConflictHtml = render(createElement(McpServerFormDialog, {
      open: true,
      mode: 'create',
      initialDraft: emptyMcpFormDraft(),
      existingNames: new Set<string>(),
      saving: false,
      serverError: t('mcp.conflict'),
      onReload() {},
      onOpenChange() {},
      onSubmit: vi.fn(),
    }))
    expect(createConflictHtml).toContain('dsh-mcp-form-reload')
    expect(createConflictHtml).toContain(t('mcp.reloadConfig'))
  })

  it('masks tokens in the server list while the edit form keeps the real URL', () => {
    const secretUrl = 'https://user:s3cret@mcp.example.com/mcp?api_key=abc123'
    const listHtml = render(createElement(McpServerRowView, {
      row: makeRow({
        name: 'remote-api',
        config: { transport: 'streamable-http', url: secretUrl, enabled: true },
      }),
      toggling: false,
      probing: false,
      restarting: false,
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onEdit() {},
      onDelete() {},
      onDismissProbe() {},
    }))
    expect(listHtml).toContain('••••')
    expect(listHtml).not.toContain('s3cret')
    expect(listHtml).not.toContain('abc123')

    const formHtml = render(createElement(McpServerFormDialog, {
      open: true,
      mode: 'edit',
      initialDraft: { ...emptyMcpFormDraft(), name: 'remote-api', transport: 'streamable-http', url: secretUrl },
      existingNames: new Set(['remote-api']),
      saving: false,
      serverError: null,
      onOpenChange() {},
      onSubmit: vi.fn(),
    }))
    expect(formHtml).toContain(secretUrl)
  })

  it('renders waiting-authorization with authorization view error and unknown status fallback without crashing', () => {
    const oauthRow = makeRow({
      name: 'oauth-srv',
      config: { transport: 'streamable-http', url: 'https://oauth.example.com/mcp', enabled: true },
      status: { state: 'waiting-authorization', reason: 'scope' },
    })
    const futureRow = makeRow({
      name: 'future-srv',
      status: { state: 'negotiating' } as unknown as McpManagedServerStatus,
    })

    const zhHtml = render(createElement(McpSettingsContent, {
      snapshot: makeSnapshot({
        rows: [oauthRow, futureRow],
        views: [
          {
            name: 'oauth-srv',
            configured: true,
            status: oauthRow.status,
            authorization: { id: 'att-1', phase: 'failed', lastError: 'browser closed' },
          },
          {
            name: 'future-srv',
            configured: true,
            status: futureRow.status,
          },
        ],
      }),
      actionNote: null,
      togglingName: null,
      probingName: null,
      restartingName: null,
      probeOutcomes: new Map(),
      onRetry() {},
      onAdd() {},
      onEdit() {},
      onDelete() {},
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onDismissProbe() {},
      onDismissNote() {},
    }))
    expect(zhHtml).toContain('dsh-mcp-row-oauth-srv')
    expect(zhHtml).toContain(t('mcp.statusWaitingAuthorization'))
    expect(zhHtml).toContain('browser closed (scope)')
    expect(zhHtml).toContain('data-tone="warning"')
    expect(zhHtml).toContain('dsh-mcp-row-future-srv')
    expect(zhHtml).toContain(t('mcp.statusUnknown'))
    expect(zhHtml).toContain('negotiating')

    const closedWithAuthErrorHtml = render(createElement(McpServerRowView, {
      row: makeRow({
        name: 'closed-oauth',
        status: { state: 'closed', result: { closeConfirmed: true } },
      }),
      authorization: { id: 'att-2', phase: 'failed', lastError: 'callback timeout' },
      toggling: false,
      probing: false,
      restarting: false,
      onToggle() {},
      onProbe() {},
      onRestart() {},
      onEdit() {},
      onDelete() {},
      onDismissProbe() {},
    }))
    expect(closedWithAuthErrorHtml).toContain('callback timeout')

    setLocale('en')
    const enAuth = statusPresentation({ state: 'waiting-authorization' })
    expect(enAuth.label).toBe('Waiting for authorization')
    expect(enAuth.detail).toBe('Complete OAuth authorization before this server can connect.')
    expect(statusPresentation({ state: 'mystery' } as unknown as McpManagedServerStatus)).toMatchObject({
      tone: 'neutral',
      label: 'Unknown status',
      detail: 'mystery',
    })
  })
})
