import type { ToolResultMessage } from '../../contracts/messages/message.js';

/**
 * Deterministic extractive summary of a compacted tool output: a short head excerpt plus up to MAX_KEY_LINES fact lines.
 * Facts are picked in priority order: the overflow pointer (`.viper/tmp/...`, preferring the last one, usually at the
 * tail), then status/error lines, then numeric lines the excerpt does not already contain.
 */
const MAX_KEY_LINES = 6;
const MAX_FACT_LINE_CHARS = 140;
const MAX_HEAD_CHARS = 240;
const MAX_HEAD_SCAN_CHARS = 2000;
const MAX_SCAN_HEAD_CHARS = 32_768;
const MAX_SCAN_TAIL_CHARS = 16_384;
const MAX_JSON_VALUE_CHARS = 1000;
const OVERFLOW_RE = /\.viper\/tmp\//;
/** Case-sensitive on purpose: upper-case status words, exit codes and named errors; prose such as "ok" or "done" never matches. */
const STATUS_RE = /\b(?:FAILED|PARTIAL|REFUSED|ERROR|WARNING|FAIL|PASS|STOP|DONE|OK)\b|\bexit ?[cC]ode\b|^(?:Error|Warning|Traceback)\b|\b[A-Z]\w*(?:Error|Exception)\b/;
const FAILURE_RE = /\b(?:failed|failure|fatal|traceback|[A-Z]\w*(?:Error|Exception))\b|^\s*(?:error|exception)\s*:/im;
const NUMERIC_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b|\b\d{3,}\b/;

interface Line { readonly index: number; readonly text: string }

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** First `max` UTF-16 units without splitting a surrogate pair. */
export function clipHead(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max);
}

/** Last `max` UTF-16 units without splitting a surrogate pair. */
export function clipTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.length - max;
  return text.slice(isLowSurrogate(text.charCodeAt(start)) ? start + 1 : start);
}

function jsonLines(data: unknown): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return clipHead(JSON.stringify(data) ?? '', MAX_SCAN_HEAD_CHARS);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (value === undefined) continue;
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    const half = MAX_JSON_VALUE_CHARS / 2;
    const bounded = raw.length > MAX_JSON_VALUE_CHARS ? `${clipHead(raw, half)}\n${clipTail(raw, half)}` : raw;
    lines.push(`${key}: ${bounded}`);
  }
  return lines.join('\n');
}

export function rawContentText(message: ToolResultMessage): string {
  return message.content
    .map(block => (block.type === 'text' ? block.text : block.type === 'json' ? jsonLines(block.data) : `[${block.type}]`))
    .join('\n');
}

function boundedScanWindow(raw: string): string {
  if (raw.length <= MAX_SCAN_HEAD_CHARS + MAX_SCAN_TAIL_CHARS) return raw;
  return `${clipHead(raw, MAX_SCAN_HEAD_CHARS)}\n${clipTail(raw, MAX_SCAN_TAIL_CHARS)}`;
}

export function containsFailureEvidence(raw: string): boolean {
  return FAILURE_RE.test(boundedScanWindow(raw));
}

const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();
const clipLine = (line: string) => (line.length > MAX_FACT_LINE_CHARS ? `${clipHead(line, MAX_FACT_LINE_CHARS - 1)}…` : line);

function lastOverflowLine(lines: readonly Line[]): Line | undefined {
  for (let i = lines.length - 1; i >= 0; i--) if (OVERFLOW_RE.test(lines[i]!.text)) return lines[i];
  return undefined;
}

function pickFacts(lines: readonly Line[], excerpt: string): readonly Line[] {
  const picked = new Map<string, Line>();
  const add = (line: Line | undefined) => {
    if (line === undefined || picked.size >= MAX_KEY_LINES) return;
    const key = clipLine(line.text);
    if (!picked.has(key)) picked.set(key, line);
  };
  const outsideExcerpt = (line: Line) => !excerpt.includes(normalized(line.text));
  add(lastOverflowLine(lines));
  for (const line of lines) if (STATUS_RE.test(line.text) && outsideExcerpt(line)) add(line);
  for (const line of lines) if (NUMERIC_RE.test(line.text) && outsideExcerpt(line)) add(line);
  return [...picked.values()].sort((a, b) => a.index - b.index);
}

export function extractKeyFacts(raw: string): string {
  const excerpt = clipHead(normalized(clipHead(raw, MAX_HEAD_SCAN_CHARS)), MAX_HEAD_CHARS);
  const lines = boundedScanWindow(raw).split(/\r?\n/).map((text, index) => ({ index, text: text.trim() })).filter(line => line.text);
  const facts = pickFacts(lines, excerpt).map(line => `- ${clipLine(line.text)}`);
  const parts = [...(facts.length ? ['Key facts:', ...facts] : []), ...(excerpt ? [`Excerpt: ${excerpt}`] : [])];
  return parts.join('\n');
}
