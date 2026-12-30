import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolDiscovery } from '../../../src/agent/discovery/controller.js';
import { schemaTokens } from '../../../src/agent/discovery/catalog.js';
import { runtimeTool } from '../runtime/harness.js';
import { testContext, testScope } from '../../support/agent/setup.js';
import { parseMessage } from '../../../src/contracts/messages/parse-message.js';
import { TOOL_SEARCH_NAME, parseToolDiscoveryState } from '../../../src/contracts/discovery/state.js';

const context = testContext();
const catalog = [runtimeTool('workin__payroll'), runtimeTool('margin__journal'), runtimeTool('workin__attendance')];

test('an older run resumes exact pins while a new run uses the configured core pins', () => {
  const tools = [...catalog, runtimeTool('shadow__workin__payroll')];
  const saved = new ToolDiscovery(tools, context.scope, context.runId, { mode: 'on', pinned: ['workin__payroll'] }).snapshot();
  const settings = { mode: 'on', pinned: ['margin__journal'] } as const;
  const resumed = new ToolDiscovery(tools, context.scope, context.runId, settings, { ...saved, exactPins: true });
  assert.deepEqual(resumed.index.modelTools.map(tool => tool.name), [TOOL_SEARCH_NAME, 'workin__payroll']);
  assert.equal(resumed.snapshot().exactPins, true);
  const fresh = new ToolDiscovery(tools, context.scope, context.runId, settings);
  assert.deepEqual(fresh.index.modelTools.map(tool => tool.name), [TOOL_SEARCH_NAME, 'margin__journal']);
  assert.equal(fresh.snapshot().exactPins, undefined);
});

test('translated queries activate through the same schema budget and checkpoint scope', () => {
  const subject = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', searchTopK: 1, maxSearchCalls: 1 });
  assert.deepEqual(subject.search({ query: 'penggajian', alternatives: ['payroll'], source: 'workin' })['loaded'], ['workin__payroll']);
  assert.equal(subject.snapshot().searches, 1);
  assert.equal(subject.search({ query: 'journal', alternatives: ['attendance'] })['code'], 'search_limit');
  const restored = new ToolDiscovery(catalog, context.scope, context.runId, undefined, subject.snapshot());
  assert.deepEqual(restored.index.modelTools.map(tool => tool.name).slice(1), ['workin__payroll'], 'restored loaded set only');
  assert.equal(restored.index.find('unknown__tool'), undefined);
  const tooSmall = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', activeMaxTokens: 1 });
  assert.deepEqual(tooSmall.search({ query: 'penggajian', alternatives: ['payroll'] })['skipped'], ['workin__payroll']);
});
test('search loads matching schemas and respects source/active/search budgets', () => {
  const subject = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', searchTopK: 1, maxSearchCalls: 2 });
  assert.equal(subject.index.modelTools.length, 1, 'only the search tool before any search');
  assert.deepEqual(subject.search({ query: 'payroll' })['loaded'], ['workin__payroll']);
  assert.equal(subject.index.modelTools.length, 2);
  assert.equal(subject.search({ query: 'journal', source: 'workin' })['code'], 'no_matches');
  assert.equal(subject.search({ query: 'journal' })['code'], 'search_limit');
  assert.ok(subject.index.find('margin__journal'), 'authorized tools stay callable after the search limit');
  assert.ok(subject.index.modelTools.some(tool => tool.name === 'margin__journal'), 'and a direct call loads its schema');
  const tooSmall = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', activeMaxTokens: 1 });
  assert.deepEqual(tooSmall.search({ query: 'payroll' })['skipped'], ['workin__payroll']);
  assert.equal(tooSmall.index.modelTools.length, 1);
});
test('saved settings survive config changes but different owner and changed versions grant no access', () => {
  const subject = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on' });
  subject.search({ query: 'payroll' }); const saved = subject.snapshot();
  const restored = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'off' }, saved);
  assert.equal(restored.enabled, true); assert.ok(restored.index.find('workin__payroll'));
  assert.throws(() => new ToolDiscovery(catalog, testScope('other'), context.runId, {}, saved));
  const changed = catalog.map(tool => ({ ...tool, definition: { ...tool.definition, ref: { ...tool.definition.ref, definitionVersion: 'new' } } }));
  const fresh = new ToolDiscovery(changed, context.scope, context.runId, {}, saved);
  assert.equal(fresh.index.modelTools.length, 1, 'a stale activation of another version is dropped');
  assert.equal(fresh.index.find('workin__payroll')?.definition.ref.definitionVersion, 'new', 'only the currently authorized version is callable');
  assert.throws(() => parseToolDiscoveryState({ ...saved, searches: -1 }));
});
test('3000 distractors stay outside model context while an exact workflow match is discoverable', () => {
  const distractors = Array.from({ length: 3000 }, (_, i) => runtimeTool(`workin__unrelated_${i}`));
  const subject = new ToolDiscovery([...distractors, ...catalog], context.scope, context.runId, { mode: 'auto', searchTopK: 1 });
  assert.equal(subject.index.modelTools.length, 1);
  assert.deepEqual(subject.search({ query: 'journal', source: 'margin' })['loaded'], ['margin__journal']);
  assert.equal(subject.index.modelTools.length, 2);
});
test('saved discovery keeps search_tools schema byte-identical when unpinned sources change after resume', () => {
  const initial = [runtimeTool('os__read'), runtimeTool('ext__search')];
  const first = new ToolDiscovery(initial, context.scope, context.runId, { mode: 'on' });
  const before = first.index.modelTools[0];
  const resumed = new ToolDiscovery([runtimeTool('os__read')], context.scope, context.runId, { mode: 'on' }, first.snapshot());
  assert.deepEqual(resumed.index.modelTools[0], before);
});

test('batch discovery exposes one schema and activates the highest-ranked tool per capability first', () => {
  const tools = [...catalog, runtimeTool('workin__payroll_report'), runtimeTool('workin__payroll_summary')];
  const config = { mode: 'on', searchTopK: 2, maxSearchCalls: 1, batchSearch: true } as const;
  const subject = new ToolDiscovery(tools, context.scope, context.runId, config);
  assert.equal(subject.index.modelTools.length, 1);
  assert.ok(JSON.stringify(subject.index.modelTools[0]).includes('"queries"'));
  const result = subject.search({ queries: [
    { query: 'penggajian', alternatives: ['payroll'], source: 'workin' },
    { query: 'journal', source: 'margin' },
  ] });
  assert.ok((result['loaded'] as string[]).some(name => name.startsWith('workin__payroll')));
  assert.ok((result['loaded'] as string[]).includes('margin__journal'));
  assert.equal(subject.index.modelTools.length, 3);
  assert.equal(subject.snapshot().searches, 1);
  assert.equal(subject.snapshot().batchSearch, true);
  assert.equal(Object.hasOwn(subject.snapshot().settings, 'batchSearch'), false, 'keep settings readable after rollback');
  assert.equal(subject.search({ query: 'attendance' })['code'], 'search_limit');
  const restored = new ToolDiscovery(tools, context.scope, context.runId, undefined, subject.snapshot());
  assert.deepEqual(restored.index.modelTools, subject.index.modelTools);
});

test('batch discovery rejects mixed and malformed requests without activating part of the batch', () => {
  const subject = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', batchSearch: true });
  for (const args of [
    { query: 'journal', queries: [{ query: 'payroll' }] },
    { queries: [{ query: 'payroll' }, { query: '' }] },
    { queries: [null] },
    { queries: [{ query: 'a' }, { query: 'b' }, { query: 'c' }, { query: 'd' }] },
  ] as const) assert.equal(subject.search(args)['code'], 'invalid_query');
  assert.equal(subject.snapshot().searches, 4);
  assert.deepEqual(subject.snapshot().active, []);
  const limited = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', batchSearch: true, activeMaxTokens: 1 });
  assert.deepEqual(limited.search({ queries: [{ query: 'payroll' }, { query: 'journal' }] })['skipped'],
    ['workin__payroll', 'margin__journal']);
});

test('enabling batch search for new runs keeps the old checkpoint schema and arguments intact', () => {
  const legacy = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on' });
  const before = legacy.index.modelTools[0];
  const resumed = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', batchSearch: true }, legacy.snapshot());
  assert.deepEqual(resumed.index.modelTools[0], before);
  assert.equal(resumed.search({ queries: [{ query: 'journal' }] })['code'], 'invalid_query');
  assert.deepEqual(resumed.search({ query: 'journal' })['loaded'], ['margin__journal']);
});

test('a batch prioritizes missing schemas over tools that are already pinned or loaded', () => {
  const tools = [...catalog, runtimeTool('workin__payroll_report'), runtimeTool('workin__payroll_summary')];
  const subject = new ToolDiscovery(tools, context.scope, context.runId,
    { mode: 'on', searchTopK: 2, batchSearch: true, pinned: ['workin__payroll'] });
  subject.index.find('workin__payroll_report');
  const result = subject.search({ queries: [{ query: 'payroll' }, { query: 'journal' }] });
  assert.deepEqual((result['matches'] as { name: string }[]).map(hit => hit.name),
    ['workin__payroll_summary', 'margin__journal']);
  assert.deepEqual(result['loaded'], ['workin__payroll_report', 'workin__payroll_summary', 'margin__journal']);
});

test('new runs inherit authorized tools from conversation history in append-stable order with pinned tools first', () => {
  const history = [
    parseMessage({ id: 'm1', role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'workin__payroll', arguments: {} }] }),
    parseMessage({ id: 'm2', role: 'assistant', content: [], toolCalls: [{ id: 'c2', name: 'revoked__tool', arguments: {} }] }),
    parseMessage({ id: 'm3', role: 'assistant', content: [], toolCalls: [{ id: 'c3', name: 'workin__attendance', arguments: {} }] }),
    parseMessage({ id: 'm4', role: 'assistant', content: [], toolCalls: [{ id: 'c4', name: 'margin__journal', arguments: {} }] }),
    parseMessage({ id: 'm5', role: 'assistant', content: [], toolCalls: [{ id: 'c5', name: 'workin__payroll', arguments: {} }] }),
  ];
  const ordered = new ToolDiscovery(catalog, context.scope, context.runId,
    { mode: 'on', pinned: ['margin__journal'], searchTopK: 1, maxSearchCalls: 1 }, undefined, history);
  assert.deepEqual(ordered.index.modelTools.map(tool => tool.name),
    [TOOL_SEARCH_NAME, 'margin__journal', 'workin__payroll', 'workin__attendance']);
  assert.deepEqual(ordered.snapshot().active.map(item => item.alias), ['workin__payroll', 'workin__attendance']);

  // Tight activeMaxTokens keeps the most recently used tools first while ordering them by first appearance.
  const oneSchemaTokens = schemaTokens([ordered.index.modelTools[2]]);
  const tight = new ToolDiscovery(catalog, context.scope, context.runId,
    { mode: 'on', pinned: ['margin__journal'], activeMaxTokens: oneSchemaTokens }, undefined, history);
  assert.deepEqual(tight.snapshot().active.map(item => item.alias), ['workin__payroll']);

  // Restored runs keep saved active state without re-seeding from history.
  const base = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on' });
  const restored = new ToolDiscovery(catalog, context.scope, context.runId, undefined, base.snapshot(), history);
  assert.deepEqual(restored.snapshot().active, []);
});

test('search matching only pinned tools reports ok rather than active_schema_budget', () => {
  const subject = new ToolDiscovery(catalog, context.scope, context.runId, { mode: 'on', pinned: ['workin__payroll'] });
  const result = subject.search({ query: 'payroll' });
  assert.equal(result['code'], 'ok');
  assert.deepEqual(result['skipped'], []);
  assert.ok((result['matches'] as { name: string }[]).some(hit => hit.name === 'workin__payroll'));
  assert.equal(subject.stableToolCount, 2);
});

test('inherited snapshot overrides history call order and preserves uncalled active tools', () => {
  const history = [
    parseMessage({ id: 'h1', role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'workin__attendance', arguments: {} }] }),
  ];
  const inherited = ['margin__journal', 'workin__attendance', 'revoked__tool', 'workin__payroll'];
  const subject = new ToolDiscovery(catalog, context.scope, context.runId,
    { mode: 'on', pinned: ['workin__payroll'] }, undefined, history, inherited);
  assert.deepEqual(subject.snapshot().active.map(item => item.alias), ['margin__journal', 'workin__attendance']);
  assert.deepEqual(subject.index.modelTools.map(tool => tool.name),
    [TOOL_SEARCH_NAME, 'workin__payroll', 'margin__journal', 'workin__attendance']);
});

test('stableToolCount counts only authorized pinned tools in the model catalog, ignoring absent pinned names', () => {
  const subject = new ToolDiscovery(catalog, context.scope, context.runId,
    { mode: 'on', pinned: ['workin__payroll', 'unauthorized__missing', 'another__absent'] });
  subject.search({ query: 'journal' });
  assert.equal(subject.stableToolCount, 2, 'only search_tools + workin__payroll are offered');
  assert.deepEqual(subject.index.modelTools.map(tool => tool.name),
    [TOOL_SEARCH_NAME, 'workin__payroll', 'margin__journal']);
});
