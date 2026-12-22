/**
 * The request each redirect asks for on the curl transport when a project has
 * client certificates (one curl per hop). Same rules as the axios path.
 */
import { describe, expect, it, vi } from 'vitest'
import { followRedirects, redirectedRequest } from '../../src/main/protocols/curl-redirects'
import type { HttpRequestOptions } from '../../src/main/protocols/http.engine'

vi.mock('electron', () => ({ app: { getVersion: () => '0', getPath: () => '/tmp' } }))

const header = (key: string, value = 'x') => ({ id: key, key, value, enabled: true })
const post: HttpRequestOptions = {
  method: 'POST',
  url: 'https://a.example/start?q=1',
  params: [header('q')],
  headers: ['Authorization', 'Cookie', 'Content-Type', 'X-Trace', 'Host'].map((k) => header(k)),
  body: { type: 'json', content: '{}' } as HttpRequestOptions['body'],
  auth: { type: 'basic', basic: { username: 'u', password: 'p' } },
}
const names = (o: HttpRequestOptions): string[] => (o.headers ?? []).map((h) => h.key)

describe('redirectedRequest', () => {
  it.each([301, 302, 303])('%i turns a POST into a GET without its body', (status) => {
    const next = redirectedRequest(post, status, 'https://a.example/next')
    expect(next).toMatchObject({ method: 'GET', url: 'https://a.example/next', auth: post.auth })
    expect(next.body).toBeUndefined()
    expect(next.params).toBeUndefined()
    expect(names(next)).toEqual(['Authorization', 'Cookie', 'X-Trace', 'Host'])
  })

  it.each([307, 308])('%i sends the same method and body again', (status) => {
    const next = redirectedRequest(post, status, 'https://a.example/next')
    expect(next).toMatchObject({ method: 'POST', body: post.body })
  })

  it('leaves the credentials behind when the origin changes', () => {
    for (const to of ['https://b.example/', 'https://a.example:8443/', 'http://a.example/']) {
      const next = redirectedRequest(post, 307, to)
      expect(next.auth).toBeUndefined()
      expect(names(next)).toEqual(['Content-Type', 'X-Trace'])
    }
  })

  it('does not repeat an API key of the first URL', () => {
    const auth = { type: 'api-key', apiKey: { key: 'k', value: 'v', in: 'query' } }
    const next = redirectedRequest(
      { ...post, auth } as HttpRequestOptions,
      302,
      'https://a.example/n',
    )
    expect(next.auth).toBeUndefined()
  })
})

describe('followRedirects', () => {
  const answer = (status: number, location?: string) => ({
    requestId: 'r',
    protocol: 'http' as const,
    status,
    headers: location ? { location } : {},
    timing: { total: 1 },
    actualRequest: { method: 'POST', url: post.url, headers: { 'X-Trace': 'x' } },
  })

  it('asks for the certificates of each hop and reports the first request', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(answer(302, '/two'))
      .mockResolvedValueOnce(answer(307, 'https://b.example/three'))
      .mockResolvedValueOnce({ ...answer(200), sentCookies: ['s=1'] })
    const certificatesFor = vi.fn((url: string) => ({
      certificates: { clientCert: { passphrase: new URL(url).hostname } },
    }))
    const res = await followRedirects({ ...post, certificatesFor }, send)
    expect(res).toMatchObject({
      status: 200,
      sentCookies: ['s=1'],
      actualRequest: { method: 'POST', url: post.url },
    })
    expect(
      send.mock.calls.map(([o]) => [
        o.url,
        o.certificates?.clientCert?.passphrase,
        o.followRedirects,
      ]),
    ).toEqual([
      [post.url, undefined, false],
      ['https://a.example/two', 'a.example', false],
      ['https://b.example/three', 'b.example', false],
    ])
  })

  it('stops a redirect loop', async () => {
    const send = vi.fn(async () => answer(302, '/again'))
    const res = await followRedirects({ ...post, certificatesFor: () => ({}) }, send)
    expect(res.error).toBe('Maximum number of redirects exceeded')
    expect(send).toHaveBeenCalledTimes(6)
  })

  it('does not follow to another protocol', async () => {
    const send = vi.fn(async () => answer(302, 'file:///etc/passwd'))
    const res = await followRedirects({ ...post, certificatesFor: () => ({}) }, send)
    expect(res.error).toBe('Unsupported redirect protocol: file:')
    expect(send).toHaveBeenCalledTimes(1)
  })
})
