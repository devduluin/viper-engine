import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactIntraTurn, intraTurnPlan, replayIntraTurn } from '../../../src/agent/context/intra-turn.js';
import { renderMessage } from '../../../src/agent/context/intra-turn-render.js';
import { resolveContextBudget } from '../../../src/contracts/context/budget.js';
import { isIntraTurnMode } from '../../../src/contracts/context/retention.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import type { ModelRequest } from '../../../src/contracts/models/gateway.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { contextInput, policy, user } from '../../support/context/history.js';

const budget = resolveContextBudget({ windowTokens: 16_000, framingReserveTokens: 512 });
const BARE = /^\[Tool output compacted \(\d+ bytes omitted\)\]$/;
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
const factLines = (text: string) => text.split('\n').filter(line => line.startsWith('- '));

/** Many numeric lines around one error: the summary keeps six lines and an excerpt, the stub must keep the error. */
const output = (n: number) => [...Array.from({ length: 80 }, (_, i) => `row ${4000 + i} batch ${n}`), `ERROR worker-${n} stopped, code ${7000 + n}`,
  ...Array.from({ length: 80 }, (_, i) => `row ${5000 + i} batch ${n}`)].join('\n');
const messages = [user('start', 'Check'), ...Array.from({ length: 6 }, (_, i) => step(`t${i}`, output(i))).flat(), ...step('latest', 'ready')];
const all = (mode: 'summary' | 'header' | 'header_facts_v1') => size(request(messages.map(message => /^t\d$/.test(message.id) ? renderMessage(message, mode) : message)));
const run = (limit: number, aggressive: boolean) => compactIntraTurn(request(messages), ids(messages), budget, candidate => size(candidate) < limit, aggressive);

test('when summaries do not fit, an old result keeps at most two fact lines, the error first', () => {
  const out = run(all('header_facts_v1') + 50, false);
  assert.ok(out);
  const text = textOf(out.messages, 't0');
  assert.match(text, /ERROR worker-0 stopped, code 7000/);
  assert.equal(factLines(text).length, 2);
  assert.doesNotMatch(text, /Excerpt:/);
  assert.ok(text.length < textOf([renderMessage(messages.find(message => message.id === 't0')!, 'summary')], 't0').length);
});

test('two fact lines never cost a fit: the bare header stays the last resort, oldest first', () => {
  for (const aggressive of [false, true]) {
    const out = run(all('header') + 50, aggressive);
    assert.ok(out, `a limit the bare header reaches is still reached (aggressive=${aggressive})`);
    assert.match(textOf(out.messages, 't0'), BARE);
  }
  const between = run(all('header') + 400, false);
  assert.ok(between);
  assert.match(textOf(between.messages, 't0'), BARE);
  assert.match(textOf(between.messages, 't5'), /ERROR worker-5/, 'the newest result keeps its lines when only some must go');
});

test('a saved plan replays the same bytes, and a plan saved before this mode still renders the bare header', () => {
  const out = run(all('header_facts_v1') + 50, false)!;
  const plan = intraTurnPlan(out.messages, messages);
  assert.ok(plan.some(([, mode]) => mode === 'header_facts_v1'));
  assert.ok(plan.every(([, mode]) => isIntraTurnMode(mode)));
  assert.deepEqual(replayIntraTurn(plan)(messages), out.messages);
  const id = messages.find(message => message.id === 't0')!.id;
  assert.match(textOf(replayIntraTurn([[id, 'header']])(messages), 't0'), BARE);
});

test('a small result has no fact lines in its stub', () => {
  const small = step('s', `status: ERROR 1234 ${'x'.repeat(300)}`)[1]!;
  assert.match(textOf([renderMessage(small, 'header_facts_v1')], 's'), BARE);
});

test('the overflow file is named once, by the header, so both places go to facts', () => {
  const path = '.viper/tmp/mcp-output-123-a1b2.txt';
  const large = step('o', `${output(3)}\nResult truncated. Full output saved at ${path}`)[1]!;
  const text = textOf([renderMessage(large, 'header_facts_v1')], 'o');
  assert.equal(text.split(path).length, 2);
  assert.match(text, /ERROR worker-3/);
  assert.equal(factLines(text).length, 2);
});

test('the soft target gives up spare room before the last facts, and still never exceeds the target when facts can fit', () => {
  const many = [user('start', 'Check'), ...Array.from({ length: 30 }, (_, i) => step(`t${i}`, output(i))).flat(), ...step('latest', 'ready')];
  const budget = { ...policy, windowTokens: 200_000, compactAtTokens: 9000, maxInputBytes: 900_000 };
  const out = prepareContext(contextInput(many), SCRIPTED_CAPABILITIES, 0, budget);
  const results = out.request.messages.filter(message => /^t\d+$/.test(message.id)).map(message => textOf([message], message.id));
  assert.ok(out.estimate.tokens <= budget.compactAtTokens, `within the target (${out.estimate.tokens})`);
  assert.ok(out.checkpoint.intraTurn?.some(([, mode]) => mode === 'header_facts_v1'), 'the case reaches the two-line stage');
  assert.equal(results.filter(text => BARE.test(text)).length, 0, 'no result is cut to a bare header');
  assert.equal(results.filter(text => /ERROR worker-/.test(text)).length, 30);
});
