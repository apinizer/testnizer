/**
 * Issue #339 — a local WSDL's failures, warnings and link notes reach the UI
 * as stable codes (`src/shared/wsdl-source.ts`); the renderer words them in
 * the UI language under `wsdlSource.<CODE>` (`lib/wsdl-source-text.ts`).
 *
 * The keys are built at run time, so the literal-key coverage test
 * (`i18n-key-coverage.test.ts`) cannot see them. This guard pins every code:
 * both locales define it, EN is main's own sentence, TR is translated, the
 * placeholders are the same in both, and an unknown code falls back to the
 * English text main sent.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { WSDL_LINK_NOTE_CODE, WSDL_SOURCE_TEXT } from '../../src/shared/wsdl-source'
import { setLocale, t, valuesInAllLocales } from '../../src/renderer/lib/i18n'
import {
  WSDL_LINK_NOTE_PREVIEW_KEY,
  translatedWsdlWarnings,
  wsdlFailureText,
  wsdlIssueText,
  wsdlLinkNoteText,
} from '../../src/renderer/lib/wsdl-source-text'

const placeholders = (s: string): string[] =>
  [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort()

afterEach(() => setLocale('en'))

describe('every WSDL source code has EN and TR text', () => {
  for (const code of Object.keys(WSDL_SOURCE_TEXT) as Array<keyof typeof WSDL_SOURCE_TEXT>) {
    it(code, () => {
      const key = `wsdlSource.${code}`
      expect(valuesInAllLocales(key), key).toHaveLength(2)
      setLocale('en')
      expect(t(key)).toBe(WSDL_SOURCE_TEXT[code])
      setLocale('tr')
      const tr = t(key)
      expect(tr).not.toBe(WSDL_SOURCE_TEXT[code])
      expect(placeholders(tr)).toEqual(placeholders(WSDL_SOURCE_TEXT[code]))
    })
  }
})

describe('the Import preview (step 3) says what the import WILL store', () => {
  const previewKeys = [
    'import.wsdlSource.linkPreview',
    ...Object.values(WSDL_LINK_NOTE_PREVIEW_KEY),
  ]
  for (const key of previewKeys) {
    it(key, () => {
      expect(valuesInAllLocales(key), key).toHaveLength(2)
      const [en, tr] = valuesInAllLocales(key)
      expect(tr).not.toBe(en)
      expect(placeholders(tr)).toEqual(placeholders(en))
      // Future wording, not main's after-the-fact sentence.
      expect(en).toMatch(/will be stored/)
      expect(en).not.toMatch(/was stored/)
    })
  }

  it('every link note has a preview variant', () => {
    expect(Object.keys(WSDL_LINK_NOTE_PREVIEW_KEY).sort()).toEqual(
      Object.keys(WSDL_LINK_NOTE_CODE).sort(),
    )
  })
})

describe('wording a coded message', () => {
  const issue = {
    code: 'WSDL_REF_REMOTE' as const,
    params: { from: 'service.wsdl', ref: 'http://x.test/a.xsd' },
    text: 'English from main',
  }

  it('fills the params in the UI language', () => {
    expect(wsdlIssueText(issue)).toBe(
      '“service.wsdl” refers to the remote address “http://x.test/a.xsd”. Remote references in a local WSDL are not followed; import the WSDL from its URL to follow them.',
    )
    setLocale('tr')
    expect(wsdlIssueText(issue)).toContain('uzak adres “http://x.test/a.xsd”')
  })

  it('an unknown code (another main build) shows the English text main sent', () => {
    expect(
      wsdlIssueText({ code: 'WSDL_NEW_ONE' as never, params: {}, text: 'As main wrote it' }),
    ).toBe('As main wrote it')
    expect(wsdlFailureText({ error: 'Plain error', errorCode: 'NOPE' })).toBe('Plain error')
  })

  it('an unsafe .zip is refused in the UI language (review of issue #339)', () => {
    const failure = {
      error:
        'The .zip archive was refused: the entry "../evil.xsd" climbs out of the archive with "..".',
      errorCode: 'WSDL_ZIP_ENTRY_ESCAPES',
      errorParams: { entry: '../evil.xsd' },
    }
    setLocale('tr')
    const tr = wsdlFailureText(failure)
    expect(tr).toContain('../evil.xsd')
    expect(tr).not.toContain('refused')
    expect(tr).not.toBe(failure.error)
  })

  it('a failed result: its code worded, else its error, else nothing', () => {
    setLocale('tr')
    expect(
      wsdlFailureText({
        error: 'x',
        errorCode: 'WSDL_ROOT_ELEMENT',
        errorParams: { name: 'pom.xml', root: 'project' },
      }),
    ).toBe('“pom.xml” bir WSDL değil: kök öğesi <project>, WSDL 1.1 <definitions> değil.')
    expect(wsdlFailureText(undefined)).toBe('')
  })

  it('every link note has its text', () => {
    for (const note of Object.keys(WSDL_LINK_NOTE_CODE) as Array<
      keyof typeof WSDL_LINK_NOTE_CODE
    >) {
      expect(wsdlLinkNoteText(note)).toBe(WSDL_SOURCE_TEXT[WSDL_LINK_NOTE_CODE[note]])
    }
  })

  it("an import's warnings: the coded ones translated, the others as main wrote them", () => {
    setLocale('tr')
    expect(translatedWsdlWarnings([issue.text, 'No operations found in WSDL'], [issue])).toEqual([
      wsdlIssueText(issue),
      'No operations found in WSDL',
    ])
  })
})
