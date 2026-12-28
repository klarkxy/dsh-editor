import { describe, expect, it } from 'vitest'
import { MASK, projectSecretSegments, scanSecretSegments } from './secret-mask.ts'

describe('scanSecretSegments', () => {
  it('returns empty array for empty text and plain segment when no credentials exist', () => {
    expect(scanSecretSegments('')).toEqual([])
    expect(scanSecretSegments('普通对话，没有密钥。')).toEqual([
      { kind: 'text', text: '普通对话，没有密钥。' },
    ])
  })

  it('masks sk- keys with digits while leaving non-secret sk- identifiers plain', () => {
    const skKey = 'sk-proj-1234567890abcdefghij'
    const input = `请用 ${skKey} 测试连接`
    const segments = scanSecretSegments(input)
    expect(segments).toEqual([
      { kind: 'text', text: '请用 ' },
      {
        kind: 'secret',
        raw: skKey,
        masked: `sk-proj-${MASK.repeat(skKey.length - 8)}`,
        start: 3,
        end: 3 + skKey.length,
      },
      { kind: 'text', text: ' 测试连接' },
    ])
    // Original string is never mutated.
    expect(input).toContain(skKey)

    expect(scanSecretSegments('sk-no-digits-at-all-here-long-slug')).toEqual([
      { kind: 'text', text: 'sk-no-digits-at-all-here-long-slug' },
    ])
  })

  it('recognizes provider keys, JWTs, URL passwords, and multi-line private key blocks', () => {
    const google = `${['AIza', 'SyD'].join('')}-1234567890abcdefghijklmnopqrstu`
    const ghp = `ghp_${'a1b2c3'.repeat(6)}`
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature12345'
    const urlText = 'postgres://admin:s3cr3tPass@db.example.com:5432/app'
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'

    expect(scanSecretSegments(google)).toEqual([
      {
        kind: 'secret',
        raw: google,
        masked: `AIzaSyD-${MASK.repeat(google.length - 8)}`,
        start: 0,
        end: google.length,
      },
    ])

    expect(scanSecretSegments(ghp)[0]).toMatchObject({
      kind: 'secret',
      raw: ghp,
      masked: `ghp_a1b2${MASK.repeat(ghp.length - 8)}`,
    })

    expect(scanSecretSegments(jwt)[0]).toMatchObject({
      kind: 'secret',
      raw: jwt,
    })

    expect(scanSecretSegments(urlText)).toEqual([
      { kind: 'text', text: 'postgres://admin:' },
      {
        kind: 'secret',
        raw: 's3cr3tPass',
        masked: MASK.repeat(10),
        start: 17,
        end: 27,
      },
      { kind: 'text', text: '@db.example.com:5432/app' },
    ])

    expect(scanSecretSegments(pem)).toEqual([
      {
        kind: 'secret',
        raw: pem,
        masked: `-----BEGIN RSA PRIVATE KEY-----\n${MASK.repeat(16)}\n-----END RSA PRIVATE KEY-----`,
        start: 0,
        end: pem.length,
      },
    ])
  })

  it('masks multiple credentials in one message in order', () => {
    const first = 'sk-first1234567890abcdef'
    const second = `npm_${'9a8b7c'.repeat(6)}`
    const segments = scanSecretSegments(`a=${first} b=${second}`)
    expect(segments.map((segment) => segment.kind)).toEqual(['text', 'secret', 'text', 'secret'])
    expect(segments[1]).toMatchObject({ kind: 'secret', raw: first })
    expect(segments[3]).toMatchObject({ kind: 'secret', raw: second })
  })

  it('masks URL passwords when the scheme letters are uppercase or mixed case', () => {
    const password = 'demo-password'
    for (const scheme of ['HTTPS', 'Https', 'hTTps']) {
      const input = `${scheme}://alice:${password}@example.com`
      expect(scanSecretSegments(input)).toEqual([
        { kind: 'text', text: `${scheme}://alice:` },
        {
          kind: 'secret',
          raw: password,
          masked: MASK.repeat(password.length),
          start: scheme.length + '://alice:'.length,
          end: scheme.length + '://alice:'.length + password.length,
        },
        { kind: 'text', text: '@example.com' },
      ])
    }
  })

  it('leaves a private-key header citation readable and still masks truncated key bodies', () => {
    const citation = '请解释 -----BEGIN PRIVATE KEY----- 这行代表什么？'
    expect(scanSecretSegments(citation)).toEqual([{ kind: 'text', text: citation }])

    const truncated = '-----BEGIN PRIVATE KEY-----\nMIIEpAIBAAKCAQEA'
    expect(scanSecretSegments(truncated)).toEqual([
      {
        kind: 'secret',
        raw: truncated,
        masked: `-----BEGIN PRIVATE KEY-----\n${MASK.repeat(16)}`,
        start: 0,
        end: truncated.length,
      },
    ])
  })

  it('masks truncated keys whose header line has trailing spaces', () => {
    const truncated = '-----BEGIN PRIVATE KEY----- \t\nMIIEpAIBAAKCAQEA'
    expect(scanSecretSegments(truncated)).toEqual([
      {
        kind: 'secret',
        raw: truncated,
        masked: `-----BEGIN PRIVATE KEY----- \t\n${MASK.repeat(16)}`,
        start: 0,
        end: truncated.length,
      },
    ])
  })

  it('projects a quote-split private key so the body without a header stays masked', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
    const source = `> ${pem}`
    const secrets = scanSecretSegments(source)
    expect(secrets.some((segment) => segment.kind === 'secret' && segment.raw.includes('MIIEpAIBAAKCAQEA'))).toBe(true)

    const header = '-----BEGIN RSA PRIVATE KEY-----'
    const body = 'MIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
    const headerStart = source.indexOf(header)
    const bodyStart = source.indexOf('MIIEpAIBAAKCAQEA')
    const headerProjected = projectSecretSegments(secrets, header, (index) => headerStart + index)
    const bodyProjected = projectSecretSegments(secrets, body, (index) => bodyStart + index)

    expect(headerProjected).toEqual([{ kind: 'text', text: header }])
    expect(bodyProjected.some((segment) => segment.kind === 'secret')).toBe(true)
    expect(bodyProjected.map((segment) => (
      segment.kind === 'secret' ? segment.masked : segment.text
    )).join('')).not.toContain('MIIEpAIBAAKCAQEA')
    expect(bodyProjected.map((segment) => (
      segment.kind === 'secret' ? segment.raw : segment.text
    )).join('')).toContain('MIIEpAIBAAKCAQEA')
  })

  it('projects URL passwords with non-BMP characters without leaking the tail', () => {
    const cases = [
      `pass\u{1F511}word`,
      `secret\u{1F511}`,
      `\u{1F511}`,
      `ab\u{1D400}cd`,
    ]
    for (const password of cases) {
      const source = `> postgres://admin:${password}@db.example.com`
      const secrets = scanSecretSegments(source)
      const scanned = secrets.find((segment) => segment.kind === 'secret')
      expect(scanned).toMatchObject({ kind: 'secret', raw: password })
      expect(scanned && scanned.kind === 'secret' ? scanned.masked : '').toBe(
        MASK.repeat([...password].length),
      )

      const display = `postgres://admin:${password}@db.example.com`
      const displayStart = source.indexOf(display)
      const projected = projectSecretSegments(secrets, display, (index) => displayStart + index)
      const shown = projected.map((segment) => (
        segment.kind === 'secret' ? segment.masked : segment.text
      )).join('')
      const passwordSegment = projected.find((segment) => segment.kind === 'secret' && segment.raw === password)

      expect(shown).not.toContain(password)
      expect(shown).not.toContain('\u{1F511}')
      expect(shown).not.toContain('\u{1D400}')
      expect(passwordSegment).toBeDefined()
      expect(passwordSegment && passwordSegment.kind === 'secret'
        ? [...passwordSegment.masked].every((ch) => ch === MASK)
        : false).toBe(true)
    }
  })

  it('stays linear on repeated header citations and still masks a later truncated body', () => {
    const citation = 'A -----BEGIN PRIVATE KEY----- header only.\n'
    const many = citation.repeat(10_000)
    const started = Date.now()
    expect(scanSecretSegments(many)).toEqual([{ kind: 'text', text: many }])
    expect(Date.now() - started).toBeLessThan(1000)

    const truncated = '-----BEGIN PRIVATE KEY-----\nMIIEpAIBAAKCAQEA'
    const mixed = `${citation.repeat(50)}${truncated}`
    const segments = scanSecretSegments(mixed)
    expect(segments.at(-1)).toEqual({
      kind: 'secret',
      raw: truncated,
      masked: `-----BEGIN PRIVATE KEY-----\n${MASK.repeat(16)}`,
      start: citation.length * 50,
      end: mixed.length,
    })
  })

  it('projects a truncated private key across fragments in linear time, including surrogates and newlines', () => {
    const header = '-----BEGIN PRIVATE KEY-----'
    const keyBody = 'MIIEpAIBAAKCAQEA'
    const logLine = `diag \u{1F511} dump\n`
    const logs = logLine.repeat(1_500)
    const source = `> ${header}\n${keyBody}\n${logs}`
    const secrets = scanSecretSegments(source)
    const scanned = secrets.find((segment) => segment.kind === 'secret')
    expect(scanned).toMatchObject({ kind: 'secret', start: source.indexOf(header), end: source.length })

    const headerStart = source.indexOf(header)
    const body = `${keyBody}\n${logs}`
    const bodyStart = source.indexOf(keyBody)
    const headerProjected = projectSecretSegments(secrets, header, (index) => headerStart + index)

    const started = Date.now()
    const bodyProjected = projectSecretSegments(secrets, body, (index) => bodyStart + index)
    expect(Date.now() - started).toBeLessThan(250)

    expect(headerProjected).toEqual([{ kind: 'text', text: header }])
    expect(bodyProjected.some((segment) => segment.kind === 'secret')).toBe(true)
    const shown = bodyProjected.map((segment) => (
      segment.kind === 'secret' ? segment.masked : segment.text
    )).join('')
    expect(shown).not.toContain(keyBody)
    expect(shown).not.toContain('dump')
    expect(shown).not.toContain('\u{1F511}')
    expect(shown).toContain('\n')
    expect(bodyProjected.map((segment) => (
      segment.kind === 'secret' ? segment.raw : segment.text
    )).join('')).toBe(body)

    const later = logLine
    const laterStart = source.lastIndexOf(logLine)
    const laterProjected = projectSecretSegments(secrets, later, (index) => laterStart + index)
    const laterShown = laterProjected.map((segment) => (
      segment.kind === 'secret' ? segment.masked : segment.text
    )).join('')
    expect(laterProjected.some((segment) => segment.kind === 'secret')).toBe(true)
    expect(laterShown).not.toContain('dump')
    expect(laterShown).not.toContain('\u{1F511}')
    expect(laterShown).toContain('\n')
    expect([...laterShown.replaceAll('\n', '')].every((ch) => ch === MASK)).toBe(true)
  })
})
