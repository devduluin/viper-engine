import type { ToolCall } from '../../contracts/messages/message.js';
import type { ModelDecision } from '../../contracts/models/decision.js';
import type { ModelGateway, ModelRequest, ModelResult } from '../../contracts/models/gateway.js';
import { parseToolCall } from '../../contracts/messages/parse-message.js';
import type { CompactPlan, CompactToolsOptions } from './openai/compact-tools.js';
import { planCompactTools } from './openai/compact-tools.js';

/** A call that cannot be restored stays a dispatcher call: the engine refuses it as an unknown tool and the model corrects itself. */
function restoredCall(call: ToolCall, plan: CompactPlan): ToolCall {
  try { return parseToolCall(plan.restore(call)); } catch { return call; }
}

function restored(decision: ModelDecision, plan: CompactPlan): ModelDecision {
  if (decision.kind !== 'tool_calls') return decision;
  return { ...decision, calls: decision.calls.map(call => restoredCall(call, plan)) };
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
      return result.ok ? { ...result, decision: restored(result.decision, plan) } : result;
    },
  };
}
