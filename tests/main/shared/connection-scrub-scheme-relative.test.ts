/**
 * Third review of issue #339 — `scrubConnectionText` (the one credential
 * scrub for connection, git and WSDL reference text) needed a scheme: a
 * scheme-relative reference (`//user:pass@host/x?api_key=…`, legal in a
 * WSDL / XSD `location`) kept its userinfo and its query.
 */
import { describe, expect, it } from 'vitest'
import { scrubConnectionText } from '../../../src/shared/connection-error'

const REF = '//alice:CANARY-pw@remote.test/types.xsd?api_key=CANARY-key&v=1'

describe('scrubConnectionText — scheme-relative URLs', () => {
  it('the reference itself (also as its own context URL) keeps host and path only', () => {
    expect(scrubConnectionText(REF, REF)).toBe('//remote.test/types.xsd')
    expect(scrubConnectionText(REF, undefined)).toBe('//remote.test/types.xsd')
  })

  it('inside a sentence, quoted or after "="', () => {
    for (const text of [
      `refers to “${REF}”, refused`,
      `schemaLocation="${REF}"`,
      `location=${REF} refused`,
      `see (${REF})`,
    ]) {
      expect(scrubConnectionText(text, undefined)).not.toContain('CANARY')
    }
  })

  it('a credential-named query value of a relative context URL is blanked where echoed', () => {
    const ctx = 'types.xsd?api_key=CANARY-key'
    expect(scrubConnectionText(`${ctx} is missing`, ctx)).not.toContain('CANARY')
  })

  it('leaves what is no URL alone: absolute URLs as before, a path with "//", a comment', () => {
    expect(scrubConnectionText('GET https://h.test/a?x=1 failed', undefined)).toBe(
      'GET https://h.test/a failed',
    )
    expect(scrubConnectionText('file:///tmp/a.xsd?x=1', undefined)).toBe('file:///tmp/a.xsd')
    expect(scrubConnectionText('dir/a//b.xsd?v=2 missing', undefined)).toBe(
      'dir/a//b.xsd?v=2 missing',
    )
    expect(scrubConnectionText('// not a URL', undefined)).toBe('// not a URL')
  })
})
