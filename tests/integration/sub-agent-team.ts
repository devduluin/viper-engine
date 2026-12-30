import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { SqlPool } from '../../src/adapters/persistence/postgres/sql-client.js';
import { startEngineHost } from '../../src/bootstrap/operations/host.js';
import type { ModelCallOptions, ModelGateway, ModelRequest } from '../../src/contracts/models/gateway.js';
import { parseJsonObject } from '../../src/contracts/messages/json.js';
import { SCRIPTED_CAPABILITIES } from '../support/agent/scripted-model.js';
import { callsOf, executeAll, finalText } from '../unit/runtime/harness.js';
import { owner } from './postgres/fixtures.js';
import { clock } from './postgres/durable-fixtures.js';

/**
 * Model stand-in that answers by role: a sub-agent reports on its brief; the parent spawns two sub-agents and waits,
 * then (after the database woke it with both reports) summarizes them.
 */
class TeamModel implements ModelGateway {
  constructor(private readonly parkChildren = false) {}
  readonly capabilities = SCRIPTED_CAPABILITIES;
  readonly seen: string[] = [];
  /** Whether each request offered viper_ask_user, by role: sub-agents must never be able to stop for the user. */
  readonly askOffered: { child: boolean[]; parent: boolean[] } = { child: [], parent: [] };
  async generate(request: ModelRequest, options?: ModelCallOptions) {
    const text = JSON.stringify(request);
    const offered = request.tools.some(tool => tool.name === 'viper_ask_user');
    if (text.includes('You are a sub-agent')) {
      if (this.parkChildren) await delay(30000, undefined, { signal: options?.signal });
      this.askOffered.child.push(offered);
      this.seen.push('child');
      return finalText(text.includes('count the files') ? 'report: 7 files' : 'report: tests pass');
    }
    this.askOffered.parent.push(offered);
    const reports = (text.match(/report: (7 files|tests pass)/g) ?? []).length;
    if (reports >= 2) { this.seen.push('parent-final'); return finalText('Summary: 7 files, tests pass'); }
    if (text.includes('viper_agent_reports_v1')) throw new Error('parent asked the model before all reports arrived');
    this.seen.push('parent-spawn');
    return callsOf(['call-bad', 'agent_spawn', { task: 'short', profile: 'explorer', key: 'invalid' }],
      ['call-a', 'agent_spawn', { task: 'Please count the files in src.', profile: 'explorer', key: 'files' }],
      ['call-b', 'agent_spawn', { task: 'Please run the unit tests and report.', profile: 'tester', key: 'tests' }],
      ['call-w', 'agent_wait', { agents: '["files", "tests"]' }]);
  }
}

const credential = async () => ({ ok: true, credential: { kind: 'none' } } as const);
function options(model: TeamModel, concurrency: number) {
  return {
    engine: {
      model: { provider: 'anthropic', model: 'fixture', gateway: model },
      credentials: { resolve: credential, refresh: credential },
      resolveEndpoint: () => { throw new Error('Fixture has no MCP server'); },
      connections: async () => [], policy: executeAll, clock,
      subAgents: { profiles: [
        { name: 'explorer', description: 'reads code', instructions: 'Read only. Report findings.', tools: [] },
        { name: 'tester', description: 'runs tests', instructions: 'Run tests. Report results.' },
      ] },
    },
    http: { authenticate: async (value: string) => value === 'local' ? owner : undefined,
      authorizeServer: async () => false as const, cursorSecret: Buffer.alloc(32, 5) },
    listen: { host: '127.0.0.1', port: 0 },
    worker: { pollMs: 20, concurrency },
  } as const;
}

async function json(address: string, url: string, body?: unknown) {
  const result = await fetch(address + url, { headers: { authorization: 'Bearer local', 'content-type': 'application/json',
    'idempotency-key': 'team-start' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(3000) });
  const view = await result.json();
  assert.ok(result.ok, JSON.stringify(view));
  return { ...parseJsonObject(view) };
}

async function waitForTeamStatus(address: string, run: string, statuses: readonly string[]) {
  let status = '';
  for (let attempts = 0; attempts < 200; attempts++) {
    status = String((await json(address, `/api/v1/runs/${run}`))['status']);
    if (statuses.includes(status)) return status;
    await delay(25);
  }
  return status;
}

/** Spawn two, park, wake and summarize on either driver, optionally replacing the host while parked. */
export async function teamCase(pool: SqlPool, concurrency = 4, restart = false) {
  const initial = new TeamModel(restart);
  let model = initial;
  let host = await startEngineHost(pool, options(initial, restart ? 1 : concurrency));
  try {
      const conversation = String((await json(host.address, '/api/v1/conversations', { title: 'Team' }))['conversationId']);
      const run = String((await json(host.address, `/api/v1/conversations/${conversation}/runs`, { input: { content: [{ type: 'text', text: 'Check the repo' }] } }))['runId']);
      if (restart) {
        assert.equal(await waitForTeamStatus(host.address, run, ['waiting_for_agents', 'failed']), 'waiting_for_agents');
        await host.close();
        model = new TeamModel();
        host = await startEngineHost(pool, options(model, concurrency));
      }
      const status = await waitForTeamStatus(host.address, run, ['completed', 'failed']);
      assert.equal(status, 'completed', `parent ended ${status}; model saw ${model.seen.join(',')}`);
      const seen = restart ? [...initial.seen, ...model.seen] : model.seen;
      assert.deepEqual(seen.filter(step => step !== 'child'), ['parent-spawn', 'parent-final']);
      assert.equal(model.seen.filter(step => step === 'child').length, 2);
      assert.deepEqual(model.askOffered.child, [false, false], 'sub-agents are never offered viper_ask_user');
      assert.ok(model.askOffered.parent.every(Boolean), 'the parent run is');
      const history = JSON.stringify((await json(host.address, `/api/v1/conversations/${conversation}`))['messages']);
      assert.match(history, /Summary: 7 files, tests pass/);
      assert.match(history, /\\"model\\":\\"fixture\\"|"model":"fixture"/, 'reports carry the sub-agent model for cost display');
      assert.match(history, /AGENT_INVALID_REQUEST/);
      const team = await json(host.address, `/api/v1/runs/${run}/agents`);
      const agents = team['agents'] as { profile: string; status: string; pendingApprovals: unknown[] }[];
      assert.deepEqual(agents.map(agent => [agent.profile, agent.status, agent.pendingApprovals.length]).sort(),
        [['explorer', 'completed', 0], ['tester', 'completed', 0]]);
      const list = JSON.stringify(await json(host.address, '/api/v1/conversations'));
      assert.equal((list.match(/"conversationId"/g) ?? []).length, 1, 'sub-agent conversations stay out of the history list');
  } finally { await host.close(); }
}
