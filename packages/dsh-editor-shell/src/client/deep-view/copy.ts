import { uiEn, uiZh } from '@klarkxy/dsh-deep-view/copy'
import type { ViewLabels } from '@klarkxy/dsh-deep-view/widget'
import type { Locale } from '../../i18n/index.ts'

/*
 * Widget-layer translator keys used inside @klarkxy/dsh-deep-view/widget.
 * The package exposes its copy tables (uiZh / uiEn) but not the English-key
 * map its host adapter uses, so mirror it here. Keys the widget passes that
 * are not listed fall through as literal text, matching deep-view's own
 * createViewT fallback.
 */
const VIEW_KEYS: Readonly<Record<string, keyof typeof uiZh>> = {
  Copy: 'copy',
  Copied: 'copied',
  Footnotes: 'footnotes',
  Chart: 'chart',
  'Chart options': 'chartOptions',
  'View as chart': 'viewAsChart',
  'View as table': 'viewAsTable',
  'Copy data': 'copyData',
  'Chart {n}': 'chartNumber',
  Value: 'value',
  Series: 'series',
  View: 'view',
  Sources: 'sources',
  Progress: 'progress',
  'Your answer': 'yourAnswer',
  'Local preview only; this card does not send an answer.': 'local',
  Options: 'options',
  Submit: 'submit',
  Cancel: 'cancel',
  Confirm: 'confirm',
  Send: 'send',
  Selected: 'selected',
  'Other…': 'otherPlaceholder',
  'Type your own…': 'customOptionPlaceholder',
  Expand: 'expand',
  Collapse: 'collapse',
  sending: 'sending',
  filling: 'filling',
  filled: 'filled',
  fillFailed: 'fillFailed',
  fillDraft: 'fillDraft',
  waitingDock: 'waitingDock',
  expired: 'expired',
  dismissFailed: 'dismissFailed',
  'Dismiss view': 'dismissView',
  draftConflict: 'draftConflict',
  replaceDraft: 'replaceDraft',
  appendDraft: 'appendDraft',
  'Fill composer': 'fillDraft',
  Steps: 'steps',
  'Composing interface…': 'composing',
  'Point values': 'pointValues',
  'Node graph': 'nodeGraph',
  'Select a node': 'selectNode',
  'tone.neutral': 'toneNeutral',
  'tone.accent': 'toneAccent',
  'tone.success': 'toneSuccess',
  'tone.warn': 'toneWarn',
  'tone.bad': 'toneBad',
  '{n} selected: {values}': 'selectedValues',
  'Click points to select; double-click to clear': 'scatterPointHint',
  'Data: {n} rows': 'dataRows',
  'Showing {shown} of {n} rows': 'dataTruncated',
  Map: 'map',
  'Map marker': 'mapMarker',
  'Zoom in': 'zoomIn',
  'Zoom out': 'zoomOut',
  'Reset bearing to north': 'resetBearing',
  'Map is unavailable in this environment.': 'mapUnavailable',
  'Map failed to load.': 'mapFailed',
  'You can still pick a location below.': 'mapFallback',
  Locations: 'locations',
  'Image unavailable': 'imageUnavailable',
  Tabs: 'tabs',
  Details: 'details',
  Trend: 'trend',
  'Segmented bar': 'segmentedBar',
  '{percent}% of {target}': 'attainment',
  'About {label} in {title} ({detail}):': 'followupTitleDetail',
  'About {label} in {title}:': 'followupTitle',
  'About {label} ({detail}):': 'followupDetail',
  'About {label}:': 'followupPlain',
  'Ask this': 'askThis',
  'Ask about {label}': 'askAbout',
  'Copy as Markdown table': 'copyMarkdown',
  'Copy failed': 'copyFailed',
  'This card has no table data to copy.': 'copyEmpty',
  'Legacy component card': 'legacyCard',
  'This card uses a retired component and is shown as a read-only summary.': 'legacyNotice',
  'View original source': 'legacySource',
}

function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

export type DeepViewCopy = {
  t: (key: string, params?: Record<string, unknown>) => string
  labels: ViewLabels
}

/** Locale-aware translator and labels for WidgetCard, built from deep-view's copy tables. */
export function deepViewCopy(locale: Locale): DeepViewCopy {
  const table: Record<string, string> = locale === 'en' ? uiEn : uiZh
  const lookup = (key: string, params?: Record<string, unknown>): string => {
    const mapped = VIEW_KEYS[key]
    const template = mapped ? table[mapped] : undefined
    return interpolate(template ?? key, params)
  }
  return {
    t: lookup,
    labels: {
      code: {
        copyLabel: table.copy ?? 'Copy',
        copiedLabel: table.copied ?? 'Copied',
      },
      footnotes: table.footnotes ?? 'Footnotes',
    },
  }
}

/*
 * Dynamic editor strings (paths, summaries, notes, evidence quotes) keep the
 * plain wording the previous Text components showed. deep-view renders text
 * nodes through Markdown, so escape ASCII punctuation that Markdown could
 * take as syntax; CommonMark renders the backslash escapes as the original
 * characters.
 */
export function literalText(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|>~<]/g, '\\$&')
}
