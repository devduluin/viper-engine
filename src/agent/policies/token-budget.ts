import type { ModelUsage } from '../../contracts/models/usage.js';
import { BudgetExceeded } from './limits.js';

/**
 * Weight of a prompt-cache read against fresh input. Providers bill cache reads at about a tenth of
 * the input price (Anthropic, OpenAI), and every model call of a run re-sends the whole conversation,
 * most of it from the cache. Counting those reads at full weight made a long conversation exhaust its
 * budget after two tool calls, before the run could write its answer.
 */
export const CACHE_READ_WEIGHT = 0.1;

/** Tokens a call costs against the budget: fresh input in full, cache reads at CACHE_READ_WEIGHT. */
export function chargeableTokens(usage: ModelUsage): number | null {
  if (usage.source !== 'provider' || usage.inputTokens === null || usage.outputTokens === null) return null;
  const cacheRead = Math.min(usage.cacheReadTokens ?? 0, usage.inputTokens);
  return Math.ceil(usage.inputTokens - cacheRead + cacheRead * CACHE_READ_WEIGHT) + usage.outputTokens;
}

const FRAMING_TOKENS = 2048;

export class TaskTokenAdmissionDenied extends BudgetExceeded {
  constructor() { super('token_limit'); }
}

/** Reserve before provider dispatch; an interrupted delivery conservatively retains its reservation. */
export class TokenBudget {
  private charged: number;
  /**
   * Prompt the provider holds in its cache after the last call (read + written). The next prompt
   * starts with it, so that part is reserved at the cache-read weight. Not persisted: after a resume
   * the first reservation is at full weight again (conservative).
   */
  private cachedPrefix = 0;
  constructor(readonly maximum: number, saved = 0) { this.charged = saved; }
  get enabled() { return this.maximum < Number.MAX_SAFE_INTEGER; }
  get used() { return this.charged; }
  get remaining() { return this.maximum - this.charged; }
  canFit(input: number, output: number, available: number): boolean {
    return input + FRAMING_TOKENS + output <= available;
  }
  shouldClose(input: number, workOutput: number, closingOutput: number): boolean {
    if (!this.enabled) return false;
    // Leave enough room for a closing call after one more work call at the current context size.
    const twoPrompts = 2 * (input + FRAMING_TOKENS);
    return this.remaining < twoPrompts + workOutput + closingOutput;
  }
  /** `input` already carries a fixed allowance per media block (context/media.ts), so media no longer rejects the step. */
  reserve(input: number, requestedOutput: number, available = this.remaining) {
    if (!this.enabled) return { output: requestedOutput, reserved: 0 };
    const cached = Math.min(input, this.cachedPrefix);
    const prompt = Math.ceil(input - cached + cached * CACHE_READ_WEIGHT) + FRAMING_TOKENS; // Input estimates are not a billing guarantee.
    const remaining = Math.min(this.remaining, available) - prompt;
    if (remaining < 1) throw new BudgetExceeded('token_limit');
    const output = Math.min(requestedOutput, remaining);
    const reserved = prompt + output;
    this.charged += reserved;
    return { output, reserved };
  }
  /** A refused journal reservation never reached the provider. */
  release(reserved: number) { this.charged -= reserved; }
  settle(reserved: number, usage: ModelUsage) {
    if (!this.enabled) return;
    const actual = chargeableTokens(usage) ?? reserved;
    this.charged = Math.min(Number.MAX_SAFE_INTEGER, this.charged - reserved + actual);
    if (usage.source === 'provider') this.cachedPrefix = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  }
  assertAvailable() { if (this.enabled && this.charged > this.maximum) throw new BudgetExceeded('token_limit'); }
}
