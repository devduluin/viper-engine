import assert from 'node:assert/strict';
import test from 'node:test';
import { assertMessageHistory } from '../../../src/contracts/messages/history.js';
import { ApiFailure } from '../../../src/contracts/api/failure.js';
import { callsOf, finalText, harness, run, StubMcp, success } from './harness.js';

function memory() {
  const queries: string[] = [];
  const changes: { noteId: string; text?: string; conversationId?: string }[] = [];
  return { queries, changes, userMemory: { search: async (_scope: unknown, query: string, _conversationId?: string) => {
    queries.push(query); return { schemaVersion: 1 as const, items: [], hasMore: false };
  }, revise: async (_scope: unknown, conversationId: string, input: { noteId: string; text?: string }) => {
    changes.push({ ...input, conversationId });
    return { schemaVersion: 1 as const, noteId: input.noteId, revision: 2, status: 'deleted' as const,
      trust: 'user_asserted' as const, createdAt: 1, updatedAt: 2 };
  } } };
}
const noMcp = () => new StubMcp(() => assert.fail('native memory must not dispatch MCP'));

test('memory definitions are opt-in and greeting performs no retrieval', async () => {
  const service = memory(); const h = harness([finalText('Halo')], noMcp(), { deps: service });
  await run(h);
  assert.ok(h.model.requests[0]?.tools.some(tool => tool.name === 'viper_memory_search'));
  assert.deepEqual(service.queries, []);
  assert.ok(!JSON.stringify(h.model.requests[0]?.messages).includes('user_memory'));
  const disabled = harness([finalText('Halo')], noMcp()); await run(disabled);
  assert.ok(!disabled.model.requests[0]?.tools.some(tool => tool.name.startsWith('viper_memory_')));
});

test('memory search runs under scope and its paired bounded result reaches the next model', async () => {
  const service = memory();
  const h = harness([callsOf(['m1', 'viper_memory_search', { query: 'laporan' }]), finalText('Baik')], noMcp(), { deps: service });
  const result = await run(h); assert.equal(result.status, 'completed');
  assert.deepEqual(service.queries, ['laporan']);
  const evidence = h.model.requests[1]?.messages.at(-1);
  assert.ok(evidence?.role === 'tool' && evidence.outcome === 'success');
  assert.match(JSON.stringify(evidence), /User assertions/);
  assertMessageHistory([...h.input.history.messages, ...result.messages], { allowPendingToolCalls: false });
});

test('behavior proposals are review cards only and never write or retrieve notes', async () => {
  const service = memory();
  const h = harness([callsOf(['m1', 'viper_memory_suggest', { text: 'Jawab singkat', reason: 'Pengguna meminta ringkasan' }]),
    finalText('Silakan review')], noMcp(), { deps: service });
  const result = await run(h); assert.equal(result.status, 'completed');
  assert.deepEqual(service.queries, []);
  assert.match(JSON.stringify(result.messages), /viper_memory_suggestion_v1/);
  assert.match(JSON.stringify(result.messages), /"saved":false/);
});

test('memory rejects injected authority fields, malformed proposals, and calls when disabled; allows mixed MCP steps', async () => {
  const service = memory();
  for (const [name, args] of [['viper_memory_search', { query: 'xx', actorId: 'foreign' }],
    ['viper_memory_suggest', { text: 'x'.repeat(1025), reason: 'test' }]] as const) {
    const h = harness([callsOf(['m1', name, args]), finalText('ok')], noMcp(), { deps: service });
    const result = await run(h);
    assert.deepEqual(result.messages.filter(message => message.role === 'tool').map(message => message.outcome), ['error']);
  }
  assert.deepEqual(service.queries, []);
  const h = harness([callsOf(['m1', 'viper_memory_search', { query: 'xx' }]), finalText('ok')], noMcp());
  const result = await run(h); assert.ok(result.messages.some(message => message.role === 'tool' && message.outcome === 'error'));

  const mcp = new StubMcp(request => success({ ok: request.tool.name }));
  const mixed = harness([callsOf(['m1', 'viper_memory_search', { query: 'laporan' }], ['m2', 'lookup', { id: 'a' }]), finalText('ok')], mcp, { deps: service });
  const mixedResult = await run(mixed);
  assert.equal(mixedResult.status, 'completed');
  assert.deepEqual(mcp.calls.map(call => call.toolCallId), ['m2']);
  assert.deepEqual(mixedResult.messages.filter(message => message.role === 'tool').map(message => message.outcome), ['success', 'success']);
});

test('conversation-scoped memory is corrected or forgotten only in the current conversation', async () => {
  const service = memory();
  const h = harness([callsOf(['m1', 'viper_memory_correct', { noteId: 'note-1', text: 'Panggil Om Figra' }]),
    callsOf(['m2', 'viper_memory_forget', { noteId: 'note-1' }]), finalText('Sudah')], noMcp(), { deps: service });
  const result = await run(h); assert.equal(result.status, 'completed');
  assert.deepEqual(service.changes, [
    { noteId: 'note-1', requestId: 'memory-m1', text: 'Panggil Om Figra', conversationId: h.input.conversationId },
    { noteId: 'note-1', requestId: 'memory-m2', conversationId: h.input.conversationId }]);
  const tools = result.messages.filter(message => message.role === 'tool');
  assert.deepEqual(tools.map(message => message.outcome), ['success', 'success']);
  assert.match(JSON.stringify(tools[0]), /user_memory_changed/);
  assert.match(JSON.stringify(tools[1]), /removed/);
});

test('memory correction outside the conversation scope is refused without claiming success', async () => {
  const h = harness([callsOf(['m1', 'viper_memory_forget', { noteId: 'note-outer' }]), finalText('Tidak bisa')], noMcp(),
    { deps: { userMemory: { search: async () => ({ schemaVersion: 1 as const, items: [], hasMore: false }),
      revise: async () => { throw new ApiFailure('NOT_FOUND'); } } } });
  const result = await run(h); assert.equal(result.status, 'completed');
  const tool = result.messages.find(message => message.role === 'tool');
  assert.equal(tool?.role === 'tool' ? tool.outcome : undefined, 'error');
  assert.match(JSON.stringify(tool), /memory settings/);
});
