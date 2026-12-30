import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeltaBus } from '../../../src/application/streaming/delta-bus.js';
import type { RunProgressFrame } from '../../../src/application/streaming/frames.js';
import { withModelProgress } from '../../../src/bootstrap/model-progress.js';
import type { ModelGateway, ModelRequest, ModelResult, ModelStreamEvent } from '../../../src/contracts/models/gateway.js';
import { SCRIPTED_CAPABILITIES } from '../../support/agent/scripted-model.js';

const request = { conversationId: 'conversation', runId: 'run', stepId: 'step', modelCallId: 'call' } as ModelRequest;
const result = { ok: false, usage: { source: 'unavailable', inputTokens: null, outputTokens: null, totalTokens: null },
  error: { code: 'transport', retryable: true } } as ModelResult;

test('model progress reports phases with a bounded rate and keeps provider fragments private', async () => {
  const bus = new DeltaBus();
  const frames: RunProgressFrame[] = [];
  bus.subscribe(request.runId, frame => { if (frame.type === 'run.progress') frames.push(frame); });
  const reasoning = { type: 'reasoning_delta', modelCallId: request.modelCallId } as const;
  const tool = { type: 'tool_call_delta', modelCallId: request.modelCallId, toolCallId: 'tool',
    argumentsDelta: '{"fixture":"private-provider-data"}' } as ModelStreamEvent;
  let now = 10;
  let late: ((event: ModelStreamEvent) => void | Promise<void>) | undefined;
  const gateway: ModelGateway = { capabilities: { ...SCRIPTED_CAPABILITIES, streaming: true },
    async generate(_request, options) {
      late = options?.onEvent;
      await late?.(reasoning);
      await late?.(reasoning);
      now += 1000;
      await late?.(reasoning);
      await late?.({ ...tool, argumentsDelta: '' } as ModelStreamEvent);
      await late?.(tool);
      await late?.(reasoning);
      await late?.({ type: 'text_delta', modelCallId: request.modelCallId, text: 'answer' });
      await late?.(reasoning);
      return result;
    } };
  const observed: ModelStreamEvent[] = [];
  assert.equal(await withModelProgress(gateway, bus, { now: () => now }).generate(request, {
    onEvent: event => { observed.push(event); },
  }), result);
  await late?.(tool);
  assert.equal(observed.length, 9);
  assert.deepEqual(frames.map(frame => [frame.phase, frame.occurredAt]), [['reasoning', 10], ['reasoning', 1010], ['tool_call', 1010]]);
  assert.ok(frames.every(frame => frame.modelCallId === request.modelCallId && frame.stepId === request.stepId));
  assert.doesNotMatch(JSON.stringify(frames), /arguments|private-provider-data/);
});
