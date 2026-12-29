import type { TrustedScope } from '../identity/scope.js';
import type { ConversationId, ModelCallId, RunId, StepId, ToolCallId } from '../identity/ids.js';
import type { ContentBlock } from '../messages/content.js';
import type { JsonObject } from '../messages/json.js';
import type { Message } from '../messages/message.js';
import type { ModelDecision } from './decision.js';
import type { ModelUsage } from './usage.js';

export interface ModelCapabilities {
  readonly toolCalling: boolean;
  readonly streaming: boolean;
  readonly structuredOutput: boolean;
  readonly contentTypes: readonly ContentBlock['type'][];
}

/** Model-facing aliases are mapped to authorized MCP references by the application. */
export interface ModelToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: JsonObject;
}

export interface ModelRequest {
  readonly scope: TrustedScope;
  readonly conversationId: ConversationId;
  readonly runId: RunId;
  readonly stepId: StepId;
  readonly modelCallId: ModelCallId;
  readonly model: string;
  readonly messages: readonly Message[];
  readonly tools: readonly ModelToolDefinition[];
  /** Number of leading tools (search + pinned) that remain constant when discovery adds active tools. */
  readonly stableToolCount?: number;
  readonly maxOutputTokens: number;
  readonly deadlineAt?: number;
  readonly responseSchema?: JsonObject;
  /**
   * A host check must accept the answer before the user sees it, so no provisional text may be published. Part of the
   * request, not of the call options: host wrappers rebuild the options and would drop it.
   */
  readonly withholdText?: true;
}

export type ModelFailureCode = 'authentication_required' | 'permission' | 'rate_limited' | 'timeout'
  | 'transport' | 'invalid_response' | 'unsupported' | 'cancelled' | 'output_limit' | 'unknown';

export interface ModelFailure {
  readonly code: ModelFailureCode;
  readonly message: string;
  /** Transport guidance, never an instruction to retry an external side effect. */
  readonly retryable: boolean;
  /** Safe provider metadata (HTTP status, error type, request id); never provider error text. */
  readonly diagnostic?: string;
  /**
   * Set only when the gateway is certain the provider produced no output and billed nothing (the request was rejected
   * or never reached it, before the first stream byte). The run budget then returns the reservation instead of
   * keeping it as a conservative charge. Absent means unknown: the reservation stays charged.
   */
  readonly unbilled?: true;
}

export type ModelResult =
  | { readonly ok: true; readonly decision: ModelDecision; readonly usage: ModelUsage }
  | { readonly ok: false; readonly error: ModelFailure; readonly usage: ModelUsage };

export type ModelStreamEvent =
  | { readonly type: 'text_delta'; readonly modelCallId: ModelCallId; readonly text: string }
  | { readonly type: 'reasoning_delta'; readonly modelCallId: ModelCallId }
  | { readonly type: 'tool_call_delta'; readonly modelCallId: ModelCallId; readonly toolCallId: ToolCallId; readonly argumentsDelta: string }
  | { readonly type: 'usage'; readonly modelCallId: ModelCallId; readonly usage: ModelUsage };

export interface ModelCallOptions {
  readonly signal?: AbortSignal;
  /** Await callbacks for backpressure. Deltas are provisional, never executable tool calls. */
  readonly onEvent?: (event: ModelStreamEvent) => void | Promise<void>;
}

export interface ModelGateway {
  readonly capabilities: ModelCapabilities;
  /**
   * Trusted host projection, reapplied to every fit candidate before the context budget is estimated and reserved.
   * Preserve message order, identities and calls. The candidate request is provided so the projection can budget
   * host-injected context (run context, guidance, recall hints) instead of adding it after the reservation.
   */
  readonly projectObservations?: (messages: readonly Message[], request: ModelRequest) => readonly Message[];
  generate(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResult>;
}
