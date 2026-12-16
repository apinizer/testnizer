/**
 * The toast layer as the rest of the UI sees it (issue #366).
 *
 * Toasts float above every dialog, but they are not part of any dialog: a
 * click on a toast (its ✕, its action button, its text) is the toast's and
 * never "a click outside" the dialog behind it. Two places need to know that:
 *
 *  - `App.tsx` mounts the Toaster with `TOAST_LAYER_CLASS`. A modal Radix
 *    dialog sets `pointer-events: none` on <body> while it is open, and the
 *    property is inherited — without this class a click on a toast fell
 *    through it to the dialog's overlay, which closed the dialog.
 *  - `Modal.tsx` ignores an outside pointer-down / interaction whose target is
 *    inside the layer (`isInToastLayer`).
 *
 * Kept apart from `toast.ts` on purpose: many tests mock that module with only
 * `{ toast }`, and the dialog primitive must not depend on it.
 */

/** sonner's toast list. Every toast and its buttons render inside it. */
const TOAST_LAYER_SELECTOR = '[data-sonner-toaster]'

/** Lets the toast list take clicks while a modal has turned them off on <body>. */
export const TOAST_LAYER_CLASS = 'pointer-events-auto'

export function isInToastLayer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(TOAST_LAYER_SELECTOR) !== null
}
