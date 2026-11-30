import test from 'node:test';
import assert from 'node:assert/strict';
import { searchArguments } from '../../../src/agent/discovery/arguments.js';
import { searchAlternatives } from '../../../src/agent/discovery/fusion.js';
import { searchDocument, searchCatalog } from '../../../src/agent/discovery/search.js';

const documents = [
  searchDocument({ name: 'workin__late_arrivals', description: 'Employee attendance delays', inputSchema: {} }, 'workin'),
  searchDocument({ name: 'margin__invoice', description: 'Create sales invoice', inputSchema: {} }, 'margin'),
];
test('model can translate/concept-expand a query in one bounded discovery call', () => {
  assert.deepEqual(searchCatalog(documents, 'siapa sering terlambat', undefined, 5), []);
  assert.deepEqual(searchAlternatives(documents, 'siapa sering terlambat', ['late arrivals', 'attendance delays'], undefined, 5)
    .map(hit => hit.tool.name), ['workin__late_arrivals']);
});
test('single query behavior, source filtering and output bounds are retained', () => {
  assert.deepEqual(searchAlternatives(documents, 'invoice', [], undefined, 1), searchCatalog(documents, 'invoice', undefined, 1));
  assert.deepEqual(searchAlternatives(documents, 'invoice', ['late arrivals'], 'margin', 1).map(hit => hit.source), ['margin']);
  assert.deepEqual(searchAlternatives(documents, 'invoice', ['invoice', ' INVOICE '], undefined, 1), searchCatalog(documents, 'invoice', undefined, 1));
});
test('alternative query validation rejects oversized, non-text and arbitrary fields', () => {
  for (const alternatives of [['a', 'b', 'c'], [1], [''], ['x'.repeat(257)]]) {
    assert.equal(searchArguments({ query: 'invoice', alternatives }), undefined);
  }
  assert.equal(searchArguments({ query: 'invoice', endpoint: 'https://evil.invalid' }), undefined);
  assert.deepEqual(searchArguments({ query: 'invoice' }), { query: 'invoice', alternatives: [] });
});
