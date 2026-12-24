import type { ModelDecision } from '../../contracts/models/decision.js';
import type { ModelGateway, ModelRequest, ModelResult } from '../../contracts/models/gateway.js';
import { parseToolCall } from '../../contracts/messages/parse-message.js';
import type { CompactPlan, CompactToolsOptions } from './openai/compact-tools.js';
import { planCompactTools } from './openai/compact-tools.js';

function restored(decision: ModelDecision, plan: CompactPlan): ModelDecision {
  if (decision.kind !== 'tool_calls') return decision;
  return { ...decision, calls: decision.calls.map(call => parseToolCall(plan.restore(call))) };
}

/**
 * Compact tools for any gateway, so every provider sends the same short tool list. The wrapped adapter sees only the wire form,
 * in the answer and in the replayed history alike, so what it stores about its own calls (signatures, thinking) still matches.
 * `native` names the requests the adapter already handles with the provider's own deferred tools.
 */
export function withCompactTools(gateway: ModelGateway, options: CompactToolsOptions | undefined,
  native: (request: ModelRequest) => boolean = () => false): ModelGateway {
  if (options === undefined) return gateway;
  return {
    capabilities: gateway.capabilities,
    async generate(request, callOptions): Promise<ModelResult> {
      const plan = native(request) ? undefined : planCompactTools(request, options);
      if (plan === undefined) return gateway.generate(request, callOptions);
      const result = await gateway.generate(plan.request, callOptions);
      if (!result.ok) return result;
      try {
        return { ...result, decision: restored(result.decision, plan) };
      } catch {
        return { ok: false, usage: result.usage,
          error: { code: 'invalid_response', message: 'Model returned an invalid tool call', retryable: false } };
      }
    },
  };
}
