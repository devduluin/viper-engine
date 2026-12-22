import { searchCatalog } from './search.js';
import type { SearchDocument } from './search.js';

/** Tools the query names outright. BM25 length normalization can rank a tool with a large schema below others even for its own name. */
function namedTools(documents: readonly SearchDocument[], queries: readonly string[], source: string | undefined): SearchDocument[] {
  const named = new Set(queries.flatMap(value => value.split(/[\s,]+/)));
  return documents.filter(item => {
    const alias = item.tool.name.toLowerCase();
    return (source === undefined || item.source === source) && (named.has(alias) || named.has(alias.slice(alias.indexOf('__') + 2)));
  });
}

/** Model supplies equivalent wording; reciprocal-rank fusion needs no additional model/index call. */
export function searchAlternatives(documents: readonly SearchDocument[], query: string,
  alternatives: readonly string[], source: string | undefined, limit: number): SearchDocument[] {
  const queries = [...new Set([query, ...alternatives].map(value => value.trim().toLowerCase()))];
  const ranked = queries.length === 1 ? searchCatalog(documents, query, source, limit) : fuseWordings(documents, queries, source, limit);
  return [...new Set([...namedTools(documents, queries, source), ...ranked])].slice(0, limit);
}

function fuseWordings(documents: readonly SearchDocument[], queries: readonly string[], source: string | undefined, limit: number) {
  const scores = new Map<SearchDocument, number>();
  for (const wording of queries) {
    const matches = searchCatalog(documents, wording, source, limit);
    for (const [rank, document] of matches.entries()) scores.set(document, (scores.get(document) ?? 0) + 1 / (60 + rank + 1));
  }
  return [...scores].sort(([left, a], [right, b]) => b - a
    || (left.tool.name < right.tool.name ? -1 : left.tool.name > right.tool.name ? 1 : 0))
    .slice(0, limit).map(([document]) => document);
}
