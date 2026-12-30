import type { Message } from '../../contracts/messages/message.js';
import { clipUtf8, messageContent, utf8Bytes } from './summary-text.js';
import { SECRET_VALUE, scannedText } from './summary-scan.js';
import { rankFacts as orderFacts, requestTokens } from './summary-rank.js';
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

/** Distinct quantities and code symbols of one message, without secret-looking values. */
export function messageFacts(message: Message): readonly string[] {
  return rawFacts(scannedText(message));
}

interface Fact { readonly text: string; readonly source: number }

// summarizedPrefix binary-searches the byte allowance over the same prefix array: rank it once.
const factRankings = new WeakMap<readonly Message[], readonly Fact[]>();

function rankedFacts(prefix: readonly Message[]): readonly Fact[] {
  const cached = factRankings.get(prefix);
  if (cached !== undefined) return cached;
  const ranked = rankFacts(prefix);
  factRankings.set(prefix, ranked);
  return ranked;
}

/**
 * Restated facts first, then facts the newest request actually points at, then the newest restatement, then text order
 * so the result is deterministic. Ranking lives in summary-rank.ts, because measured newest-first order dropped every
 * asked-about pointer on a long chain.
 */
function rankFacts(prefix: readonly Message[]): readonly Fact[] {
  const entries: { text: string; source: number }[] = [];
  prefix.forEach((message, index) => {
    for (const fact of messageFacts(message)) entries.push({ text: fact, source: index });
  });
  const asked = requestTokens(prefix, (message) => messageContent(message as Message));
  return orderFacts(entries, asked, () => false);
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

/** The four sections in render order, sized so their sum stays inside `maximum`. */
function composed(prefix: readonly Message[], maximum: number, factShare: number): string {
  const recentBudget = Math.floor(maximum * RECENT_SHARE);
  const users = userSection(prefix, Math.floor(maximum * USER_SHARE));
  const usersBytes = users === '' ? 0 : utf8Bytes(users) + 12;
  const facts = factsSection(prefix, Math.floor(maximum * factShare));
  const factsBytes = facts === '' ? 0 : utf8Bytes(facts) + 12;
  const anchors = anchorSection(prefix, Math.max(0, maximum - usersBytes - factsBytes - recentBudget - 24));
  const anchorsBytes = anchors === '' ? 0 : utf8Bytes(anchors) + 12;
  const recent = recentSection(prefix, Math.max(0, maximum - usersBytes - factsBytes - anchorsBytes - 12));
  return renderSections(maximum, [['users', users], ['facts', facts], ['anchors', anchors], ['recent', recent]]);
}

/** v4: v3 sections plus a bounded fact section, all still inside the caller's `maxSummaryBytes`. */
export function anchoredFactsExcerpt(prefix: readonly Message[], maximum: number): string {
  if (prefix.length === 0 || maximum <= 0) return '';
  return composed(prefix, maximum, FACT_SHARE);
}