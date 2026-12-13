// Regression (review of 1A, 2026-12-13): on Windows `C:\...` parsed as a `C: ...` label, so the micro stub kept the
// grep file path instead of the matched value, and each 90-byte path drained the 2 KiB micro quota.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMessage } from '../../../src/agent/context/intra-turn-render.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';

const grep = (file: string) => parseMessage({ id: 'grep', role: 'tool', toolCallId: 'grep-call', outcome: 'success', content: [
  { type: 'text', text: 'OS result attached.' },
  { type: 'json', data: { pattern: '^(value|next):', matches: [{ file, line: 32, text: 'value: 52' }, { file, line: 33, text: 'next: modules/m46.txt' }],
    totalMatches: 2, truncated: false } }] });
const text = (mode: 'micro_v1' | 'facts_v1_6_256', file: string) => (renderMessage(grep(file), mode).content[0] as { text: string }).text;

for (const file of [String.raw`C:\Users\someone\AppData\Local\Temp\run-1\ledger-app\modules\m45-32g.txt`, 'D:/work/ledger-app/modules/m45-32g.txt',
  'https://example.test/ledger-app/modules/m45-32g.txt', '/srv/ledger-app/modules/m45-32g.txt']) {
  test(`the micro stub keeps the matched value, not the locator (${file.slice(0, 12)})`, () => {
    assert.match(text('micro_v1', file), /\n- value: 52$/);
    const facts = text('facts_v1_6_256', file).split('\n');
    const locator = facts.findIndex(line => line.includes('m45-32g.txt'));
    assert.ok(facts.includes('- value: 52') && (locator < 0 || facts.indexOf('- value: 52') < locator), facts.join(' | '));
  });
}
