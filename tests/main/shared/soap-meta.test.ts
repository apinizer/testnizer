/**
 * Issue #330 — the `metadata.soap` writer and the reader of rows imported
 * before it (`protocolMetadataOf`). The handler-level round trip lives in
 * `tests/main/handlers/wsdl-import-soap-editor-330.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { soapOperationNamespace, soapRowMeta } from '../../../src/shared/soap-meta'
import { protocolMetadataOf } from '../../../src/shared/protocol-metadata'
import { isManualSoapMeta, soapTransportForRow } from '../../../src/shared/soap-transport'

const SOAPUI_ENVELOPE =
  '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
  'xmlns:tem="http://tempuri.org/"><soapenv:Header/><soapenv:Body>' +
  '<tem:Add><tem:intA>1</tem:intA></tem:Add></soapenv:Body></soapenv:Envelope>'

describe('protocolMetadataOf — a 1.6.0 SoapUI row', () => {
  const schema = {
    method: 'POST',
    url: 'http://svc.test/calc.asmx',
    headers: [{ key: 'SOAPAction', value: 'http://tempuri.org/Add', enabled: true }],
    body: { type: 'xml', content: SOAPUI_ENVELOPE },
    soap: {
      wsdlUrl: 'http://svc.test/calc.asmx?WSDL',
      serviceName: 'CalculatorSoap',
      operationName: 'Add',
      soapAction: 'http://tempuri.org/Add',
      endpointUrl: 'http://svc.test/calc.asmx',
      rawXml: SOAPUI_ENVELOPE,
      contentType: 'text/xml; charset=utf-8',
    },
  }

  it('reads as a WSDL-mode block on its operation, the namespace from the envelope', () => {
    const soap = (protocolMetadataOf(schema) as { soap: Record<string, unknown> }).soap
    expect(soap).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: 'http://svc.test/calc.asmx?WSDL',
      selectedService: 'CalculatorSoap',
      selectedPort: null,
      selectedOperation: 'Add',
      soapAction: 'http://tempuri.org/Add',
      soapVersion: 'soap11',
      endpointUrl: 'http://svc.test/calc.asmx',
      rawXml: SOAPUI_ENVELOPE,
      manualOperationName: 'Add',
      manualOperationNamespace: 'http://tempuri.org/',
    })
    expect(isManualSoapMeta(soap)).toBe(false)
    expect(soapTransportForRow(soap, [])).toEqual({
      version: 'soap11',
      action: 'http://tempuri.org/Add',
    })
  })

  it('a saved row keeps its own metadata', () => {
    const metadata = { soap: { mode: 'manual' } }
    expect(protocolMetadataOf({ ...schema, metadata })).toBe(metadata)
  })
})

describe('soapOperationNamespace', () => {
  it('prefers the parser, then the input descriptor, then the envelope', () => {
    expect(
      soapOperationNamespace({ namespace: 'urn:a', inputSchema: { targetNamespace: 'urn:b' } }),
    ).toBe('urn:a')
    expect(soapOperationNamespace({ inputSchema: { targetNamespace: 'urn:b' } })).toBe('urn:b')
    expect(soapOperationNamespace({ exampleRequest: SOAPUI_ENVELOPE })).toBe('http://tempuri.org/')
    expect(
      soapOperationNamespace({
        exampleRequest:
          '<s:Envelope xmlns:s="x"><s:Body><Add xmlns="urn:default"/></s:Body></s:Envelope>',
      }),
    ).toBe('urn:default')
    expect(
      soapOperationNamespace({ exampleRequest: '<Envelope><Body><Add/></Body></Envelope>' }),
    ).toBe('')
  })
})

describe('soapOperationNamespace — XML namespace scope (review of issue #330)', () => {
  const ENV = 'http://schemas.xmlsoap.org/soap/envelope/'

  it('a default namespace declared on an ancestor (a SoapUI request)', () => {
    const exampleRequest =
      `<s:Envelope xmlns:s="${ENV}" xmlns="urn:calc">\n` +
      '  <s:Body><Add><a>1</a></Add></s:Body>\n</s:Envelope>'
    expect(soapOperationNamespace({ exampleRequest })).toBe('urn:calc')
    // What the Manual form's "Generate Envelope" builds from.
    const soap = (
      protocolMetadataOf({
        url: 'http://svc.test/calc',
        body: { type: 'xml', content: exampleRequest },
        soap: { serviceName: 'Calc', operationName: 'Add', rawXml: exampleRequest },
      }) as { soap: Record<string, unknown> }
    ).soap
    expect(soap.manualOperationNamespace).toBe('urn:calc')
  })

  it('a prefix resolves to the nearest declaration in scope, not the first in the text', () => {
    // Redefined on the Body: the inner declaration wins.
    expect(
      soapOperationNamespace({
        exampleRequest:
          `<s:Envelope xmlns:s="${ENV}" xmlns:c="urn:outer">` +
          '<s:Body xmlns:c="urn:calc"><c:Add/></s:Body></s:Envelope>',
      }),
    ).toBe('urn:calc')
    // A declaration on a sibling (the Header) is out of scope for the Body.
    expect(
      soapOperationNamespace({
        exampleRequest:
          `<s:Envelope xmlns:s="${ENV}" xmlns:c="urn:calc">` +
          '<s:Header><h:Id xmlns:h="urn:h" xmlns:c="urn:header">1</h:Id></s:Header>' +
          '<s:Body><c:Add/></s:Body></s:Envelope>',
      }),
    ).toBe('urn:calc')
    // `xmlns=""` on the element undeclares the inherited default.
    expect(
      soapOperationNamespace({
        exampleRequest: `<s:Envelope xmlns:s="${ENV}" xmlns="urn:calc"><s:Body><Add xmlns=""/></s:Body></s:Envelope>`,
      }),
    ).toBe('')
    // An empty Body has no operation element.
    expect(
      soapOperationNamespace({
        exampleRequest: `<s:Envelope xmlns:s="${ENV}" xmlns="urn:calc"><s:Body/></s:Envelope>`,
      }),
    ).toBe('')
  })
})

describe('soapRowMeta', () => {
  it('Manual mode stores no operation action or schema', () => {
    const meta = soapRowMeta({
      mode: 'manual',
      wsdlUrl: '',
      selectedService: null,
      selectedPort: null,
      selectedOperation: null,
      operation: { name: 'Add', soapAction: 'urn:Add', inputSchema: { a: 'int' } },
      soapVersion: undefined,
      bodyMode: 'raw',
      endpointUrl: 'https://svc.test',
      rawXml: '<e/>',
      manualSoapAction: 'urn:Manual',
      manualSoapVersion: 'soap12',
      manualOperationName: 'Echo',
      manualOperationNamespace: 'http://example.com/echo',
    })
    expect(meta.soapAction).toBeUndefined()
    expect(meta).not.toHaveProperty('inputSchema')
    expect(meta).not.toHaveProperty('wsSecurity')
    expect(soapTransportForRow(meta, [])).toEqual({ version: 'soap12', action: 'urn:Manual' })
  })
})
