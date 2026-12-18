import type { Message } from '../../contracts/messages/message.js';
import { clipUtf8, evidence, messageContent, utf8Bytes } from './summary-text.js';

/**
 * Summary v3 (PLAN-KOMPAKSI §8, 1C): a deterministic, LLM-free view of an omitted prefix. Three bounded sections:
 * exact anchors (IDs, hashes, paths, error names, short `label: value` lines) with their source message ID, every user
 * request verbatim (newest kept first), and the latest outcomes. Anchors from user and assistant text rank before tool
 * output because restated identifiers are the facts a free-form summary loses. Secret-looking strings are never copied.
 */
const USER_SHARE = 0.35;
const RECENT_SHARE = 0.2;
const MAX_USER_BYTES = 600;
const MAX_ANCHORS_PER_MESSAGE = 24;
const MAX_ANCHOR_CHARS = 96;
const SCAN_HEAD_CHARS = 32_768;
const SCAN_TAIL_CHARS = 16_384;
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
const LABELED = /^[ \t]*(?:[-*][ \t]+)?([\p{L}_][\p{L}\p{N}_ .-]{0,31}?)[ \t]*[:=][ \t]*(\S[^\n]{0,79})$/gmu;
const SECRET_LABEL = /pass(?:word|wd)?|secret|token|api[_-]?key|auth|bearer|cookie|credential|private|session/i;
const SECRET_VALUE = /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA|eyJ)[-_A-Za-z0-9]{8,}|(?=[A-Za-z0-9+/_=-]*[A-Z])(?=[A-Za-z0-9+/_=-]*[a-z])(?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+/_=-]{24,}/;

interface Anchor { readonly text: string; readonly source: number }

function scanWindow(text: string): string {
  return text.length <= SCAN_HEAD_CHARS + SCAN_TAIL_CHARS ? text : `${text.slice(0, SCAN_HEAD_CHARS)}\n${text.slice(-SCAN_TAIL_CHARS)}`;
}

function scannedText(message: Message): string {
  const calls = message.role === 'assistant'
    ? (message.toolCalls ?? []).map(call => `${call.name} ${JSON.stringify(call.arguments)}`).join('\n') : '';
  return scanWindow([messageContent(message), calls].filter(Boolean).join('\n'));
}

function labeledAnchors(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(LABELED)) {
    const label = match[1]!.trim(); const value = match[2]!.trim();
    if (!SECRET_LABEL.test(label)) found.push(`${label}: ${value}`);
  }
  return found;
}

/** Distinct anchors of one message in text order, without secret-looking values. */
export function messageAnchors(message: Message): readonly string[] {
  const text = scannedText(message);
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

// summarizedPrefix binary-searches the byte allowance over the same prefix array: scan it once.
const rankings = new WeakMap<readonly Message[], readonly Anchor[]>();

/** User and assistant messages first (newest first), then tool output (newest first). Each anchor text is kept once. */
function rankedAnchors(prefix: readonly Message[]): readonly Anchor[] {
  const cached = rankings.get(prefix);
  if (cached !== undefined) return cached;
  const ranked = rankAnchors(prefix);
  rankings.set(prefix, ranked);
  return ranked;
}

function rankAnchors(prefix: readonly Message[]): readonly Anchor[] {
  const order = prefix.map((message, index) => ({ message, index })).reverse();
  const conversational = order.filter(entry => entry.message.role !== 'tool');
  const tools = order.filter(entry => entry.message.role === 'tool');
  const seen = new Set<string>(); const ranked: Anchor[] = [];
  for (const { message, index } of [...conversational, ...tools]) {
    for (const text of messageAnchors(message)) {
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
export function anchorSection(prefix: readonly Message[], maximum: number): string {
  const accepted = new Map<number, string[]>(); let used = 0;
  for (const anchor of rankedAnchors(prefix)) {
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

export function recentSection(prefix: readonly Message[], maximum: number): string {
  const recent = prefix.filter(message => message.role !== 'user').slice(-RECENT_MESSAGES);
  if (recent.length === 0) return '';
  const allowance = Math.floor(maximum / recent.length);
  return clipUtf8(recent.map(message => clipUtf8(evidence(message), Math.max(0, allowance - 1))).join('\n'), maximum);
}

/**
 * Summary v4 keeps the decisive facts v3 never saw. Measured on real runs, the omitted evidence was mostly *inline*
 * quantities and code symbols inside assistant conclusions and tool output ("13.193 calls", "shouldCompressOutput"),
 * which no v3 pattern matches, so only user turns survived compaction. These patterns are the deterministic, LLM-free
 * counterpart: quantities and identifier shapes, ranked by how many distinct messages restate them (a fact repeated
 * across a run matters more than a one-off number).
 */
const FACT_PATTERNS: readonly RegExp[] = [
  /(?<![\d.,])\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?(?![\d.,])/g,
  /(?<![\d.,])\d{3,}(?![\d.,])/g,
  /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+){2,}\b/g,
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g,
];
const MAX_FACT_CHARS = 96;
const FACT_SHARE = 0.3;

interface Fact { readonly text: string; readonly source: number }
interface RankedFact extends Fact { readonly restated: number }

/** Distinct quantities and code symbols of one message, without secret-looking values. */
export function messageFacts(message: Message): readonly string[] {
  const text = scannedText(message);
  const kept: string[] = [];
  for (const pattern of FACT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const fact = match[0].trim().slice(0, MAX_FACT_CHARS);
      if (fact.length < 3 || SECRET_VALUE.test(fact) || kept.includes(fact)) continue;
      kept.push(fact);
    }
  }
  return kept;
}

// summarizedPrefix binary-searches the byte allowance over the same prefix array: rank it once.
const factRankings = new WeakMap<readonly Message[], readonly Fact[]>();

function rankedFacts(prefix: readonly Message[]): readonly Fact[] {
  const cached = factRankings.get(prefix);
  if (cached !== undefined) return cached;
  const ranked = rankFacts(prefix);
  factRankings.set(prefix, ranked);
  return ranked;
}

/** Restated facts first, then the newest restatement, then text order so the result is deterministic. */
function rankFacts(prefix: readonly Message[]): readonly Fact[] {
  const counts = new Map<string, number>(); const newest = new Map<string, number>();
  prefix.forEach((message, index) => {
    for (const fact of messageFacts(message)) {
      counts.set(fact, (counts.get(fact) ?? 0) + 1);
      newest.set(fact, index);
    }
  });
  const rows: RankedFact[] = [...counts.entries()].map(([text, restated]) => ({ text, source: newest.get(text)!, restated }));
  rows.sort((a, b) => b.restated - a.restated || b.source - a.source || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  return rows.map(({ text, source }) => ({ text, source }));
}

/** Greedy by rank within `maximum` bytes, each line carrying the role and message ID it came from. */
export function factsSection(prefix: readonly Message[], maximum: number): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  const lines: string[] = []; let used = 0;
  for (const fact of rankedFacts(prefix)) {
    const message = prefix[fact.source]!;
    const line = `${message.role} id=${message.id}: ${fact.text}`;
    const cost = utf8Bytes(line) + 1;
    if (used + cost > maximum) continue;
    used += cost; lines.push(line);
  }
  return clipUtf8(lines.join('\n'), maximum);
}

/** v4: v3 sections plus a bounded fact section, all still inside the caller's `maxSummaryBytes`. */
export function anchoredFactsExcerpt(prefix: readonly Message[], maximum: number): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  const recentBudget = Math.floor(maximum * RECENT_SHARE);
  const users = userSection(prefix, Math.floor(maximum * USER_SHARE));
  const usersBytes = users === '' ? 0 : utf8Bytes(users) + 12;
  const facts = factsSection(prefix, Math.floor(maximum * FACT_SHARE));
  const factsBytes = facts === '' ? 0 : utf8Bytes(facts) + 12;
  const anchors = anchorSection(prefix, Math.max(0, maximum - usersBytes - factsBytes - recentBudget - 24));
  const anchorsBytes = anchors === '' ? 0 : utf8Bytes(anchors) + 12;
  const recent = recentSection(prefix, Math.max(0, maximum - usersBytes - factsBytes - anchorsBytes - 12));
  const sections = [users && `[users]\n${users}`, facts && `[facts]\n${facts}`, anchors && `[anchors]\n${anchors}`,
    recent && `[recent]\n${recent}`];
  return clipUtf8(sections.filter(Boolean).join('\n'), maximum);
}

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
