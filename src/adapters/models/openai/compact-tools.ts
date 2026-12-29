import { TOOL_SEARCH_NAME } from '../../../contracts/discovery/state.js';
import { parseJsonObject } from '../../../contracts/messages/json.js';
import type { AssistantMessage, Message, ToolResultMessage } from '../../../contracts/messages/message.js';
import type { ModelRequest, ModelToolDefinition } from '../../../contracts/models/gateway.js';
import { isObject, toolSignature } from './tool-signature.js';

/**
 * Most provider APIs have no deferred tools: every schema is paid on every call, and adding one mid-run changes the
 * tool list and drops the prompt cache of the whole conversation. Here only the common tools are sent in full. The others are
 * listed as one-line signatures inside a single dispatcher tool whose text stays the same while tools are discovered.
 * The translation lives in the model adapters only: the engine, its approvals and its history always see the real tool name.
 */
export interface CompactToolsOptions {
  /** Tools sent with their full schema; matches the exact name or the part after the source prefix (`os__`). */
  readonly eagerNames: readonly string[];
  /**
   * Listed tools (by name) that keep every description, argument note and limit; tools found by search then keep them too. Costs more
   * whenever the cache is cold, but a rule written on an argument, such as "{row} is replaced by the row number", decides whether a
   * call that changes data does the right thing. Omitted = short signatures.
   */
  readonly fullText?: (name: string) => boolean;
}

export interface WireCall { readonly id: string; readonly name: string; readonly arguments: unknown }

export interface CompactPlan {
  readonly request: ModelRequest;
  /** The stored message behind a rewritten one, for lookups keyed on the real tool calls. */
  readonly original: (message: AssistantMessage) => AssistantMessage;
  readonly restore: (call: WireCall) => WireCall;
}

export const DISPATCH_TOOL_NAME = 'viper__call_tool';
const MIN_COMPACT = 8;

function dispatcher(listed: readonly ModelToolDefinition[], fullText: FullText): ModelToolDefinition {
  return {
    name: DISPATCH_TOOL_NAME,
    description: `Call one of the tools below, or a tool returned by ${TOOL_SEARCH_NAME}. Same permissions and result as a direct call. `
      + `Format: name{argument:type, optional?:type} - purpose.\n${signatures(listed, fullText)}`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'arguments'],
      properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
  };
}

type FullText = (name: string) => boolean;

const signatures = (tools: readonly ModelToolDefinition[], fullText: FullText) =>
  tools.map(tool => toolSignature(tool, fullText(tool.name))).join('\n');

function foundNames(message: ToolResultMessage): readonly string[] {
  const block = message.content[0];
  if (message.outcome !== 'success' || block?.type !== 'text') return [];
  try {
    const matches = parseJsonObject(JSON.parse(block.text))['matches'];
    if (!Array.isArray(matches)) return [];
    return matches.flatMap(item => isObject(item) && typeof item['name'] === 'string' ? [item['name']] : []);
  } catch { return []; }
}

function searchCalls(messages: readonly Message[]): ReadonlySet<string> {
  return new Set(messages.flatMap(message => message.role === 'assistant'
    ? (message.toolCalls ?? []).filter(call => call.name === TOOL_SEARCH_NAME).map(call => call.id) : []));
}

/** Search results by tool call id → the late tools each one introduced first. */
function introductions(messages: readonly Message[], late: ReadonlyMap<string, ModelToolDefinition>): ReadonlyMap<string, readonly ModelToolDefinition[]> {
  const searches = searchCalls(messages), pending = new Map(late);
  const result = new Map<string, readonly ModelToolDefinition[]>();
  for (const message of messages) {
    if (message.role !== 'tool' || !searches.has(message.toolCallId)) continue;
    const tools = foundNames(message).flatMap(name => {
      const tool = pending.get(name);
      pending.delete(name);
      return tool === undefined ? [] : [tool];
    });
    if (tools.length > 0) result.set(message.toolCallId, tools);
  }
  return result;
}

function wrapped(message: AssistantMessage, compact: ReadonlySet<string>): AssistantMessage {
  const calls = message.toolCalls;
  if (calls === undefined || !calls.some(call => compact.has(call.name))) return message;
  return { ...message, toolCalls: calls.map(call => compact.has(call.name)
    ? { ...call, name: DISPATCH_TOOL_NAME, arguments: { name: call.name, arguments: call.arguments } } : call) };
}

/** Tools found in an earlier message whose search result is gone. In the dispatcher they would change the tool list and drop the cache. */
function withCarried(messages: readonly Message[], tools: readonly ModelToolDefinition[], fullText: FullText): readonly Message[] {
  const last = messages.map(message => message.role).lastIndexOf('user');
  const text = `[Tools found earlier in this conversation. Call them with ${DISPATCH_TOOL_NAME}]\n${signatures(tools, fullText)}`;
  return messages.map((message, index) => index === last && message.role === 'user'
    ? { ...message, content: [...message.content, { type: 'text', text }] } : message);
}

function announced(message: ToolResultMessage, tools: readonly ModelToolDefinition[], fullText: FullText): ToolResultMessage {
  const text = `Call these with ${DISPATCH_TOOL_NAME}:\n${signatures(tools, fullText)}`;
  return { ...message, content: [...message.content, { type: 'text', text }] };
}

function innerArguments(input: Record<string, unknown>): unknown {
  const inner = input['arguments'];
  if (inner === null || (typeof inner === 'string' && inner.trim() === '')) return {};
  if (inner === undefined) return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'name'));
  return typeof inner === 'string' ? JSON.parse(inner) as unknown : inner;
}

/** Dispatcher call → the real call. A missing name or broken arguments stay as they are, so the engine answers with its normal
 * unknown-tool error and the model can correct itself. */
function restore(call: WireCall): WireCall {
  if (call.name !== DISPATCH_TOOL_NAME || !isObject(call.arguments)) return call;
  const target = call.arguments['name'];
  const name = typeof target === 'string' ? target.trim() : '';
  if (name.length === 0) return call;
  try {
    const inner = innerArguments(call.arguments);
    return isObject(inner) ? { id: call.id, name, arguments: inner } : call;
  } catch { return call; }
}

function eligible(request: ModelRequest): boolean {
  const has = (name: string) => request.tools.some(tool => tool.name === name);
  return has(TOOL_SEARCH_NAME) && !has(DISPATCH_TOOL_NAME);
}

export function planCompactTools(request: ModelRequest, options: CompactToolsOptions | undefined): CompactPlan | undefined {
  if (options === undefined || !eligible(request)) return undefined;
  const eager = (name: string) => name === TOOL_SEARCH_NAME || options.eagerNames.some(item => name === item || name.endsWith(`__${item}`));
  const compact = request.tools.filter(tool => !eager(tool.name));
  // Catalog tools after the stable ones were loaded during the conversation; tools without a source prefix are always offered.
  const loaded = request.tools.slice(request.stableToolCount ?? request.tools.length);
  const late = new Map(loaded.filter(tool => !eager(tool.name) && tool.name.includes('__')).map(tool => [tool.name, tool]));
  // Counted without the late tools: a search must not switch the tool list to the short form halfway through a run.
  if (compact.length - late.size < MIN_COMPACT) return undefined;
  const fullText = options.fullText ?? (() => false);
  const foundText = () => options.fullText !== undefined;
  const found = introductions(request.messages, late);
  const introduced = new Set([...found.values()].flat().map(tool => tool.name));
  const names = new Set(compact.map(tool => tool.name));
  const originals = new Map(request.messages.flatMap(message => message.role === 'assistant' ? [[message.id, message] as const] : []));
  const rewritten = request.messages.map((message): Message => {
    if (message.role === 'assistant') return wrapped(message, names);
    const tools = message.role === 'tool' ? found.get(message.toolCallId) : undefined;
    return message.role === 'tool' && tools !== undefined ? announced(message, tools, foundText) : message;
  });
  const waiting = compact.filter(tool => late.has(tool.name) && !introduced.has(tool.name));
  const carried = waiting.length > 0 && request.messages.some(message => message.role === 'user') ? new Set(waiting) : new Set<ModelToolDefinition>();
  const messages = carried.size === 0 ? rewritten : withCarried(rewritten, waiting, foundText);
  const tools = [...request.tools.filter(tool => eager(tool.name)), dispatcher(compact.filter(tool => !introduced.has(tool.name) && !carried.has(tool)), fullText)];
  const stable = request.stableToolCount === undefined ? {} : { stableToolCount: tools.length };
  return { request: { ...request, messages, tools, ...stable }, original: message => originals.get(message.id) ?? message, restore };
}
