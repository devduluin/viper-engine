import type { MessageId } from '../../contracts/identity/ids.js';
import type { McpToolRef } from '../../contracts/mcp/identity.js';
import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from '../../contracts/messages/message.js';
import { parseMessage } from '../../contracts/messages/parse-message.js';
import type { ModelDecision } from '../../contracts/models/decision.js';
import type { ToolCallReport } from '../execution/dispatch.js';
import { ASK_REQUEST_KIND, MAX_ASK_CONTEXT } from './ask-user.js';

interface EvidenceSource {
  readonly reports: readonly ToolCallReport[];
  readonly history: readonly Message[];
}

export interface OutcomeEvidence {
  readonly tool: McpToolRef;
  readonly call: ToolCall;
  readonly result: ToolResultMessage;
}

/**
 * `true` proves the goal of the run's prompt; it is not enough once the user has written again during the run.
 * Without proof the host chooses what happens next: `false` ends the run, `unfinished` lets it do the missing work, and
 * `uncertain` lets it only read or ask. Both are bounded and stay in the same run (continuation.ts).
 */
export type OutcomeVerdict = boolean | 'covers_later_messages' | 'unfinished' | 'uncertain';
/**
 * A host-supplied, synchronous receipt check for one run. Never redispatch to obtain proof.
 * `later` holds the user messages after the run's prompt (steering and answers to questions), which can add or change
 * the goal. A check that has judged them returns `covers_later_messages`; one that ignores them cannot confirm the run.
 */
export type OutcomeVerifier = (evidence: readonly OutcomeEvidence[], later: readonly Message[]) => OutcomeVerdict;
/** Return a trusted, user-facing answer only for a fully exhausted stable lookup. */
export type ExhaustedRead = (prior: OutcomeEvidence, latest: OutcomeEvidence) => string | undefined;
export const UNVERIFIED = 'unverified_outcome';

function confirmed(report: ToolCallReport | undefined): McpToolRef | undefined {
  return report?.status === 'succeeded' && report.dispatchState === 'sent_or_unknown' ? report.tool : undefined;
}

function evidenceFor(state: EvidenceSource): OutcomeEvidence[] {
  const reports = new Map(state.reports.map(r => [r.id, r]));
  const calls = new Map<string, ToolCall>();
  const evidence: OutcomeEvidence[] = [];
  for (const message of state.history) {
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) calls.set(call.id, call);
    if (message.role !== 'tool' || message.outcome !== 'success') continue;
    const tool = confirmed(reports.get(message.toolCallId));
    const call = calls.get(message.toolCallId);
    if (tool && call) evidence.push({ tool, call, result: message });
  }
  return evidence;
}

/** The run whose outcome is judged: its trusted start and the state of its loop. */
interface VerifiedRun {
  readonly input: {
    readonly verifyOutcome?: OutcomeVerifier | undefined;
    readonly contextStartMessageId?: MessageId;
    readonly history: { readonly messages: readonly Message[] };
  };
  readonly state: EvidenceSource;
}

/** By position, not by run ownership: an answer to a question is stored without the run's ID. */
export function laterMessages({ input, state }: VerifiedRun): Message[] {
  const prompt = input.contextStartMessageId ?? input.history.messages.at(-1)?.id;
  return state.history.slice(state.history.findIndex(message => message.id === prompt) + 1).filter(message => message.role === 'user');
}

export type Judgement = 'proven' | 'unproven' | 'unfinished' | 'uncertain';

/** Asks the host once per answer. No evidence never proves anything; a check that throws confirms nothing. */
export function judgeOutcome(run: VerifiedRun): Judgement {
  const verify = run.input.verifyOutcome;
  if (verify === undefined) return 'proven';
  try {
    const evidence = evidenceFor(run.state);
    const later = laterMessages(run);
    const verdict = verify(evidence, later);
    // An unknown remote effect must be read back before more work, whatever the host still misses.
    if (verdict === 'unfinished') return run.state.reports.some(report => report.status === 'unknown') ? 'uncertain' : verdict;
    if (verdict === 'uncertain') return verdict;
    const covered = verdict === 'covers_later_messages' || (verdict === true && later.length === 0);
    return covered && evidence.length > 0 ? 'proven' : 'unproven';
  } catch {
    return 'unproven';
  }
}

// Wording: viper-ui hides a message that names a limit next to "ketik lanjut" behind its limit card, so avoid both here.
const UNVERIFIED_NOTE = 'Catatan: hasil tindakan belum terverifikasi.';
const SUMMARY_NOTE = `${UNVERIFIED_NOTE} Ringkasan berikut bisa keliru. Periksa statusnya sebelum mengulang tindakan.\n\n`;

/** Replaces a claim without proof; the marker makes the run partial, also after a restart. */
export function unverifiedContent(): readonly unknown[] {
  return [{ type: 'json', data: { viperRunNotice: UNVERIFIED } },
    { type: 'text', text: 'Hasil tindakan belum dapat diverifikasi. Periksa statusnya sebelum mencoba lagi.' }];
}

type Content = AssistantMessage['content'];

function rewritten(answer: AssistantMessage, content: readonly unknown[]): AssistantMessage {
  const message = parseMessage({ id: answer.id, role: 'assistant', content });
  if (message.role !== 'assistant') throw new Error('Expected assistant notice');
  return message;
}

function noted(block: Content[number]): unknown {
  if (block.type === 'text') return { ...block, text: `${UNVERIFIED_NOTE}\n\n${block.text}` };
  if (block.type !== 'json' || block.data === null || typeof block.data !== 'object' || !('kind' in block.data)
    || block.data.kind !== ASK_REQUEST_KIND) return block;
  const context = 'context' in block.data ? ` ${String(block.data.context)}` : '';
  return { ...block, data: { ...block.data, context: `${UNVERIFIED_NOTE}${context}`.slice(0, MAX_ASK_CONTEXT).trim() } };
}

/** A closing answer is `[limit marker, ...summary, continue hint]` (model-step.ts closeDecision). */
function closingContent(content: Content, closing: 'limit' | 'uncertain'): readonly unknown[] {
  const note = { type: 'text', text: SUMMARY_NOTE };
  if (closing === 'limit') return [...content.slice(0, 1), note, ...content.slice(1)];
  return [...unverifiedContent().slice(0, 1), note, ...content.slice(1, -1)];
}

type Answer = Exclude<ModelDecision, { kind: 'tool_calls' }>;
export interface CheckedAnswer { readonly assistant: AssistantMessage; readonly decision: Answer }

/**
 * Checks a run-ending answer before message_appended, so a crash before run_stopped cannot expose the original.
 * Without proof a final answer is replaced (its marker makes the run partial). A closing summary and a question never
 * complete the run and the user needs their content, so they are kept behind a notice. An `uncertain` closing summary
 * also loses its limit marker and continue hint: a host that continues limits by itself could repeat the action.
 */
export function checkedAnswer(judgement: Judgement, answer: AssistantMessage, decision: Answer, closing: false | 'limit' | 'uncertain'): CheckedAnswer {
  if (judgement === 'proven') return { assistant: answer, decision };
  if (decision.kind === 'needs_input') {
    return { assistant: rewritten(answer, answer.content.map(noted)),
      decision: { ...decision, question: `${UNVERIFIED_NOTE}\n\n${decision.question}` } };
  }
  const assistant = rewritten(answer, closing === false ? unverifiedContent() : closingContent(answer.content, closing));
  return { assistant, decision: { ...decision, content: assistant.content } };
}
