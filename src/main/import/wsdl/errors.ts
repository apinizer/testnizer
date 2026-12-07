/**
 * A failure of the local WSDL import (issue #339) that carries its code: the
 * handler returns `{ success: false, error, errorCode, errorParams }` and the
 * renderer words it (`src/shared/wsdl-source.ts`).
 */
import { InputDocumentError } from '../../../shared/bounded-document'
import {
  wsdlSourceIssue,
  wsdlSourceText,
  type WsdlSourceCode,
  type WsdlSourceFailure,
  type WsdlSourceIssue,
  type WsdlSourceParams,
} from '../../../shared/wsdl-source'

export class WsdlSourceError extends InputDocumentError {
  constructor(
    readonly code: WsdlSourceCode,
    readonly params: WsdlSourceParams = {},
  ) {
    super(wsdlSourceText(code, params))
  }

  get issue(): WsdlSourceIssue {
    return wsdlSourceIssue(this.code, this.params)
  }
}

/** The failure fields of a handler result; an uncoded error keeps its own sentence. */
export function wsdlFailure(e: unknown): WsdlSourceFailure {
  if (e instanceof WsdlSourceError) {
    return { error: e.message, errorCode: e.code, errorParams: e.params }
  }
  return { error: e instanceof Error ? e.message : String(e) }
}

export const megabytes = (bytes: number): string => String(Math.round(bytes / 1024 / 1024))
