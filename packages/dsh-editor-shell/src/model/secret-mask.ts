/**
 * Credential scanning and masking for sent user chat messages.
 *
 * Adapted from @deepseek-ai/dsh-client-ui-secret-mask (0.2.2-rc.5, MIT license
 * in resources/third-party/deepseek-harness-MIT.txt): prefix-pruned, linear
 * credential scanner with zero backtracking. Masking is display-only and never
 * mutates stored or transmitted message text.
 */

// Character classes of one ASCII code unit, as bits.
const KEY = 1
const ALNUM = 2
const WORD = 4
const ALNUM_DASH = 8
const UPPER_ALNUM = 16
const LABEL = 32
const SCHEME = 64
const LETTER = 128
const USER = 256
const PASSWORD = 512

// Literal kinds. Same-start candidates resolve by ascending kind so a token used
// as an address password is masked completely.
const KEY_BLOCK = 0
const ADDRESS = 1
const PREFIXED = 2

// Shapes of a prefixed format's character run after its literal.
const RUN = 0
const BOUNDED = 1
const SK = 2
const GOOGLE = 3
const JWT = 4

/** Character that replaces each hidden credential character in `masked`. */
export const MASK = '*'
const VISIBLE_PREFIX = 8
const SHARED_MARKS = 4096

/** One recognized credential format. */
export interface CredentialFormat {
  readonly literal: string
  readonly kind: typeof KEY_BLOCK | typeof ADDRESS | typeof PREFIXED
  readonly shape: number
  readonly run: number
  readonly min: number
  readonly max: number
}

const prefixed = (literal: string, shape: number, run: number, min: number, max = 0): CredentialFormat =>
  ({ literal, kind: PREFIXED, shape, run, min, max })

/** Every prefixed format matches more than the 8 characters a mask leaves readable. */
export const CREDENTIAL_FORMATS: readonly CredentialFormat[] = [
  { literal: '-----BEGIN ', kind: KEY_BLOCK, shape: RUN, run: 0, min: 0, max: 0 },
  { literal: '://', kind: ADDRESS, shape: RUN, run: 0, min: 0, max: 0 },
  // Model services: `sk-` keys carry a digit, which hyphenated identifiers rarely do.
  prefixed('sk-', SK, KEY, 20),
  prefixed('AIza', GOOGLE, KEY, 35),
  // Code hosting and package registries.
  prefixed('ghp_', RUN, ALNUM, 36),
  prefixed('gho_', RUN, ALNUM, 36),
  prefixed('ghu_', RUN, ALNUM, 36),
  prefixed('ghs_', RUN, ALNUM, 36),
  prefixed('ghr_', RUN, ALNUM, 36),
  prefixed('github_pat_', RUN, WORD, 22),
  prefixed('glpat-', RUN, KEY, 20),
  prefixed('npm_', RUN, ALNUM, 36),
  prefixed('hf_', RUN, ALNUM, 30),
  // Cloud access key IDs.
  prefixed('AKIA', BOUNDED, UPPER_ALNUM, 16, 16),
  prefixed('ASIA', BOUNDED, UPPER_ALNUM, 16, 16),
  prefixed('LTAI', BOUNDED, ALNUM, 12, 20),
  prefixed('AKID', BOUNDED, ALNUM, 28, 36),
  // Collaboration and payment services.
  prefixed('xoxa-', RUN, ALNUM_DASH, 10),
  prefixed('xoxb-', RUN, ALNUM_DASH, 10),
  prefixed('xoxp-', RUN, ALNUM_DASH, 10),
  prefixed('xoxr-', RUN, ALNUM_DASH, 10),
  prefixed('xoxs-', RUN, ALNUM_DASH, 10),
  prefixed('sk_live_', RUN, ALNUM, 16),
  prefixed('sk_test_', RUN, ALNUM, 16),
  prefixed('rk_live_', RUN, ALNUM, 16),
  prefixed('rk_test_', RUN, ALNUM, 16),
  prefixed('whsec_', RUN, ALNUM, 24),
  prefixed('eyJ', JWT, KEY, 8, 2048),
]

/** Lookup tables derived from CREDENTIAL_FORMATS. */
export interface FormatTables {
  readonly classes: Uint16Array
  readonly literals: readonly string[]
  readonly literalLength: Uint8Array
  readonly literalKind: Uint8Array
  readonly literalShape: Uint8Array
  readonly literalRun: Uint16Array
  readonly literalMin: Int32Array
  readonly literalMax: Int32Array
  readonly literalOverlap: Uint8Array
  readonly prefixSource: string
  readonly ending: Int8Array
  readonly sharedEndings: readonly (readonly number[] | undefined)[]
}

let cachedTables: FormatTables | undefined

/** Build and cache the shared read-only format tables. */
export function formatTables(): FormatTables {
  cachedTables ??= buildTables()
  return cachedTables
}

function buildTables(): FormatTables {
  const formats = CREDENTIAL_FORMATS
  const literals = formats.map(f => f.literal)
  const { ending, sharedEndings } = endingTables(literals)
  return {
    classes: charClasses(),
    literals,
    literalLength: Uint8Array.from(literals, literal => literal.length),
    literalKind: Uint8Array.from(formats, f => f.kind),
    literalShape: Uint8Array.from(formats, f => f.shape),
    literalRun: Uint16Array.from(formats, f => f.run),
    literalMin: Int32Array.from(formats, f => f.min),
    literalMax: Int32Array.from(formats, f => f.max),
    literalOverlap: Uint8Array.from(literals, literal => overlap(literal, literals)),
    prefixSource: alternation(literals),
    ending,
    sharedEndings,
  }
}

function charClasses(): Uint16Array {
  const classes = new Uint16Array(128)
  for (let code = 0; code < 128; code++) {
    const upper = code >= 65 && code <= 90
    const lower = code >= 97 && code <= 122
    const digit = code >= 48 && code <= 57
    const alnum = upper || lower || digit
    const authority = !((code >= 9 && code <= 13) || code === 32 || code === 47 || code === 64 || code === 63 || code === 35)
    classes[code] = (alnum || code === 95 || code === 45 ? KEY : 0) | (alnum ? ALNUM : 0) | (alnum || code === 95 ? WORD : 0)
      | (alnum || code === 45 ? ALNUM_DASH : 0) | (upper || digit ? UPPER_ALNUM : 0) | (upper || digit || code === 32 ? LABEL : 0)
      | (upper || lower || digit || code === 43 || code === 46 || code === 45 ? SCHEME : 0) | (upper || lower ? LETTER : 0)
      | (authority && code !== 58 ? USER : 0) | (authority ? PASSWORD : 0)
  }
  return classes
}

function overlap(literal: string, literals: readonly string[]): number {
  for (let size = literal.length - 1; size > 0; size--) {
    const suffix = literal.slice(-size)
    if (literals.some(other => other.startsWith(suffix))) return size
  }
  return 0
}

function endingTables(literals: readonly string[]): Pick<FormatTables, 'ending' | 'sharedEndings'> {
  const ending = new Int8Array(128 * 128)
  const sharedEndings: number[][] = []
  literals.forEach((literal, index) => {
    const key = literal.charCodeAt(literal.length - 2) * 128 + literal.charCodeAt(literal.length - 1)
    const existing = ending[key] as number
    if (existing === 0) {
      ending[key] = index + 1
      return
    }
    if (existing > 0) {
      sharedEndings[key] = [existing - 1]
      ending[key] = -1
    }
    ;(sharedEndings[key] as number[]).push(index)
  })
  return { ending, sharedEndings }
}

const escapeRegex = (literal: string): string => literal.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')

function alternation(literals: readonly string[]): string {
  const groups = new Map<string, string[]>()
  for (const literal of literals) groups.set(literal.charAt(0), [...groups.get(literal.charAt(0)) ?? [], literal.slice(1)])
  return [...groups].map(([head, tails]) => tails.length === 1
    ? escapeRegex(head + tails.join(''))
    : `${escapeRegex(head)}(?:${alternation(tails)})`).join('|')
}

/** Builds display masks while preserving line breaks and visible prefixes. */
export class CredentialMasks {
  private readonly marksOnly = MASK.repeat(SHARED_MARKS)
  private readonly marksLf = `${this.marksOnly}\n`
  private readonly marksCr = `${this.marksOnly}\r`
  private readonly ordinary = /[^\r\n\ud800-\udfff]*/y

  masked(text: string, kind: number, plain: boolean, start: number, end: number): string {
    if (kind === ADDRESS) return this.range(text, start, end)
    if (kind === PREFIXED) {
      const prefix = text.slice(start, start + VISIBLE_PREFIX)
      return prefix + (plain ? this.marks(end - start - VISIBLE_PREFIX) : this.range(text, start + VISIBLE_PREFIX, end))
    }
    return this.keyBlock(text, start, end)
  }

  private marks(count: number): string {
    return count <= SHARED_MARKS ? this.marksOnly.slice(0, count) : MASK.repeat(count)
  }

  private marksThen(count: number, code: number): string {
    return count <= SHARED_MARKS
      ? (code === 10 ? this.marksLf : this.marksCr).slice(SHARED_MARKS - count)
      : MASK.repeat(count) + (code === 10 ? '\n' : '\r')
  }

  private keyBlock(text: string, start: number, end: number): string {
    let bodyStart = start
    for (let index = start; index < end; index++) {
      if (text.charCodeAt(index) === 10) {
        bodyStart = index + 1
        break
      }
    }
    let bodyEnd = end
    for (let index = end - '\n-----END'.length; index >= bodyStart; index--) {
      if (text.charCodeAt(index) === 10 && text.startsWith('-----END', index + 1)) {
        bodyEnd = index
        break
      }
    }
    const bounded = bodyEnd === text.length || text.charCodeAt(bodyEnd) === 10 || text.charCodeAt(bodyEnd) === 13
    const body = bounded ? this.lines(text, bodyStart, bodyEnd) : this.range(text, bodyStart, bodyEnd)
    return text.slice(start, bodyStart) + body + text.slice(bodyEnd, end)
  }

  private range(text: string, start: number, end: number): string {
    let masked = ''
    let count = 0
    for (let index = start; index < end; index++) {
      const code = text.charCodeAt(index)
      if (code === 10 || code === 13) {
        masked += this.marksThen(count, code)
        count = 0
        continue
      }
      if (code >= 0xd800 && code <= 0xdbff && index + 1 < end) {
        const next = text.charCodeAt(index + 1)
        if (next >= 0xdc00 && next <= 0xdfff) index++
      }
      count++
    }
    return masked + this.marks(count)
  }

  private lines(text: string, start: number, end: number): string {
    const ordinary = this.ordinary
    let masked = ''
    let count = 0
    let index = start
    while (index < end) {
      ordinary.lastIndex = index
      ordinary.test(text)
      const stop = Math.min(ordinary.lastIndex, end)
      count += stop - index
      if (stop === end) break
      const code = text.charCodeAt(stop)
      index = stop + 1
      if (code === 10 || code === 13) {
        masked += this.marksThen(count, code)
        count = 0
        continue
      }
      if (code <= 0xdbff && index < end) {
        const next = text.charCodeAt(index)
        if (next >= 0xdc00 && next <= 0xdfff) index++
      }
      count++
    }
    return masked + this.marks(count)
  }
}

const KEY_SLOTS = 0
const KEY_NEXT = 8
const ALNUM_SLOT = 9
const WORD_SLOT = 11
const ALNUM_DASH_SLOT = 13
const UPPER_ALNUM_SLOT = 15
const USER_SLOT = 17
const PASSWORD_SLOT = 19
const DIGIT_FROM = 21
const DIGIT_AT = 22
const BLOCK_FROM = 23
const BLOCK_END_START = 24
const BLOCK_END = 25
const CANDIDATE_START = 26
/** Earliest header from which this text has no valid `-----END` marker. */
const BLOCK_NO_END_FROM = 27
const MEMO_SIZE = 28

function isWideSpace(code: number): boolean {
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029
    || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff
}

function runEnd(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start
  pattern.test(text)
  return pattern.lastIndex
}

/** A matched credential span returned by CredentialScanner. */
export interface SecretMatch {
  readonly start: number
  readonly end: number
  readonly masked: string
}

/**
 * Stateful, synchronous credential scanner with per-text memoization.
 */
export class CredentialScanner {
  private readonly classes: Uint16Array
  private readonly literals: readonly string[]
  private readonly literalLength: Uint8Array
  private readonly literalKind: Uint8Array
  private readonly literalShape: Uint8Array
  private readonly literalMin: Int32Array
  private readonly literalMax: Int32Array
  private readonly literalOverlap: Uint8Array
  private readonly ending: Int8Array
  private readonly sharedEndings: readonly (readonly number[] | undefined)[]
  private readonly literalSlot: Uint8Array
  private readonly literalPattern: readonly RegExp[]
  private readonly prefixes: RegExp
  private readonly keyRun = /[A-Za-z0-9_-]*/y
  private readonly userRun = /[^\s/:@?#]*/y
  private readonly passwordRun = /[^\s/@?#]*/y
  private readonly nonDigits = /\D*/y
  private readonly masks = new CredentialMasks()
  private readonly memo = new Int32Array(MEMO_SIZE).fill(-1)
  private text = ''

  constructor(tables: FormatTables) {
    this.classes = tables.classes
    this.literals = tables.literals
    this.literalLength = tables.literalLength
    this.literalKind = tables.literalKind
    this.literalShape = tables.literalShape
    this.literalMin = tables.literalMin
    this.literalMax = tables.literalMax
    this.literalOverlap = tables.literalOverlap
    this.ending = tables.ending
    this.sharedEndings = tables.sharedEndings
    this.prefixes = new RegExp(tables.prefixSource, 'g')
    const patterns = new Map<number, readonly [slot: number, pattern: RegExp]>([
      [ALNUM, [ALNUM_SLOT, /[A-Za-z0-9]*/y]],
      [WORD, [WORD_SLOT, /\w*/y]],
      [ALNUM_DASH, [ALNUM_DASH_SLOT, /[A-Za-z0-9-]*/y]],
      [UPPER_ALNUM, [UPPER_ALNUM_SLOT, /[A-Z0-9]*/y]],
    ])
    this.literalSlot = Uint8Array.from(tables.literalRun, run => patterns.get(run)?.[0] ?? 0)
    this.literalPattern = Array.from(tables.literalRun, run => patterns.get(run)?.[1] ?? this.keyRun)
  }

  /** Find the nearest recognized credential at or after `from`. */
  match(text: string, from: number): SecretMatch | undefined {
    if (text !== this.text) {
      this.memo.fill(-1)
      this.text = text
    }
    const prefixes = this.prefixes
    const length = text.length
    let start = -1
    let end = -1
    let kind = PREFIXED
    let plain = true
    let deferredEnd = this.addressBefore(from)
    let deferredStart = deferredEnd < 0 ? -1 : this.slot(CANDIDATE_START)
    prefixes.lastIndex = from
    while (prefixes.test(text)) {
      const literalEnd = prefixes.lastIndex
      const literal = this.literalEndingAt(literalEnd)
      const at = literalEnd - (this.literalLength[literal] as number)
      prefixes.lastIndex = literalEnd - (this.literalOverlap[literal] as number)
      if (deferredStart >= 0 && deferredStart <= at) {
        if (start < 0) {
          start = deferredStart
          end = deferredEnd
          kind = ADDRESS
        } else if (deferredStart >= end) {
          break
        }
        deferredStart = -1
      }
      if (start >= 0 && (at >= end || end === length)) break
      const literalKind = this.literalKind[literal] as number
      if (literalKind === ADDRESS) {
        deferredEnd = this.addressPassword(at)
        deferredStart = deferredEnd < 0 ? -1 : this.slot(CANDIDATE_START)
        continue
      }
      const candidateEnd = literalKind === KEY_BLOCK ? this.keyBlockEnd(at) : this.prefixedEnd(literal, at)
      if (candidateEnd < 0) continue
      if (start < 0) {
        start = at
        end = candidateEnd
        kind = literalKind
        plain = literalKind === PREFIXED
      } else if (candidateEnd > end) {
        end = candidateEnd
        if (literalKind !== PREFIXED) plain = false
      }
    }
    if (start < 0 && deferredStart >= 0) {
      start = deferredStart
      end = deferredEnd
      kind = ADDRESS
    }
    if (start < 0) return undefined
    return { start, end, masked: this.masks.masked(text, kind, plain, start, end) }
  }

  private slot(index: number): number {
    return this.memo[index] as number
  }

  private isWordAt(index: number): boolean {
    const code = this.text.charCodeAt(index)
    return code < 128 && ((this.classes[code] as number) & WORD) !== 0
  }

  private isUserCode(code: number): boolean {
    return code < 128 ? ((this.classes[code] as number) & USER) !== 0 : code === code && !isWideSpace(code)
  }

  private literalEndingAt(end: number): number {
    const text = this.text
    const key = text.charCodeAt(end - 2) * 128 + text.charCodeAt(end - 1)
    const literal = this.ending[key] as number
    if (literal > 0) return literal - 1
    const shared = this.sharedEndings[key] as readonly number[]
    let index = 0
    for (; index < shared.length - 1; index++) {
      const candidate = shared[index] as number
      if (text.startsWith(this.literals[candidate] as string, end - (this.literalLength[candidate] as number))) break
    }
    return shared[index] as number
  }

  private keyRunEnd(start: number): number {
    for (let slot = KEY_SLOTS; slot < KEY_NEXT; slot += 2) {
      if (this.slot(slot) <= start && start <= this.slot(slot + 1)) return this.slot(slot + 1)
    }
    const end = runEnd(this.keyRun, this.text, start)
    const next = (this.slot(KEY_NEXT) + 1) & 3
    this.memo[KEY_NEXT] = next
    this.memo[KEY_SLOTS + 2 * next] = start
    this.memo[KEY_SLOTS + 2 * next + 1] = end
    return end
  }

  private memoRunEnd(pattern: RegExp, start: number, slot: number): number {
    if (this.slot(slot) <= start && start <= this.slot(slot + 1)) return this.slot(slot + 1)
    const end = runEnd(pattern, this.text, start)
    this.memo[slot] = start
    this.memo[slot + 1] = end
    return end
  }

  private nextDigit(start: number): number {
    if (this.slot(DIGIT_FROM) <= start && start <= this.slot(DIGIT_AT)) return this.slot(DIGIT_AT)
    this.memo[DIGIT_FROM] = start
    this.memo[DIGIT_AT] = runEnd(this.nonDigits, this.text, start)
    return this.slot(DIGIT_AT)
  }

  private labelEnd(start: number): number {
    const text = this.text
    const limit = Math.min(text.length, start + 52)
    let index = start
    while (index < limit) {
      const code = text.charCodeAt(index)
      if (code > 127 || ((this.classes[code] as number) & LABEL) === 0) break
      index++
    }
    const tail = index - 'PRIVATE KEY'.length
    return index < start + 52 && tail >= start && text.startsWith('PRIVATE KEY-----', tail) ? tail + 'PRIVATE KEY-----'.length : -1
  }

  private keyBlockEnd(at: number): number {
    const header = this.labelEnd(at + '-----BEGIN '.length)
    if (header < 0) return -1
    if (this.slot(BLOCK_FROM) <= header && header <= this.slot(BLOCK_END_START)) return this.slot(BLOCK_END)
    const text = this.text
    let endStart = -1
    let end = -1
    const noEndFrom = this.slot(BLOCK_NO_END_FROM)
    const skipEndSearch = noEndFrom >= 0 && header >= noEndFrom
    if (!skipEndSearch) {
      for (let line = text.indexOf('-----END ', header); line >= 0; line = text.indexOf('-----END ', line + 1)) {
        const found = this.labelEnd(line + '-----END '.length)
        if (found < 0) continue
        endStart = line
        end = found
        break
      }
      if (end < 0) this.memo[BLOCK_NO_END_FROM] = header
    }
    if (end < 0) {
      let body = header
      while (body < text.length) {
        const code = text.charCodeAt(body)
        if (code !== 32 && code !== 9) break
        body++
      }
      const afterHeaderLine = body
      if (text.charCodeAt(body) === 13) body++
      if (text.charCodeAt(body) === 10) body++
      if (body === afterHeaderLine || body >= text.length) return -1
      endStart = text.length
      end = text.length
    }
    this.memo[BLOCK_FROM] = header
    this.memo[BLOCK_END_START] = endStart
    this.memo[BLOCK_END] = end
    return end
  }

  private schemeBefore(at: number): boolean {
    const text = this.text
    for (let start = at - 1; start >= 0 && start >= at - 16; start--) {
      const code = text.charCodeAt(start)
      const bits = code < 128 ? (this.classes[code] as number) : 0
      if ((bits & SCHEME) === 0) return false
      if ((bits & LETTER) !== 0 && at - start >= 2 && !this.isWordAt(start - 1)) return true
    }
    return false
  }

  private addressPassword(at: number): number {
    if (!this.schemeBefore(at)) return -1
    const text = this.text
    const userStart = at + '://'.length
    const userEnd = this.memoRunEnd(this.userRun, userStart, USER_SLOT)
    if (userEnd - userStart > 256 || text.charCodeAt(userEnd) !== 58) return -1
    const start = userEnd + 1
    const end = this.memoRunEnd(this.passwordRun, start, PASSWORD_SLOT)
    if (end === start || text.charCodeAt(end) !== 64) return -1
    this.memo[CANDIDATE_START] = start
    return end
  }

  private addressBefore(from: number): number {
    const text = this.text
    if (from < 3) return -1
    if (text.startsWith('://', from - 1)) return this.addressPassword(from - 1)
    if (text.startsWith('://', from - 2)) return this.addressPassword(from - 2)
    let index = from - 1
    const before = text.charCodeAt(index)
    let passwordStart: number
    if (before === 58) {
      passwordStart = from
      index--
    } else if (this.isUserCode(before)) {
      const userEnd = this.memoRunEnd(this.userRun, from, USER_SLOT)
      if (text.charCodeAt(userEnd) !== 58) return -1
      passwordStart = userEnd + 1
    } else {
      return text.startsWith('://', from - 3) ? this.addressPassword(from - 3) : -1
    }
    const passwordEnd = this.memoRunEnd(this.passwordRun, passwordStart, PASSWORD_SLOT)
    if (passwordEnd === passwordStart || text.charCodeAt(passwordEnd) !== 64) return -1
    const lowest = Math.max(0, passwordStart - 258)
    while (index >= lowest && this.isUserCode(text.charCodeAt(index))) index--
    return index >= 2 && text.startsWith('://', index - 2) ? this.addressPassword(index - 2) : -1
  }

  private prefixedEnd(literal: number, at: number): number {
    if (this.isWordAt(at - 1)) return -1
    const text = this.text
    const start = at + (this.literalLength[literal] as number)
    const shape = this.literalShape[literal] as number
    const min = this.literalMin[literal] as number
    if (shape === SK) {
      const digit = this.nextDigit(start)
      if (digit - start > 255) return -1
      const end = this.keyRunEnd(start)
      return end - start >= min && digit < end ? end : -1
    }
    const slot = this.literalSlot[literal] as number
    const end = slot === 0 ? this.keyRunEnd(start) : this.memoRunEnd(this.literalPattern[literal] as RegExp, start, slot)
    const length = end - start
    if (length < min) return -1
    if (shape === RUN) return end
    if (shape === GOOGLE) return start + min
    if (shape === BOUNDED) return length <= (this.literalMax[literal] as number) && !this.isWordAt(end) ? end : -1
    if (length > (this.literalMax[literal] as number) || !text.startsWith('.eyJ', end)) return -1
    const payloadStart = end + '.eyJ'.length
    const payloadEnd = this.keyRunEnd(payloadStart)
    if (payloadEnd - payloadStart < min || text.charCodeAt(payloadEnd) !== 46) return -1
    const signatureEnd = this.keyRunEnd(payloadEnd + 1)
    return signatureEnd - (payloadEnd + 1) >= min ? signatureEnd : -1
  }
}

/** A plain or masked credential segment of a user message. */
export type SecretTextSegment =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'secret'
      readonly raw: string
      readonly masked: string
      readonly start: number
      readonly end: number
    }

type SecretSpan = Extract<SecretTextSegment, { kind: 'secret' }>

let sharedScanner: CredentialScanner | undefined

/** Create a standalone credential scanner instance. */
export function createSecretScanner(): CredentialScanner {
  return new CredentialScanner(formatTables())
}

/** Split `text` into plain text and recognized credential segments without modifying `text`. */
export function scanSecretSegments(text: string): SecretTextSegment[] {
  if (!text) return []
  sharedScanner ??= createSecretScanner()
  const segments: SecretTextSegment[] = []
  let cursor = 0
  while (cursor < text.length) {
    const match = sharedScanner.match(text, cursor)
    if (!match || match.end <= cursor) break
    if (match.start > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, match.start) })
    }
    segments.push({
      kind: 'secret',
      raw: text.slice(match.start, match.end),
      masked: match.masked,
      start: match.start,
      end: match.end,
    })
    cursor = match.end
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) })
  }
  return segments
}

/**
 * UTF-16 index → code-point offset table used by CredentialMasks.
 * A low-surrogate index maps to the same code point as its high surrogate so a
 * supplementary-plane character stays one mask slot, matching `range` / `lines`.
 * Slot `text.length` holds the total code-point count.
 */
function codePointOffsetTable(text: string): Uint32Array {
  const table = new Uint32Array(text.length + 1)
  let offset = 0
  for (let index = 0; index < text.length; ) {
    table[index] = offset
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        table[index + 1] = offset
        index += 2
        offset++
        continue
      }
    }
    index++
    offset++
  }
  table[text.length] = offset
  return table
}

function codePointOffsetAt(table: Uint32Array, textLength: number, utf16Offset: number): number {
  const end = Math.min(Math.max(0, utf16Offset), textLength)
  return table[end] as number
}

/**
 * Map credentials found in `sourceText` onto a display slice via original indices.
 * Display characters that belong to one original credential stay one secret span;
 * a slice whose characters are all still visible (for example a PEM header) stays text.
 */
export function projectSecretSegments(
  sourceSecrets: readonly SecretTextSegment[],
  displayText: string,
  sourceIndexAt: (displayIndex: number) => number,
): SecretTextSegment[] {
  if (!displayText) return []
  const secrets = sourceSecrets.filter((segment): segment is SecretSpan => (
    segment.kind === 'secret'
  ))
  if (secrets.length === 0) return [{ kind: 'text', text: displayText }]

  const owner: (SecretSpan | null)[] = Array(displayText.length)
  for (let displayIndex = 0; displayIndex < displayText.length; displayIndex++) {
    const sourceIndex = sourceIndexAt(displayIndex)
    owner[displayIndex] = secrets.find((secret) => secret.start <= sourceIndex && sourceIndex < secret.end) ?? null
  }

  // One linear pass per credential; reused across the display fragments of that credential.
  const offsetTables = new Map<SecretSpan, Uint32Array>()
  const tableOf = (secret: SecretSpan): Uint32Array => {
    let table = offsetTables.get(secret)
    if (!table) {
      table = codePointOffsetTable(secret.raw)
      offsetTables.set(secret, table)
    }
    return table
  }

  const segments: SecretTextSegment[] = []
  let cursor = 0
  while (cursor < displayText.length) {
    const current = owner[cursor] ?? null
    let end = cursor + 1
    while (end < displayText.length && owner[end] === current) end++
    const raw = displayText.slice(cursor, end)
    if (!current) {
      segments.push({ kind: 'text', text: raw })
    } else {
      const table = tableOf(current)
      let masked = ''
      for (let displayIndex = cursor; displayIndex < end; displayIndex++) {
        const sourceIndex = sourceIndexAt(displayIndex)
        const maskIndex = codePointOffsetAt(table, current.raw.length, sourceIndex - current.start)
        masked += current.masked[maskIndex] ?? MASK
      }
      if (masked === raw) {
        segments.push({ kind: 'text', text: raw })
      } else {
        segments.push({ kind: 'secret', raw, masked, start: cursor, end })
      }
    }
    cursor = end
  }
  return segments
}
