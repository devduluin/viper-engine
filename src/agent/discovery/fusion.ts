import { searchCatalog } from './search.js';
import type { SearchDocument } from './search.js';

/** Reciprocal-rank fusion across equivalent query rankings or retrieval signals. */
export function fuseSearchRanks(lists: readonly (readonly SearchDocument[])[], limit: number): SearchDocument[] {
  const scores = new Map<SearchDocument, number>();
  for (const matches of lists) {
    for (const [rank, document] of matches.entries()) scores.set(document, (scores.get(document) ?? 0) + 1 / (60 + rank + 1));
  }
  return [...scores].sort(([left, a], [right, b]) => b - a
    || (left.tool.name < right.tool.name ? -1 : left.tool.name > right.tool.name ? 1 : 0))
    .slice(0, limit).map(([document]) => document);
}

/** Model supplies equivalent wording; reciprocal-rank fusion needs no additional model/index call. */
export function searchAlternatives(documents: readonly SearchDocument[], query: string,
  alternatives: readonly string[], source: string | undefined, limit: number): SearchDocument[] {
  const queries = [...new Set([query, ...alternatives].map(value => value.trim().toLowerCase()))];
  if (queries.length === 1) return searchCatalog(documents, query, source, limit);
  return fuseSearchRanks(queries.map(wording => searchCatalog(documents, wording, source, limit)), limit);
}

/** Give each capability a chance before filling the shared limit with lower-ranked results. */
export function interleaveSearchMatches(results: readonly (readonly SearchDocument[])[], limit: number): SearchDocument[] {
  const matches = new Map<string, SearchDocument>();
  for (let rank = 0; rank < limit; rank++) {
    for (const rows of results) {
      const match = rows[rank];
      if (match === undefined) continue;
      matches.set(match.tool.name, match);
      if (matches.size === limit) return [...matches.values()];
    }
  }
  return [...matches.values()];
}
