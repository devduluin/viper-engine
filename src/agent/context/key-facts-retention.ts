import type { ToolResultMessage } from '../../contracts/messages/message.js';
import { clipHead, clipTail } from './key-facts.js';
import { memoizedByMessage } from './memo.js';

const MAX_SCAN_CHARS = 48_000;
const MAX_NODES = 512;
const MAX_DEPTH = 8;
const MAX_FACT_BYTES = 180;
const encoder = new TextEncoder();
const LABEL = /^([\p{L}_][\p{L}\p{M}\p{N}_. -]{0,47})\s*[:=]\s*(\S.*)$/u;
const JSON_LABEL = /^[\p{L}_][\p{L}\p{M}\p{N}_. -]{0,47}$/u;
const NUMBER = /^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?(?:\s?[%°\p{L}]{1,8})?$/u;
const IDENTIFIER = /^(?:[\p{L}\p{N}_.-]+[\\/]){1,}|^[A-Fa-f0-9]{7,64}$|^[\p{L}][\p{L}\p{N}_]*-\d[\p{L}\p{N}_-]*$/u;
const STATUS = /^(?:ERROR|WARNING|FAILED|PARTIAL|STOP|REFUSED)\b|^(?:Error|Warning|Traceback)\b|\b[A-Z]\w*(?:Error|Exception)\b/;
const SKIP_LABEL = /(?:password|secret|credential|api[_ -]?key|authorization|private[_ -]?key|(?:access|refresh|auth|bearer|session|api)[_ -]?token|(?:^|[ _-])token$)/i;
const LOCATOR = /^(?:[A-Za-z]:[\\/]|[A-Za-z][\w+.-]*:\/\/)/;
const ASSIGNMENT_LABEL = /(?:^|[\s,{;])["']?([\w.-]{1,64}(?:[ -][\w.-]{1,64}){0,2})["']?\s*[:=]/g;

interface Fact { readonly line: string; readonly priority: number; readonly index: number; readonly scalar: boolean }
interface Scan {
  readonly facts: Map<string, Fact>;
  excerpt: string;
  remaining: number;
  nodes: number;
}

function utf8Bytes(text: string): number { return encoder.encode(text).byteLength; }

function literal(value: string): boolean { return NUMBER.test(value) || IDENTIFIER.test(value); }

function labeledFact(line: string, label: RegExpExecArray, metadata: boolean, index: number): Fact | undefined {
  if (SKIP_LABEL.test(label[1]!)) return undefined;
  const value = label[2]!;
  if (metadata && !literal(value)) return undefined;
  const scalar = !/^[{\[]/.test(value);
  return { line, priority: metadata ? 1 : STATUS.test(line) ? 4 : 3, index, scalar };
}

function lineFact(line: string, metadata: boolean, index: number): Fact | undefined {
  if (!line || line.startsWith('//') || utf8Bytes(line) > MAX_FACT_BYTES) return undefined;
  // Drive paths and URLs are locators, not `label: value` facts; as labels they would win the micro stub.
  if (LOCATOR.test(line)) return { line, priority: 2, index, scalar: false };
  const label = LABEL.exec(line);
  if (label) return labeledFact(line, label, metadata, index);
  if (STATUS.test(line)) return { line, priority: 4, index, scalar: false };
  return literal(line) ? { line, priority: 2, index, scalar: false } : undefined;
}

function boundedLines(input: string, room: number): string {
  if (input.length <= room) return input;
  const budget = Math.floor(room * 2 / 3);
  const first = clipHead(input, budget), last = clipTail(input, room - budget - 1);
  // A number split by the scan boundary is not an exact quote.
  return first.slice(0, Math.max(0, first.lastIndexOf('\n') + 1)) + last.slice(last.indexOf('\n') < 0 ? last.length : last.indexOf('\n') + 1);
}

function hasSensitiveAssignment(text: string): boolean {
  for (const match of text.matchAll(ASSIGNMENT_LABEL)) {
    if (SKIP_LABEL.test(match[1]!)) return true;
  }
  return false;
}

function recordLines(state: Scan, input: string, metadata = false): void {
  const room = state.remaining;
  if (room <= 0 || input.length === 0) return;
  const bounded = boundedLines(input, room);
  state.remaining -= Math.min(input.length, room);
  // Avoid retaining continuations or duplicated values from a text block with a recognized credential field.
  if (hasSensitiveAssignment(bounded)) return;
  if (!state.excerpt && !metadata) state.excerpt = clipHead(bounded.replace(/\s+/g, ' ').trim(), 180);
  const lines = bounded.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (state.facts.has(line)) continue;
    const fact = lineFact(line, metadata, state.facts.size);
    if (fact) state.facts.set(line, fact);
  }
}

function scanJsonScalar(state: Scan, data: string | number, label?: string): void {
  if (typeof data === 'string') recordLines(state, data);
  if (label === undefined || !JSON_LABEL.test(label)) return;
  const text = String(data);
  if (text.length <= MAX_FACT_BYTES && !/\r|\n/.test(text)) recordLines(state, `${label}: ${text}`, true);
}

function scanJson(state: Scan, data: unknown, depth = 0, label?: string): void {
  if (state.nodes-- <= 0 || depth > MAX_DEPTH || state.remaining <= 0 || SKIP_LABEL.test(label ?? '')) return;
  scanJsonValue(state, data, depth, label);
}

function scanJsonValue(state: Scan, data: unknown, depth: number, label?: string): void {
  if (typeof data === 'string' || typeof data === 'number') return scanJsonScalar(state, data, label);
  if (data && typeof data === 'object') scanJsonChildren(state, data, depth + 1);
}

function scanJsonChildren(state: Scan, data: object, depth: number): void {
  const array = Array.isArray(data);
  for (const [key, value] of Object.entries(data)) {
    if (state.nodes <= 0 || state.remaining <= 0) break;
    scanJson(state, value, depth, array ? undefined : key);
  }
}

export const collectRetainedFacts = memoizedByMessage((message: ToolResultMessage) => {
  const state: Scan = { facts: new Map(), excerpt: '', remaining: MAX_SCAN_CHARS, nodes: MAX_NODES };
  for (const part of message.content) {
    if (part.type === 'text') recordLines(state, part.text);
    else if (part.type === 'json') scanJson(state, part.data);
  }
  const ranked = [...state.facts.values()].sort((a, b) => b.priority - a.priority || a.index - b.index);
  return { ranked, excerpt: state.excerpt };
});
