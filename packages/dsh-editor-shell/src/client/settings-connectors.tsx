/**
 * Connectors settings section (`「连接器」`).
 *
 * Installs, enables and connects the official hosted-MCP connectors through the
 * shell plugin manager and the host `remote.connectorAccounts` watch surface,
 * using「原稿」design primitives.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type {
  ConnectorAccountButton,
  ConnectorAccountCommand,
  ConnectorAccountEntry,
} from '../dsh-compat.ts'
import {
  Badge,
  Box,
  Button,
  ConfirmDialog,
  EmptyState,
  Notice,
  Spinner,
  Text,
} from '../ui/index.ts'
import { SettingsGroup } from './settings-layout.tsx'
import { ActivitySkeleton } from './ui/index.ts'
import type { ShellContext } from './shared.ts'
import { t, useLocale, type Locale } from '../i18n/index.ts'
import { windowBridge } from '../model/window-controls.ts'
import { usePluginManager } from './plugin-manager.ts'
import {
  ConnectorsStore,
  connectorActionConfirmation,
  connectorActionName,
  connectorCommandKey,
  connectorInstallSpec,
  connectorPhasePresentation,
  connectorRowsOf,
  localizedText,
  type ConnectorsAccountsSnapshot,
  type ConnectorActionConfirmation,
  type ConnectorRowModel,
} from './settings-connectors-store.ts'

function openAuthorizationUrl(url: string): void {
  const openExternal = windowBridge()?.openExternal
  if (openExternal) {
    openExternal(url)
    return
  }
  globalThis.open?.(url, '_blank', 'noopener,noreferrer')
}

/** Desktop routes the clipboard through the preload bridge; browsers use the async clipboard API. */
async function copyAuthorizationUrl(url: string | undefined): Promise<boolean> {
  if (!url) return false
  try {
    const bridge = windowBridge()?.clipboard?.writeText
    if (bridge) {
      await bridge(url)
      return true
    }
    const clipboard = globalThis.navigator?.clipboard
    if (!clipboard || typeof clipboard.writeText !== 'function') return false
    await clipboard.writeText(url)
    return true
  } catch {
    return false
  }
}

function actionLabel(button: ConnectorAccountButton, locale: Locale): string {
  const provided = localizedText(button.label, locale)
  if (provided) return provided
  const command = button.command
  if (command.kind === 'start') {
    if (command.operation === 'connect') return t('connectors.actionConnect')
    if (command.operation === 'sign-out') return t('connectors.actionSignOut')
    if (command.operation === 'retry') return t('common.retry')
    return command.operation
  }
  if (command.kind === 'cancel') return t('common.cancel')
  return t('connectors.actionOpen')
}

function actionVariant(button: ConnectorAccountButton): 'primary' | 'secondary' | 'ghost' {
  if (button.variant === 'primary') return 'primary'
  if (button.variant === 'ghost') return 'ghost'
  return 'secondary'
}

export type ConnectorsContentProps = {
  readonly locale: Locale
  readonly managerStatus: 'loading' | 'ready' | 'error'
  readonly managerError?: string | null
  readonly accountsStatus: ConnectorsAccountsSnapshot['status']
  readonly managerAvailable: boolean
  readonly watchError: string | null
  readonly rows: readonly ConnectorRowModel[]
  readonly confirming?: ConnectorActionConfirmation | null
  onRetryManager(): void
  onRetryAccounts(): void
  onInstall(packageName: string): void
  onToggle(packageName: string, enabled: boolean): void
  onAction(account: ConnectorAccountEntry, command: ConnectorAccountCommand): void
  onConfirmAction(): void
  onCancelConfirm(): void
}

function ConnectorAccountArea(props: ConnectorsContentProps & { readonly row: ConnectorRowModel }): ReactNode {
  const { row, locale } = props
  const { catalog, account } = row
  const id = catalog.id
  const authorizationUrl = account?.operation?.authorizationUrl
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyTimer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])
  const copyAuthLink = useCallback(() => {
    void copyAuthorizationUrl(authorizationUrl).then((copied) => {
      setCopyState(copied ? 'copied' : 'failed')
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopyState('idle'), 2000)
    })
  }, [authorizationUrl])

  if (!props.managerAvailable) {
    return (
      <div className="dsh-connectors-account" data-testid={`dsh-connectors-account-${id}`} data-connector-phase="unavailable">
        <Text as="p" size="2" color="gray" className="dsh-connectors-account__note">
          {t('connectors.accountUnavailable')}
        </Text>
      </div>
    )
  }

  if (!account) {
    const loading = props.accountsStatus === 'idle' || props.accountsStatus === 'loading'
    return (
      <div className="dsh-connectors-account" data-testid={`dsh-connectors-account-${id}`} data-connector-phase="loading">
        {loading ? (
          <span className="dsh-connectors-account__loading" role="status">
            <Spinner />
            <Text size="2" color="gray">{t('connectors.accountLoading')}</Text>
          </span>
        ) : (
          <Text as="p" size="2" color="gray" className="dsh-connectors-account__note">
            {t('connectors.accountPending')}
          </Text>
        )}
      </div>
    )
  }

  const { display } = account
  const statusText = localizedText(display.status, locale)
  const presentation = connectorPhasePresentation(display.phase, statusText)
  const detail = localizedText(display.detail, locale)
  const hint = localizedText(account.copy.hint, locale)
  const failure = display.failure
  const notes = display.notes ?? []
  // Reopening the authorization page does nothing without a pending operation, so that button hides.
  const usable = (button: ConnectorAccountButton): boolean => button.command.kind !== 'cancel'
    && !(button.command.kind === 'open' && !authorizationUrl)
  const buttons = (display.buttons ?? []).filter(usable)
  const operation = account.operation
  const browserPending = Boolean(authorizationUrl)

  return (
    <div
      className="dsh-connectors-account"
      data-testid={`dsh-connectors-account-${id}`}
      data-connector-phase={display.phase}
      aria-label={localizedText(account.copy.title, locale) || undefined}>
      <div className="dsh-connectors-account__status">
        <Badge tone={presentation.tone} className="dsh-connectors-status-badge">
          {presentation.spinning ? <Spinner /> : null}
          <span>{presentation.label}</span>
        </Badge>
        {row.busy ? (
          <span className="dsh-connectors-account__busy" role="status">
            <Spinner />
            <Text size="2" color="gray">{t('connectors.busy')}</Text>
          </span>
        ) : null}
        <div className="dsh-connectors-account__actions">
          {buttons.map((button, index) => {
            const action = connectorActionName(button.command)
            return (
              <Button
                key={`${connectorCommandKey(button.command)}-${index}`}
                type="button"
                variant={actionVariant(button)}
                size="sm"
                disabled={row.busy}
                data-testid={`dsh-connectors-action-${id}-${action}`}
                onClick={() => props.onAction(account, button.command)}>
                {actionLabel(button, locale)}
              </Button>
            )
          })}
          {operation ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={row.busy}
              data-testid={`dsh-connectors-cancel-${id}`}
              onClick={() => props.onAction(account, { kind: 'cancel' })}>
              {t('common.cancel')}
            </Button>
          ) : null}
        </div>
      </div>
      {detail ? (
        <Text as="p" size="2" color="gray" className="dsh-connectors-account__detail">{detail}</Text>
      ) : null}
      {browserPending ? (
        <Notice
          tone="info"
          className="dsh-connectors-account__pending"
          data-testid={`dsh-connectors-browser-pending-${id}`}
          action={(
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={`dsh-connectors-copy-auth-${id}`}
              onClick={copyAuthLink}>
              {copyState === 'copied' ? t('connectors.authLinkCopied') : t('connectors.copyAuthLink')}
            </Button>
          )}>
          {copyState === 'failed' ? t('connectors.authLinkCopyFailed') : t('connectors.browserPending')}
        </Notice>
      ) : null}
      {notes.map((note, index) => {
        const text = localizedText(note.text, locale)
        const noteButton = note.button
        return (
          <div key={`${text}-${index}`} className="dsh-connectors-account__note-row">
            {text ? (
              <Text as="p" size="2" color="gray" className="dsh-connectors-account__note">{text}</Text>
            ) : null}
            {noteButton && usable(noteButton) ? (
              <Button
                type="button"
                variant={actionVariant(noteButton)}
                size="sm"
                disabled={row.busy}
                data-testid={`dsh-connectors-action-${id}-${connectorActionName(noteButton.command)}-note-${index}`}
                onClick={() => props.onAction(account, noteButton.command)}>
                {actionLabel(noteButton, locale)}
              </Button>
            ) : null}
          </div>
        )
      })}
      {failure ? (
        <Notice tone="danger" className="dsh-connectors-failure" data-testid={`dsh-connectors-failure-${id}`}>
          {localizedText(failure.text, locale)}
          {failure.details && failure.details.length > 0
            ? ` ${t('connectors.failureDetails', { details: failure.details.join(' · ') })}`
            : null}
        </Notice>
      ) : null}
      {hint ? <Text as="p" size="2" color="gray" className="dsh-connectors-account__hint">{hint}</Text> : null}
    </div>
  )
}

function ConnectorRow(props: ConnectorsContentProps & { readonly row: ConnectorRowModel }): ReactNode {
  const { row, locale } = props
  const { catalog } = row
  const title = localizedText(catalog.title, locale) || catalog.packageName
  const description = localizedText(catalog.description, locale)
  const id = catalog.id
  const error = row.error ?? row.toggleError

  return (
    <li className="dsh-connectors-row" data-testid={`dsh-connectors-row-${id}`} data-connector-state={row.bundleState}>
      <div className="dsh-connectors-row__main">
        <span className="dsh-connectors-icon" aria-hidden="true">
          {catalog.icon
            ? <img className="dsh-connectors-icon__image" src={catalog.icon} alt="" />
            : <span className="dsh-connectors-icon__fallback">{title.slice(0, 1)}</span>}
        </span>
        <div className="dsh-connectors-row__text">
          <Text size="2" weight="medium" className="dsh-connectors-row__title">{title}</Text>
          {description ? (
            <Text as="p" size="2" color="gray" className="dsh-connectors-row__desc">{description}</Text>
          ) : null}
        </div>
        <div className="dsh-connectors-row__actions">
          {row.bundleState === 'missing' ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid={`dsh-connectors-install-${id}`}
              onClick={() => props.onInstall(catalog.packageName)}>
              {t('connectors.install')}
            </Button>
          ) : (
            <>
              <Text size="2" color="gray" className="dsh-connectors-row__state">
                {row.bundleState === 'enabled' ? t('connectors.enabled') : t('connectors.disabled')}
              </Text>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={row.toggleBusy}
                data-testid={`dsh-connectors-toggle-${id}`}
                onClick={() => props.onToggle(catalog.packageName, row.bundleState !== 'enabled')}>
                {row.bundleState === 'enabled' ? t('connectors.disable') : t('connectors.enable')}
              </Button>
            </>
          )}
        </div>
      </div>
      {error ? (
        <Text as="p" size="2" color="danger" role="alert" className="dsh-connectors-row__error">{error}</Text>
      ) : null}
      {row.bundleState === 'enabled' ? <ConnectorAccountArea {...props} /> : null}
    </li>
  )
}

export function ConnectorsContent(props: ConnectorsContentProps): ReactNode {
  const intro = (
    <Text as="p" size="2" color="gray" className="dsh-connectors-intro">{t('connectors.intro')}</Text>
  )

  if (props.managerStatus === 'loading') {
    return (
      <section className="dsh-connectors-section" data-testid="dsh-connectors-section" aria-label={t('settings.connectors')}>
        {intro}
        <Box role="status" aria-live="polite">
          <ActivitySkeleton lines={4} className="dsh-connectors-loading" />
          <span className="sr-only">{t('common.loading')}</span>
        </Box>
      </section>
    )
  }

  if (props.managerStatus === 'error') {
    return (
      <section className="dsh-connectors-section" data-testid="dsh-connectors-section" aria-label={t('settings.connectors')}>
        {intro}
        <Notice
          tone="danger"
          title={t('connectors.loadFailed')}
          data-testid="dsh-connectors-error"
          action={(
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="dsh-connectors-retry-bundles"
              onClick={props.onRetryManager}>
              {t('common.retry')}
            </Button>
          )}>
          {props.managerError || t('common.requestFailed')}
        </Notice>
      </section>
    )
  }

  return (
    <section className="dsh-connectors-section" data-testid="dsh-connectors-section" aria-label={t('settings.connectors')}>
      {intro}
      {!props.managerAvailable ? (
        <Notice tone="warning" data-testid="dsh-connectors-unavailable">{t('connectors.unavailable')}</Notice>
      ) : null}
      {props.watchError ? (
        <Notice
          tone="warning"
          title={t('connectors.watchError', { message: props.watchError })}
          action={(
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="dsh-connectors-retry-accounts"
              onClick={props.onRetryAccounts}>
              {t('common.retry')}
            </Button>
          )} />
      ) : null}
      {props.rows.length === 0 ? (
        <EmptyState
          className="dsh-connectors-empty"
          title={t('connectors.emptyTitle')}
          body={t('connectors.emptyBody')}
        />
      ) : (
        <SettingsGroup title={t('settings.connectors')} className="dsh-connectors-group">
          <ul className="dsh-connectors-list" data-testid="dsh-connectors-list">
            {props.rows.map((row) => (
              <ConnectorRow key={row.catalog.packageName} {...props} row={row} />
            ))}
          </ul>
        </SettingsGroup>
      )}
      <Text as="p" size="2" color="gray" className="dsh-connectors-note">{t('connectors.cliNote')}</Text>
      <Text as="p" size="2" color="gray" className="dsh-connectors-note">{t('connectors.customServersHint')}</Text>
      <ConfirmDialog
        open={props.confirming !== null && props.confirming !== undefined}
        onOpenChange={(open) => { if (!open) props.onCancelConfirm() }}
        title={props.confirming?.title ?? ''}
        message={props.confirming?.body}
        confirmLabel={props.confirming?.label ?? ''}
        cancelLabel={t('common.cancel')}
        tone="danger"
        onConfirm={props.onConfirmAction}
        onCancel={props.onCancelConfirm}
      />
    </section>
  )
}

export function SettingsConnectorsSection(props: {
  ctx: ShellContext
  openInstall(spec: string): void
}): ReactNode {
  const locale = useLocale()
  const { snapshot: managerSnapshot, store: managerStore } = usePluginManager(props.ctx)
  const store = useMemo(
    () => new ConnectorsStore(props.ctx.remote.connectorAccounts, openAuthorizationUrl),
    [props.ctx],
  )
  const accounts = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const [toggles, setToggles] = useState<Record<string, { busy?: boolean; error?: string }>>({})
  const [pendingConfirm, setPendingConfirm] = useState<{
    entry: ConnectorAccountEntry
    command: ConnectorAccountCommand
    confirmation: ConnectorActionConfirmation
  } | null>(null)

  useEffect(() => {
    store.startWatch()
    let off: unknown
    const ctxAny = props.ctx as unknown as { on?: (event: string, listener: () => void) => unknown }
    if (typeof ctxAny.on === 'function') {
      try { off = ctxAny.on('connection/reset', () => store.handleConnectionReset()) } catch { /* host may not forward */ }
    }
    return () => {
      store.dispose()
      if (typeof off === 'function') {
        try { (off as () => void)() } catch { /* ignore */ }
      }
    }
  }, [props.ctx, store])

  const rows = useMemo(
    () => managerSnapshot.status === 'ready'
      ? connectorRowsOf(managerSnapshot.bundles, accounts.accounts, {
        busy: accounts.busy,
        errors: accounts.errors,
        toggles,
      })
      : [],
    [managerSnapshot.status, managerSnapshot.bundles, accounts.accounts, accounts.busy, accounts.errors, toggles],
  )

  const handleToggle = useCallback((packageName: string, enabled: boolean) => {
    if (!managerStore) return
    setToggles((current) => ({ ...current, [packageName]: { busy: true } }))
    void managerStore.setBundleEnabled(packageName, enabled).then((receipt) => {
      // The service answers with a receipt even when the write did not take effect; the author must see why.
      const application = receipt.application
      const failed = application === undefined || application === 'failed' || application === 'cancelled'
      const message = application === 'overridden' ? t('plugins.catalogOverridden')
        : application === 'restart-required' ? t('plugins.catalogRestart')
        : failed ? (receipt.message ?? t('connectors.toggleFailed'))
        : undefined
      setToggles((current) => ({
        ...current,
        [packageName]: message ? { error: message } : {},
      }))
    }, (error: unknown) => {
      setToggles((current) => ({
        ...current,
        [packageName]: { error: error instanceof Error ? error.message : String(error) },
      }))
    })
  }, [managerStore])

  const handleAction = useCallback((entry: ConnectorAccountEntry, command: ConnectorAccountCommand) => {
    const confirmation = connectorActionConfirmation(entry, command, locale)
    if (confirmation) {
      setPendingConfirm({ entry, command, confirmation })
      return
    }
    void store.runCommand(entry, command)
  }, [locale, store])

  const confirmAction = useCallback(() => {
    const pending = pendingConfirm
    setPendingConfirm(null)
    if (pending) void store.runCommand(pending.entry, pending.command)
  }, [pendingConfirm, store])

  const cancelConfirm = useCallback(() => setPendingConfirm(null), [])
  const retryManager = useCallback(() => managerStore?.reload(), [managerStore])
  const retryAccounts = useCallback(() => store.startWatch(), [store])
  const install = useCallback(
    (packageName: string) => props.openInstall(connectorInstallSpec(packageName)),
    [props.openInstall],
  )

  return (
    <ConnectorsContent
      locale={locale}
      managerStatus={managerSnapshot.status}
      managerError={managerSnapshot.error ?? null}
      accountsStatus={accounts.status}
      managerAvailable={accounts.managerAvailable}
      watchError={accounts.watchError}
      rows={rows}
      confirming={pendingConfirm?.confirmation ?? null}
      onRetryManager={retryManager}
      onRetryAccounts={retryAccounts}
      onInstall={install}
      onToggle={handleToggle}
      onAction={handleAction}
      onConfirmAction={confirmAction}
      onCancelConfirm={cancelConfirm}
    />
  )
}
