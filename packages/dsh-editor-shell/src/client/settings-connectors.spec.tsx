import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { TooltipProvider } from '../ui/index.ts'
import { resetLocaleForTests, setLocale, t } from '../i18n/index.ts'
import type {
  ConnectorAccountDisplay,
  ConnectorAccountEntry,
} from '../dsh-compat.ts'
import {
  CONNECTOR_CATALOG,
  connectorActionConfirmation,
  connectorRowsOf,
  localizedText,
} from './settings-connectors-store.ts'
import { ConnectorsContent, type ConnectorsContentProps } from './settings-connectors.tsx'

afterEach(() => {
  resetLocaleForTests()
})

const bundles = [
  { name: '@deepseek-ai/dsh-notion', installed: true, enabled: true },
  { name: '@deepseek-ai/dsh-tencent-docs', installed: true, enabled: false },
]

function makeAccount(
  display: Partial<ConnectorAccountDisplay> = {},
  rest: Partial<ConnectorAccountEntry> = {},
): ConnectorAccountEntry {
  return {
    key: 'notion',
    packageName: '@deepseek-ai/dsh-notion',
    copy: {
      title: { zh: 'Notion 账号', en: 'Notion account' },
      hint: { zh: '授权在 Notion 官网完成。', en: 'Authorization happens on the Notion website.' },
      activation: { title: { zh: 'Notion', en: 'Notion' }, body: { zh: '', en: '' }, connect: { zh: '连接', en: 'Connect' } },
    },
    display: {
      phase: 'connected',
      status: { zh: '已连接到 Notion', en: 'Connected to Notion' },
      buttons: [
        { label: { zh: '断开连接', en: 'Sign out' }, command: { kind: 'start', operation: 'sign-out' } },
      ],
      notes: [],
      ...display,
    },
    ...rest,
  }
}

function props(overrides: Partial<ConnectorsContentProps> = {}): ConnectorsContentProps {
  return {
    locale: 'zh',
    managerStatus: 'ready',
    managerError: null,
    accountsStatus: 'ready',
    managerAvailable: true,
    watchError: null,
    rows: connectorRowsOf(bundles, []),
    confirming: null,
    onRetryManager() {},
    onRetryAccounts() {},
    onInstall() {},
    onToggle() {},
    onAction() {},
    onConfirmAction() {},
    onCancelConfirm() {},
    ...overrides,
  }
}

function render(node: ReactNode): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, node))
}

describe('Connectors settings UI', () => {
  it('renders the three connectors with catalog copy, install and enable controls', () => {
    const html = render(createElement(ConnectorsContent, props()))
    expect(html).toContain('dsh-connectors-section')
    expect(html).toContain(t('connectors.intro'))

    for (const item of CONNECTOR_CATALOG) {
      expect(html).toContain(`dsh-connectors-row-${item.id}`)
      expect(html).toContain(localizedText(item.title, 'zh'))
      expect(html).toContain(localizedText(item.description, 'zh'))
    }

    expect(html).toContain('dsh-connectors-install-linear')
    expect(html).toContain(t('connectors.install'))
    expect(html).toContain('dsh-connectors-toggle-notion')
    expect(html).toContain('dsh-connectors-toggle-tencent-docs')
    expect(html).toContain(t('connectors.enabled'))
    expect(html).toContain(t('connectors.disable'))
    expect(html).toContain(t('connectors.disabled'))
    expect(html).toContain(t('connectors.enable'))
    expect(html).not.toContain('dsh-connectors-install-notion')
    expect(html).not.toContain('dsh-connectors-toggle-linear')

    expect(html).toContain('dsh-connectors-account-notion')
    expect(html).toContain(t('connectors.accountPending'))
    expect(html).not.toContain('dsh-connectors-account-tencent-docs')
    expect(html).not.toContain('dsh-connectors-account-linear')

    expect(html).toContain(t('connectors.cliNote'))
    expect(html).toContain(t('connectors.customServersHint'))
  })

  it('renders account status, detail, notes, hint and actions for an enabled connector', () => {
    const account = makeAccount({
      notes: [
        { text: { zh: '已授权 2 个工作区。', en: '2 workspaces authorized.' } },
        {
          text: { zh: '链接的应用：笔记', en: 'Linked app: Notes' },
          button: {
            label: { zh: '管理应用', en: 'Manage app' },
            command: { kind: 'open' },
          },
        },
      ],
      detail: { zh: '工作区：写作组', en: 'Workspace: Writing team' },
    })
    const html = render(createElement(ConnectorsContent, props({
      rows: connectorRowsOf(bundles, [account]),
    })))

    expect(html).toContain('data-connector-phase="connected"')
    expect(html).toContain('已连接到 Notion')
    expect(html).toContain('工作区：写作组')
    expect(html).toContain('已授权 2 个工作区。')
    expect(html).toContain('链接的应用：笔记')
    expect(html).toContain('dsh-connectors-action-notion-sign-out')
    expect(html).toContain('授权在 Notion 官网完成。')
    // Reopening the authorization page does nothing without a pending operation, so that button hides.
    expect(html).not.toContain('dsh-connectors-action-notion-open')
    expect(html).not.toContain('管理应用')
    expect(html).not.toContain('dsh-connectors-cancel-notion')
    expect(html).not.toContain('dsh-connectors-browser-pending-notion')
  })

  it('shows the pending browser step, busy state and cancel while an operation is in flight', () => {
    const account = makeAccount({
      phase: 'connecting',
      status: { zh: '等待浏览器授权', en: 'Waiting for browser authorization' },
      buttons: [
        { label: { zh: '取消', en: 'Cancel' }, command: { kind: 'cancel' } },
        { label: { zh: '重新打开', en: 'Reopen' }, command: { kind: 'open' } },
      ],
    }, {
      operation: { id: 'op-1', authorizationUrl: 'https://auth.example/consent' },
    })
    const html = render(createElement(ConnectorsContent, props({
      accountsStatus: 'ready',
      rows: connectorRowsOf(bundles, [account], {
        busy: { notion: true },
      }),
    })))

    expect(html).toContain('data-connector-phase="connecting"')
    expect(html).toContain('等待浏览器授权')
    expect(html).toContain('dsh-connectors-browser-pending-notion')
    expect(html).toContain(t('connectors.browserPending'))
    expect(html).toContain('dsh-connectors-copy-auth-notion')
    expect(html).toContain('dsh-connectors-cancel-notion')
    expect(html.match(/dsh-connectors-cancel-notion/g)).toHaveLength(1)
    expect(html).toContain(t('connectors.busy'))
    expect(html).toContain('dsh-connectors-action-notion-open')
    expect(html).toContain('disabled')
  })

  it('renders account failures, retry actions and per-row errors', () => {
    const account = makeAccount({
      phase: 'unavailable',
      status: { zh: '授权已失效', en: 'Authorization expired' },
      buttons: [
        { label: { zh: '重试', en: 'Retry' }, command: { kind: 'start', operation: 'retry' }, variant: 'primary' },
      ],
      failure: {
        text: { zh: '需要重新授权。', en: 'Authorization is required again.' },
        details: ['invalid_grant', 'token expired'],
      },
    })
    const html = render(createElement(ConnectorsContent, props({
      rows: connectorRowsOf(bundles, [account], {
        errors: { notion: 'authorization denied' },
      }),
    })))

    expect(html).toContain('data-connector-phase="unavailable"')
    expect(html).toContain('dsh-connectors-failure-notion')
    expect(html).toContain('需要重新授权。')
    expect(html).toContain('invalid_grant · token expired')
    expect(html).toContain('dsh-connectors-action-notion-retry')
    expect(html).toContain('authorization denied')
  })

  it('renders the sign-out confirmation copy and prefers the view-model confirmation', () => {
    const account = makeAccount()
    const confirmation = connectorActionConfirmation(account, { kind: 'start', operation: 'sign-out' }, 'zh')
    expect(confirmation).not.toBeNull()
    const html = render(createElement(ConnectorsContent, props({
      rows: connectorRowsOf(bundles, [account]),
      confirming: confirmation,
    })))
    expect(html).toContain(confirmation!.title)
    expect(html).toContain(confirmation!.label)
    expect(html).toContain(confirmation!.body)
  })

  it('renders loading, error, watch error, unavailable and empty states', () => {
    const loadingHtml = render(createElement(ConnectorsContent, props({ managerStatus: 'loading' })))
    expect(loadingHtml).toContain('dsh-connectors-loading')
    expect(loadingHtml).toContain(t('common.loading'))

    const errorHtml = render(createElement(ConnectorsContent, props({
      managerStatus: 'error',
      managerError: 'bridge offline',
    })))
    expect(errorHtml).toContain('dsh-connectors-error')
    expect(errorHtml).toContain('bridge offline')
    expect(errorHtml).toContain('dsh-connectors-retry-bundles')

    const watchErrorHtml = render(createElement(ConnectorsContent, props({
      watchError: 'stream down',
    })))
    expect(watchErrorHtml).toContain(t('connectors.watchError', { message: 'stream down' }))
    expect(watchErrorHtml).toContain('dsh-connectors-retry-accounts')

    const unavailableHtml = render(createElement(ConnectorsContent, props({
      managerAvailable: false,
      accountsStatus: 'idle',
    })))
    expect(unavailableHtml).toContain('dsh-connectors-unavailable')
    expect(unavailableHtml).toContain(t('connectors.accountUnavailable'))

    const loadingAccountHtml = render(createElement(ConnectorsContent, props({
      accountsStatus: 'loading',
    })))
    expect(loadingAccountHtml).toContain(t('connectors.accountLoading'))

    const emptyHtml = render(createElement(ConnectorsContent, props({ rows: [] })))
    expect(emptyHtml).toContain('dsh-connectors-empty')
    expect(emptyHtml).toContain(t('connectors.emptyTitle'))
    expect(emptyHtml).not.toContain('dsh-connectors-list')
  })

  it('renders English copy with the English catalog metadata', () => {
    setLocale('en')
    const html = render(createElement(ConnectorsContent, props({
      locale: 'en',
      rows: connectorRowsOf(bundles, []),
    })))
    expect(html).toContain('Tencent Docs')
    expect(html).toContain(localizedText(CONNECTOR_CATALOG[1]!.description, 'en'))
    expect(html).toContain(t('connectors.install'))
    expect(html).toContain(t('connectors.intro'))
    expect(html).toContain(t('connectors.cliNote'))
  })
})
