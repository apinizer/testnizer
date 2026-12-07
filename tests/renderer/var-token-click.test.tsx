/**
 * A `{{var}}` token in a variable input (URL bar, headers, params, auth…) is
 * drawn by an overlay over the real <input>. The token's span took pointer
 * events so its hover card could open, which made it swallow clicks: a click
 * on `{{token}}` never reached the input (no focus, no caret, typed keys went
 * nowhere), and a click on it while editing blurred the input. Verified on a
 * production build with a real mouse click before the fix.
 *
 * Now the overlay is pass-through end to end and the input itself finds the
 * token under the pointer (`varTokenAt`) to open the card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import VariableAutocompleteInput from '../../src/renderer/components/shared/VariableAutocompleteInput'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useEnvironmentStore } from '../../src/renderer/stores/environment.store'

const VALUE = 'http://api.test/a?v={{tokenVar}}&w=1'

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

/** jsdom has no layout: give the overlay and the token the boxes a real window would. */
function layOut(): { input: HTMLElement; token: HTMLElement } {
  const input = screen.getByTestId('v')
  const token = screen.getByText('{{tokenVar}}')
  const overlay = token.closest('[aria-hidden="true"]') as HTMLElement
  vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 400, 30))
  vi.spyOn(token, 'getBoundingClientRect').mockReturnValue(rect(150, 6, 90, 18))
  return { input, token }
}

beforeEach(() => {
  useEnvironmentStore.setState({ environments: [], activeEnvironmentId: null, globalVariables: [] })
  useUIStore.setState({ locale: 'en', showEnvironmentModal: false })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a {{var}} token in a variable input', () => {
  it('does not take pointer events: a click on it reaches the input', () => {
    render(<VariableAutocompleteInput value={VALUE} onChange={() => {}} data-testid="v" />)
    const token = screen.getByText('{{tokenVar}}')
    // Every element from the token up to the overlay is pass-through.
    let el: HTMLElement | null = token
    while (el && el.getAttribute('aria-hidden') !== 'true') {
      expect(el.style.pointerEvents === '' || el.style.pointerEvents === 'none').toBe(true)
      el = el.parentElement
    }
    expect(el?.style.pointerEvents).toBe('none')
  })

  it('the pointer over the token opens its card; off the token, the card closes', () => {
    vi.useFakeTimers()
    render(<VariableAutocompleteInput value={VALUE} onChange={() => {}} data-testid="v" />)
    const { input } = layOut()

    fireEvent.mouseMove(input, { clientX: 190, clientY: 15 })
    const card = screen.getByTestId('var-hover-card')
    expect(card).toHaveTextContent('tokenVar')
    expect(card).toHaveTextContent('Not defined in the active environment or globals.')

    fireEvent.mouseMove(input, { clientX: 40, clientY: 15 })
    expect(screen.getByTestId('var-hover-card')).toBeInTheDocument() // the gap to the card
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(screen.queryByTestId('var-hover-card')).toBeNull()
  })

  it('moving over plain text does not keep pushing the close back', () => {
    vi.useFakeTimers()
    render(<VariableAutocompleteInput value={VALUE} onChange={() => {}} data-testid="v" />)
    const { input } = layOut()
    fireEvent.mouseMove(input, { clientX: 190, clientY: 15 })
    expect(screen.getByTestId('var-hover-card')).toBeInTheDocument()

    for (let x = 40; x < 100; x += 10) {
      fireEvent.mouseMove(input, { clientX: x, clientY: 15 })
      act(() => {
        vi.advanceTimersByTime(30)
      })
    }
    expect(screen.queryByTestId('var-hover-card')).toBeNull()
  })

  it('leaving the input closes the card, and a part of the token scrolled out of view is not hit', () => {
    vi.useFakeTimers()
    render(<VariableAutocompleteInput value={VALUE} onChange={() => {}} data-testid="v" />)
    const { input, token } = layOut()
    // The token is partly scrolled past the right edge of the field (400 px).
    vi.spyOn(token, 'getBoundingClientRect').mockReturnValue(rect(380, 6, 90, 18))
    fireEvent.mouseMove(input, { clientX: 420, clientY: 15 })
    expect(screen.queryByTestId('var-hover-card')).toBeNull()

    fireEvent.mouseMove(input, { clientX: 390, clientY: 15 })
    expect(screen.getByTestId('var-hover-card')).toBeInTheDocument()
    fireEvent.mouseLeave(input)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(screen.queryByTestId('var-hover-card')).toBeNull()
  })

  it('the card stays reachable: entering it keeps it open, Edit opens the environments', () => {
    vi.useFakeTimers()
    render(<VariableAutocompleteInput value={VALUE} onChange={() => {}} data-testid="v" />)
    const { input } = layOut()
    fireEvent.mouseMove(input, { clientX: 190, clientY: 15 })
    fireEvent.mouseLeave(input)
    fireEvent.mouseEnter(screen.getByTestId('var-hover-card'))
    act(() => {
      vi.advanceTimersByTime(500)
    })
    fireEvent.mouseDown(screen.getByTestId('var-hover-edit'))
    expect(useUIStore.getState().showEnvironmentModal).toBe(true)
    expect(screen.queryByTestId('var-hover-card')).toBeNull()
  })
})

void React
