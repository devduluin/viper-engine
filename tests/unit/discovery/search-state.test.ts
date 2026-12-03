import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolDiscovery } from '../../../src/agent/discovery/controller.js';
import { runtimeTool } from '../runtime/harness.js';
import { testContext, testScope } from '../../support/agent/setup.js';
import { parseToolDiscoveryState } from '../../../src/contracts/discovery/state.js';

const context = testContext();
const catalog = [runtimeTool('workin__payroll'), runtimeTool('margin__journal'), runtimeTool('workin__attendance')];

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
