/**
 * Spec references cited only by the MCP Security Scan findings (issue #142):
 * the MCP specification, JSON-RPC, JSON Schema and the Unicode security
 * reports its tool checks use. The RFC / OWASP / WHATWG links every
 * protocol's scan cites are `SECURITY_REFS` (`lib/security-scan/refs.ts`).
 */
const MCP = 'https://modelcontextprotocol.io/specification/2025-11-25'
/** The stateless 2026-07-28 revision (issue #152). */
const MCP_2026 = 'https://modelcontextprotocol.io/specification/2026-07-28'

export const REFS = {
  mcpAuth: `${MCP}/basic/authorization`,
  mcpAuthComms: `${MCP}/basic/authorization#communication-security`,
  mcpAuthTokens: `${MCP}/basic/authorization#token-requirements`,
  mcpSecurity: `${MCP}/basic/security_best_practices`,
  mcpTransports: `${MCP}/basic/transports`,
  mcpLifecycle: `${MCP}/basic/lifecycle`,
  mcpTools: `${MCP}/server/tools`,
  mcpToolsSecurity: `${MCP}/server/tools#security-considerations`,
  mcpChangelog0618: 'https://modelcontextprotocol.io/specification/2025-06-18/changelog',
  mcp2026Lifecycle: `${MCP_2026}/basic/lifecycle`,
  mcp2026Transports: `${MCP_2026}/basic/transports`,
  mcp2026Changelog: `${MCP_2026}/changelog`,
  jsonRpc: 'https://www.jsonrpc.org/specification#error_object',
  jsonSchema: 'https://json-schema.org/specification',
  uts39: 'https://www.unicode.org/reports/tr39/',
  uts36: 'https://www.unicode.org/reports/tr36/',
} as const
