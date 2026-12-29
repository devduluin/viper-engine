import type { Message } from '../../contracts/messages/message.js';
import type { ModelFailure } from '../../contracts/models/gateway.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { LoopState, StepContext } from './types.js';
import type { RunStopReason } from './types.js';
import { BUDGET_CLOSING_NOTICE, STEP_CLOSING_NOTICE } from './outcome.js';
import { reconciling } from './continuation.js';
import { FRESH, MAX_BOOST, NOTICE_TEXT } from './recovery-state.js';
import { unverifiedContent } from './verification.js';

const MAX_OUTPUT_RETRIES = 2;
/** Waits before retrying a transient provider failure (network, rate limit, overloaded/5xx, timeout). */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([5_000, 15_000, 30_000, 60_000]);
const TRANSIENT_CODES: readonly ModelFailure['code'][] = ['transport', 'rate_limited', 'timeout'];
const DEADLINE_MARGIN_MS = 5_000;
// Two retries: 2026-12-05 12 of 57 failed runs ended as invalid_model_response after one retry.
const MAX_INVALID_RETRIES = 2;

/**
 * A recoverable model failure becomes another model step instead of a failed run, like a coding agent continuing
 * after a cut-off answer: a larger output allowance (bounded by the token budget) and a transient instruction that is
 * sent with the retry only, never stored as conversation history. Each retry is an ordinary charged model call.
 */
export function recoverModelFailure(state: LoopState, failure: ModelFailure | 'invalid'): boolean {
  const recovery = state.recovery ?? FRESH;
  if (failure === 'invalid') {
    if (recovery.invalidRetries >= MAX_INVALID_RETRIES) return false;
    state.recovery = { ...recovery, invalidRetries: recovery.invalidRetries + 1, notice: 'invalid_response' };
    return true;
  }
  if (failure.code !== 'output_limit' || recovery.outputRetries >= MAX_OUTPUT_RETRIES) return false;
  state.recovery = { ...recovery, outputRetries: recovery.outputRetries + 1, boost: Math.min(MAX_BOOST, recovery.boost * 2), notice: 'output_limit' };
  return true;
}

/**
 * Transient provider failures (no external side effect: a model call) wait and retry like a coding agent riding out a
 * flaky network or an overloaded provider. Returns the wait in ms, or undefined when the retries are spent or the
 * wait would not fit before the run deadline. The wait is cancellable (Stop) and each retry is a charged model call.
 */
export function transientRetryWait(context: StepContext, failure: ModelFailure): number | undefined {
  if (!failure.retryable || !TRANSIENT_CODES.includes(failure.code)) return undefined;
  const recovery = context.state.recovery ?? FRESH;
  const delays = context.deps.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
  const wait = delays[recovery.transientRetries];
  if (wait === undefined || context.deps.clock.now() + wait > context.control.deadlineAt - DEADLINE_MARGIN_MS) return undefined;
  context.state.recovery = { ...recovery, transientRetries: recovery.transientRetries + 1 };
  return wait;
}

function rateLimitDetail(message: string): string {
  const reset = message.match(/resets?\s+in\s+(?:\d+\s*[dhms]\s*)+/i)?.[0]
    ?? message.match(/retry[- ]after[:\s]+\d+\s*s?/i)?.[0]
    ?? message.match(/usage limit reached/i)?.[0];
  return reset ? ` (${reset.trim()})` : '';
}

/** A model that stayed unreachable ends the run with an explanation and a way to continue. */
export function unavailableNotice(context: StepContext, failure: ModelFailure): Message | undefined {
  if (!TRANSIENT_CODES.includes(failure.code) || !answered(context.state.history)) return undefined;
  const text = failure.code === 'rate_limited'
    ? `Kuota atau batas pemakaian token model AI sudah habis (HTTP 429)${rateLimitDetail(failure.message)}. `
      + 'Tunggu hingga kuota reset atau ganti ke model/provider lain, lalu ketik **lanjut** untuk melanjutkan.'
    : 'Layanan model AI tidak dapat dihubungi setelah beberapa kali mencoba (koneksi terputus atau server sedang sibuk). '
      + 'Pekerjaan dijeda dan hasil yang sudah diperoleh tetap tersimpan. Ketik **lanjut** untuk mencoba lagi.';
  return parseMessage({ id: context.deps.ids.next('message'), role: 'assistant', content: [{ type: 'text', text }] });
}

/** A usable response ends the recovery episode (its counters are per episode, the model-call ceiling stays global). */
export function settleRecovery(state: LoopState): void {
  const { recovery } = state;
  if (recovery?.outcome === undefined) { delete state.recovery; return; }
  const { outcome, ...retries } = recovery;
  const used = retries.notice !== undefined || retries.boost > 1 || retries.transientRetries > 0;
  if (used) state.recovery = { ...FRESH, outcome };
}

/** Reports a changed recovery state once, so a durable host persists it before the next request. */
export async function emitRecoveryChange(context: StepContext, before: LoopState['recovery']): Promise<void> {
  if (context.state.recovery === before) return;
  await context.emit({ type: 'model_recovery_updated', ...(context.state.recovery === undefined ? {} : { recovery: context.state.recovery }) });
}

/** Transient system instruction for the next model request only. */
export function recoveryInstructions(context: StepContext): readonly Message[] {
  const notice = context.state.recovery?.notice;
  if (notice === undefined) return [];
  return [parseMessage({ id: context.deps.ids.next('message'), role: 'system', content: [{ type: 'text', text: NOTICE_TEXT[notice] }] })];
}

export function outputAllowance(context: StepContext): number {
  return context.input.maxOutputTokens * (context.state.recovery?.boost ?? 1);
}

const LIMIT_LABELS: Partial<Record<RunStopReason, string>> = {
  step_limit: 'jumlah langkah', tool_call_limit: 'jumlah panggilan tool', model_call_limit: 'jumlah panggilan model',
  token_limit: 'token', context_input_limit: 'ukuran konteks', repetition_limit: 'pengulangan tool yang sama',
  correction_limit: 'jumlah perbaikan', model_output_limit: 'ukuran output', tool_output_limit: 'ukuran output tool',
  total_output_limit: 'total output', tool_search_limit: 'pencarian tool',
};

function answered(history: readonly Message[]): boolean {
  const calls = history.flatMap(message => message.role === 'assistant' ? (message.toolCalls ?? []).map(call => call.id) : []);
  const results = new Set(history.flatMap(message => message.role === 'tool' ? [message.toolCallId] : []));
  return calls.every(id => results.has(id));
}

/** Titles (never internal tool names) of the steps this run completed, in order, without repeats. */
function completedSteps(context: StepContext): { readonly titles: readonly string[]; readonly any: boolean } {
  const succeeded = context.state.reports.filter(report => report.status === 'succeeded');
  const titles = succeeded.map(report => context.index.find(report.name)?.definition.title?.trim() ?? '').filter(title => title !== '');
  return { titles: [...new Set(titles)], any: succeeded.length > 0 };
}

function noticeText(label: string, done: ReturnType<typeof completedSteps>): string {
  const next = 'Ketik **lanjut** untuk melanjutkan dari titik ini, atau pilih mode yang lebih mendalam.';
  if (!done.any) return `Pekerjaan dihentikan karena mencapai batas ${label} untuk mode ini sebelum ada langkah yang selesai. ${next}`;
  const steps = done.titles.length > 0 ? `Langkah yang sudah berhasil: **${done.titles.join('**, **')}**.` : 'Sebagian langkah sudah berhasil.';
  return `${steps} Hasilnya sudah tersimpan, tetapi saya berhenti sebelum sempat menyusun jawaban karena mencapai batas `
    + `${label} untuk mode ini. Ketik **lanjut** untuk melihat ringkasannya, atau pilih mode yang lebih mendalam.`;
}

/**
 * A run that reaches a configured limit ends with an explanation and a way to continue, not a bare failure. Only when
 * every tool call is answered (the notice must not split a call from its result) and the reason is a known limit.
 * It names what already succeeded, so a completed action (a schedule created) is never reported as unfinished work.
 * With an uncertain outcome it says that instead: hosts answer a limit notice with a new run, which could repeat the action.
 */
export function limitNotice(context: StepContext, reason: RunStopReason): Message | undefined {
  const label = LIMIT_LABELS[reason];
  if (label === undefined || !answered(context.state.history)) return undefined;
  if (reconciling(context)) return parseMessage({ id: context.deps.ids.next('message'), role: 'assistant', content: unverifiedContent() });
  const text = noticeText(label, completedSteps(context));
  const closing = reason === 'token_limit' ? BUDGET_CLOSING_NOTICE
    : reason === 'step_limit' && context.budget.limits.reserveFinalStep ? STEP_CLOSING_NOTICE : undefined;
  return parseMessage({ id: context.deps.ids.next('message'), role: 'assistant', content: [
    ...(closing === undefined ? [] : [{ type: 'json', data: { viperRunNotice: closing } }]), { type: 'text', text }] });
}
