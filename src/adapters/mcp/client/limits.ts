/**
 * The HTTP transport cuts a request long before any generous host timeout.
 *
 * Node's global `fetch` is undici, and undici applies its own `headersTimeout`/`bodyTimeout` of
 * 300 s whenever the caller supplies none. `StreamableHTTPClientTransport` accepts a `fetch` and a
 * `requestInit` but no dispatcher, so an MCP request that outlives 300 s is cut by the transport,
 * not by the engine's deadline. Measured on Node v22.24.0: the default path dies at 301 s while the
 * same request with a larger dispatcher `bodyTimeout` survives to 330 s.
 *
 * A host that configures a larger `requestTimeoutMs` therefore gets an engine deadline it can never
 * reach, and every failure past the cut is reported as `unknown` instead of `timeout`. Clamping the
 * configured value keeps the deadline the authoritative limit and makes the failure classifiable.
 */
export const TRANSPORT_HARD_LIMIT_MS = 300_000;

/**
 * Highest host-configurable MCP request timeout. Kept below the transport limit so the engine's own
 * deadline always fires first and produces a retryable `timeout` instead of a transport cut.
 */
export const MCP_REQUEST_CEILING_MS = 240_000;

/** Bounds a configured request timeout into (0, MCP_REQUEST_CEILING_MS]. */
export function clampRequestTimeout(requestedMs: number): number {
  if (!Number.isFinite(requestedMs) || requestedMs <= 0) return MCP_REQUEST_CEILING_MS;
  return Math.min(Math.floor(requestedMs), MCP_REQUEST_CEILING_MS);
}
