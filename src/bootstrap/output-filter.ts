import type { ContentBlock } from '../contracts/messages/content.js';
import type { ModelDecision } from '../contracts/models/decision.js';
import type { ModelCallOptions, ModelGateway, ModelRequest, ModelResult } from '../contracts/models/gateway.js';

export interface OutputFilterContext {
  readonly conversationId: string;
  readonly runId: string;
  /** `final`: text that is stored and shown as the answer (count findings here); `delta`: live preview. */
  readonly source: 'final' | 'delta';
}

/** Returns the text the user may see. Must be pure and idempotent; never throws for any input. */
export type OutputFilter = (text: string, context: OutputFilterContext) => string;

// A live preview chunk is held back to the last whitespace, so a value split across chunks
// (an id, a URL, a token) is filtered whole. Values longer than this are flushed anyway.
const MAX_HOLD = 512;

function filterContent(content: readonly ContentBlock[], filter: (text: string) => string): readonly ContentBlock[] {
  return Object.freeze(content.map((block) => block.type === 'text' ? Object.freeze({ type: 'text' as const, text: filter(block.text) }) : block));
}

function filterDecision(decision: ModelDecision, filter: (text: string) => string): ModelDecision {
  if (decision.kind === 'final') return Object.freeze({ kind: 'final', content: filterContent(decision.content, filter) });
  if (decision.kind === 'needs_input') return Object.freeze({ ...decision, question: filter(decision.question) });
  // Tool-call arguments go to tools, not to the user, and may need the ids the model was given.
  return Object.freeze({ ...decision, content: filterContent(decision.content, filter) });
}

/**
 * Wraps a model gateway so every text the user can see (live deltas, the stored answer, a clarification
 * question) passes through `filter` first. A last line of defence: tools and instructions already avoid
 * technical data; this catches what slips through. Put it inside the delta publisher.
 */
export function withOutputFilter(gateway: ModelGateway, filter: OutputFilter): ModelGateway {
  return Object.freeze({
    capabilities: gateway.capabilities,
    generate: async (request: ModelRequest, options: ModelCallOptions = {}): Promise<ModelResult> => {
      const ids = { conversationId: String(request.conversationId), runId: String(request.runId) };
      const safe = (source: OutputFilterContext['source']) => (text: string) => {
        try {
          return filter(text, { ...ids, source });
        } catch {
          return '';
        }
      };
      const delta = safe('delta');
      let held = '';
      const emit = async (text: string) => {
        if (text !== '') await options.onEvent?.({ type: 'text_delta', modelCallId: request.modelCallId, text: delta(text) });
      };
      const result = await gateway.generate(request, {
        ...options,
        onEvent: async (event) => {
          if (event.type !== 'text_delta') return options.onEvent?.(event);
          held += event.text;
          const cut = Math.max(held.lastIndexOf(' '), held.lastIndexOf('\n'), held.lastIndexOf('\t'));
          if (cut < 0 && held.length < MAX_HOLD) return undefined;
          const end = cut < 0 ? held.length : cut + 1;
          const ready = held.slice(0, end);
          held = held.slice(end);
          return emit(ready);
        },
      });
      await emit(held);
      return result.ok ? Object.freeze({ ...result, decision: filterDecision(result.decision, safe('final')) }) : result;
    },
  });
}
