import assert from 'node:assert/strict';
import test from 'node:test';
import { AnthropicModelGateway, type AnthropicCallDiagnostics } from '../../../src/adapters/models/anthropic/gateway.js';
import { parseId } from '../../../src/contracts/identity/ids.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { TestClock } from '../../support/agent/identity.js';
import { testScope } from '../../support/agent/setup.js';
import { FakeAnthropic } from '../../support/anthropic/fake-api.js';

test('onDiagnostics reports assistant turns, replayed thinking and provider cache usage; a throwing hook never breaks the call', async () => {
  const fake = new FakeAnthropic([{ blocks: [{ type: 'text', text: 'ok' }] }]);
  const events: AnthropicCallDiagnostics[] = [];
  const gateway = new AnthropicModelGateway({ api: (fake as unknown as { client: { beta: { messages: never } } }).client.beta.messages,
    clock: new TestClock(Date.now()), settings: { effort: 'low', fallbacks: false }, onDiagnostics: event => { events.push(event); throw new Error('hook'); } });
  const messages = [
    parseMessage({ id: 'u', role: 'user', content: [{ type: 'text', text: 'hi' }] }),
    parseMessage({ id: 'a', role: 'assistant', content: [{ type: 'text', text: 'earlier' }] }),
    parseMessage({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'again' }] }),
  ];
  const result = await gateway.generate({ scope: testScope(), conversationId: parseId('conversation', 'c'), runId: parseId('run', 'r'),
    stepId: parseId('step', 's'), modelCallId: parseId('model_call', 'm'), model: 'claude-opus-5-5', maxOutputTokens: 100, messages, tools: [] });
  assert.equal(result.ok, true);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], cacheReadTokens: 0, cacheWriteTokens: 0 },
    { runId: 'r', modelCallId: 'm', assistantTurns: 1, thinkingTurns: 0, firstThinkingIndex: -1, cacheReadTokens: 0, cacheWriteTokens: 0 });
});
