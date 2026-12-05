import type { ModelToolDefinition } from '../../contracts/models/gateway.js';

const words = new Intl.Segmenter(undefined, { granularity: 'word' });

function splitCamelCase(text: string) {
  const chunks: string[] = [];
  let start = 0;
  for (let i = 1; i < text.length; i++) {
    const previous = text.charCodeAt(i - 1);
    const current = text.charCodeAt(i);
    if (previous >= 97 && previous <= 122 && current >= 65 && current <= 90) {
      chunks.push(text.slice(start, i));
      start = i;
    }
  }
  chunks.push(text.slice(start));
  return chunks.join(' ');
}

function terms(text: string): string[] {
  const normalized = splitCamelCase(text).replaceAll('_', ' ').replaceAll('.', ' ').normalize('NFKC').toLowerCase();
  const tokens: string[] = [];
  for (const { segment, isWordLike } of words.segment(normalized)) {
    if (!isWordLike) continue;
    tokens.push(segment.length > 4 && segment.endsWith('s') ? segment.slice(0, -1) : segment);
    if (tokens.length === 4096) break;
  }
  return tokens;
}
export interface SearchDocument { readonly tool: ModelToolDefinition; readonly source: string; readonly words: ReadonlyMap<string, number>; readonly length: number }
export function searchDocument(tool: ModelToolDefinition, source: string): SearchDocument {
  const tokens = terms(`${tool.name} ${tool.description ?? ''} ${JSON.stringify(tool.inputSchema)}`); const words = new Map<string, number>();
  for (const token of tokens) words.set(token, (words.get(token) ?? 0) + 1);
  return { tool, source, words, length: tokens.length };
}
/** BM25 over the already authorized in-memory catalog; no external index, model or credential access. */
export function searchCatalog(documents: readonly SearchDocument[], query: string, source: string | undefined, limit: number) {
  const candidates = source === undefined ? documents : documents.filter(item => item.source === source);
  const queryTerms = [...new Set(terms(query))].slice(0, 32);
  const average = candidates.reduce((sum, item) => sum + item.length, 0) / Math.max(1, candidates.length);
  const weights = queryTerms.map(term => {
    let count = 0;
    for (const item of candidates) if (item.words.has(term)) count++;
    return { term, inverse: Math.log(1 + (candidates.length - count + 0.5) / (count + 0.5)) };
  });
  return candidates.map(item => ({ item, score: weights.reduce((total, { term, inverse }) => {
    const frequency = item.words.get(term) ?? 0;
    return total + inverse * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * item.length / Math.max(1, average)));
  }, 0) })).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || compare(a.item.tool.name, b.item.tool.name)).slice(0, limit).map(hit => hit.item);
}
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
