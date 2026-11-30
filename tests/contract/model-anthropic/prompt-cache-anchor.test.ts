import assert from 'node:assert/strict';
import test from 'node:test';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { ANCHOR_LAG_BLOCKS, ANCHOR_STEP_BLOCKS, anchorHistory } from '../../../src/adapters/models/anthropic/prompt-cache.js';

const ttl = { ttl: '5m' } as const;
/** n tool turns: assistant [thinking, tool_use] + user [tool_result] = 3 blocks per turn, after one user prompt block. */
function history(turns: number): BetaMessageParam[] {
  const out: BetaMessageParam[] = [{ role: 'user', content: [{ type: 'text', text: 'go' }] }];
  for (let i = 0; i < turns; i++) {
    out.push({ role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'tool_use', id: `c${i}`, name: 'x', input: {} }] });
    out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: `r${i}` }] });
  }
  return out;
}
const marked = (messages: readonly BetaMessageParam[]) => messages.flatMap((message, m) =>
  (Array.isArray(message.content) ? message.content : []).flatMap((block, b) => ('cache_control' in block && block.cache_control ? [[m, b, block.type]] : [])));
const position = (messages: readonly BetaMessageParam[], m: number, b: number) =>
  messages.slice(0, m).reduce((sum, message) => sum + (Array.isArray(message.content) ? message.content.length : 1), 0) + b;

test('history anchor: off without prompt cache, none for a short history, one marker otherwise, never on thinking', () => {
  assert.deepEqual(marked(anchorHistory(history(30), undefined)), []);
  assert.deepEqual(marked(anchorHistory(history(5), ttl)), [], 'short history: the automatic breakpoint is enough');
  const long = history(30);
  const marks = marked(anchorHistory(long, ttl));
  assert.equal(marks.length, 1);
  assert.notEqual(marks[0]![2], 'thinking');
  assert.equal(marked(long).length, 0, 'the input is not mutated');
});

test('history anchor: stays put between steps, lags the end, moves in jumps a 20-block lookback can bridge', () => {
  const at = (turns: number) => { const h = history(turns); const [m, b] = marked(anchorHistory(h, ttl))[0]!; return { pos: position(h, m as number, b as number), total: position(h, h.length, 0) }; };
  const positions = Array.from({ length: 40 }, (_, k) => at(20 + k));
  for (const { pos, total } of positions) assert.ok(total - pos >= ANCHOR_LAG_BLOCKS, `anchor ${pos} too close to end ${total}`);
  const moves = positions.slice(1).filter((p, i) => p.pos !== positions[i]!.pos);
  assert.ok(moves.length < positions.length / 3, 'most consecutive requests share the anchor (cache read, no write)');
  positions.slice(1).forEach((p, i) => assert.ok(p.pos - positions[i]!.pos < 20, 'a moved anchor finds the previous one within the lookback'));
  assert.ok(ANCHOR_STEP_BLOCKS < 20);
});

test('history anchor: a rewrite in the newest turns keeps every block before the anchor identical', () => {
  const before = anchorHistory(history(30), ttl);
  const changed = history(30);
  changed[changed.length - 1] = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c29', content: '[Image omitted]' }] };
  const after = anchorHistory(changed, ttl);
  const [m] = marked(after)[0]!;
  assert.deepEqual(after.slice(0, (m as number) + 1), before.slice(0, (m as number) + 1));
});
