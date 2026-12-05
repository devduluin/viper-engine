import type { JsonObject, JsonValue } from '../../contracts/messages/json.js';

export const MAX_SEARCH_QUERIES = 3;

export function searchArguments(args: JsonObject): { query: string; alternatives: readonly string[]; source?: string } | undefined {
  const query = args['query']; const source = args['source'];
  if (Object.keys(args).some(key => !['query', 'source', 'alternatives'].includes(key))) return undefined;
  if (typeof query !== 'string' || query.trim().length < 1 || query.length > 512) return undefined;
  if (source !== undefined && (typeof source !== 'string' || source.length > 128)) return undefined;
  const alternatives = alternateQueries(args['alternatives']);
  if (alternatives === undefined) return undefined;
  return { query, alternatives, ...(source === undefined ? {} : { source }) };
}

export function searchQueries(args: JsonObject, batchSearch: boolean): readonly NonNullable<ReturnType<typeof searchArguments>>[] | undefined {
  const batch = args['queries'];
  if (batch === undefined) {
    const single = searchArguments(args);
    return single === undefined ? undefined : [single];
  }
  if (!batchSearch || Object.keys(args).length !== 1 || !Array.isArray(batch) || batch.length < 1 || batch.length > MAX_SEARCH_QUERIES) return undefined;
  const parsed = batch.map((item: JsonValue) => isQueryObject(item) ? searchArguments(item) : undefined);
  return parsed.every(item => item !== undefined) ? parsed : undefined;
}

function isQueryObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function alternateQueries(raw: unknown): readonly string[] | undefined {
  const values = raw ?? [];
  return Array.isArray(values) && values.length <= 2 && values.every(validAlternative) ? values as string[] : undefined;
}

function validAlternative(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}
