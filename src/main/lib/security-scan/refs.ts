/**
 * Security scan — the standards findings of any protocol cite: IETF RFCs and
 * drafts, the WHATWG Fetch standard, OWASP (issue #142 for MCP, shared for
 * issue #231). A protocol's own spec links stay with it (MCP:
 * `mcp-security/refs.ts`).
 */
export const SECURITY_REFS = {
  rfc6750Challenge: 'https://www.rfc-editor.org/rfc/rfc6750#section-3',
  rfc6750Query: 'https://www.rfc-editor.org/rfc/rfc6750#section-2.3',
  rfc6585: 'https://www.rfc-editor.org/rfc/rfc6585#section-4',
  rfc6797: 'https://www.rfc-editor.org/rfc/rfc6797',
  rfc7636: 'https://www.rfc-editor.org/rfc/rfc7636',
  rfc8414: 'https://www.rfc-editor.org/rfc/rfc8414',
  rfc8446: 'https://www.rfc-editor.org/rfc/rfc8446',
  rfc9111NoStore: 'https://www.rfc-editor.org/rfc/rfc9111#section-5.2.2.5',
  rfc9728: 'https://www.rfc-editor.org/rfc/rfc9728',
  rfc9728Header: 'https://www.rfc-editor.org/rfc/rfc9728#section-5.1',
  rateLimitHeaders: 'https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/',
  fetchCors: 'https://fetch.spec.whatwg.org/#http-cors-protocol',
  owaspHeaders: 'https://owasp.org/www-project-secure-headers/',
  owaspErrors: 'https://owasp.org/www-community/Improper_Error_Handling',
} as const
