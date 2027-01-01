import type { Message } from '../../contracts/messages/message.js';
import { parseJsonObject } from '../../contracts/messages/json.js';
import type { ModelFailure } from '../../contracts/models/gateway.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { LoopState, ModelRecoveryState, RecoveryNoticeId, StepContext } from './types.js';
import type { RunStopReason } from './types.js';
import { BUDGET_CLOSING_NOTICE, STEP_CLOSING_NOTICE } from './outcome.js';

const MAX_OUTPUT_RETRIES = 2;
/** Waits before retrying a transient provider failure (network, rate limit, overloaded/5xx, timeout). */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([5_000, 15_000, 30_000, 60_000]);
const TRANSIENT_CODES: readonly ModelFailure['code'][] = ['transport', 'rate_limited', 'timeout'];
/**
 * A provider content-inspection refusal (Qwen `data_inspection_failed`, OpenAI content filter, ...): `unsupported`
 * with this diagnostic slug. It screens a sound request before any output (unbilled), so it rides the transient retry path.
 */
function contentInspectionRefusal(failure: ModelFailure): boolean {
  return failure.code === 'unsupported' && failure.diagnostic?.endsWith('cause=content_inspection') === true;
}
const DEADLINE_MARGIN_MS = 5_000;
// Two retries: 2026-12-05 12 of 57 failed runs ended as invalid_model_response after one retry.
const MAX_INVALID_RETRIES = 2;
const MAX_BOOST = 4;

const OUTPUT_NOTICE = 'Your previous response was cut off because it exceeded the output token limit, so nothing of it was kept. '
  + 'Do not repeat it in one piece. Split the work: write large files in several smaller steps (create the file with the '
  + 'first part, then append or edit the next parts), keep tool arguments short, and summarize instead of quoting long text.';
const INVALID_NOTICE = 'Your previous response could not be used (it was malformed or incomplete, possibly cut off). '
  + 'Answer again with smaller, complete tool calls or a plain answer.';

const RECOVERY_KEYS = new Set(['outputRetries', 'invalidRetries', 'transientRetries', 'boost', 'notice']);
/** The persisted ID selects the instruction; its text lives only in code, so a stored state cannot inject text. */
const NOTICE_TEXT: Readonly<Record<RecoveryNoticeId, string>> = Object.freeze({
  output_limit: OUTPUT_NOTICE,
  invalid_response: INVALID_NOTICE,
});
/** Engine 15d225f5 persisted the full text; map it so runs stored by that build still resume with their notice. */
const LEGACY_NOTICE_IDS: ReadonlyMap<string, RecoveryNoticeId> = new Map([
  [OUTPUT_NOTICE, 'output_limit'], [INVALID_NOTICE, 'invalid_response'],
]);

function isNoticeId(value: string): value is RecoveryNoticeId {
  return Object.hasOwn(NOTICE_TEXT, value);
}

/**
 * Unknown notices (a reworded legacy text, an ID from a newer build) are dropped instead of failing the resume: the
 * notice is advisory, the counters that bound the retries are kept. Non-string values are still corruption.
 */
function parseNotice(value: unknown): RecoveryNoticeId | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Invalid recovery notice');
  return isNoticeId(value) ? value : LEGACY_NOTICE_IDS.get(value);
}

function nonNegativeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid recovery count');
  return value;
}

/** Validates persisted recovery state; rejects unknown keys or forged transient instructions. */
export function parseRecoveryState(value: unknown): ModelRecoveryState {
  const input = parseJsonObject(value);
  if (Object.keys(input).some(key => !RECOVERY_KEYS.has(key))) throw new Error('Unexpected recovery state field');
  const boost = nonNegativeCount(input['boost']);
  if (boost < 1 || boost > MAX_BOOST) throw new Error('Invalid recovery boost');
  const notice = parseNotice(input['notice']);
  return Object.freeze({
    outputRetries: nonNegativeCount(input['outputRetries']),
    invalidRetries: nonNegativeCount(input['invalidRetries']),
    transientRetries: nonNegativeCount(input['transientRetries']),
    boost,
    ...(notice === undefined ? {} : { notice }),
  });
}

/**
 * A recoverable model failure becomes another charged model step instead of a failed run. A cut-off answer gets a larger
 * output allowance (bounded by the token budget); an answer the adapter could not read (`invalid_response`) or the engine
 * rejected ('invalid') shares one allowance. The transient instruction goes with the retry only, never into history.
 */
export function recoverModelFailure(state: LoopState, failure: ModelFailure | 'invalid'): boolean {
  const recovery = state.recovery ?? { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 1 };
  if (failure === 'invalid' || failure.code === 'invalid_response') {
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
  if (!failure.retryable || (!TRANSIENT_CODES.includes(failure.code) && !contentInspectionRefusal(failure))) return undefined;
  const recovery = context.state.recovery ?? { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 1 };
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
  delete state.recovery;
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

/**
 * A run that reaches a configured limit ends with an explanation and a way to continue, not a bare failure. Only when
 * every tool call is answered (the notice must not split a call from its result) and the reason is a known limit.
 */
export function limitNotice(context: StepContext, reason: RunStopReason): Message | undefined {
  const label = LIMIT_LABELS[reason];
  if (label === undefined || !answered(context.state.history)) return undefined;
  if (reason === 'token_limit') return tokenClosingNotice(context);
  const text = `Pekerjaan dihentikan karena mencapai batas ${label} untuk mode ini. Hasil yang sudah diperoleh tetap tersimpan `
    + 'dan belum dipastikan selesai. Ketik **lanjut** untuk melanjutkan dari titik ini, atau pilih mode yang lebih mendalam.';
  const content = reason === 'step_limit' && context.budget.limits.reserveFinalStep
    ? [{ type: 'json', data: { viperRunNotice: STEP_CLOSING_NOTICE } }, { type: 'text', text }]
    : [{ type: 'text', text }];
  return parseMessage({ id: context.deps.ids.next('message'), role: 'assistant', content });
}

/** Even a provider timeout or an unexpectedly high final charge must leave a user-visible result. */
function tokenClosingNotice(context: StepContext): Message {
  const completed = context.state.reports.filter(report => report.status === 'succeeded').length;
  const held = completed > 0 ? ` Hasil dari ${completed} panggilan tool yang berhasil sudah tersimpan.` : ' Progres sudah tersimpan.';
  return parseMessage({ id: context.deps.ids.next('message'), role: 'assistant', content: [
    { type: 'json', data: { viperRunNotice: BUDGET_CLOSING_NOTICE } },
    { type: 'text', text: `Batas token tercapai.${held} Tugas belum dipastikan selesai dan bisa dilanjutkan dari percakapan ini.` },
  ] });
}
