import type { TemplateValues } from '../../../../shared/fill-template'
import type { VerifyKeyProblem } from '../../../lib/tools/jwt'

type Translate = (key: string, values?: TemplateValues) => string

/**
 * The verify box's "this key cannot be used" message (#338), in the UI
 * language: what is wrong, then what the box accepts, then — for a PKCS#1
 * `RSA PUBLIC KEY` and friends — the openssl one-liner that converts it.
 */
export function verifyKeyProblemText(problem: VerifyKeyProblem, t: Translate): string {
  const accepted = t('tools.jwt.publicKeyHint')
  switch (problem.kind) {
    case 'privateKey':
      return `${t('tools.jwt.keyPrivate')} ${accepted}`
    case 'unsupported': {
      const convert = problem.command
        ? ` ${t('tools.jwt.keyConvertWith', { command: problem.command })}`
        : ''
      return `${t('tools.jwt.keyUnsupported', { label: problem.label })} ${accepted}${convert}`
    }
    case 'unrecognised':
      return problem.label
        ? `${t('tools.jwt.keyUnknownLabel', { label: problem.label })} ${accepted}`
        : `${t('tools.jwt.keyNotRecognised')} ${accepted}`
  }
}
