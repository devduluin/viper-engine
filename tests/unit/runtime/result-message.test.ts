import assert from 'node:assert/strict';
import test from 'node:test';
import { outcomeContent } from '../../../src/agent/execution/result-message.js';
import { parseMcpToolOutcome } from '../../../src/contracts/mcp/parse-outcome.js';

const unknownError = { code: 'unknown', message: 'MCP operation: unknown', retryable: false } as const;

test('a host error that explains itself is not followed by a generic "MCP operation: unknown" block', () => {
  const explained = outcomeContent(parseMcpToolOutcome({ status: 'error', content: [{ type: 'text', text: 'WORKSPACE_DENIED: Path is outside' }],
    structuredContent: { status: 'error', error: { code: 'WORKSPACE_DENIED' } }, error: unknownError }));
  assert.equal(JSON.stringify(explained).includes('MCP operation: unknown'), false);
  assert.match(JSON.stringify(explained), /WORKSPACE_DENIED/);
});

test('uncertain outcomes, classified codes and silent failures keep the engine failure block', () => {
  const uncertain = outcomeContent(parseMcpToolOutcome({ status: 'unknown', content: [{ type: 'text', text: 'partial' }], error: unknownError }));
  assert.match(JSON.stringify(uncertain), /"status":"unknown"/);
  const classified = outcomeContent(parseMcpToolOutcome({ status: 'error', content: [{ type: 'text', text: 'denied' }],
    error: { code: 'permission', message: 'MCP operation: permission', retryable: false } }));
  assert.match(JSON.stringify(classified), /"code":"permission"/);
  const silent = outcomeContent(parseMcpToolOutcome({ status: 'error', content: [], error: unknownError }));
  assert.match(JSON.stringify(silent), /MCP operation: unknown/);
});
