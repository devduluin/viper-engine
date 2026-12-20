import type { Message } from '../../contracts/messages/message.js';
import { clipUtf8, messageContent, utf8Bytes } from './summary-text.js';
import { labeledAnchors, factMode, SECRET_VALUE, scannedText } from './summary-scan.js';
import type { FactOptions } from './summary-scan.js';
import { rankFacts as orderFacts, requestTokens, tokensOf } from './summary-rank.js';
import { RECENT_SHARE, USER_SHARE, anchorSection, recentSection, renderSections, userSection } from './summary-sections.js';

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

/** Distinct quantities and code symbols of a `text` value, without secret-looking values. */
function rawFacts(text: string): readonly string[] {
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

/**
 * With `labels`, a quantity already carried by a kept `label: value` pair is dropped: the pair says more, and the
 * bare repeat only spends the byte allowance on a number the reader cannot interpret.
 */
export function messageFacts(message: Message, options: FactOptions = {}): readonly string[] {
  const text = scannedText(message, options);
  const labeled = options.labels === true ? labeledAnchors(text).map(pair => pair.slice(0, MAX_FACT_CHARS)) : [];
  const kept: string[] = [];
  for (const fact of [...labeled, ...rawFacts(text)]) {
    if (kept.includes(fact)) continue;
    if (labeled.includes(fact) === false && labeled.some(pair => pair.includes(fact))) continue;
    kept.push(fact);
  }
  return kept;
}

interface Fact { readonly text: string; readonly source: number }

/**
 * Tokens of a tool call's arguments. `JSON.stringify` alone is not enough: it emits the JSON syntax (`{"path":
 * "m10-6j4.txt"}`), so `path`, `os_read` and the punctuation become "tokens" that no fact ever contains, and the real
 * argument is glued to its quotes. Walking the value instead keeps only what the model actually passed.
 */
function argumentTokens(value: unknown): readonly string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === 'string') { out.push(...tokensOf(node)); return; }
    if (typeof node === 'number' || typeof node === 'boolean') { out.push(...tokensOf(String(node))); return; }
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (node !== null && typeof node === 'object') { for (const item of Object.values(node)) walk(item); }
  };
  walk(value);
  return out;
}

// summarizedPrefix binary-searches the byte allowance over the same prefix array: rank it once per scan mode.
const factRankings = new WeakMap<readonly Message[], Map<string, readonly Fact[]>>();

function rankedFacts(prefix: readonly Message[], options: FactOptions = {}): readonly Fact[] {
  const mode = factMode(options);
  const cached = factRankings.get(prefix); const hit = cached?.get(mode);
  if (hit !== undefined) return hit;
  const ranked = rankFacts(prefix, options);
  if (cached === undefined) factRankings.set(prefix, new Map([[mode, ranked]])); else cached.set(mode, ranked);
  return ranked;
}

/**
 * Restated facts first, then facts the newest request actually points at, then the newest restatement, then text order
 * so the result is deterministic. Labeled pairs outrank bare values: a number without its key cannot answer "which
 * file comes next". Ranking lives in summary-rank.ts, because measured newest-first order dropped every asked-about
 * pointer on a long chain.
 */
function rankFacts(prefix: readonly Message[], options: FactOptions = {}): readonly Fact[] {
  const labels = options.labels === true;
  const entries: { text: string; source: number }[] = [];
  const counts = new Map<string, number>();
  prefix.forEach((message, index) => {
    for (const fact of messageFacts(message, options)) {
      counts.set(fact, (counts.get(fact) ?? 0) + 1);
      entries.push({ text: fact, source: index });
    }
  });
  const asked = requestTokens(prefix, (message) => messageContent(message as Message));
  const pairs = new Set<string>();
  if (labels) {
    for (const message of prefix) {
      for (const pair of labeledAnchors(scannedText(message, options))) pairs.add(pair.slice(0, MAX_FACT_CHARS));
    }
  }
  // A fact inherits the arguments of the call that produced it: `next: modules/m11-668.txt` never names `m10-6j4.txt`,
  // so only the call argument ("os_grep path=modules/m10-6j4.txt") links the asked file to the fact it answers with.
  // Gated on `labels`: without it every sourceAsked is false and the ordering stays byte-identical to v4, so enabling a
  // v5 experiment can never rewrite a v4 excerpt (a changed excerpt would invalidate every stored checkpoint).
  const callTokens = new Map<string, readonly string[]>();
  if (labels) {
    for (const message of prefix) {
      if (message.role !== 'assistant') continue;
      for (const call of message.toolCalls ?? []) {
        callTokens.set(call.id, argumentTokens(call.arguments));
      }
    }
  }
  const sourceTokens = (source: number): readonly string[] => {
    const message = prefix[source];
    if (message?.role !== 'tool') return [];
    return callTokens.get(message.toolCallId) ?? [];
  };
  // `callTokens` stays empty unless `labels` is set, so `sourceTokens` returns [] and the order matches v4 exactly.
  return orderFacts(entries, asked, (fact) => pairs.has(fact), sourceTokens);
}

/** Greedy by rank within `maximum` bytes, each line carrying the role and message ID it came from. */
export function factsSection(prefix: readonly Message[], maximum: number, options: FactOptions = {}): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  const lines: string[] = []; let used = 0;
  for (const fact of rankedFacts(prefix, options)) {
    const message = prefix[fact.source]!;
    const line = `${message.role} id=${message.id}: ${fact.text}`;
    const cost = utf8Bytes(line) + 1;
    if (used + cost > maximum) continue;
    used += cost; lines.push(line);
  }
  return clipUtf8(lines.join('\n'), maximum);
}

/** The four sections in render order, sized so their sum stays inside `maximum`. */
function composed(prefix: readonly Message[], maximum: number, factShare: number, scan?: FactOptions): string {
  const recentBudget = Math.floor(maximum * RECENT_SHARE);
  const users = userSection(prefix, Math.floor(maximum * USER_SHARE));
  const usersBytes = users === '' ? 0 : utf8Bytes(users) + 12;
  const facts = factsSection(prefix, Math.floor(maximum * factShare), scan);
  const factsBytes = facts === '' ? 0 : utf8Bytes(facts) + 12;
  const anchors = anchorSection(prefix, Math.max(0, maximum - usersBytes - factsBytes - recentBudget - 24), scan);
  const anchorsBytes = anchors === '' ? 0 : utf8Bytes(anchors) + 12;
  const recent = recentSection(prefix, Math.max(0, maximum - usersBytes - factsBytes - anchorsBytes - 12), scan);
  return renderSections(maximum, [['users', users], ['facts', facts], ['anchors', anchors], ['recent', recent]]);
}

/** v4: v3 sections plus a bounded fact section, all still inside the caller's `maxSummaryBytes`. */
export function anchoredFactsExcerpt(prefix: readonly Message[], maximum: number): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  return composed(prefix, maximum, FACT_SHARE);
}

/**
 * v5 gives the fact section a much larger share than v4. Measured: one labelled pointer line costs ~54 bytes, so the
 * 55 pointers the retention questions ask about need ~2970 bytes, while v4's 30% share of a 6144-byte summary (1843
 * bytes = ~34 lines) holds only the newest third. Raising the share is what lets every pointer fit; the sections still
 * sum to `maximum`, so the ceiling is unchanged.
 */
const LABEL_FACT_SHARE = 0.6;

/**
 * v5: v4 with the two measured defects repaired. (1) Tool output arrives line-numbered, so labelled pairs never
 * matched and only bare numbers survived; the ordinal is stripped before scanning. (2) A value keeps its key in the
 * fact section, because "1294" is useless while "amount: 1294" answers the question. Same byte ceiling, same
 * determinism, no LLM: a checkpoint excerpt must stay byte-stable or every step would rewrite the cached prefix.
 */
export function labeledFactsExcerpt(prefix: readonly Message[], maximum: number): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  return composed(prefix, maximum, LABEL_FACT_SHARE, { unnumbered: true, labels: true });
}