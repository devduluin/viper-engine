import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactIntraTurn, intraTurnPlan, replayIntraTurn } from '../../../src/agent/context/intra-turn.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { contextInput, user } from '../../support/context/history.js';

const budget = resolveContextBudget({ windowTokens: 16_000, framingReserveTokens: 512 });
const HEADER = /^\[Tool output compacted \(\d+ bytes omitted\)\]/;
const step = (id: string, text: string) => [
  parseMessage({ id: `${id}-assistant`, role: 'assistant', content: [], toolCalls: [{ id: `${id}-call`, name: 'read', arguments: { path: id } }] }),
  parseMessage({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success', content: [{ type: 'text', text }] }),
];
const request = (messages: readonly Message[]) => ({ ...contextInput(messages), messages });
const ids = (messages: readonly Message[]) => new Set(messages.map(message => message.id));
const size = (candidate: Pick<ModelRequest, 'messages'>) => JSON.stringify(candidate.messages).length;
const textOf = (messages: readonly Message[], id: string) => {
  const block = messages.find(message => message.id === id)?.content[0];
  return block?.type === 'text' ? block.text : '';
};

const COLUMNS = 'messages id,actor_id,app_id,tenant_key,conversation_id,run_id,position,role,content,tool_calls,created_at_ms';
const small = step('columns', COLUMNS);
const medium = step('medium', `${'plain words '.repeat(60)}\nexitCode: 1\nfinal total 48213`);
const large = step('large', 'long output '.repeat(900));
const messages = [user('start', 'Inspect the table'), ...small, ...medium, ...large, ...step('latest', 'ready')];

test('a small result older than the large ones stays whole while the target can be met without it', () => {
  const out = compactIntraTurn(request(messages), ids(messages), budget, candidate => size(candidate) < 3000, false);
  assert.ok(out);
  assert.match(textOf(out.messages, 'large'), HEADER);
  assert.equal(textOf(out.messages, 'columns'), COLUMNS);
});

test('a soft target that cannot be met never costs a small result; only the hard limit does', () => {
  const many = [user('start', 'Inspect'), ...Array.from({ length: 12 }, (_, i) => step(`s${i}`, `${COLUMNS} ${i}`)).flat()];
  const fits = (candidate: ModelRequest) => size(candidate) < size(request(many)) - 200;
  assert.equal(compactIntraTurn(request(many), ids(many), budget, fits, false), undefined);
  const hard = compactIntraTurn(request(many), ids(many), budget, fits, true);
  assert.ok(hard, 'the hard limit may still use every result');
  assert.match(textOf(hard.messages, 's0'), HEADER);
});

test('a result between the small limit and 2000 bytes keeps its key facts, and a saved plan replays the same bytes', () => {
  const out = compactIntraTurn(request(messages), ids(messages), budget, candidate => HEADER.test(textOf(candidate.messages, 'large'))
    && HEADER.test(textOf(candidate.messages, 'medium')), false);
  assert.ok(out);
  const text = textOf(out.messages, 'medium');
  assert.match(text, HEADER);
  assert.match(text, /- exitCode: 1/);
  assert.match(text, /- final total 48213/);
  assert.deepEqual(replayIntraTurn(intraTurnPlan(out.messages, messages))(messages), out.messages);
});
