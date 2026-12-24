import type { ModelToolDefinition } from '../../../contracts/models/gateway.js';

const MAX_DESCRIPTION = 200;
const MAX_DEPTH = 3;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function arrayOf(items: unknown, depth: number): string {
  const item = typeOf(items, depth);
  return item.includes('|') ? `(${item})[]` : `${item}[]`;
}

/** Limits of a number, because a value outside them costs a refused call: `integer(1..50)`. */
function range(schema: Readonly<Record<string, unknown>>): string {
  const low = schema['minimum'], high = schema['maximum'];
  return typeof low !== 'number' && typeof high !== 'number' ? '' : `(${typeof low === 'number' ? low : ''}..${typeof high === 'number' ? high : ''})`;
}

function plainType(schema: Readonly<Record<string, unknown>>): string {
  const type = schema['type'];
  if (Array.isArray(type)) return type.join('|');
  return typeof type === 'string' ? `${type}${range(schema)}` : 'any';
}

function typeOf(schema: unknown, depth: number): string {
  if (!isObject(schema)) return 'any';
  if (Array.isArray(schema['enum'])) return schema['enum'].map(value => JSON.stringify(value)).join('|');
  if ('const' in schema) return JSON.stringify(schema['const']);
  const union = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(union)) return union.map(item => typeOf(item, depth)).join('|');
  if (schema['type'] === 'array') return arrayOf(schema['items'], depth);
  if (isObject(schema['properties'])) return depth >= MAX_DEPTH ? 'object' : fields(schema, depth + 1);
  return plainType(schema);
}

function fields(schema: Readonly<Record<string, unknown>>, depth: number): string {
  const required: readonly unknown[] = Array.isArray(schema['required']) ? schema['required'] : [];
  const properties = isObject(schema['properties']) ? Object.entries(schema['properties']) : [];
  return `{${properties.map(([name, value]) => `${name}${required.includes(name) ? '' : '?'}:${typeOf(value, depth)}`).join(', ')}}`;
}

function summary(description: string): string {
  const text = description.replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_DESCRIPTION) return text;
  const cut = text.slice(0, MAX_DESCRIPTION);
  // Only a full stop before a new sentence counts, so "e.g. x" does not end the text.
  const sentence = [...cut.matchAll(/[^.\s]{3,}\. (?=[A-Z])/g)].at(-1);
  const end = sentence === undefined ? 0 : sentence.index + sentence[0].length - 1;
  return end >= 60 ? cut.slice(0, end) : `${cut.slice(0, cut.lastIndexOf(' '))}...`;
}

/** One line per tool: `name{argument:type, optional?:type} - purpose`. */
export function toolSignature(tool: ModelToolDefinition): string {
  const text = summary(tool.description ?? '');
  return `${tool.name}${fields(tool.inputSchema, 0)}${text.length === 0 ? '' : ` - ${text}`}`;
}
