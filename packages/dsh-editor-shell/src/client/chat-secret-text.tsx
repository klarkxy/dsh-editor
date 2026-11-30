import { Fragment, memo, useMemo, useState } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { MASK, scanSecretSegments, type SecretTextSegment } from '../model/secret-mask.ts'
import { EyeIcon, EyeOffIcon } from '../ui/icons.tsx'

const MASK_RUNS = new RegExp(`(\\${MASK}+)`, 'u')

function MaskedText({ masked }: { masked: string }) {
  let offset = 0
  return (
    <Fragment>
      {masked.split(MASK_RUNS).map((part) => {
        const key = offset
        offset += part.length
        if (!part) return null
        return part.startsWith(MASK)
          ? <span key={key} className="chat-secret__mask">{part}</span>
          : <span key={key}>{part}</span>
      })}
    </Fragment>
  )
}

export function SecretTokenSpan({ raw, masked }: { raw: string; masked: string }) {
  useLocale()
  /* Holding the revealed raw value instead of a boolean re-masks if a different credential reuses this element. */
  const [revealedRaw, setRevealedRaw] = useState<string | undefined>()
  const revealed = revealedRaw === raw
  return (
    <span className="chat-secret" data-testid="dsh-chat-secret" data-revealed={revealed ? 'true' : 'false'}>
      <span className="chat-secret__value">
        {revealed ? raw : <MaskedText masked={masked} />}
      </span>
      <button
        type="button"
        className="chat-secret__toggle"
        data-testid="dsh-chat-secret-toggle"
        aria-pressed={revealed}
        aria-label={t(revealed ? 'chat.secretHide' : 'chat.secretReveal')}
        onClick={() => { setRevealedRaw(revealed ? undefined : raw) }}>
        {revealed ? <EyeOffIcon size="sm" /> : <EyeIcon size="sm" />}
      </button>
    </span>
  )
}

/**
 * Render sent user text with recognized API keys/tokens masked by default and
 * toggleable per value without mutating the underlying message text.
 * Pass `segments` to reuse credentials scanned from a longer source string
 * (quote/body slices that would not match on their own).
 */
export const ChatSecretText = memo(function ChatSecretText({
  text,
  segments: preset,
}: {
  text: string
  segments?: readonly SecretTextSegment[]
}) {
  const scanned = useMemo(
    () => preset ?? scanSecretSegments(text),
    [preset, text],
  )
  const segments = scanned
  if (segments.length === 0) return null
  if (segments.length === 1 && segments[0]?.kind === 'text') return <Fragment>{text}</Fragment>
  return (
    <Fragment>
      {segments.map((segment, index) => (
        segment.kind === 'text'
          ? <Fragment key={`text:${index}`}>{segment.text}</Fragment>
          : <SecretTokenSpan key={`secret:${segment.start}`} raw={segment.raw} masked={segment.masked} />
      ))}
    </Fragment>
  )
})
