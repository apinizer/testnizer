import type { TemplateValues } from '../../../../shared/fill-template'
import type { VerifyKeyProblem } from '../../../lib/tools/jwt'

type Translate = (key: string, values?: TemplateValues) => string

/**
 * The verify box's "this key cannot be used" message (#338), in the UI
 * language: what is wrong, then what the box accepts, then — for a PKCS#1
 * `RSA PUBLIC KEY` and friends — the openssl one-liner that converts it.
 * A parser's own message (jose, the JWK reader) rides as `{reason}`.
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
    case 'jwkSet':
      return t('tools.jwt.keyJwkSet', { jwks: t('tools.jwt.jwksTitle') })
    case 'badJwk':
      return t('tools.jwt.keyBadJwk', { reason: problem.reason })
    case 'importFailed':
      return t(IMPORT_FAILED_KEY[problem.what], {
        algorithm: problem.algorithm,
        reason: problem.reason,
      })
    case 'failed':
      return t('tools.jwt.verifyFailed', { reason: problem.reason })
  }
}

/** One sentence per key kind — the noun is part of the sentence in Turkish. */
const IMPORT_FAILED_KEY = {
  certificate: 'tools.jwt.keyImportCertificate',
  publicKey: 'tools.jwt.keyImportPublicKey',
  jwk: 'tools.jwt.keyImportJwk',
} as const
