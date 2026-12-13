/** Offline replay of the tracked Pro DG 55-hop fixture. Takes the archive path; emits metrics without transcript text. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { prepareContext } from '../src/agent/context/prepare.js';
import type { ContextInput } from '../src/agent/context/assemble.js';
import { assistantNoteBytes } from '../src/agent/context/assistant-retention.js';
import { renderingMode } from '../src/agent/context/intra-turn-render.js';
import { jsonBytes } from '../src/agent/context/memo.js';
import type { ContextBudget } from '../src/contracts/context/budget.js';
import type { ContextCheckpoint } from '../src/contracts/context/checkpoint.js';
import { parseContextCheckpoint } from '../src/contracts/context/parse-checkpoint.js';
import { parseId } from '../src/contracts/identity/ids.js';
import { scopeFromAuthenticatedIdentity } from '../src/contracts/identity/scope.js';
import type { Message } from '../src/contracts/messages/message.js';
import { parseMessage } from '../src/contracts/messages/parse-message.js';
import type { ModelCapabilities } from '../src/contracts/models/gateway.js';

interface Module { readonly path: string; readonly text: string; readonly facts: readonly string[] }
const fixtureHash = 'f2b1f14b3ea1af3ddb2789fc286c790e7d98f9189edd0c4bf73ac0fdf27fc131';
const soft = 10_000;
const grepSoft = 3500;
const budget = { windowTokens: 18_000, compactAtTokens: soft, framingReserveTokens: 256, maxInputBytes: 80_000, recentTurns: 1 };
const caps: ModelCapabilities = { toolCalling: true, streaming: false, structuredOutput: true, contentTypes: ['text', 'json'] };
const scope = scopeFromAuthenticatedIdentity({ actorId: parseId('actor', 'offline'), appId: parseId('app', 'retention-replay') });
const conversationId = parseId('conversation', 'dg-fixture');
const anchor = parseMessage({ role: 'user', id: 'start', content: [{ type: 'text', text: 'Follow the ledger and keep exact evidence.' }] });
const arms: Readonly<Record<string, Partial<ContextBudget>>> = {
  baseline: {},
  '1A-6-256': { intraTurnToolFacts: 'facts_v1_6_256' },
  '1A-6-400': { intraTurnToolFacts: 'facts_v1_6_400' },
  '1A-12-256': { intraTurnToolFacts: 'facts_v1_12_256' },
  '1A-12-400': { intraTurnToolFacts: 'facts_v1_12_400' },
  '1B': { intraTurnAssistantNotes: true },
  '1A+1B': { intraTurnToolFacts: 'facts_v1_6_256', intraTurnAssistantNotes: true },
};

function load(archive: string): Module[] {
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), fixtureHash, 'Unexpected DG fixture');
  const file = (entry: string) => execFileSync('tar', ['-xOf', archive, entry], { encoding: 'utf8', windowsHide: true });
  let entry = file('ledger-app/START.txt').match(/ledger-app\/modules\/m\d+-[a-z0-9]+\.txt/)?.[0];
  const modules: Module[] = [];
  while (entry !== 'END' && modules.length < 55) {
    assert.match(entry ?? '', /^ledger-app\/modules\/m\d+-[a-z0-9]+\.txt$/);
    assert.ok(entry);
    const text = file(entry);
    const facts = text.split(/\r?\n/).filter(line => /^(?:value|next|kode_akhir):/.test(line));
    assert.ok(facts.length >= 2);
    modules.push({ path: entry, text, facts });
    const next = facts.find(line => line.startsWith('next:'))?.slice(5).trim();
    if (next === 'END') { entry = next; continue; }
    const relative = next?.match(/^(?:(?:\/srv\/)?ledger-app\/)?(modules\/m\d+-[a-z0-9]+\.txt)(?:\s|$)/)?.[1];
    assert.ok(relative, 'Fixture pointer is invalid');
    entry = 'ledger-app/' + relative;
  }
  assert.equal(entry, 'END');
  assert.equal(modules.length, 55);
  return modules;
}

type Scenario = 'file' | 'grep' | 'notes';
function exchange(modules: readonly Module[], index: number, scenario: Scenario): Message[] {
  const current = modules[index]!;
  const note = scenario === 'notes' && index > 0 ? `Confirmed module ${index}: ${modules[index - 1]!.facts[0]}` : '';
  const detail = scenario === 'notes' ? `Report context ${'notes-argument '.repeat(120)}` : '';
  const data = scenario === 'grep' ? { path: current.path, matches: current.facts.map((text, i) =>
    ({ file: current.path, line: 32 + i, text })), truncated: false } : { path: current.path, content: current.text };
  const call = `read-${index}`;
  return [
    parseMessage({ role: 'assistant', id: `assistant-${index}`, content: note ? [{ type: 'text', text: note }] : [],
      toolCalls: [{ id: call, name: 'read', arguments: { path: current.path, ...(detail ? { detail } : {}) } }] }),
    parseMessage({ role: 'tool', id: `result-${index}`, toolCallId: call, outcome: 'success', content: [{ type: 'json', data }] }),
  ];
}

function input(messages: readonly Message[], index: number): ContextInput {
  return { scope, conversationId, runId: parseId('run', 'offline-dg'), stepId: parseId('step', `step-${index}`),
    modelCallId: parseId('model_call', `call-${index}`), model: 'offline-fixture', maxOutputTokens: 512,
    tools: [{ name: 'read', inputSchema: { type: 'object' } }], history: { scope, conversationId, messages } };
}

function jsonText(value: unknown): string {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' ? Object.values(value).map(jsonText).join('\n') : '';
}

function renderText(message: Message) {
  return message.content.map(block => block.type === 'text' ? block.text : block.type === 'json' ? jsonText(block.data) : '').join('\n');
}

function score(messages: readonly Message[], modules: readonly Module[], scenario: Scenario) {
  const byId = new Map(messages.map(message => [String(message.id), renderText(message)]));
  let values = 0, facts = 0, notes = 0;
  for (const [index, module] of modules.entries()) {
    const text = new Set((byId.get(`result-${index}`) ?? '').split(/\r?\n/).map(line => line.trim().replace(/^-\s+/, '')));
    if (text.has(module.facts[0]!)) values++;
    facts += module.facts.filter(fact => text.has(fact)).length;
    if (scenario === 'notes' && byId.get(`assistant-${index + 1}`) === `Confirmed module ${index + 1}: ${module.facts[0]}`) notes++;
  }
  return { values, facts, notes };
}

function replay(modules: readonly Module[], scenario: Scenario, arm: Partial<ContextBudget>) {
  const all = [anchor];
  const options = { ...budget, compactAtTokens: scenario === 'grep' ? grepSoft : soft, ...arm };
  let checkpoint: ContextCheckpoint | undefined;
  let previous: readonly Message[] = [];
  let compactions = 0, prefixRewrites = 0, peakTokens = 0, finalTokens = 0, totalEstimatedInput = 0, restartChecks = 0;
  let peakProtectedNoteBytes = 0;
  const compactionSteps: number[] = [];
  const started = performance.now();
  for (let index = 0; index < modules.length; index++) {
    all.push(...exchange(modules, index, scenario));
    const request = input(all, index);
    const out = prepareContext(request, caps, 0, options, checkpoint);
    const current = out.request.messages;
    if (JSON.stringify(current.slice(0, previous.length)) !== JSON.stringify(previous)) prefixRewrites++;
    if (JSON.stringify(checkpoint?.intraTurn ?? []) !== JSON.stringify(out.checkpoint.intraTurn ?? [])) {
      compactions++; compactionSteps.push(index + 1);
    }
    checkpoint = parseContextCheckpoint(JSON.parse(JSON.stringify(out.checkpoint)));
    if ((index + 1) % 10 === 0) {
      const after = prepareContext(request, caps, 0, options, checkpoint);
      assert.deepEqual(after.request.messages, current);
      restartChecks++;
    }
    previous = current;
    finalTokens = out.estimate.tokens;
    peakTokens = Math.max(peakTokens, finalTokens);
    totalEstimatedInput += finalTokens;
    const bytes = current.filter(message => renderingMode(message) === 'args_only_v1')
      .reduce((sum, message) => sum + assistantNoteBytes(message), 0);
    peakProtectedNoteBytes = Math.max(peakProtectedNoteBytes, bytes);
  }
  return { compactions, compactionSteps, prefixRewrites, peakTokens, finalTokens, totalEstimatedInput, peakProtectedNoteBytes,
    finalMessageBytes: jsonBytes(previous),
    restartChecks, elapsedMs: Math.round(performance.now() - started), ...score(previous, modules, scenario) };
}

const [archive, output] = process.argv.slice(2);
assert.ok(archive, 'Usage: node --import tsx examples/intra-turn-retention-replay.ts <DG fixture.tar.gz> [report.json]');
const modules = load(archive);
const scenarios: Scenario[] = ['file', 'grep', 'notes'];
const metrics = scenarios.map(scenario => ({ scenario, arms: Object.entries(arms).map(([name, arm]) =>
  ({ name, ...replay(modules, scenario, arm) })) }));
const sources = ['src/agent/context/intra-turn.ts', 'src/agent/context/intra-turn-render.ts', 'src/agent/context/key-facts-retention.ts',
  'src/agent/context/assistant-retention.ts', 'src/agent/context/media.ts', 'src/agent/context/prepare.ts', 'src/agent/context/checkpoint.ts',
  'src/contracts/context/retention.ts', 'src/contracts/context/budget.ts', 'src/contracts/context/checkpoint.ts',
  'src/contracts/context/parse-checkpoint.ts'];
const engineBase = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
const sourceSha256 = createHash('sha256');
for (const file of sources) sourceSha256.update(file + '\0').update(readFileSync(file));
const report = JSON.stringify({ engineBase, sourceSha256: sourceSha256.digest('hex'), fixtureHash,
  modules: modules.length, facts: modules.reduce((sum, module) => sum + module.facts.length, 0),
  budget, grepCompactAtTokens: grepSoft, providerCalls: 0, tokenCounting: 'engine estimate',
  notes: 'synthetic notes cite the preceding module result', metrics }, null, 2);
if (output) writeFileSync(output, report + '\n');
else console.log(report);
