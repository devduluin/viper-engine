import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message, ToolResultMessage } from '../../../src/contracts/messages/message.js';
import { renderMessage } from '../../../src/agent/context/intra-turn-render.js';
import { containsFailureEvidence, extractKeyFacts, rawContentText } from '../../../src/agent/context/key-facts.js';

const filler = (n: number) => Array.from({ length: n }, (_, i) => `langkah ${String.fromCharCode(97 + (i % 26))} berjalan biasa saja`).join('\n');
const jsonResult = (stdout: string) => ({ id: 'm1', role: 'tool', toolCallId: 'c1', outcome: 'success',
  content: [{ type: 'json', data: { stdout, exitCode: 0 } }] }) as unknown as ToolResultMessage;

test('an error in the middle of a long JSON value survives compaction', () => {
  const raw = rawContentText(jsonResult(`${filler(120)}\nTypeError: port belum siap\n${filler(120)}`));
  assert.match(extractKeyFacts(raw), /TypeError: port belum siap/);
  assert.equal(containsFailureEvidence(raw), true);
});

test('many success lines do not crowd out one failure', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `PASS tes ${i}`);
  lines.splice(30, 0, 'FAIL tes pembayaran');
  assert.match(extractKeyFacts(rawContentText(jsonResult(lines.join('\n')))), /FAIL tes pembayaran/);
});

test('a match deep inside one long line is shown, not the start of that line', () => {
  const facts = extractKeyFacts(rawContentText(jsonResult(`${'x '.repeat(1500)}TimeoutError saat menyimpan ${'y '.repeat(500)}`)));
  assert.match(facts, /TimeoutError saat menyimpan/);
  assert.ok(facts.length < 700);
});

const assistant = (args: Record<string, unknown>) => ({ id: 'a1', role: 'assistant', content: [],
  toolCalls: [{ id: 'c1', name: 'os__os_shell_exec', arguments: args }] }) as unknown as Message;
const rendered = (args: Record<string, unknown>) =>
  (renderMessage(assistant(args), 'summary') as unknown as { toolCalls: { arguments: Record<string, unknown> }[] }).toolCalls[0]!.arguments;

test('compacted calls still tell which command ran and what was searched', () => {
  const body = 'z'.repeat(2000);
  assert.deepEqual(rendered({ command: 'npm test', content: body }), { _compacted: true, command: 'npm test' });
  assert.deepEqual(rendered({ path: 'src', pattern: 'PAGE_CHARS', extra: body }), { _compacted: true, path: 'src', pattern: 'PAGE_CHARS' });
  const long = rendered({ command: `echo ${body}` })['command'] as string;
  assert.ok(long.startsWith('echo zzz') && long.endsWith('… [clipped]') && long.length < 270);
});

test('a dispatcher call keeps the inner tool name and target', () => {
  assert.deepEqual(rendered({ name: 'os__conversation_read', arguments: { messageId: 'message-1', note: 'q'.repeat(900) } }),
    { _compacted: true, name: 'os__conversation_read', arguments: { _compacted: true, messageId: 'message-1' } });
});
