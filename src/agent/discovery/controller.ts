import type { TrustedScope } from '../../contracts/identity/scope.js';
import type { RunId } from '../../contracts/identity/ids.js';
import { parseJsonObject } from '../../contracts/messages/json.js';
import type { JsonObject } from '../../contracts/messages/json.js';
import { resolveToolDiscovery } from '../../contracts/discovery/config.js';
import type { ToolDiscoveryConfig } from '../../contracts/discovery/config.js';
import { parseToolDiscoveryState } from '../../contracts/discovery/state.js';
import type { ToolDiscoveryState, DiscoveryExchange } from '../../contracts/discovery/state.js';
import type { RuntimeTool, ToolIndex } from '../execution/tool-catalog.js';
import { createFingerprint } from '../../shared/fingerprints/fingerprint.js';
import { discoveryCatalog, schemaTokens } from './catalog.js';
import { interleaveSearchMatches, searchAlternatives } from './fusion.js';
import { searchDefinition } from './definition.js';
import { searchQueries } from './arguments.js';

function newDiscoveryState(config: ToolDiscoveryConfig, ownerKey: string, runId: RunId,
  catalog: ReturnType<typeof discoveryCatalog>): ToolDiscoveryState {
  const { batchSearch, ...settings } = config;
  const enabled = settings.mode === 'on' || (settings.mode === 'auto' && (catalog.documents.length > settings.eagerMaxCount
    || schemaTokens(catalog.index.modelTools) > settings.eagerMaxTokens));
  return { version: 1, ownerKey, runId, settings, enabled, searches: 0, active: [], exchanges: [],
    sources: catalog.sources, batchSearch: batchSearch === true };
}

export class ToolDiscovery {
  private readonly catalog: ReturnType<typeof discoveryCatalog>;
  private state: ToolDiscoveryState;
  readonly index: ToolIndex;
  constructor(tools: readonly RuntimeTool[], scope: TrustedScope, runId: RunId, config?: Partial<ToolDiscoveryConfig>, saved?: ToolDiscoveryState) {
    const restored = saved === undefined ? undefined : parseToolDiscoveryState(saved);
    const settings = restored?.settings ?? resolveToolDiscovery(config);
    this.catalog = discoveryCatalog(tools, scope, settings.catalogMaxTools);
    const ownerKey = createFingerprint({ actor: scope.actorId, app: scope.appId, tenant: scope.tenantId ?? null }, { domain: 'tool.discovery.owner', version: '1' });
    this.state = restored ?? newDiscoveryState(settings, ownerKey, runId, this.catalog);
    if (this.state.ownerKey !== ownerKey || this.state.runId !== runId) throw new Error('Discovery checkpoint scope mismatch');
    this.state = { ...this.state, active: this.state.active.filter(item => this.catalog.key(item.alias) === item.key) };
    const current = this;
    this.index = { get modelTools() { return current.modelTools(); }, find(alias) { return current.callable(alias); } };
  }
  get enabled() { return this.state.enabled; }
  get canSearch() { return this.state.searches < this.state.settings.maxSearchCalls; }
  get exchanges() { return this.state.exchanges; }
  snapshot(): ToolDiscoveryState { return parseToolDiscoveryState(this.state); }
  record(exchange: DiscoveryExchange) {
    this.state = parseToolDiscoveryState({ ...this.state, exchanges: [...this.state.exchanges, exchange] });
  }
  private modelTools() {
    const all = this.catalog.index.modelTools;
    // Pin the initial catalog source summary across approval/input resumes so external server changes do not break tools[0] cache.
    const sources = this.state.sources ?? this.catalog.sources;
    return !this.enabled ? all : Object.freeze([searchDefinition(sources, this.state.batchSearch),
      ...all.filter(tool => this.pinned(tool.name) || this.state.active.some(item => item.alias === tool.name))]);
  }
  private pinned(alias: string): boolean {
    return this.state.settings.pinned.some(name => alias === name || alias.endsWith(`__${name}`));
  }
  /**
   * Every tool of the authorized catalog is callable. With discovery on, a direct call to a tool not yet loaded loads
   * it (its schema is offered from the next step, within the active budget) instead of failing: discovery saves
   * context, it is not a permission. Unknown names stay unknown; policy and approval still decide dispatch.
   */
  private callable(alias: string) {
    const tool = this.catalog.index.find(alias);
    if (tool !== undefined && this.enabled && !this.pinned(alias)) this.activate([alias]);
    return tool;
  }
  search(args: JsonObject): JsonObject {
    if (this.state.searches >= this.state.settings.maxSearchCalls) return { code: 'search_limit', loaded: [], matches: [] };
    this.state = { ...this.state, searches: this.state.searches + 1 };
    const queries = searchQueries(args, this.state.batchSearch === true);
    if (queries === undefined) return { code: 'invalid_query', loaded: [], matches: [] };
    const limit = this.state.settings.searchTopK;
    const documents = queries.length === 1 ? this.catalog.documents : this.unloadedDocuments();
    const results = queries.map(input => searchAlternatives(documents, input.query, input.alternatives, input.source, limit));
    const matches = interleaveSearchMatches(results, limit);
    const skipped = this.activate(matches.map(hit => hit.tool.name));
    const usable = matches.some(hit => this.state.active.some(item => item.alias === hit.tool.name));
    return parseJsonObject({ code: matches.length === 0 ? 'no_matches' : usable ? 'ok' : 'active_schema_budget',
      matches: matches.map(hit => ({ name: hit.tool.name, source: hit.source, description: (hit.tool.description ?? '').slice(0, 240) })),
      loaded: this.state.active.map(item => item.alias), skipped, availableSources: this.catalog.sources });
  }
  private unloadedDocuments() {
    const loaded = new Set(this.state.active.map(item => item.alias));
    return this.catalog.documents.filter(item => !this.pinned(item.tool.name) && !loaded.has(item.tool.name));
  }
  private activate(names: readonly string[]): string[] {
    const active = [...this.state.active]; const skipped: string[] = [];
    for (const name of names) {
      if (active.some(item => item.alias === name)) continue;
      const next = [...active, { alias: name, key: this.catalog.key(name)! }];
      const schemas = this.catalog.index.modelTools.filter(tool => next.some(item => item.alias === tool.name));
      if (schemaTokens(schemas) > this.state.settings.activeMaxTokens) { skipped.push(name); continue; }
      active.push(next[next.length - 1]!);
    }
    this.state = { ...this.state, active };
    return skipped;
  }
}
