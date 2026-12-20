import type { Message } from '../../contracts/messages/message.js';
import { clipUtf8, evidence, messageContent, utf8Bytes } from './summary-text.js';
import { labeledAnchors, scanMode, SECRET_VALUE, redact, scannedText, withoutLineNumbers } from './summary-scan.js';
import type { ScanOptions } from './summary-scan.js';

/**
 * Summary v3 (PLAN-KOMPAKSI §8, 1C): a deterministic, LLM-free view of an omitted prefix. Three bounded sections:
 * exact anchors (IDs, hashes, paths, error names, short `label: value` lines) with their source message ID, every user
 * request verbatim (newest kept first), and the latest outcomes. Anchors from user and assistant text rank before tool
 * output because restated identifiers are the facts a free-form summary loses. Secret-looking strings are never copied.
 */
export const USER_SHARE = 0.35;
export const RECENT_SHARE = 0.2;
const MAX_USER_BYTES = 600;
const MAX_ANCHORS_PER_MESSAGE = 24;
const MAX_ANCHOR_CHARS = 96;
const RECENT_MESSAGES = 3;

const PATTERNS: readonly RegExp[] = [
  /\b[A-Z][A-Z0-9]{1,9}-(?=[A-Z0-9-]*\d)[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g,
  /(?:\.{1,2}\/)?(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,8}\b/g,
  /(?<![\w/#])#\d{1,6}\b/g,
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b[A-Z]\w*(?:Error|Exception)\b(?::[^\n]{1,80})?/g,
  /\bE[A-Z]{3,}\b/g,
];

interface Anchor { readonly text: string; readonly source: number }

/** Distinct anchors of one message in text order, without secret-looking values. */
export function messageAnchors(message: Message, options: ScanOptions = {}): readonly string[] {
  const text = scannedText(message, options);
  const found = [...labeledAnchors(text), ...PATTERNS.flatMap(pattern => [...text.matchAll(pattern)].map(match => match[0]))];
  const kept: string[] = [];
  for (const raw of found) {
    const anchor = raw.trim().slice(0, MAX_ANCHOR_CHARS);
    if (anchor.length < 2 || SECRET_VALUE.test(anchor) || kept.includes(anchor)) continue;
    if (kept.some(existing => existing.includes(anchor))) continue;
    kept.push(anchor);
    if (kept.length >= MAX_ANCHORS_PER_MESSAGE) break;
  }
  return kept;
}

// summarizedPrefix binary-searches the byte allowance over the same prefix array: scan it once per scan mode.
const rankings = new WeakMap<readonly Message[], Map<string, readonly Anchor[]>>();

/** User and assistant messages first (newest first), then tool output (newest first). Each anchor text is kept once. */
function rankedAnchors(prefix: readonly Message[], options: ScanOptions = {}): readonly Anchor[] {
  const mode = scanMode(options);
  const cached = rankings.get(prefix); const hit = cached?.get(mode);
  if (hit !== undefined) return hit;
  const ranked = rankAnchors(prefix, options);
  if (cached === undefined) rankings.set(prefix, new Map([[mode, ranked]])); else cached.set(mode, ranked);
  return ranked;
}

function rankAnchors(prefix: readonly Message[], options: ScanOptions = {}): readonly Anchor[] {
  const order = prefix.map((message, index) => ({ message, index })).reverse();
  const conversational = order.filter(entry => entry.message.role !== 'tool');
  const tools = order.filter(entry => entry.message.role === 'tool');
  const seen = new Set<string>(); const ranked: Anchor[] = [];
  for (const { message, index } of [...conversational, ...tools]) {
    for (const text of messageAnchors(message, options)) {
      if (seen.has(text)) continue;
      seen.add(text); ranked.push({ text, source: index });
    }
  }
  return ranked;
}

function groupHeader(message: Message): string {
  return `${message.role} id=${message.id}:`;
}

/** Greedy by rank within `maximum` bytes, rendered grouped by source message in chronological order. */
export function anchorSection(prefix: readonly Message[], maximum: number, options: ScanOptions = {}): string {
  const accepted = new Map<number, string[]>(); let used = 0;
  for (const anchor of rankedAnchors(prefix, options)) {
    const group = accepted.get(anchor.source);
    const cost = utf8Bytes(anchor.text) + 3 + (group ? 0 : utf8Bytes(groupHeader(prefix[anchor.source]!)) + 1);
    if (used + cost > maximum) continue;
    used += cost;
    if (group) group.push(anchor.text); else accepted.set(anchor.source, [anchor.text]);
  }
  const lines = [...accepted.entries()].sort(([a], [b]) => a - b)
    .map(([source, anchors]) => `${groupHeader(prefix[source]!)} ${anchors.join(' | ')}`);
  return clipUtf8(lines.join('\n'), maximum);
}

/** Every user request verbatim (each clipped), newest kept first, rendered chronologically. */
export function userSection(prefix: readonly Message[], maximum: number): string {
  const kept: { index: number; line: string }[] = []; let used = 0;
  for (let index = prefix.length - 1; index >= 0; index--) {
    const message = prefix[index]!;
    if (message.role !== 'user') continue;
    const line = clipUtf8(`user id=${message.id}: ${messageContent(message)}`, Math.min(MAX_USER_BYTES, maximum - used));
    if (line === '') break;
    kept.push({ index, line }); used += utf8Bytes(line) + 1;
  }
  return kept.sort((a, b) => a.index - b.index).map(entry => entry.line).join('\n');
}

/** Latest outcomes. Raw evidence is copied, so secret-looking values are redacted in v5 (`unnumbered`) mode. */
export function recentSection(prefix: readonly Message[], maximum: number, options: ScanOptions = {}): string {
  const recent = prefix.filter(message => message.role !== 'user').slice(-RECENT_MESSAGES);
  if (recent.length === 0) return '';
  const allowance = Math.floor(maximum / recent.length);
  const clipTo = (text: string) => clipUtf8(options.unnumbered === true ? redact(withoutLineNumbers(text)) : text,
    Math.max(0, allowance - 1));
  return clipUtf8(recent.map(message => clipTo(evidence(message))).join('\n'), maximum);
}

/** v3: user requests, anchors and recent outcomes inside `maximum` bytes. */
export function anchoredExcerpt(prefix: readonly Message[], maximum: number): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  const recentBudget = Math.floor(maximum * RECENT_SHARE);
  const users = userSection(prefix, Math.floor(maximum * USER_SHARE));
  const usersBytes = users === '' ? 0 : utf8Bytes(users) + 12;
  const anchors = anchorSection(prefix, Math.max(0, maximum - usersBytes - recentBudget - 24));
  const anchorsBytes = anchors === '' ? 0 : utf8Bytes(anchors) + 12;
  const recent = recentSection(prefix, Math.max(0, maximum - usersBytes - anchorsBytes - 12));
  const sections = [users && `[users]\n${users}`, anchors && `[anchors]\n${anchors}`, recent && `[recent]\n${recent}`];
  return clipUtf8(sections.filter(Boolean).join('\n'), maximum);
}

/** Join non-empty sections with a heading each, clipped to `maximum` bytes. */
export function renderSections(maximum: number, named: readonly (readonly [string, string])[]): string {
  const sections = named.filter(([, body]) => body !== '').map(([name, body]) => `[${name}]\n${body}`);
  return clipUtf8(sections.join('\n'), maximum);
}