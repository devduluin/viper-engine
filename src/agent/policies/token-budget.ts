import type { ModelUsage } from '../../contracts/models/usage.js';
import { BudgetExceeded } from './limits.js';

const FRAMING_TOKENS = 2048;

export class TaskTokenAdmissionDenied extends BudgetExceeded {
  constructor() { super('token_limit'); }
}

/** Reserve before provider dispatch; an interrupted delivery conservatively retains its reservation. */
export class TokenBudget {
  private charged: number;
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
    const prompt = input + FRAMING_TOKENS; // Input estimates are not a billing guarantee.
    const remaining = Math.min(this.remaining, available) - prompt;
    if (remaining < 1) throw new BudgetExceeded('token_limit');
    const output = Math.min(requestedOutput, remaining);
    const reserved = prompt + output;
    this.charged += reserved;
    return { output, reserved };
  }
  /** A refused journal reservation never reached the provider. */
  release(reserved: number) { this.charged -= reserved; }
  /**
   * Replace the reservation by the reported usage. Without a report the reservation stays charged, except for a call
   * the gateway marked `unbilled` (failed before any output): that charge is returned. Reported usage always wins.
   */
  settle(reserved: number, usage: ModelUsage, unbilled = false) {
    if (!this.enabled) return;
    const reported = usage.source === 'provider' && usage.inputTokens !== null && usage.outputTokens !== null;
    const actual = reported ? usage.inputTokens! + usage.outputTokens! : unbilled ? 0 : reserved;
    this.charged = Math.min(Number.MAX_SAFE_INTEGER, this.charged - reserved + actual);
  }
  assertAvailable() { if (this.enabled && this.charged > this.maximum) throw new BudgetExceeded('token_limit'); }
}
