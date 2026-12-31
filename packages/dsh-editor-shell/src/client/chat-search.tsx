import { useEffect, useState } from 'react'
import type { BotHistoryRow, BotStateView } from 'dsh-editor-workbench/contracts'
import { t, type Locale } from '../i18n/index.ts'
import { scanSecretSegments } from '../model/secret-mask.ts'
import { Button, IconButton, Popover, ScrollArea, SearchField, SearchIcon } from '../ui/index.ts'
import { botRpc } from './bot-conversation.ts'
import type { ShellContext } from './shared.ts'

type SearchProps = { ctx: ShellContext; sessionId: string; locale: Locale }
type Hit = { id: string; role: 'user' | 'assistant'; time: number; text: string; preview: string }

export async function searchHistory(ctx: ShellContext, sessionId: string, query: string, signal: AbortSignal, append: (hits: Hit[]) => void, pause?: () => Promise<void>) {
  const state = await botRpc<BotStateView>(ctx, 'bot.state', { sessionId })
  if (!state.ok) return false
  let complete = true
  const segments = state.value.segments.slice()
  let beforeSeq: number | undefined
  let remaining = 40
  while (segments.length) {
    if (remaining <= 0 && pause) {
      await pause()
      remaining = 40
    }
    if (signal.aborted) break
    const segment = segments.pop()!
    const result = await botRpc<{ rows: BotHistoryRow[]; missing?: boolean; hasMore?: boolean }>(ctx, 'bot.history', {
      sessionId, segmentSessionId: segment.sessionId, query, beforeSeq, limit: remaining,
    })
    const next = result.ok && result.value.hasMore ? result.value.rows[0]?.seq : undefined
    if (next !== undefined && (beforeSeq === undefined || next < beforeSeq)) segments.push(segment)
    beforeSeq = next
    if (signal.aborted) break
    if (!result.ok || result.value.missing) {
      complete = false
      continue
    }
    const hits: Hit[] = []
    for (const row of [...result.value.rows].reverse()) {
      if (row.role === 'tool') continue
      // Mask the complete message before clipping, even when a credential crosses the preview boundary.
      const text = scanSecretSegments(row.text).map(part => part.kind === 'secret' ? part.masked : part.text).join('')
      const index = text.toLowerCase().indexOf(query.toLowerCase())
      if (index < 0) continue
      const start = Math.max(0, index - 32)
      const end = index + query.length + 48
      const preview = `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
      hits.push({ id: `${segment.sessionId}:${row.seq}`, role: row.role, time: row.time, text, preview })
    }
    remaining -= result.value.rows.length
    if (hits.length) append(hits)
  }
  return complete
}

function HistoryResults({ ctx, sessionId, locale }: SearchProps) {
  const [value, setValue] = useState('')
  const [composing, setComposing] = useState(false)
  const [retry, setRetry] = useState(0)
  const [hits, setHits] = useState<Hit[]>([])
  const [status, setStatus] = useState<'loading' | 'done' | 'failed'>('loading')
  const [resume, setResume] = useState<(() => void) | null>(null)
  const query = composing ? '' : value.trim()
  useEffect(() => {
    setResume(null)
    setHits([])
    setStatus('loading')
    if (!query) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const pause = () => new Promise<void>(resolve => {
        if (controller.signal.aborted) return resolve()
        const cancel = () => resolve()
        controller.signal.addEventListener('abort', cancel, { once: true })
        setStatus('done')
        setResume(() => () => {
          controller.signal.removeEventListener('abort', cancel)
          setResume(null)
          setStatus('loading')
          resolve()
        })
      })
      void searchHistory(ctx, sessionId, query, controller.signal, batch => setHits(prev => prev.concat(batch)), pause)
        .then(complete => { if (!controller.signal.aborted) setStatus(complete ? 'done' : 'failed') })
        .catch(() => { if (!controller.signal.aborted) setStatus('failed') })
    }, 300)
    return () => { clearTimeout(timer); controller.abort() }
  }, [ctx, sessionId, query, retry])
  return <div className="dsh-chat-outline">
    <SearchField data-testid="dsh-chat-search-input" placeholder={t('chat.searchHistory')} aria-label={t('chat.searchHistory')}
      clearLabel={t('chat.clearHistorySearch')} value={value} onChange={setValue} onClear={() => setValue('')}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
    {query && <>
      <div role="status" className="dsh-chat-outline__head">
        <span className="dsh-chat-outline__empty">{status === 'loading' ? t('chat.loadingMore') : status === 'failed'
          ? t('chat.searchIncomplete') : hits.length ? t('chat.searchCount', { count: hits.length }) : t('chat.searchEmpty')}</span>
        {status === 'failed' && <Button variant="ghost" size="sm" onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</Button>}
      </div>
      {hits.length > 0 && <ScrollArea scrollbars="vertical" className="dsh-chat-outline__scroll">
        <ul className="dsh-chat-outline__list">
          {hits.map(hit => <li key={hit.id} className="dsh-chat-outline__entry">
            <details data-testid="dsh-chat-search-hit">
              <summary className="dsh-chat-outline__item">
                <span className="dsh-chat-outline__item-head">
                  <span className="dsh-chat-outline__turn">{hit.role === 'user' ? t('chat.searchAuthor') : t('chat.searchPartner')}</span>
                  {hit.time > 0 && <span className="dsh-chat-outline__earlier">{new Date(hit.time).toLocaleString(locale)}</span>}
                </span>
                <span className="dsh-chat-search__text">{hit.preview}</span>
              </summary>
              <div className="dsh-chat-search__text">{hit.text}</div>
            </details>
          </li>)}
        </ul>
      </ScrollArea>}
      {resume && <Button variant="ghost" size="sm" onClick={resume}>{t('chat.moreSearchHits')}</Button>}
    </>}
  </div>
}

export function ChatSearch(props: SearchProps) {
  const [open, setOpen] = useState(false)
  return <Popover open={open} onOpenChange={setOpen} align="end" aria-label={t('chat.searchHistory')}
    trigger={<IconButton size="sm" label={t('chat.searchHistory')} data-testid="dsh-chat-search-trigger"><SearchIcon size="sm" /></IconButton>}
    content={<HistoryResults {...props} />} />
}
