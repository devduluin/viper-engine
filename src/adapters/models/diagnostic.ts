import type { ModelFailure } from '../../contracts/models/gateway.js';

/** Shape shared by the Anthropic and OpenAI SDK `APIError` classes. */
interface ProviderApiError { readonly status?: number | undefined; readonly error?: unknown; readonly requestID?: string | null | undefined }

const SAFE = /[^A-Za-z0-9_.:-]/g;
const token = (value: unknown, max: number) => typeof value === 'string' ? value.replace(SAFE, '').slice(0, max) : '';

/**
 * Why a provider refused the request, as a fixed slug plus the numbers the provider reported. The provider's own
 * wording is never kept (it can echo prompt content), so these patterns match the sentence shape only. Extending the
 * list is cheap; an unmatched rejection stays `other`, which is still enough to spot a new failure mode.
 */
const CAUSES: readonly (readonly [RegExp, string])[] = [
  [/prompt is too long:\s*(\d+)\s*tokens?\s*>\s*(\d+)/i, 'prompt_too_long:{0}>{1}'],
  [/input is too long[^0-9]{0,40}(\d+)[^0-9]{1,20}(\d+)/i, 'prompt_too_long:{0}>{1}'],
  [/max_tokens:\s*(\d+)\s*>\s*(\d+)/i, 'max_tokens:{0}>{1}'],
  [/thinking/i, 'thinking_block_rejected'],
  [/tool_use\W{0,4}ids? were found without\W{0,4}tool_result/i, 'tool_use_without_result'],
  [/unexpected tool_use_id|tool_result\W{0,4}(?:block )?without\W{0,4}(?:a )?tool_use/i, 'tool_result_without_use'],
  [/does not match any of the expected tags|unexpected `?type`?/i, 'content_block_type_rejected'],
  [/invalid `?type`?|unsupported (?:content )?type/i, 'content_block_type_rejected'],
  [/image.*(?:too large|dimensions|format)/i, 'image_rejected'],
  [/cache_control|cache breakpoint/i, 'cache_control_rejected'],
  [/credit balance|insufficient/i, 'billing'],
  // The workspace ran out of quota for the billing period. Observed live on 2026-12-17: a 400 whose text named the
  // reset date. Without this slug the whole class collapsed into `other`, which is why "the model refused the input"
  // looked like a content problem for weeks.
  [/usage limit|regain access|quota|exceeded your (?:current )?limit/i, 'quota_exhausted'],
  // The provider's own content inspection refused the request before the model ran: Qwen/DashScope answers with the
  // code `data_inspection_failed` (or "Input data may contain inappropriate content"); OpenAI/Azure name a content
  // filter or a content policy violation; Anthropic mentions a content filtering policy. Observed live 2026-12-31 on
  // Qwen: a sound request was refused after tool output, and the same model answered fine afterwards. Nothing was
  // generated or billed, so a fresh attempt is safe.
  [/data[_ -]?inspection|inappropriate content|inappropriate|content[_ -]?(?:policy|filter|moderation)|content_filter|content (?:exists? )?risk|high risk|flagged/i, 'content_inspection'],
];

/** The fixed-slug cause (with provider numbers, e.g. `prompt_too_long:214933>200000`) matching the wording, if any. */
function causeMatch(text: unknown): string | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  for (const [pattern, slug] of CAUSES) {
    const match = pattern.exec(text);
    if (match !== null) return slug.replace(/\{(\d)\}/g, (_, group: string) => String(Number(match[Number(group) + 1] ?? 0)));
  }
  return undefined;
}

/** Some providers (Qwen/DashScope) put the reason in the error code, not the message; try both. */
function providerCause(message: unknown, code: unknown): string | undefined {
  const fromMessage = causeMatch(message);
  if (fromMessage !== undefined) return fromMessage;
  const fromCode = causeMatch(code);
  if (fromCode !== undefined) return fromCode;
  return typeof message === 'string' && message.length > 0 ? 'other' : undefined;
}

/**
 * Safe provider metadata for a failed model call: HTTP status, the provider's error *type* (e.g.
 * `invalid_request_error`), its request id and a fixed-slug `cause`, so a rejection can be diagnosed later or reported to
 * the provider. Provider error *text* is never kept: it can echo prompt content.
 */
export function providerDiagnostic(error: ProviderApiError): string | undefined {
  const body = error.error !== null && typeof error.error === 'object' ? error.error as Record<string, unknown> : {};
  const nested = body['error'] !== null && typeof body['error'] === 'object' ? body['error'] as Record<string, unknown> : body;
  const cause = providerCause(nested['message'], nested['type'] ?? nested['code']);
  const parts = [error.status === undefined ? '' : String(error.status), token(nested['type'] ?? nested['code'], 64),
    token(error.requestID, 80), cause === undefined ? '' : `cause=${cause}`].filter(Boolean);
  // The storage boundary refuses more than 200 characters.
  return parts.length ? parts.join(' ').slice(0, 200) : undefined;
}

/**
 * An HTTP error status means the provider answered the request itself with a refusal, before any stream began, so
 * nothing was generated or billed. Connection loss, timeouts, aborts and errors raised inside an open stream have no
 * such status and stay unmarked: the run budget keeps their reservation.
 */
function rejectedBeforeStream(error: ProviderApiError): boolean {
  return typeof error.status === 'number' && error.status >= 400 && error.status <= 599;
}

/** True when the diagnostic slug names a provider content-inspection refusal (Qwen data_inspection_failed, ...). */
export function contentInspection(diagnostic: string | undefined): boolean {
  return diagnostic?.endsWith('cause=content_inspection') === true;
}

/**
 * A content-inspection refusal screens a sound request before any output and is unbilled: the runtime retries it on
 * the bounded transient path, whichever provider issued it. A plain rejected request stays non-retryable.
 */
function refusalRetryable(failure: ModelFailure, diagnostic: string | undefined): boolean {
  return failure.retryable || (failure.code === 'unsupported' && contentInspection(diagnostic));
}

export function withDiagnostic(failure: ModelFailure, error: unknown, isApiError: boolean): ModelFailure {
  if (!isApiError) return failure;
  const provider = error as ProviderApiError;
  const diagnostic = providerDiagnostic(provider);
  const unbilled = rejectedBeforeStream(provider) && failure.code !== 'cancelled' && failure.code !== 'timeout';
  if (diagnostic === undefined && !unbilled) return failure;
  const retryable = refusalRetryable(failure, diagnostic);
  return Object.freeze({ ...failure, retryable, ...(diagnostic === undefined ? {} : { diagnostic }), ...(unbilled ? { unbilled: true as const } : {}) });
}
