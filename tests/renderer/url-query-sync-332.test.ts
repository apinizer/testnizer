/**
 * Issue #332 — editing the URL must not clear the Params rows' descriptions.
 *
 * Fail-before: `mergeParamsFromUrl` rebuilt every enabled row from the query
 * string with a fresh id and only `{key, value, enabled}`, then appended the
 * disabled rows at the end. One keystroke in the URL bar dropped every
 * description (typed or imported from OpenAPI), changed every row id, and
 * moved disabled rows to the bottom. Cmd+S then saved the empty descriptions.
 * The helper is shared by HTTP, WebSocket and Socket.IO (#22 / #282 / #283).
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mergeParamsFromUrl } from '../../src/renderer/lib/url-query-sync'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useWebSocketStore } from '../../src/renderer/stores/websocket.store'
import { useSocketIOStore } from '../../src/renderer/stores/socketio.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import type { KeyValuePair } from '../../src/renderer/types'

const BASE = 'https://example.com/users'

function row(id: string, key: string, value: string, description?: string): KeyValuePair {
  return { id, key, value, enabled: true, ...(description ? { description } : {}) }
}
function off(id: string, key: string, value: string, description?: string): KeyValuePair {
  return { ...row(id, key, value, description), enabled: false }
}
/** `[id, key, value, description, enabled]` — new rows show their id as 'new'. */
function shape(rows: KeyValuePair[], known: string[]): unknown[] {
  return rows.map((r) => [
    known.includes(r.id) ? r.id : 'new',
    r.key,
    r.value,
    r.description ?? '',
    r.enabled,
  ])
}

describe('mergeParamsFromUrl keeps the row a pair continues (#332)', () => {
  it('a value edit keeps the description and the id', () => {
    const out = mergeParamsFromUrl(`${BASE}?page=12`, [row('p1', 'page', '1', 'page number')])
    expect(out).toEqual([row('p1', 'page', '12', 'page number')])
  })

  it('a key edit keeps the description on the edited row (page → pages)', () => {
    const rows = [row('p1', 'page', '1', 'page number'), row('p2', 'size', '10', 'page size')]
    const out = mergeParamsFromUrl(`${BASE}?pages=1&size=10`, rows)
    expect(shape(out, ['p1', 'p2'])).toEqual([
      ['p1', 'pages', '1', 'page number', true],
      ['p2', 'size', '10', 'page size', true],
    ])
  })

  it('keeps every other field of the row', () => {
    const rich = { ...row('p1', 'page', '1', 'page number'), type: 'text' as const }
    expect(mergeParamsFromUrl(`${BASE}?page=2`, [rich])).toEqual([{ ...rich, value: '2' }])
  })

  it('adding a pair keeps the other rows and their descriptions', () => {
    const rows = [row('p1', 'page', '1', 'page number'), row('p2', 'size', '10', 'page size')]
    const out = mergeParamsFromUrl(`${BASE}?page=1&q=x&size=10`, rows)
    expect(shape(out, ['p1', 'p2'])).toEqual([
      ['p1', 'page', '1', 'page number', true],
      ['new', 'q', 'x', '', true],
      ['p2', 'size', '10', 'page size', true],
    ])
  })

  it('removing a middle pair keeps the rest matched by key', () => {
    const rows = [row('a', 'a', '1', 'A'), row('b', 'b', '2', 'B'), row('c', 'c', '3', 'C')]
    const out = mergeParamsFromUrl(`${BASE}?a=1&c=3`, rows)
    expect(shape(out, ['a', 'b', 'c'])).toEqual([
      ['a', 'a', '1', 'A', true],
      ['c', 'c', '3', 'C', true],
    ])
  })

  it('typing a new pair key by key keeps one row with one id', () => {
    let rows = mergeParamsFromUrl(`${BASE}?page=1&s`, [row('p1', 'page', '1', 'page number')])
    const id = rows[1].id
    for (const url of [`${BASE}?page=1&so`, `${BASE}?page=1&sort`, `${BASE}?page=1&sort=asc`]) {
      rows = mergeParamsFromUrl(url, rows)
    }
    expect(rows.map((r) => [r.id, r.key, r.value, r.description ?? ''])).toEqual([
      ['p1', 'page', '1', 'page number'],
      [id, 'sort', 'asc', ''],
    ])
  })

  describe('duplicate keys', () => {
    const tags = (): KeyValuePair[] => [
      row('t1', 'tag', 'a', 'first'),
      row('t2', 'tag', 'b', 'second'),
    ]

    it('the n-th pair with a key edits the n-th row with that key', () => {
      const out = mergeParamsFromUrl(`${BASE}?tag=a&tag=c`, tags())
      expect(shape(out, ['t1', 't2'])).toEqual([
        ['t1', 'tag', 'a', 'first', true],
        ['t2', 'tag', 'c', 'second', true],
      ])
    })

    it('removing the first one keeps the second row', () => {
      const out = mergeParamsFromUrl(`${BASE}?tag=b`, tags())
      expect(shape(out, ['t1', 't2'])).toEqual([['t2', 'tag', 'b', 'second', true]])
    })

    // A row added with "Add parameter" has no key, so it is not in the URL.
    // It must not stop the unchanged trailing pair from matching its row,
    // wherever it sits.
    it.each([
      ['after them', (): KeyValuePair[] => [...tags(), row('blank', '', '')]],
      ['between them', (): KeyValuePair[] => [tags()[0], row('blank', '', ''), tags()[1]]],
      ['before them', (): KeyValuePair[] => [row('blank', '', ''), ...tags()]],
    ])('removing the first one keeps the second row with a key-less row %s', (_, rows) => {
      const out = mergeParamsFromUrl(`${BASE}?tag=b`, rows())
      expect(shape(out, ['t1', 't2', 'blank'])).toEqual([['t2', 'tag', 'b', 'second', true]])
    })

    it('removing the last one keeps the first row with a key-less row after them', () => {
      const out = mergeParamsFromUrl(`${BASE}?tag=a`, [...tags(), row('blank', '', '')])
      expect(shape(out, ['t1', 't2', 'blank'])).toEqual([['t1', 'tag', 'a', 'first', true]])
    })

    it('editing the key of the first one keeps both rows in place', () => {
      const out = mergeParamsFromUrl(`${BASE}?x=a&tag=b`, tags())
      expect(shape(out, ['t1', 't2'])).toEqual([
        ['t1', 'x', 'a', 'first', true],
        ['t2', 'tag', 'b', 'second', true],
      ])
    })
  })

  describe('disabled rows stay where they were', () => {
    const rows = (): KeyValuePair[] => [
      off('top', 'debug', '1', 'top note'),
      row('a', 'a', '1', 'A'),
      off('mid', 'secret', 'x', 'mid note'),
      row('b', 'b', '2', 'B'),
    ]

    it('a value edit does not move them to the end', () => {
      const out = mergeParamsFromUrl(`${BASE}?a=9&b=2`, rows())
      expect(shape(out, ['top', 'a', 'mid', 'b'])).toEqual([
        ['top', 'debug', '1', 'top note', false],
        ['a', 'a', '9', 'A', true],
        ['mid', 'secret', 'x', 'mid note', false],
        ['b', 'b', '2', 'B', true],
      ])
    })

    it('a new pair at the end goes after them', () => {
      const out = mergeParamsFromUrl(`${BASE}?a=1&b=2&c=3`, rows())
      expect(out.map((r) => r.key)).toEqual(['debug', 'a', 'secret', 'b', 'c'])
    })

    it('when the row before one is removed it moves up to the previous kept row', () => {
      const out = mergeParamsFromUrl(`${BASE}?b=2`, rows())
      expect(out.map((r) => r.key)).toEqual(['debug', 'secret', 'b'])
    })

    it('an empty query keeps them all', () => {
      expect(mergeParamsFromUrl(BASE, rows()).map((r) => r.id)).toEqual(['top', 'mid'])
    })
  })

  it('a row added with Add parameter but no key does not take another row’s place', () => {
    const rows = [row('a', 'a', '1', 'A'), row('blank', '', ''), row('b', 'b', '2', 'B')]
    const out = mergeParamsFromUrl(`${BASE}?a=1&c=2`, rows)
    expect(shape(out, ['a', 'blank', 'b'])).toEqual([
      ['a', 'a', '1', 'A', true],
      ['b', 'c', '2', 'B', true],
    ])
  })

  it('leaves {{vars}} and encoded text as typed', () => {
    const url = `${BASE}?token={{authToken}}&name={{$randomFirstName}}&q=a%20b+c`
    const rows = [row('t', 'token', '{{old}}', 'auth token')]
    const out = mergeParamsFromUrl(url, rows)
    expect(out.map((r) => [r.key, r.value])).toEqual([
      ['token', '{{authToken}}'],
      ['name', '{{$randomFirstName}}'],
      ['q', 'a%20b+c'],
    ])
    expect(out[0]).toMatchObject({ id: 't', description: 'auth token' })
  })
})

describe('stores keep the description through setUrl (#332)', () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeTabId: null })
  })

  it('HTTP request store', () => {
    useRequestStore.setState({
      url: `${BASE}?page=1`,
      params: [row('p1', 'page', '1', 'page number')],
    })
    useRequestStore.getState().setUrl(`${BASE}?page=12`)
    expect(useRequestStore.getState().params).toEqual([row('p1', 'page', '12', 'page number')])
  })

  it('WebSocket store', () => {
    useWebSocketStore.setState({
      url: 'ws://a.test/live?room=1',
      params: [row('r1', 'room', '1', 'room id')],
    })
    useWebSocketStore.getState().setUrl('ws://a.test/live?room=2')
    expect(useWebSocketStore.getState().params).toEqual([row('r1', 'room', '2', 'room id')])
  })

  it('Socket.IO store', () => {
    useSocketIOStore.setState({
      url: 'http://a.test?team=blue',
      params: [row('t1', 'team', 'blue', 'team name')],
    })
    useSocketIOStore.getState().setUrl('http://a.test?team=red')
    expect(useSocketIOStore.getState().params).toEqual([row('t1', 'team', 'red', 'team name')])
  })
})
