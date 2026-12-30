import type { ModelToolDefinition } from '../../../contracts/models/gateway.js';

const MAX_DESCRIPTION = 200;
const MAX_DEPTH = 3;
const FULL_DEPTH = 8;

type Schema = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function between(low: unknown, high: unknown): string {
  return typeof low !== 'number' && typeof high !== 'number' ? '' : `(${typeof low === 'number' ? low : ''}..${typeof high === 'number' ? high : ''})`;
}

function arrayOf(schema: Schema, depth: number, full: boolean): string {
  const item = typeOf(schema['items'], depth, full);
  return `${item.includes('|') ? `(${item})[]` : `${item}[]`}${full ? between(schema['minItems'], schema['maxItems']) : ''}`;
}

/** Limits of a number, because a value outside them costs a refused call: `integer(1..50)`. */
const range = (schema: Schema) => between(schema['minimum'], schema['maximum']);

/** Limits of a text, for the full form only: format, pattern and length. */
function textLimits(schema: Schema): string {
  const { format, pattern } = schema;
  return [typeof format === 'string' ? `<${format}>` : '', typeof pattern === 'string' ? `<${pattern}>` : '',
    between(schema['minLength'], schema['maxLength'])].join('');
}

function plainType(schema: Schema, full: boolean): string {
  const type = schema['type'];
  if (Array.isArray(type)) return type.join('|');
  return typeof type === 'string' ? `${type}${range(schema)}${full && type === 'string' ? textLimits(schema) : ''}` : 'any';
}

function typeOf(schema: unknown, depth: number, full: boolean): string {
  if (!isObject(schema)) return 'any';
  if (Array.isArray(schema['enum'])) return schema['enum'].map(value => JSON.stringify(value)).join('|');
  if ('const' in schema) return JSON.stringify(schema['const']);
  const union = schema['anyOf'] ?? schema['oneOf'];
  if (Array.isArray(union)) return union.map(item => `${typeOf(item, depth, full)}${full ? note(item) : ''}`).join('|');
  if (schema['type'] === 'array') return arrayOf(schema, depth, full);
  if (isObject(schema['properties'])) return depth >= (full ? FULL_DEPTH : MAX_DEPTH) ? 'object' : fields(schema, depth + 1, full);
  return plainType(schema, full);
}

// Descriptions of an argument and of its list items, as a comment after the type.
function note(schema: unknown): string {
  if (!isObject(schema)) return '';
  const items = isObject(schema['items']) ? schema['items']['description'] : undefined;
  const texts = [schema['description'], items].filter(text => typeof text === 'string' && text.length > 0);
  return texts.length === 0 ? '' : ` /*${texts.join(' ').replace(/\s+/g, ' ').trim()}*/`;
}

function fields(schema: Schema, depth: number, full: boolean): string {
  const required: readonly unknown[] = Array.isArray(schema['required']) ? schema['required'] : [];
  const properties = isObject(schema['properties']) ? Object.entries(schema['properties']) : [];
  return `{${properties.map(([name, value]) =>
    `${name}${required.includes(name) ? '' : '?'}:${typeOf(value, depth, full)}${full ? note(value) : ''}`).join(', ')}}`;
}

function summary(description: string, full: boolean): string {
  const text = description.replace(/\s+/g, ' ').trim();
  if (full || text.length <= MAX_DESCRIPTION) return text;
  const cut = text.slice(0, MAX_DESCRIPTION);
  // Only a full stop before a new sentence counts, so "e.g. x" does not end the text.
  const sentence = [...cut.matchAll(/[^.\s]{3,}\. (?=[A-Z])/g)].at(-1);
  const end = sentence === undefined ? 0 : sentence.index + sentence[0].length - 1;
  return end >= 60 ? cut.slice(0, end) : `${cut.slice(0, cut.lastIndexOf(' '))}...`;
}

/** One line per tool: `name{argument:type, optional?:type} - purpose`. `full` keeps every description, argument note and limit. */
export function toolSignature(tool: ModelToolDefinition, full = false): string {
  const text = summary(tool.description ?? '', full);
  return `${tool.name}${fields(tool.inputSchema, 0, full)}${text.length === 0 ? '' : ` - ${text}`}`;
}
