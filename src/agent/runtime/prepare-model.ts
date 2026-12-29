import { assembleContext } from '../context/assemble.js';
import { prepareContext } from '../context/prepare.js';
import type { StepContext } from './types.js';
import { clientToolDefinitions } from './client-tools.js';
import type { ModelCallId, StepId } from '../../contracts/identity/ids.js';
import { MEMORY_TOOLS } from './memory-definitions.js';
import { agentToolDefinitions } from './agent-definitions.js';
import { ASK_USER_TOOL } from './ask-user.js';
import { outputAllowance, recoveryInstructions } from './recovery.js';
import { continuationInstructions } from './continuation.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import { resolveContextBudget, type ContextBudget } from '../../contracts/context/budget.js';

const TOKEN_CLOSING_MAX_OUTPUT_TOKENS = 1024;
const STEP_CLOSING_MAX_OUTPUT_TOKENS = 8192;

export function closingOutputAllowance(context: StepContext): number {
  const budgetCap = Math.max(TOKEN_CLOSING_MAX_OUTPUT_TOKENS, Math.floor(context.budget.tokens.remaining / 4));
  const cap = context.budget.isFinalStep() ? Math.min(STEP_CLOSING_MAX_OUTPUT_TOKENS, budgetCap) : TOKEN_CLOSING_MAX_OUTPUT_TOKENS;
  return Math.min(context.input.maxOutputTokens, cap);
}
const CLOSE_NOTICE = 'Give the user a concise final answer now in their language. '
  + 'Report only work and results supported by the conversation, distinguish unfinished or unverified work, and suggest concrete next steps. '
  + 'Do not claim the task is complete if it is unfinished. Do not ask a blocking question or call tools.';

function modelInstructions(context: StepContext, closing: boolean) {
  const limit = context.budget.isFinalStep() ? 'The step limit for this run has been reached.' : 'The token budget for this task is nearly exhausted.';
  const notice = closing
    ? [parseMessage({ id: context.deps.ids.next('message'), role: 'system', content: [{ type: 'text', text: `${limit} ${CLOSE_NOTICE}` }] })]
    : [...recoveryInstructions(context), ...continuationInstructions(context)];
  return [...(context.input.instructions ?? []), ...notice];
}

function closingContextBudget(options: Partial<ContextBudget>, remaining: number, closingOutput: number): ContextBudget {
  const budget = resolveContextBudget(options);
  const minTarget = Math.min(budget.windowTokens, budget.framingReserveTokens + closingOutput + 512);
  const target = Math.min(budget.windowTokens, Math.max(minTarget, remaining), budget.compactAtTokens ?? budget.windowTokens);
  if (target <= budget.framingReserveTokens) return budget;
  const recall = budget.toolRecallCompactAtTokens;
  return { ...budget, compactAtTokens: target, ...(recall === undefined ? {} : { toolRecallCompactAtTokens: Math.min(recall, target) }) };
}

async function modelTools(context: StepContext, closing: boolean) {
  const { deps } = context;
  if (closing) return [];
  return [...context.index.modelTools, ...await clientToolDefinitions(context), ...(deps.userMemory === undefined ? [] : MEMORY_TOOLS),
    ...(deps.agents === undefined ? [] : agentToolDefinitions(deps.agents.profiles)), ...(deps.askUser === false ? [] : [ASK_USER_TOOL])];
}

export async function prepareModelContext(context: StepContext, stepId: StepId, modelCallId: ModelCallId,
  closing = false, available = context.budget.tokens.remaining) {
  const { input, deps, state } = context;
  const provider = deps.contextEvidence;
  const evidence = closing || provider === undefined ? [] : await context.control.call(signal => provider(
    { scope: input.scope, conversationId: input.conversationId, runId: input.runId }, { signal }));
  const stableToolCount = closing ? undefined : context.discovery.stableToolCount;
  const maxOutputTokens = closing ? closingOutputAllowance(context) : outputAllowance(context);
  const source = { scope: input.scope, conversationId: input.conversationId, runId: input.runId, stepId, modelCallId,
    model: input.model, maxOutputTokens,
    tools: await modelTools(context, closing),
    ...(stableToolCount === undefined ? {} : { stableToolCount }),
    history: { ...input.history, messages: state.history }, instructions: modelInstructions(context, closing), evidence,
    discoveryExchanges: context.discovery.exchanges, deadlineAt: context.control.deadlineAt };
  if (input.context === undefined) return assembleContext(source, deps.model.capabilities, deps.clock.now());
  const budget = closing ? closingContextBudget(input.context, Math.min(context.budget.tokens.remaining, available), maxOutputTokens) : input.context;
  const prepared = prepareContext(source, deps.model.capabilities, deps.clock.now(), budget,
    state.contextCheckpoint, input.contextStartMessageId, deps.model.projectObservations, !closing);
  state.contextCheckpoint = prepared.checkpoint;
  return prepared;
}
