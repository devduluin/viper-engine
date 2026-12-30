import type {
  BetaMessage, BetaMessageStreamParams, BetaRawMessageStreamEvent,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { Clock } from '../../../contracts/identity/ports.js';
import { parseId } from '../../../contracts/identity/ids.js';
import type { ModelCallId } from '../../../contracts/identity/ids.js';
import type {
  ModelCallOptions, ModelCapabilities, ModelGateway, ModelRequest, ModelResult, ModelStreamEvent,
} from '../../../contracts/models/gateway.js';
import type { ModelDecision } from '../../../contracts/models/decision.js';
import type { ModelUsage } from '../../../contracts/models/usage.js';
import { assertModelCallOptions, assertModelRequest } from '../../../contracts/models/request-validation.js';
import { modelFailureFrom } from './errors.js';
import { interpretMessage, usageFrom } from './from-response.js';
import { PromptCacheKeepAlive, type CacheKeepAliveOptions } from './cache-keepalive.js';
import { AssistantReplayCache, assistantKey } from './replay-cache.js';
import type { AnthropicRequestSettings } from './to-request.js';
import { toAnthropicParams } from './to-request.js';
import type { AnthropicEffort } from './to-request.js';
import { withDeadline } from '../../../shared/async/deadline.js';
import { assertTimerDuration } from '../../../shared/async/delay.js';
import { planNativeSearch, type AnthropicToolSearchOptions } from './tool-search.js';
import { saveSearchReplay } from './tool-search-replay.js';

/** The slice of `client.beta.messages` this adapter uses; tests supply a recorded transport. */
export interface AnthropicStream extends AsyncIterable<BetaRawMessageStreamEvent> {
  finalMessage(): Promise<BetaMessage>;
  abort(): void;
}

export interface AnthropicMessagesApi {
  stream(params: BetaMessageStreamParams, options?: { signal?: AbortSignal; timeout?: number }): AnthropicStream;
}

export interface AnthropicGatewayOptions {
  readonly api: AnthropicMessagesApi;
  readonly clock: Clock;
  readonly settings: AnthropicRequestSettings;
  /** Per-run effort (the user's choice for this run); undefined = settings.effort. */
  readonly resolveEffort?: (request: ModelRequest) => Promise<AnthropicEffort | undefined>;
  readonly replayCache?: AssistantReplayCache;
  readonly toolSearch?: AnthropicToolSearchOptions;
  readonly requestTimeoutMs?: number;
  /** Prompt-cache diagnostics per call (which history turns carry replayed thinking, and what the provider cached). */
  readonly onDiagnostics?: (event: AnthropicCallDiagnostics) => void;
  /** Holds the 5-minute prompt cache while a run waits for its tools; ignored without a 5m cache. */
  readonly cacheKeepAlive?: CacheKeepAliveOptions;
}

export interface AnthropicCallDiagnostics {
  readonly runId: string;
  readonly modelCallId: string;
  readonly assistantTurns: number;
  /** Assistant turns sent with replayed thinking blocks, and the wire index of the first one (-1 = none). */
  readonly thinkingTurns: number;
  readonly firstThinkingIndex: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

function thinkingShape(params: BetaMessageStreamParams) {
  let thinkingTurns = 0, firstThinkingIndex = -1, assistantTurns = 0;
  params.messages.forEach((message, index) => {
    if (message.role !== 'assistant') return;
    assistantTurns++;
    const thinking = Array.isArray(message.content) && message.content.some(block => block.type === 'thinking' || block.type === 'redacted_thinking');
    if (!thinking) return;
    thinkingTurns++;
    if (firstThinkingIndex === -1) firstThinkingIndex = index;
  });
  return { assistantTurns, thinkingTurns, firstThinkingIndex };
}

export const ANTHROPIC_CAPABILITIES: ModelCapabilities = Object.freeze({
  toolCalling: true, streaming: true, structuredOutput: true,
  contentTypes: Object.freeze(['text', 'image', 'json'] as const),
});

/** A ping is one short request; it must never outlive the wait it serves. */
const PING_TIMEOUT_MS = 30_000;

const UNAVAILABLE = Object.freeze({ source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } as const);

type Relay = (event: ModelStreamEvent) => void | Promise<void>;

/** Deltas are provisional display data; only the final message becomes a decision. */
async function relay(event: BetaRawMessageStreamEvent, id: ModelCallId, tools: Map<number, string>, onEvent: Relay): Promise<void> {
  if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
    tools.set(event.index, event.content_block.id);
    return;
  }
  if (event.type !== 'content_block_delta') return;
  if (event.delta.type === 'text_delta') await onEvent({ type: 'text_delta', modelCallId: id, text: event.delta.text });
  if (event.delta.type === 'thinking_delta' || event.delta.type === 'signature_delta') {
    await onEvent({ type: 'reasoning_delta', modelCallId: id });
  }
  const toolCallId = tools.get(event.index);
  if (event.delta.type === 'input_json_delta' && toolCallId !== undefined) {
    await onEvent({ type: 'tool_call_delta', modelCallId: id, toolCallId: parseId('tool_call', toolCallId), argumentsDelta: event.delta.partial_json });
  }
}

function decisionShape(decision: ModelDecision) {
  if (decision.kind === 'tool_calls') return { content: decision.content, toolCalls: decision.calls };
  return { content: decision.kind === 'final' ? decision.content : [{ type: 'text' as const, text: decision.question }] };
}

/**
 * ModelGateway over the Anthropic Messages API (beta surface for thinking-binding controls and
 * refusal fallbacks). Always streams, with a deadline covering consumption and observers. Infrastructure and
 * provider failures come back as `ok: false`; invalid engine requests throw before any call.
 */
export class AnthropicModelGateway implements ModelGateway {
  readonly capabilities = ANTHROPIC_CAPABILITIES;
  private readonly cache: AssistantReplayCache;
  private readonly timeoutMs: number;
  private readonly keepAlive: PromptCacheKeepAlive | undefined;

  constructor(private readonly options: AnthropicGatewayOptions) {
    this.cache = options.replayCache ?? new AssistantReplayCache();
    this.timeoutMs = options.requestTimeoutMs ?? 600_000;
    assertTimerDuration('model request timeout', this.timeoutMs);
    if (this.timeoutMs === 0) throw new RangeError('Model request timeout must be positive');
    this.keepAlive = options.cacheKeepAlive === undefined || options.settings.promptCache?.ttl !== '5m' ? undefined
      : new PromptCacheKeepAlive(options.cacheKeepAlive, (params, signal) => this.ping(params, signal));
  }

  async generate(request: ModelRequest, options: ModelCallOptions = {}): Promise<ModelResult> {
    assertModelCallOptions(this.capabilities, options);
    const now = this.options.clock.now();
    assertModelRequest(request, this.capabilities, now);
    this.keepAlive?.disarm(request.runId);
    const effort = await this.options.resolveEffort?.(request).catch(() => undefined);
    const settings = effort === undefined ? this.options.settings : { ...this.options.settings, effort };
    try {
      const native = await this.planSearch(request, options.signal);
      options.signal?.throwIfAborted();
      const startedAt = this.options.clock.now();
      const params = toAnthropicParams(request, settings, this.cache, native);
      const { message, usage } = await this.call(params, request, options, startedAt);
      this.report(params, request, usage);
      const result = interpretMessage(message);
      if (!result.ok) return { ok: false, error: result.error, usage };
      const assistant = decisionShape(result.decision);
      this.cache.remember(assistantKey(request, assistant), message.content);
      if (native !== undefined) await this.saveSearch(request, assistant, message.content);
      if (result.decision.kind === 'tool_calls') this.keepAlive?.arm(request.runId, params, usage, this.options.clock.now() - startedAt);
      return { ok: true, decision: result.decision, usage };
    } catch (error) {
      return { ok: false, error: modelFailureFrom(error, options.signal), usage: UNAVAILABLE };
    }
  }

  private async ping(params: BetaMessageStreamParams, signal: AbortSignal): Promise<ModelUsage> {
    const stream = this.options.api.stream(params, { signal, timeout: PING_TIMEOUT_MS });
    try { return usageFrom((await stream.finalMessage()).usage); } finally { stream.abort(); }
  }

  private async planSearch(request: ModelRequest, signal?: AbortSignal) {
    const search = this.options.toolSearch;
    if (search === undefined) return undefined;
    return withDeadline(() => planNativeSearch(request, search), { operationName: 'Anthropic tool search replay load',
      timeoutMs: 750, ...(signal === undefined ? {} : { signal }) }).catch(() => undefined);
  }

  private async saveSearch(request: ModelRequest, assistant: ReturnType<typeof decisionShape>, blocks: BetaMessage['content']) {
    const replay = this.options.toolSearch?.replay;
    if (replay === undefined) return;
    await withDeadline(() => saveSearchReplay(replay, request, assistant, blocks),
      { operationName: 'Anthropic tool search replay save', timeoutMs: 750 }).catch(() => undefined);
  }

  private report(params: BetaMessageStreamParams, request: ModelRequest, usage: ModelUsage) {
    if (this.options.onDiagnostics === undefined) return;
    try {
      this.options.onDiagnostics({ runId: String(request.runId), modelCallId: String(request.modelCallId), ...thinkingShape(params),
        cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0 });
    } catch { /* diagnostics never affect a call */ }
  }

  private async call(params: BetaMessageStreamParams, request: ModelRequest, options: ModelCallOptions, now: number): Promise<{
    message: BetaMessage; usage: ModelUsage;
  }> {
    const timeout = Math.max(0, Math.min(this.timeoutMs, (request.deadlineAt ?? Infinity) - now));
    let stream: AnthropicStream | undefined;
    try {
      return await withDeadline(async signal => {
        stream = this.options.api.stream(params, { signal, timeout });
        if (options.onEvent !== undefined) {
          const tools = new Map<number, string>();
          for await (const event of stream) await relay(event, request.modelCallId, tools, options.onEvent);
        }
        const message = await stream.finalMessage();
        const usage = usageFrom(message.usage);
        await options.onEvent?.({ type: 'usage', modelCallId: request.modelCallId, usage });
        return { message, usage };
      }, { operationName: 'Anthropic stream', timeoutMs: timeout, ...(options.signal === undefined ? {} : { signal: options.signal }) });
    } finally { stream?.abort(); }
  }
}
