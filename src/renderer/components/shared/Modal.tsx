import * as Dialog from '@radix-ui/react-dialog'
import { ReactNode, CSSProperties } from 'react'
import { Z } from '../../lib/z-index'
import { isInToastLayer } from '../../lib/toast-layer'

interface ModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
  /** Accessible name. Modal content already shows a visible title; this is for screen readers. */
  title: string
  /** Accessible description (optional). */
  description?: string
  /** Block ESC + click-outside dismissal. Use for critical/busy states. */
  preventClose?: boolean
  /** z-index for overlay + content. Content sits one above overlay. */
  zIndex?: number
  /** Override the default centered positioning class on the content box. Pass full positioning (e.g. 'fixed inset-y-0 right-0') for slide-in panels. */
  contentClassName?: string
  contentStyle?: CSSProperties
  /** Playwright E2E selector hook */
  testId?: string
}

/**
 * Centred with `inset-0` + auto margins on a fit-content box, NOT with
 * `translate(-50%, -50%)`: a transform puts the dialog on its own compositor
 * layer, and when its width or height is odd the layer lands on a half pixel
 * — Chromium then draws every glyph blurred. Invisible on Retina, plainly
 * soft on a 1x external monitor.
 */
export const CENTERED_CONTENT_CLASS = 'fixed inset-0 m-auto h-fit w-fit'
const DEFAULT_CONTENT_CLASS = CENTERED_CONTENT_CLASS

const visuallyHidden: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0,0,0,0)',
  whiteSpace: 'nowrap',
  border: 0,
}

const blockEvent = (e: Event): void => e.preventDefault()

/**
 * A toast floats above the dialog but is not part of it: a click on it (its
 * ✕, its action, its text) is the toast's, never "a click outside" that closes
 * the dialog (issue #366). Radix reports the press on the toast's own element.
 */
const keepOpenForToast = (e: Event): void => {
  if (isInToastLayer(e.target)) e.preventDefault()
}

export default function Modal({
  open,
  onOpenChange,
  children,
  title,
  description,
  preventClose = false,
  zIndex = Z.MODAL,
  contentClassName,
  contentStyle,
  testId,
}: ModalProps) {
  const block = preventClose ? blockEvent : undefined
  const outside = preventClose ? blockEvent : keepOpenForToast
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0"
          style={{ background: 'rgba(0,0,0,0.4)', zIndex }}
        />
        {/* `aria-modal` is what `lib/modal-open.ts` reads: while it is in the
            DOM no workspace shortcut acts behind the dialog (issue #362). */}
        <Dialog.Content
          data-testid={testId}
          aria-modal="true"
          onEscapeKeyDown={block}
          onPointerDownOutside={outside}
          onInteractOutside={outside}
          className={contentClassName ?? DEFAULT_CONTENT_CLASS}
          style={{ zIndex: zIndex + 1, ...contentStyle }}
        >
          <Dialog.Title style={visuallyHidden}>{title}</Dialog.Title>
          <Dialog.Description style={visuallyHidden}>{description ?? title}</Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
