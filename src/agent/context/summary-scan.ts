import type { Message } from '../../contracts/messages/message.js';
import { messageContent } from './summary-text.js';

/**
 * Summary v5 scanning (PLAN-KOMPAKSI): the deterministic, LLM-free text preparation that v3/v4 lack. Two measured
 * defects motivated it, both observed on real runs:
 *
 * 1. Every file tool renders lines as `32| value: ...`. The ordinal is a transport artifact, never content, and it
 *    sits in front of the label, so the anchored `label: value` pattern matched nothing and a compacted run kept bare
 *    numbers (`1294`) without the key that makes them answerable (`next: modules/m12-6sg.txt`).
 * 2. `[recent]` copies raw evidence, so a credential a tool printed reached the summary even though v3 documents that
 *    secret-looking strings are never copied. Only the anchor and fact sections enforced it.
 *
 * Nothing here calls a model: a checkpoint excerpt must stay byte-stable across steps or every step would rewrite the
 * prompt cache, so a sampled summary is not an option.
 */

/** `32| line` and `   32| line` — the prefix os_file_read and os_file_edit add to every rendered line. */
const LINE_NUMBER_PREFIX = /^[ \t]*\d{1,7}\|[ \t]?/;

/** One `label: value` / `label = value` line, without the global flag so `exec` keeps no state between lines. */
export const LABELED_ONE = /^[ \t]*(?:[-*][ \t]+)?([\p{L}_][\p{L}\p{N}_ .-]{0,31}?)[ \t]*[:=][ \t]*(\S[^\n]{0,79})$/mu;

/** The same pattern with the global flag, for scanning a whole document. */
const LABELED = /^[ \t]*(?:[-*][ \t]+)?([\p{L}_][\p{L}\p{N}_ .-]{0,31}?)[ \t]*[:=][ \t]*(\S[^\n]{0,79})$/gmu;

export const SECRET_LABEL = /pass(?:word|wd)?|secret|token|api[_-]?key|auth|bearer|cookie|credential|private|session/i;

export const SECRET_VALUE =
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA|eyJ)[-_A-Za-z0-9]{8,}|(?=[A-Za-z0-9+/_=-]*[A-Z])(?=[A-Za-z0-9+/_=-]*[a-z])(?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+/_=-]{24,}/;

const SCAN_HEAD_CHARS = 32_768;
const SCAN_TAIL_CHARS = 16_384;

/** Drop the transport ordinal so a label starts at the beginning of its line. */
export function withoutLineNumbers(text: string): string {
  return text.split('\n').map(line => line.replace(LINE_NUMBER_PREFIX, '')).join('\n');
}

/** Replace secret-looking values (and the values of secret-looking labels) with `[redacted]`. */
export function redact(text: string): string {
  return text.split('\n').map(line => {
    const pair = LABELED_ONE.exec(line);
    if (pair !== null && SECRET_LABEL.test(pair[1]!.trim())) return `${pair[1]!.trim()}: [redacted]`;
    return SECRET_VALUE.test(line) ? line.replace(SECRET_VALUE, '[redacted]') : line;
  }).join('\n');
}

export interface ScanOptions {
  /** Strip the file tools' line-number prefixes before scanning (v5). */
  readonly unnumbered?: boolean;
}

export interface FactOptions extends ScanOptions {
  /** Include `label: value` pairs, so a measured value keeps the key that makes it answerable (v5). */
  readonly labels?: boolean;
}

/** A bounded excerpt section cache key: one distinct entry per scan mode. */
export function scanMode(options: ScanOptions): string {
  return options.unnumbered === true ? 'u' : '-';
}

export function factMode(options: FactOptions): string {
  return `${scanMode(options)}${options.labels === true ? 'l' : '-'}`;
}

function scanWindow(text: string): string {
  return text.length <= SCAN_HEAD_CHARS + SCAN_TAIL_CHARS ? text : `${text.slice(0, SCAN_HEAD_CHARS)}\n${text.slice(-SCAN_TAIL_CHARS)}`;
}

/** Message text plus its tool-call arguments, bounded, optionally unnumbered and redacted. */
export function scannedText(message: Message, options: ScanOptions = {}): string {
  const calls = message.role === 'assistant'
    ? (message.toolCalls ?? []).map(call => `${call.name} ${JSON.stringify(call.arguments)}`).join('\n') : '';
  const text = scanWindow([messageContent(message), calls].filter(Boolean).join('\n'));
  return options.unnumbered === true ? withoutLineNumbers(redact(text)) : text;
}

/** Every `label: value` pair in `text`, except secret-looking labels. */
export function labeledAnchors(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(LABELED)) {
    const label = match[1]!.trim(); const value = match[2]!.trim();
    if (!SECRET_LABEL.test(label)) found.push(`${label}: ${value}`);
  }
  return found;
}