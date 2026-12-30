import type { JsonObject, JsonValue } from '../../contracts/messages/json.js';
import type { ToolResultMessage } from '../../contracts/messages/message.js';
import { recallWords, recordAnchors } from './tool-recall-query.js';

const MAX_NODES = 256;
const MAX_DEPTH = 6;
const MAX_OBJECT_KEYS = 64;
const MAX_ARRAY_ITEMS = 100;
const MAX_CONTENT_BLOCKS = 8;
const PUBLIC_FIELD = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,63}$/u;
const ATOM = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;
const PUBLIC_VALUE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;
const SENSITIVE = /(?:password|passphrase|secret|auth|credentials?|cookie|bearer|tokens?|api[_ -]?key|private[_ -]?key|access[_ -]?key|session|signature)/i;
const IDENTITY = /\b(?:id|record|entity|asset|invoice|dock|ticket|rack|batch|item|target|job|order|label|name)\b/;

type Path = readonly (string | number)[];
type Field = string | number | boolean;
export interface ToolRecordField {
  readonly block: number;
  readonly path: Path;
  readonly record: string;
  readonly field: string;
  readonly value: Field;
}

function isArray(value: JsonValue): value is readonly JsonValue[] { return Array.isArray(value); }

function publicEntries(object: JsonObject): readonly [string, JsonValue][] {
  return Object.entries(object).slice(0, MAX_OBJECT_KEYS).filter(([name]) => PUBLIC_FIELD.test(name) && !SENSITIVE.test(name));
}

function anchorCandidates(name: string, value: JsonValue): readonly string[] {
  const words = recallWords(name);
  if (!IDENTITY.test(words.join(' '))) return recordAnchors(words);
  if (typeof value === 'string' && ATOM.test(value)) return recordAnchors(recallWords(`${name} ${value}`));
  if (typeof value === 'number' && Number.isSafeInteger(value)) return recordAnchors(recallWords(`${name} ${value}`));
  return recordAnchors(words);
}

function publicField(value: JsonValue): value is Field {
  if (typeof value === 'string') return PUBLIC_VALUE.test(value) && !/^(?:sk-|gh[pousr]_|xox[baprs]-)/i.test(value);
  return typeof value === 'number' || typeof value === 'boolean';
}

interface Scan {
  remaining: number;
  readonly names: ReadonlySet<string>;
  readonly block: number;
  readonly found: ToolRecordField[];
}

function scanFields(scan: Scan, value: JsonValue, path: Path, labels: readonly string[], record?: string): void {
  if (scan.remaining-- <= 0 || path.length > MAX_DEPTH) return;
  if (isArray(value)) {
    for (const [index, item] of value.slice(0, MAX_ARRAY_ITEMS).entries()) scanFields(scan, item, [...path, index], labels, record);
    return;
  }
  if (value !== null && typeof value === 'object') {
    scanObject(scan, value, path, labels, record);
    return;
  }
  if (record && labels.length && publicField(value)) scan.found.push({ block: scan.block, path, record, field: labels.join('.'), value });
}

function scanObject(scan: Scan, object: JsonObject, path: Path, labels: readonly string[], inherited?: string): void {
  const entries = publicEntries(object);
  const local = [...new Set(entries.flatMap(([name, value]) => anchorCandidates(name, value)))];
  const identity = local.length === 1 ? local[0] : local.length === 0 ? inherited : undefined;
  const record = identity && scan.names.has(identity) ? identity : undefined;
  for (const [name, value] of entries) {
    const keyed = recordAnchors(recallWords(name)).find(anchor => scan.names.has(anchor));
    scanFields(scan, value, [...path, name], [...labels, name], keyed ?? record);
  }
}

export function toolRecordFields(message: ToolResultMessage, names: ReadonlySet<string>): readonly ToolRecordField[] {
  const found: ToolRecordField[] = [];
  for (const [block, content] of message.content.slice(0, MAX_CONTENT_BLOCKS).entries()) {
    if (content.type === 'json') scanFields({ remaining: MAX_NODES, names, block, found }, content.data, [], []);
  }
  return found;
}

function fieldAtPath(root: JsonValue, path: Path): JsonValue | undefined {
  let value: JsonValue | undefined = root;
  for (const part of path) {
    if (value === null || typeof value !== 'object') return undefined;
    value = isArray(value) ? value[Number(part)] : value[String(part)];
  }
  return value;
}

export function visibleToolField(message: ToolResultMessage | undefined, field: ToolRecordField): boolean {
  const block = message?.content[field.block];
  return block?.type === 'json' && fieldAtPath(block.data, field.path) === field.value;
}
