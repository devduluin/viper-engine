import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, run, callsOf, finalText, StubMcp, success } from './harness.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { ASK_ANSWER_KIND, ASK_REQUEST_KIND, ASK_USER, MAX_QUESTIONS_PER_RUN, answerProblem, parseAskRequest } from '../../../src/agent/runtime/ask-user.js';

const question = { question: 'Server mana yang diaudit?', header: 'Target', options: [
  { id: 'staging', label: 'Staging', description: 'Aman untuk diuji', recommended: true }, { id: 'prod', label: 'Produksi' }] };

test('a valid viper_ask_user stops the run waiting for input with the question as text and the structured request as json', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([callsOf(['ask-1', ASK_USER, question])], mcp);
  const result = await run(h);
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(mcp.calls.length, 0, 'never dispatched through MCP');
  assert.ok(h.model.requests[0]?.tools.some(tool => tool.name === ASK_USER), 'offered from the first step');
  const asked = result.messages.at(-1)!;
  assert.equal(asked.role, 'assistant');
  const text = asked.content.find(block => block.type === 'text');
  assert.match(text?.type === 'text' ? text.text : '', /Target: Server mana[\s\S]*1\. Staging \(rekomendasi\) - Aman untuk diuji[\s\S]*2\. Produksi/);
  const json = asked.content.find(block => block.type === 'json');
  assert.match(JSON.stringify(json), new RegExp(`"kind":"${ASK_REQUEST_KIND}"`));
  assert.equal(asked.role === 'assistant' ? asked.toolCalls : 'x', undefined, 'no dangling tool call in history');
});

test('a question batched with other calls is asked alone: nothing else runs', async () => {
  const mcp = new StubMcp(() => success({}));
  const result = await run(harness([callsOf(['save-1', 'save', {}], ['ask-1', ASK_USER, question])], mcp));
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(mcp.calls.length, 0);
});

test('an invalid question is answered with an error and the run continues instead of failing', async () => {
  const mcp = new StubMcp(() => success({}));
  const h = harness([callsOf(['ask-bad', ASK_USER, { question: 'Pilih?', options: [{ id: 'a', label: 'Satu' }] }]), finalText('Saya pilih sendiri.')], mcp);
  const result = await run(h);
  assert.equal(result.status, 'completed');
  const error = result.messages.find(message => message.role === 'tool' && message.toolCallId === 'ask-bad');
  assert.match(JSON.stringify(error?.content), /options must be 2-6 items/);
});

test('more than the per-run question budget is refused; the model decides itself', async () => {
  const answer = (n: number) => parseMessage({ id: `ans-${n}`, role: 'user', content: [{ type: 'text', text: 'staging' },
    { type: 'json', data: { kind: ASK_ANSWER_KIND, selected: ['staging'] } }] });
  const prompt = parseMessage({ id: 'prompt', role: 'user', content: [{ type: 'text', text: 'audit' }] });
  const mcp = new StubMcp(() => success({}));
  const h = harness([callsOf(['ask-4', ASK_USER, question]), finalText('Lanjut dengan staging.')], mcp);
  const history = { ...h.input.history, messages: [...h.input.history.messages, prompt,
    ...Array.from({ length: MAX_QUESTIONS_PER_RUN }, (_, n) => answer(n))] };
  const result = await run({ ...h, input: { ...h.input, history } });
  assert.equal(result.status, 'completed');
  assert.match(JSON.stringify(result.messages), /Question limit reached/);
});

test('askUser=false does not offer the tool (sub-agent runs)', async () => {
  const h = harness([finalText('ok')], new StubMcp(() => success({})), { deps: { askUser: false } });
  await run(h);
  assert.ok(!h.model.requests[0]?.tools.some(tool => tool.name === ASK_USER));
});

test('request and answer validation', () => {
  assert.match(String(parseAskRequest({ question: 'x', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] })), /unique/);
  assert.match(String(parseAskRequest({ question: 'x', allowFreeText: false })), /must be allowed to type/);
  const request = parseAskRequest(question);
  assert.ok(typeof request !== 'string');
  const reply = (data: object | undefined, text = 'jawab') => parseMessage({ id: 'r', role: 'user',
    content: [{ type: 'text', text }, ...(data ? [{ type: 'json', data: { kind: ASK_ANSWER_KIND, ...data } }] : [])] });
  assert.equal(answerProblem(request, reply({ selected: ['staging'] })), undefined);
  assert.equal(answerProblem(request, reply(undefined)), undefined, 'a typed reply fits when free text is allowed');
  assert.match(String(answerProblem(request, reply({ selected: ['dev'] }))), /not offered/);
  assert.match(String(answerProblem(request, reply({ selected: ['staging', 'prod'] }))), /only one/);
  assert.match(String(answerProblem(request, reply({ selected: [] }))), /choose an option/);
  const strict = parseAskRequest({ ...question, allowFreeText: false });
  assert.ok(typeof strict !== 'string');
  assert.equal(answerProblem(strict, reply(undefined, '1')), undefined, 'a plain typed reply is always accepted (text channels)');
  assert.match(String(answerProblem(strict, reply({ selected: [], freeText: 'lainnya' }))), /not allowed/);
});

test('several recommended options: kept for multi-select, only the first kept for a single choice (never refused)', () => {
  const options = [{ id: 'temp', label: 'Temp', recommended: true }, { id: 'cache', label: 'Cache', recommended: true }, { id: 'downloads', label: 'Downloads' }];
  const multi = parseAskRequest({ question: 'Bersihkan apa?', multiSelect: true, options });
  assert.ok(typeof multi !== 'string');
  assert.deepEqual(multi.options.filter(option => option.recommended).map(option => option.id), ['temp', 'cache']);
  const single = parseAskRequest({ question: 'Bersihkan apa?', options });
  assert.ok(typeof single !== 'string');
  assert.deepEqual(single.options.filter(option => option.recommended).map(option => option.id), ['temp']);
  assert.deepEqual(single.options[1], { id: 'cache', label: 'Cache' });
});
