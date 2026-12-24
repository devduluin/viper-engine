import type { ChatCompletion, ChatCompletionChunk, ChatCompletionStreamParams } from 'openai/resources/chat/completions/completions';
import { parseId } from '../../../contracts/identity/ids.js';
import type { ModelCallId } from '../../../contracts/identity/ids.js';
import type { Clock } from '../../../contracts/identity/ports.js';
import type {
  ModelCallOptions, ModelCapabilities, ModelGateway, ModelRequest, ModelResult, ModelStreamEvent,
} from '../../../contracts/models/gateway.js';
import { assertModelCallOptions, assertModelRequest } from '../../../contracts/models/request-validation.js';
import { planCompactTools } from './compact-tools.js';
import type { CompactPlan, CompactToolsOptions } from './compact-tools.js';
import { modelFailureFrom } from './errors.js';
import { interpretCompletion, usageFrom } from './from-response.js';
import { ReasoningReplayCache } from './reasoning-replay.js';
import type { OpenAIRequestSettings } from './to-request.js';
import { toOpenAIParams } from './to-request.js';
import { withDeadline } from '../../../shared/async/deadline.js';
import { assertTimerDuration } from '../../../shared/async/delay.js';
import type { ModelUsage } from '../../../contracts/models/usage.js';

/** The slice of `client.chat.completions` this adapter uses; tests supply a scripted transport. */
export interface OpenAIChatStream extends AsyncIterable<ChatCompletionChunk> {
  finalChatCompletion(): Promise<ChatCompletion>;
  abort(): void;
}

export interface OpenAIChatApi {
  stream(params: ChatCompletionStreamParams, options?: { signal?: AbortSignal; timeout?: number }): OpenAIChatStream;
}

export interface OpenAIGatewayOptions {
  readonly api: OpenAIChatApi;
  readonly clock: Clock;
  readonly settings: OpenAIRequestSettings;
  readonly requestTimeoutMs?: number;
  readonly resolveSettings?: (request: ModelRequest) => Promise<OpenAIRequestSettings>;
  readonly compactTools?: CompactToolsOptions;
}

export const OPENAI_CAPABILITIES: ModelCapabilities = Object.freeze({
  toolCalling: true, streaming: true, structuredOutput: true,
  contentTypes: Object.freeze(['text', 'image', 'json'] as const),
});

const UNAVAILABLE = Object.freeze({ source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null } as const);

type Relay = (event: ModelStreamEvent) => void | Promise<void>;

/** Tool call IDs arrive once per index; later argument fragments refer to the index only. */
async function relayToolCalls(delta: ChatCompletionChunk.Choice.Delta, id: ModelCallId, tools: Map<number, string>, onEvent: Relay): Promise<void> {
  for (const call of delta.tool_calls ?? []) {
    if (typeof call.id === 'string' && call.id.trim().length > 0) tools.set(call.index, call.id);
    const toolCallId = tools.get(call.index);
    const fragment = call.function?.arguments ?? '';
    if (toolCallId !== undefined && fragment.length > 0) {
      await onEvent({ type: 'tool_call_delta', modelCallId: id, toolCallId: parseId('tool_call', toolCallId), argumentsDelta: fragment });
    }
  }
}

function reasoningDelta(chunk: ChatCompletionChunk): string {
  const delta = chunk.choices[0]?.delta;
  if (delta === undefined) return '';
  const reasoning: unknown = Reflect.get(delta, 'reasoning_content') ?? Reflect.get(delta, 'reasoning');
  return typeof reasoning === 'string' ? reasoning : '';
}

async function relay(chunk: ChatCompletionChunk, id: ModelCallId, tools: Map<number, string>, onEvent: Relay): Promise<void> {
  const delta = chunk.choices[0]?.delta;
  if (delta === undefined) return;
  if (reasoningDelta(chunk).length > 0) await onEvent({ type: 'reasoning_delta', modelCallId: id });
  if (typeof delta.content === 'string' && delta.content.length > 0) await onEvent({ type: 'text_delta', modelCallId: id, text: delta.content });
  await relayToolCalls(delta, id, tools, onEvent);
}

const unchanged = (request: ModelRequest): CompactPlan => ({ request, original: message => message, restore: call => call });

/**
 * ModelGateway over OpenAI Chat Completions (also usable with compatible endpoints via the
 * client's base URL). Always streams; provider failures come back as `ok: false`.
 */
export class OpenAIModelGateway implements ModelGateway {
  readonly capabilities: ModelCapabilities;
  private readonly timeoutMs: number;
  private readonly reasoning = new ReasoningReplayCache();

  constructor(private readonly options: OpenAIGatewayOptions) {
    this.capabilities = options.settings.structuredOutput === false
      ? Object.freeze({ ...OPENAI_CAPABILITIES, structuredOutput: false }) : OPENAI_CAPABILITIES;
    this.timeoutMs = options.requestTimeoutMs ?? 600_000;
    assertTimerDuration('model request timeout', this.timeoutMs);
    if (this.timeoutMs === 0) throw new RangeError('Model request timeout must be positive');
  }

  async generate(request: ModelRequest, options: ModelCallOptions = {}): Promise<ModelResult> {
    assertModelCallOptions(this.capabilities, options);
    const now = this.options.clock.now();
    assertModelRequest(request, this.capabilities, now);
    try {
      const settings = await this.options.resolveSettings?.(request) ?? this.options.settings;
      const replay = settings.replayReasoning === true;
      const wire = planCompactTools(request, this.options.compactTools) ?? unchanged(request);
      const params = toOpenAIParams(wire.request, settings,
        replay ? message => this.reasoning.recall(request, wire.original(message)) : undefined);
      const { completion, usage, reasoning } = await this.call(params, request, options, now);
      const result = interpretCompletion(completion, wire.restore);
      if (replay && result.ok && result.decision.kind === 'tool_calls') {
        this.reasoning.remember(request, { toolCalls: result.decision.calls }, reasoning);
      }
      return result.ok ? { ok: true, decision: result.decision, usage } : { ok: false, error: result.error, usage };
    } catch (error) {
      return { ok: false, error: modelFailureFrom(error, options.signal), usage: UNAVAILABLE };
    }
  }

  private async call(params: ChatCompletionStreamParams, request: ModelRequest, options: ModelCallOptions, now: number): Promise<{
    completion: ChatCompletion; usage: ModelUsage; reasoning: string;
  }> {
    const timeout = Math.max(0, Math.min(this.timeoutMs, (request.deadlineAt ?? Infinity) - now));
    let stream: OpenAIChatStream | undefined;
    try {
      return await withDeadline(async signal => {
        stream = this.options.api.stream(params, { signal, timeout });
        const tools = new Map<number, string>();
        let reasoning = '';
        // The SDK snapshot keeps only the last reasoning fragment, so the text is joined here.
        for await (const chunk of stream) {
          reasoning += reasoningDelta(chunk);
          if (options.onEvent !== undefined) await relay(chunk, request.modelCallId, tools, options.onEvent);
        }
        const completion = await stream.finalChatCompletion();
        const usage = usageFrom(completion.usage);
        await options.onEvent?.({ type: 'usage', modelCallId: request.modelCallId, usage });
        return { completion, usage, reasoning };
      }, { operationName: 'OpenAI stream', timeoutMs: timeout, ...(options.signal === undefined ? {} : { signal: options.signal }) });
    } finally { stream?.abort(); }
  }
}
