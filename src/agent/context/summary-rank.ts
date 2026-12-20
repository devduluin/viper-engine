/**
 * Fact ranking for summary v4/v5 (PLAN-KOMPAKSI). Deterministic and LLM-free: a checkpoint excerpt must stay
 * byte-stable across steps, so ranking may depend only on the prefix content, never on a sampled model reply.
 *
 * Measured on the 55-hop retention fixture: the questions ask about *early* positions (10, 25, 40) while a
 * newest-first ranking spends the whole byte allowance on the last third of the chain, so every asked-about pointer is
 * already gone. Relevance therefore outranks recency. Plain token overlap is not enough either: `next`, `modules` and
 * `ledger-app` occur in every fact line, so they marked *every* fact as relevant; only discriminative tokens (low
 * document frequency) and a label whose own name the request mentions may raise a fact's priority.
 */

export interface FactText {
  readonly text: string;
  readonly source: number;
}

export interface RankedFact extends FactText {
  readonly restated: number;
  readonly label: boolean;
  readonly labelAsked: boolean;
  readonly valueAsked: boolean;
  readonly sourceAsked: boolean;
}

const TOKEN_SPLIT = /[^\p{L}\p{N}]+/u;

/** Ignore one- and two-character fragments: they match almost everything and carry no meaning. */
const MIN_TOKEN = 3;

/** A token carried by more than this share of all facts says nothing about which fact matters. */
const COMMON_SHARE = 0.3;

export function tokensOf(text: string): readonly string[] {
  return text.split(TOKEN_SPLIT).filter(token => token.length >= MIN_TOKEN);
}

/** Tokens of the newest user request: what the run is being asked about right now. */
export function requestTokens(prefix: readonly { readonly role: string; readonly content?: unknown }[],
  contentOf: (message: { readonly role: string; readonly content?: unknown }) => string): ReadonlySet<string> {
  for (let index = prefix.length - 1; index >= 0; index -= 1) {
    const message = prefix[index]!;
    if (message.role === 'user') return new Set(tokensOf(contentOf(message)));
  }
  return new Set<string>();
}

const LABEL_OF = /^([\p{L}_][\p{L}\p{N}_ .-]{0,31}?)[ \t]*[:=]/u;

function labelNameOf(fact: string): string | undefined {
  const match = LABEL_OF.exec(fact);
  return match?.[1]?.trim().toLowerCase();
}

/**
 * Count in how many facts each token appears, and keep the tokens that are rare enough to discriminate. One fact is a
 * unit, so a token repeated inside one line cannot inflate its own importance.
 */
export function discriminative(tokensByFact: readonly (readonly string[])[]): ReadonlySet<string> {
  const frequency = new Map<string, number>();
  for (const tokens of tokensByFact) {
    for (const token of new Set(tokens)) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  }
  const limit = Math.max(2, Math.floor(tokensByFact.length * COMMON_SHARE));
  const kept = new Set<string>();
  for (const [token, count] of frequency) if (count <= limit) kept.add(token);
  return kept;
}

/**
 * Order: labelled pairs first (a bare number cannot answer "which file comes next"), then a pair whose own label the
 * request names, then a pair sharing a discriminative value token with the request, then how often the run restates the
 * fact, then recency, then text so the order is total.
 *
 * The order is deliberately free of a length tie-break: a shorter-fact preference was tried on the 55-hop fixture and
 * moved a prose fact ahead of the `next:` pointers that answer the question, so it is not reinstated.
 */
export function rankFacts(entries: readonly FactText[], asked: ReadonlySet<string>, labelOf: (fact: string) => boolean,
  sourceTokensOf?: (source: number) => readonly string[]): readonly FactText[] {
  const rare = discriminative(entries.map(entry => tokensOf(entry.text)));
  const askedTokens = [...asked].filter(token => rare.has(token));
  const rows: RankedFact[] = entries.map(entry => {
    const label = labelOf(entry.text);
    const name = labelNameOf(entry.text);
    const tokens = tokensOf(entry.text);
    const from = sourceTokensOf?.(entry.source) ?? [];
    return { text: entry.text, source: entry.source, restated: 1, label,
      labelAsked: label && name !== undefined && asked.has(name),
      valueAsked: tokens.some(token => askedTokens.includes(token)),
      sourceAsked: from.some(token => askedTokens.includes(token)) };
  });
  rows.sort((a, b) => Number(b.label) - Number(a.label) || Number(b.sourceAsked) - Number(a.sourceAsked)
    || Number(b.labelAsked) - Number(a.labelAsked)
    || Number(b.valueAsked) - Number(a.valueAsked) || b.source - a.source
    || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  return rows.map(({ text, source }) => ({ text, source }));
}