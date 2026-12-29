import type { Message } from '../../contracts/messages/message.js';
import { parseJsonObject } from '../../contracts/messages/json.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { ToolCallPolicy } from '../execution/plan-call.js';
import type { RuntimeTool } from '../execution/tool-catalog.js';
import type { ContinuationMode, OutcomeContinuation, StepContext } from './types.js';
import { checkedAnswer, judgeOutcome, laterMessages, type CheckedAnswer, type Judgement } from './verification.js';

/**
 * What happens after an answer the host could not confirm. The host only names the state (`unfinished`, `uncertain`);
 * this module owns the bounded extra steps inside the same run. It never dispatches a tool and never starts a run:
 * continuing after a limit with a new run stays the host's job.
 */
const MAX_ATTEMPTS = 2;

const WITHHELD = 'The host checked the tool results of this run and did not accept your last answer, so the user has not seen it. ';
const LATEST = 'The latest user message decides what the goal is. ';
/** The persisted mode selects the instruction; its text lives only in code, so a stored state cannot inject text. */
const INSTRUCTIONS: Readonly<Record<ContinuationMode, string>> = Object.freeze({
  unfinished: `${WITHHELD}The goal is not finished yet. ${LATEST}Do the missing work now. Do not repeat an action that already succeeded: `
    + 'if you are not sure about its effect, read the current state first. If you need information or a decision, ask the user. '
    + 'Then answer from the tool results only.',
  uncertain: `${WITHHELD}The outcome is uncertain. ${LATEST}Until it is confirmed only read-only tools run; every other call is refused. `
    + 'Read the current state of what the action should have changed. Do not repeat the action. If reading cannot settle it, ask the user. '
    + 'Then answer from the tool results only, and say what is not confirmed.',
});
export const READ_ONLY_REFUSAL = 'Not executed: the outcome of earlier work is uncertain. Read the current state first, or ask the user.';

/** The episode in progress. A newer user message ends it: the user has seen the state and may have changed the goal. */
function current(context: StepContext): OutcomeContinuation | undefined {
  const saved = context.state.recovery?.outcome;
  return saved !== undefined && saved.later === laterMessages(context).length ? saved : undefined;
}

/** Only reading (or asking) is allowed until the outcome is known. */
export function reconciling(context: StepContext): boolean { return current(context)?.mode === 'uncertain'; }

/** The next step must still be able to call tools; otherwise another attempt only delays the same stop. */
function workStepLeft({ budget, state, input }: StepContext): boolean {
  const { maxSteps, reserveFinalStep } = budget.limits;
  return budget.snapshot().steps < maxSteps - (reserveFinalStep === true ? 1 : 0) && state.modelCalls < input.maxModelCalls;
}

/** Records one more attempt and returns true, or false when the run must end with what it has. */
async function continueUnproven(context: StepContext, judgement: Judgement): Promise<boolean> {
  if (judgement !== 'unfinished' && judgement !== 'uncertain') return false;
  const attempts = (current(context)?.attempts ?? 0) + 1;
  if (attempts > MAX_ATTEMPTS || !workStepLeft(context)) return false;
  context.state.recovery = { outputRetries: 0, invalidRetries: 0, transientRetries: 0, boost: 1,
    outcome: Object.freeze({ attempts, mode: judgement, later: laterMessages(context).length }) };
  await context.emit({ type: 'model_recovery_updated', recovery: context.state.recovery });
  return true;
}

/** The host check for an answer that would end the run. Undefined: the answer is withheld and the run takes another step. */
export async function judgedAnswer(context: StepContext, answer: CheckedAnswer, closing: boolean): Promise<CheckedAnswer | undefined> {
  const judgement = judgeOutcome(context);
  if (!closing && answer.decision.kind === 'final' && await continueUnproven(context, judgement)) return undefined;
  const uncertain = judgement === 'uncertain' || reconciling(context);
  return checkedAnswer(judgement, answer.assistant, answer.decision, closing && (uncertain ? 'uncertain' : 'limit'));
}

/** Sent with every request of the episode (never stored), so the rule still holds after the first tool call. */
export function continuationInstructions(context: StepContext): readonly Message[] {
  const mode = current(context)?.mode;
  if (mode === undefined) return [];
  return [parseMessage({ id: context.deps.ids.next('message'), role: 'system', content: [{ type: 'text', text: INSTRUCTIONS[mode] }] })];
}

/** Narrows the host policy while reconciling; it can only refuse, never permit what the host refuses. */
export function continuationPolicy(context: StepContext): ToolCallPolicy {
  const { policy } = context.deps;
  if (!reconciling(context)) return policy;
  const refused = (tool: RuntimeTool) => tool.definition.annotations?.readOnlyHint !== true;
  return {
    decide: (tool, call) => refused(tool) ? 'reject' : policy.decide(tool, call),
    rejection: (tool, call) => refused(tool) ? { code: 'permission', message: READ_ONLY_REFUSAL } : policy.rejection?.(tool, call),
  };
}

/** Strict: a forged or damaged episode must not lift the read-only rule. */
export function parseContinuation(value: unknown): OutcomeContinuation {
  const { attempts, mode, later, ...rest } = parseJsonObject(value);
  const count = (item: unknown, least: number): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= least;
  if (Object.keys(rest).length > 0 || !count(attempts, 1) || !count(later, 0)
    || (mode !== 'unfinished' && mode !== 'uncertain')) throw new Error('Invalid outcome continuation');
  return Object.freeze({ attempts, mode, later });
}
