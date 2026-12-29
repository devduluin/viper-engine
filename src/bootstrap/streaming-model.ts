import type { Clock } from '../contracts/identity/ports.js';
import type { ModelCallOptions, ModelGateway, ModelRequest } from '../contracts/models/gateway.js';
import type { DeltaBus } from '../application/streaming/delta-bus.js';

/**
 * Wraps a streaming-capable gateway so its provisional text reaches live SSE clients as `message.delta`.
 * The run loop is untouched: deltas are published as a side effect of the call, the decision and the
 * durable events are exactly the same with or without listeners. Non-streaming gateways pass through.
 */
const MAX_DELTA_CHARS = 16_384;

function publishChunks(bus: DeltaBus, request: ModelRequest, clock: Clock, text: string): void {
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + MAX_DELTA_CHARS);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const delta = text.slice(offset, end);
    offset = end;
    if (delta === '') continue;
    bus.publish({
      schemaVersion: 1, type: 'message.delta', conversationId: request.conversationId, runId: request.runId,
      stepId: request.stepId, modelCallId: request.modelCallId, messageId: request.modelCallId,
      occurredAt: clock.now(), delta,
    });
  }
}

export function withDeltaPublishing(gateway: ModelGateway, bus: DeltaBus, clock: Clock): ModelGateway {
  if (!gateway.capabilities.streaming) return gateway;
  return Object.freeze({
    capabilities: gateway.capabilities,
    ...(gateway.projectObservations === undefined ? {} : { projectObservations: gateway.projectObservations }),
    generate: (request: ModelRequest, options: ModelCallOptions = {}) => gateway.generate(request, {
      ...options,
      onEvent: async (event) => {
        await options.onEvent?.(event);
        if (request.withholdText || event.type !== 'text_delta' || event.text === '' || bus.subscriberCount === 0) return;
        publishChunks(bus, request, clock, event.text);
      },
    }),
  });
}
