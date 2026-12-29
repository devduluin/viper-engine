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
test('a tool named in the query comes first however large its schema is', () => {
  const properties = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`field_${i}`, { type: 'string', description: 'block content value' }]));
  const catalog = [
    searchDocument({ name: 'workin__docs_create_document', description: 'Create a document', inputSchema: { type: 'object', properties } }, 'workin'),
    ...['docs_create_from_template', 'docs_duplicate_document', 'sheet_create_document', 'sheet_create_version'].map(name =>
      searchDocument({ name: `workin__${name}`, description: 'Create document docs', inputSchema: {} }, 'workin')),
  ];
  const first = (query: string, alternatives: string[] = [], source?: string) =>
    searchAlternatives(catalog, query, alternatives, source, 2).map(hit => hit.tool.name)[0];
  assert.notEqual(searchCatalog(catalog, 'workin__docs_create_document', undefined, 2)[0]?.tool.name, 'workin__docs_create_document');
  assert.equal(first('workin__docs_create_document'), 'workin__docs_create_document');
  assert.equal(first('docs_create_document', ['create new word document'], 'workin'), 'workin__docs_create_document');
  assert.equal(first('create word file', ['workin__docs_create_document dokumen']), 'workin__docs_create_document');
  assert.notEqual(first('docs_create_document', [], 'margin'), 'workin__docs_create_document');
});
test('alternative query validation rejects oversized, non-text and arbitrary fields', () => {
  for (const alternatives of [['a', 'b', 'c'], [1], [''], ['x'.repeat(257)]]) {
    assert.equal(searchArguments({ query: 'invoice', alternatives }), undefined);
  }
  assert.equal(searchArguments({ query: 'invoice', endpoint: 'https://evil.invalid' }), undefined);
  assert.deepEqual(searchArguments({ query: 'invoice' }), { query: 'invoice', alternatives: [] });
});
