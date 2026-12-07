/**
 * The `{{var}}` token of a variable input's overlay under a point.
 *
 * The overlay that colours the tokens is pass-through (`pointer-events: none`)
 * so a click on a token reaches the real <input> — focus, caret, selection.
 * The hover card therefore cannot hang off the token's own mouse events; the
 * input asks this function which token, if any, sits under the pointer.
 *
 * A token is marked `data-var-token="<name>"` + `data-var-index`. Only the
 * part of the overlay on screen counts: a token scrolled past the field's
 * edge keeps a box outside the field, and that part is not hit.
 */
export interface VarTokenHit {
  index: number
  name: string
  rect: DOMRect
}

const inside = (r: DOMRect, x: number, y: number): boolean =>
  x >= r.left && x <= r.right && y >= r.top && y <= r.bottom

export function varTokenAt(overlay: HTMLElement | null, x: number, y: number): VarTokenHit | null {
  if (!overlay || !inside(overlay.getBoundingClientRect(), x, y)) return null
  for (const el of overlay.querySelectorAll<HTMLElement>('[data-var-token]')) {
    const rect = el.getBoundingClientRect()
    if (inside(rect, x, y)) {
      return { index: Number(el.dataset.varIndex), name: el.dataset.varToken ?? '', rect }
    }
  }
  return null
}
