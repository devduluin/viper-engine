/** Text estimate is approximate; byte limits also cover media/schema payloads. */
export interface ContextBudget {
  readonly windowTokens: number; readonly framingReserveTokens: number;
  readonly maxInputBytes: number; readonly maxSummaryBytes: number; readonly recentTurns: number;
  /** Try to compact before the hard window is reached. Required evidence may exceed this target. */
  readonly compactAtTokens?: number;
  /** Soft budget for complete prior turns on a new run, before the active request. */
  readonly inheritedHistoryTokens?: number;
  /** Maximum UTF-8 bytes of relevant, compacted JSON observations returned to the current task. */
  readonly toolRecallBytes?: number;
  /** Optional tighter soft target for a task with matching JSON observations. */
  readonly toolRecallCompactAtTokens?: number;
  /** Opt-in bounded preservation of short assistant notes during active-turn compaction. */
  readonly intraTurnAssistantNotes?: boolean;
  /** Opt-in summary v3 for omitted turns: exact anchors, verbatim user requests and recent outcomes (no LLM). */
  readonly historySummaryAnchors?: boolean;
  /** Opt-in summary v4: v3 plus inline quantities and code symbols, ranked by how often the run restates them. */
  readonly historySummaryFacts?: boolean;
  /**
   * Opt-in summary v5: v4 with line-number prefixes stripped before scanning and `label: value` pairs kept together,
   * so a measured value never loses the key that makes it answerable. Requires `historySummaryFacts`.
   */
  readonly historySummaryLabels?: boolean;
}
export const DEFAULT_CONTEXT_BUDGET: ContextBudget = Object.freeze({ windowTokens: 65536,
  framingReserveTokens: 2048, maxInputBytes: 1048576, maxSummaryBytes: 4096, recentTurns: 2 });
const OPTIONAL_LIMITS = new Set(['compactAtTokens', 'inheritedHistoryTokens', 'toolRecallBytes', 'toolRecallCompactAtTokens']);

function validBudgetEntry(key: string, value: unknown): boolean {
  if (key === 'intraTurnAssistantNotes' || key === 'historySummaryAnchors' || key === 'historySummaryFacts'
    || key === 'historySummaryLabels') return typeof value === 'boolean';
  const known = OPTIONAL_LIMITS.has(key) || Object.hasOwn(DEFAULT_CONTEXT_BUDGET, key);
  return known && typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function assertBudgetEntries(budget: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(budget)) {
    if (!validBudgetEntry(key, value)) throw new RangeError('Invalid context budget');
  }
}

function assertBudgetCeilings(budget: ContextBudget): void {
  const { windowTokens, maxInputBytes, maxSummaryBytes, recentTurns, framingReserveTokens } = budget;
  if (windowTokens > 10000000 || maxInputBytes > 16777216 || maxSummaryBytes < 1024 || maxSummaryBytes > 65536) throw new RangeError('Invalid context ceiling');
  if (recentTurns > 100 || framingReserveTokens >= windowTokens) throw new RangeError('Invalid context ceiling');
  const target = budget.compactAtTokens;
  if (target !== undefined && (target <= framingReserveTokens || target > windowTokens)) throw new RangeError('Invalid compaction target');
}

export function resolveContextBudget(input: Partial<ContextBudget> = {}): ContextBudget {
  const resolved = { ...DEFAULT_CONTEXT_BUDGET, ...input };
  assertBudgetEntries(resolved);
  assertBudgetCeilings(resolved);
  if ((resolved.toolRecallBytes ?? 0) > 8192) throw new RangeError('Tool recall exceeds byte limit');
  const recallTarget = resolved.toolRecallCompactAtTokens;
  if (recallTarget !== undefined && (resolved.toolRecallBytes === undefined || recallTarget <= resolved.framingReserveTokens
    || recallTarget > (resolved.compactAtTokens ?? resolved.windowTokens))) throw new RangeError('Invalid tool recall compaction target');
  return Object.freeze(resolved);
}
