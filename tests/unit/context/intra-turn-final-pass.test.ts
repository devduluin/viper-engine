// Regression: with intraTurnToolFacts the final pass at the real target used to keep facts and return undefined,
// so prepareContext fell through to the hard window with no new compaction (review of 1A, 2026-12-13).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactIntraTurn } from '../../../src/agent/context/intra-turn.js';
import { renderingMode } from '../../../src/agent/context/intra-turn-render.js';
import { jsonBytes } from '../../../src/agent/context/memo.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { contextInput, user } from '../../support/context/history.js';

const call = (id: string) => parseMessage({ id: `${id}-assistant`, role: 'assistant', content: [], toolCalls: [{ id: `${id}-call`, name: 'read', arguments: { path: `./${id}.ts` } }] });
const result = (id: string, text: string) => parseMessage({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success', content: [{ type: 'text', text }] });
const history: Message[] = [user('start', 'Read all'), ...Array.from({ length: 30 }, (_, i) => [call(`m${i}`), result(`m${i}`, `value: ${i}\nnext: m${i + 1}\n` + 'noise line\n'.repeat(60))]).flat(), call('tail'), result('tail', 'next: END')];
const request = { ...contextInput(history), messages: history } as unknown as ModelRequest;
const ids = new Set(history.map(m => m.id));
for (const facts of [undefined, 'facts_v1_6_256'] as const) {
  test(`the final proactive pass discards bounded facts to reach a header-only target (facts=${facts})`, () => {
    const budget = resolveContextBudget({ windowTokens: 16_000, framingReserveTokens: 512, ...(facts ? { intraTurnToolFacts: facts } : {}) });
    // Fits only when no compacted tool result keeps micro facts beyond its header.
    const fits = (candidate: ModelRequest) => candidate.messages.every(m => m.role !== 'tool' || m.id === 'tail' || ['header', 'header_v1'].includes(renderingMode(m) ?? ''));
    const out = compactIntraTurn(request, ids, budget, fits, false, false);
    assert.ok(out, 'no compaction at all');
    assert.ok(jsonBytes(out.messages) < jsonBytes(history));
  });
}
