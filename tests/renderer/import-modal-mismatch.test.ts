import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { detectImportFormat, checkTypeMismatch } from '../../src/renderer/lib/import-format-detect'

describe('detectImportFormat', () => {
  it('detects WSDL from <?xml + <definitions root', () => {
    const xml = `<?xml version="1.0"?>
<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" name="Foo"/>`
    expect(detectImportFormat(xml)).toBe('wsdl')
  })

  it('detects WSDL from wsdl: prefix on root element', () => {
    const xml = `<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"></wsdl:definitions>`
    expect(detectImportFormat(xml)).toBe('wsdl')
  })

  it('detects OpenAPI JSON', () => {
    expect(detectImportFormat('{"openapi":"3.0.0","info":{"title":"X"}}')).toBe('openapi')
    expect(detectImportFormat('{"swagger":"2.0","info":{"title":"X"}}')).toBe('openapi')
  })

  it('detects OpenAPI YAML', () => {
    expect(detectImportFormat('openapi: 3.0.0\ninfo:\n  title: X')).toBe('openapi')
    expect(detectImportFormat('swagger: "2.0"\ninfo:\n  title: X')).toBe('openapi')
  })

  it('detects Postman from _postman_id', () => {
    const pm = JSON.stringify({
      info: { _postman_id: 'abc', name: 'My Collection' },
      item: [],
    })
    expect(detectImportFormat(pm)).toBe('postman')
  })

  it('detects Postman from schema URL', () => {
    const pm = JSON.stringify({
      info: { name: 'X', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/' },
      item: [],
    })
    expect(detectImportFormat(pm)).toBe('postman')
  })

  it('detects Postman environment files (_postman_variable_scope)', () => {
    const env = JSON.stringify({
      id: 'env-1',
      name: 'Dev',
      values: [{ key: 'baseUrl', value: 'https://example.com' }],
      _postman_variable_scope: 'environment',
    })
    // Routed through the Postman card — the main handler dispatches collections
    // and environments internally.
    expect(detectImportFormat(env)).toBe('postman')
  })

  it('detects Insomnia v4 export', () => {
    const ins = JSON.stringify({ _type: 'export', __export_format: 4, resources: [] })
    expect(detectImportFormat(ins)).toBe('insomnia')
  })

  it('detects Insomnia v5 export', () => {
    const ins = JSON.stringify({ type: 'collection.insomnia.rest/5.0.0' })
    expect(detectImportFormat(ins)).toBe('insomnia')
  })

  it('detects cURL command', () => {
    expect(detectImportFormat('curl -X GET https://example.com')).toBe('curl')
  })

  it('detects RAML from #%RAML header', () => {
    expect(detectImportFormat('#%RAML 1.0\ntitle: My API')).toBe('raml')
  })

  it('detects proto from syntax line', () => {
    expect(detectImportFormat('syntax = "proto3";\n\npackage foo;')).toBe('proto')
  })

  it('detects proto from extension when syntax missing', () => {
    expect(detectImportFormat('package foo;\n', '/tmp/foo.proto')).toBe('proto')
  })

  it('detects SoapUI project', () => {
    const xml = `<?xml version="1.0"?>
<con:soapui-project xmlns:con="http://eviware.com/soapui/config" name="X"/>`
    expect(detectImportFormat(xml)).toBe('soapui')
  })

  it('returns null for empty / unrecognized content', () => {
    expect(detectImportFormat('')).toBe(null)
    expect(detectImportFormat('   random text  ')).toBe(null)
  })

  it('returns null when JSON is malformed', () => {
    expect(detectImportFormat('{ not json')).toBe(null)
  })

  it('falls back to generic json for unknown JSON objects', () => {
    expect(detectImportFormat('{"foo":"bar"}')).toBe('json')
  })
})

describe('checkTypeMismatch', () => {
  it('flags WSDL file under REST/OpenAPI selection', () => {
    const m = checkTypeMismatch('openapi', 'wsdl')
    expect(m).toEqual({ detected: 'WSDL', expected: 'OpenAPI/Swagger' })
  })

  it('flags Postman content under OpenAPI selection', () => {
    expect(checkTypeMismatch('openapi', 'postman')).toEqual({
      detected: 'Postman',
      expected: 'OpenAPI/Swagger',
    })
  })

  it('flags OpenAPI content under WSDL selection', () => {
    expect(checkTypeMismatch('wsdl', 'openapi')).toEqual({
      detected: 'OpenAPI/Swagger',
      expected: 'WSDL',
    })
  })

  it('accepts WSDL content when WSDL is selected', () => {
    expect(checkTypeMismatch('wsdl', 'wsdl')).toBe(null)
  })

  it('accepts generic JSON for any JSON-based format (no false positive)', () => {
    expect(checkTypeMismatch('openapi', 'json')).toBe(null)
    expect(checkTypeMismatch('postman', 'json')).toBe(null)
    expect(checkTypeMismatch('insomnia', 'json')).toBe(null)
  })

  it('accepts generic XML for WSDL/SoapUI (no false positive)', () => {
    expect(checkTypeMismatch('wsdl', 'xml')).toBe(null)
    expect(checkTypeMismatch('soapui', 'xml')).toBe(null)
  })

  it('returns null when detection is inconclusive', () => {
    expect(checkTypeMismatch('openapi', null)).toBe(null)
  })

  it('flags HAR content as mismatch since no HAR format card exists', () => {
    expect(checkTypeMismatch('openapi', 'har')).toEqual({
      detected: 'HAR',
      expected: 'OpenAPI/Swagger',
    })
  })

  it('accepts a Postman-shaped collection under the Apinizer card (same importer)', () => {
    // Apinizer test collections ARE Postman v2.1 (+ x-apinizer), so they detect
    // as `postman`. The Apinizer card must not flag that as a mismatch.
    expect(checkTypeMismatch('apinizer', 'postman')).toBe(null)
    expect(checkTypeMismatch('apinizer', 'json')).toBe(null)
    // And a real Apinizer collection (postman schema + x-apinizer) still detects
    // as postman → accepted under both cards.
    const apinizerCol = JSON.stringify({
      info: {
        name: 'A',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/',
        'x-apinizer': { schemaVersion: '1.0', kind: 'test-collection' },
      },
      item: [],
    })
    const detected = detectImportFormat(apinizerCol)
    expect(detected).toBe('postman')
    expect(checkTypeMismatch('apinizer', detected)).toBe(null)
    expect(checkTypeMismatch('postman', detected)).toBe(null)
  })
})

describe('clipboard import (issue #28)', () => {
  // The clipboard import path reads raw text and runs it through the SAME
  // detect → mismatch pipeline as file/URL import, but with no file path. These
  // pin the contract the new "Import from clipboard" button relies on.
  it('detects each clipboard-importable format from pasted content alone', () => {
    expect(detectImportFormat('{"openapi":"3.0.0","info":{"title":"X"}}')).toBe('openapi')
    expect(
      detectImportFormat(JSON.stringify({ info: { _postman_id: 'a', name: 'C' }, item: [] })),
    ).toBe('postman')
    expect(detectImportFormat(JSON.stringify({ type: 'collection.insomnia.rest/5.0.0' }))).toBe(
      'insomnia',
    )
    expect(detectImportFormat('#%RAML 1.0\ntitle: X')).toBe('raml')
  })

  it('accepts a matching paste and flags one pasted under the wrong format card', () => {
    const openapi = detectImportFormat('{"openapi":"3.0.0","info":{"title":"X"}}')
    expect(checkTypeMismatch('openapi', openapi)).toBe(null)
    expect(checkTypeMismatch('postman', openapi)).toEqual({
      detected: 'OpenAPI/Swagger',
      expected: 'Postman',
    })
  })
})

describe('Bruno files (issue #355)', () => {
  const read = (name: string): string =>
    readFileSync(join(__dirname, '../fixtures/bruno', name), 'utf-8')

  it('a Bruno JSON export and an OpenCollection file are Bruno, never generic JSON', () => {
    expect(detectImportFormat(read('bruno-shop.bruno.json'))).toBe('bruno')
    expect(detectImportFormat(read('bruno-shop.opencollection.yml'))).toBe('bruno')
    expect(
      detectImportFormat(
        JSON.stringify({ opencollection: '1.0.0', info: { name: 'X' }, items: [] }),
      ),
    ).toBe('bruno')
  })

  it('under another card it is a mismatch that names Bruno', () => {
    const detected = detectImportFormat(read('bruno-shop.bruno.json'))
    expect(checkTypeMismatch('bruno', detected)).toBe(null)
    for (const card of ['postman', 'insomnia', 'openapi', 'native']) {
      expect(checkTypeMismatch(card, detected)).toMatchObject({ detected: 'Bruno' })
    }
  })

  it('look-alikes stay with their own card', () => {
    // Postman v1 dump: `version` is a number; a Testnizer export: `testnizer-…` + `kind`.
    expect(detectImportFormat(JSON.stringify({ version: 1, collections: [] }))).toBe('postman')
    expect(
      detectImportFormat(
        JSON.stringify({ version: 'testnizer-1', kind: 'folder', name: 'F', items: [] }),
      ),
    ).toBe('native')
    // `bruno.json` alone (the folder's settings file) is not a collection.
    expect(
      detectImportFormat(JSON.stringify({ version: '1', name: 'X', type: 'collection' })),
    ).toBe('json')
  })
})
