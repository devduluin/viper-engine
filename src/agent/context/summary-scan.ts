import type { Message } from '../../contracts/messages/message.js';
import { messageContent } from './summary-text.js';

/**
 * Shared, deterministic text preparation for the compaction summary (PLAN-KOMPAKSI): the LLM-free scanning that the
 * anchor and fact sections build on. Nothing here calls a model: a checkpoint excerpt must stay byte-stable across
 * steps or every step would rewrite the prompt cache, so a sampled summary is not an option.
 */

/** One `label: value` / `label = value` line, without the global flag so `exec` keeps no state between lines. */
export const LABELED_ONE = /^[ \t]*(?:[-*][ \t]+)?([\p{L}_][\p{L}\p{N}_ .-]{0,31}?)[ \t]*[:=][ \t]*(\S[^\n]{0,79})$/mu;

/** The same pattern with the global flag, for scanning a whole document. */
const LABELED = /^[ \t]*(?:[-*][ \t]+)?([\p{L}_][\p{L}\p{N}_ .-]{0,31}?)[ \t]*[:=][ \t]*(\S[^\n]{0,79})$/gmu;

export const SECRET_LABEL = /pass(?:word|wd)?|secret|token|api[_-]?key|auth|bearer|cookie|credential|private|session/i;

export const SECRET_VALUE =
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA|eyJ)[-_A-Za-z0-9]{8,}|(?=[A-Za-z0-9+/_=-]*[A-Z])(?=[A-Za-z0-9+/_=-]*[a-z])(?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+/_=-]{24,}/;

const SCAN_HEAD_CHARS = 32_768;
const SCAN_TAIL_CHARS = 16_384;

function scanWindow(text: string): string {
  return text.length <= SCAN_HEAD_CHARS + SCAN_TAIL_CHARS ? text : `${text.slice(0, SCAN_HEAD_CHARS)}\n${text.slice(-SCAN_TAIL_CHARS)}`;
}

/** Message text plus its tool-call arguments, bounded. Secret-looking values are filtered by the callers. */
export function scannedText(message: Message): string {
  const calls = message.role === 'assistant'
    ? (message.toolCalls ?? []).map(call => `${call.name} ${JSON.stringify(call.arguments)}`).join('\n') : '';
  return scanWindow([messageContent(message), calls].filter(Boolean).join('\n'));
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