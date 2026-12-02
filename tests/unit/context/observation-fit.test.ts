import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareContext } from '../../../src/agent/context/prepare.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';
import { contextInput, policy, user } from '../../support/context/history.js';

function read(id: string, text: string) {
  return [parseMessage({ id: `${id}-proposal`, role: 'assistant', content: [], toolCalls: [
    { id: `${id}-call`, name: 'read', arguments: {} },
  ] }), parseMessage({ id, role: 'tool', toolCallId: `${id}-call`, outcome: 'success', content: [{ type: 'text', text }] })];
}

const repeated = 'template '.repeat(230);
const firstText = (message: Message) => message.content[0]?.type === 'text' ? message.content[0].text : '';
function project(messages: readonly Message[]): readonly Message[] {
  let first: string | undefined;
  return messages.map(message => {
    if (message.role !== 'tool' || firstText(message) !== repeated) return message;
    if (first === undefined) { first = message.id; return message; }
    return { ...message, content: [{ type: 'text', text: `same as ${first}` }] };
  });
}

test('exact observation projection fits before compaction and leaves canonical results unchanged', () => {
  const history = [user('task', 'Write a report'), ...read('unique', 'Evidence '.repeat(180)),
    ...Array.from({ length: 8 }, (_, i) => read(`repeat-${i}`, repeated)).flat()];
  const input = contextInput(history);
  const budget = { ...policy, maxInputBytes: 9500 };
  const raw = prepareContext(input, SCRIPTED_CAPABILITIES, 0, budget);
  const fitted = prepareContext(input, SCRIPTED_CAPABILITIES, 0, budget, undefined, undefined, project);
  assert.match(firstText(raw.request.messages.find(message => message.id === 'unique')!), /compacted/i);
  assert.match(firstText(fitted.request.messages.find(message => message.id === 'unique')!), /^Evidence/);
  assert.equal(firstText(fitted.request.messages.find(message => message.id === 'repeat-0')!), repeated);
  assert.equal(firstText(fitted.request.messages.find(message => message.id === 'repeat-7')!), 'same as repeat-0');
  assert.equal(firstText(history.at(-1)!), repeated);
  assert.equal(fitted.checkpoint.report.beforeTokens, raw.checkpoint.report.beforeTokens);
  assert.ok(fitted.checkpoint.report.inputBytes <= budget.maxInputBytes);
});

test('after the oldest turn is summarized a pointer resolves to a retained full copy', () => {
  const input = contextInput([user('old', 'Old text '.repeat(1250)), ...read('old-copy', repeated),
    user('current', 'Continue'), ...read('new-copy', repeated), ...read('duplicate', repeated)]);
  const fitted = prepareContext(input, SCRIPTED_CAPABILITIES, 0, policy, undefined, undefined, project);
  assert.ok(fitted.checkpoint.coveredMessages > 0);
  assert.ok(fitted.request.messages.every(message => message.id !== 'old-copy'));
  assert.equal(firstText(fitted.request.messages.find(message => message.id === 'new-copy')!), repeated);
  assert.equal(firstText(fitted.request.messages.find(message => message.id === 'duplicate')!), 'same as new-copy');
});

test('inside the active turn the next full copy takes over after the original is compacted', () => {
  const input = contextInput([user('current', 'Continue'), ...read('old-copy', repeated),
    ...read('large', 'Additional output '.repeat(400)), ...read('new-copy', repeated), ...read('duplicate', repeated)]);
  const fitted = prepareContext(input, SCRIPTED_CAPABILITIES, 0, policy, undefined, undefined, project);
  assert.match(firstText(fitted.request.messages.find(message => message.id === 'old-copy')!), /compacted/i);
  assert.equal(firstText(fitted.request.messages.find(message => message.id === 'new-copy')!), repeated);
  assert.equal(firstText(fitted.request.messages.find(message => message.id === 'duplicate')!), 'same as new-copy');
});
