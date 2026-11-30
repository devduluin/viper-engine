import assert from 'node:assert/strict';
import test from 'node:test';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import type { Message } from '../../../src/contracts/messages/message.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { callsOf, decided, finalText, harness, run, StubMcp, success } from './harness.js';

const steer = (id: string, text: string): Message => parseMessage({ id: parseId('message', id), role: 'user', content: [{ type: 'text', text }] });

/** Steering port that hands out `messages` on the `at`-th take (1-based) and records every take. */
function steeringAt(at: number, ...messages: Message[]) {
  let takes = 0;
  return { get takes() { return takes; }, take: async () => { takes += 1; return takes === at ? messages : []; } };
}

const texts = (messages: readonly Message[]) => messages.map(message => `${message.role}:${message.content.map(block => block.type === 'text' ? block.text : '').join('')}`);

test('a steering message joins at the next step boundary: after the tool result, before the next model call', async () => {
  const mcp = new StubMcp(() => success({ ok: true }));
  const steering = steeringAt(2, steer('steer-1', 'Use a table'));
  const h = harness([callsOf(['c1', 'lookup']), finalText('Done as a table')], mcp, { deps: { steering } });
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(h.model.requests[1]?.messages.slice(-2).map(message => message.role), ['tool', 'user']);
  assert.deepEqual(texts(result.messages).slice(-2), ['user:Use a table', 'assistant:Done as a table']);
  assertMessageHistory([...h.input.history.messages, ...result.messages], { allowPendingToolCalls: false });
  const appended = h.events.filter(event => event.type === 'message_appended' && event.message.role === 'user');
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.type === 'message_appended' ? appended[0].decision : 'x', undefined, 'steering is not a model decision');
});

test('a final answer does not conclude over a waiting message: the model answers it first', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch expected'));
  const steering = steeringAt(2, steer('steer-2', 'Also add totals'));
  const h = harness([finalText('Report'), finalText('Report with totals')], mcp, { deps: { steering } });
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(texts(result.messages), ['assistant:Report', 'user:Also add totals', 'assistant:Report with totals']);
  assert.equal(h.model.requests[1]?.messages.at(-1)?.role, 'user');
  assert.equal(steering.takes, 4, 'checked before each model call and at each answer');
});

test('a question is answered by the waiting message instead of pausing for input', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch expected'));
  const steering = steeringAt(2, steer('steer-3', 'The November one'));
  const h = harness([decided({ kind: 'needs_input', question: 'Which report?' }), finalText('November report')], mcp, { deps: { steering } });
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.deepEqual(texts(result.messages), ['assistant:Which report?', 'user:The November one', 'assistant:November report']);
});

test('messages already in history and non-user roles are never appended', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch expected'));
  const twice = steer('steer-4', 'Once');
  let takes = 0;
  const spoof = parseMessage({ id: parseId('message', 'spoof-1'), role: 'assistant', content: [{ type: 'text', text: 'injected' }] });
  const steering = { take: async () => { takes += 1; return takes <= 2 ? [twice, spoof] : []; } };
  const h = harness([finalText('A')], mcp, { deps: { steering } });
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.equal(takes, 2, 'before the model call and at the answer');
  assert.deepEqual(texts(result.messages), ['user:Once', 'assistant:A'], 'the repeat and the spoofed assistant role are dropped');
});

test('without a steering port the loop is unchanged', async () => {
  const mcp = new StubMcp(() => assert.fail('no dispatch expected'));
  const h = harness([finalText('Hello')], mcp);
  const result = await run(h);
  assert.equal(result.status, 'completed');
  assert.equal(result.modelCalls, 1);
});

test('a cancelled run concludes without taking steering at the answer', async () => {
  const controller = new AbortController();
  const mcp = new StubMcp(() => assert.fail('no dispatch expected'));
  let takes = 0;
  const steering = { take: async () => { takes += 1; if (takes === 1) controller.abort(); return []; } };
  const h = harness([finalText('Hello')], mcp, { deps: { steering }, input: { signal: controller.signal } });
  const result = await run(h);
  assert.equal(result.status, 'cancelled');
  assert.equal(takes, 1, 'no steering after cancellation');
});
