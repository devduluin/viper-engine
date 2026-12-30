import type { DeltaBus } from '../application/streaming/delta-bus.js';
import type { RunProgressFrame } from '../application/streaming/frames.js';
import type { Clock } from '../contracts/identity/ports.js';
import type { ModelCallOptions, ModelGateway, ModelRequest, ModelStreamEvent } from '../contracts/models/gateway.js';

type Phase = RunProgressFrame['phase'];
const REPEAT_INTERVAL_MS = 1000;

function phaseOf(event: ModelStreamEvent, startedOutput: boolean): Phase | undefined {
  if (event.type === 'tool_call_delta' && event.argumentsDelta !== '') return 'tool_call';
  if (event.type === 'reasoning_delta' && !startedOutput) return 'reasoning';
  return undefined;
}

/** Emits a bounded phase signal from real provider chunks without retaining their content. */
function progressFor(bus: DeltaBus, request: ModelRequest, clock: Clock) {
  let startedOutput = false;
  let phase: Phase | undefined;
  let last = 0;
  return (event: ModelStreamEvent): void => {
    if (event.modelCallId !== request.modelCallId) return;
    if (event.type === 'text_delta' && event.text !== '') { startedOutput = true; phase = undefined; return; }
    const next = phaseOf(event, startedOutput);
    if (next === 'tool_call') startedOutput = true;
    if (next === undefined || !bus.hasSubscribers(request.runId)) return;
    const now = clock.now();
    if (phase === next && now - last < REPEAT_INTERVAL_MS) return;
    phase = next; last = now;
    const { conversationId, runId, stepId, modelCallId } = request;
    bus.publish({ schemaVersion: 1, type: 'run.progress', conversationId, runId, stepId, modelCallId, occurredAt: now, phase });
  };
}

export function withModelProgress(gateway: ModelGateway, bus: DeltaBus, clock: Clock): ModelGateway {
  if (!gateway.capabilities.streaming) return gateway;
  return {
    capabilities: gateway.capabilities,
    ...(gateway.projectObservations === undefined ? {} : { projectObservations: gateway.projectObservations }),
    async generate(request: ModelRequest, options: ModelCallOptions = {}) {
      const progress = progressFor(bus, request, clock);
      let active = true;
      try {
        return await gateway.generate(request, { ...options, onEvent: async event => {
          await options.onEvent?.(event);
          if (active && !options.signal?.aborted) progress(event);
        } });
      } finally { active = false; }
    },
  };
}
