import type { ModelToolDefinition } from '../../contracts/models/gateway.js';
import type { JsonObject } from '../../contracts/messages/json.js';
import type { Message } from '../../contracts/messages/message.js';

/**
 * Viper asks the user (PLAN-ASK-USER.md). The model calls this native tool; the engine never dispatches it. A valid call
 * becomes a `needs_input` decision: the run stops in `waiting_for_input` (durable: survives reloads and restarts) and the
 * question is stored as an assistant message with a text block (for the model and text-only channels) and a json block
 * (`viper_ask_user_v1`) with the structured request for the UI. The answer arrives through the existing run input API
 * as a user message with an `ask_user_answer` json block, validated against the open request.
 */
export const ASK_USER = 'viper_ask_user';
export const ASK_REQUEST_KIND = 'viper_ask_user_v1';
export const ASK_ANSWER_KIND = 'ask_user_answer';
/** Questions per run; further calls are answered with an error so the model decides itself. */
export const MAX_QUESTIONS_PER_RUN = 3;
export const MAX_ASK_CONTEXT = 500;

export interface AskOption { readonly id: string; readonly label: string; readonly description?: string; readonly recommended?: boolean }
export interface AskRequest {
  readonly question: string;
  readonly header?: string;
  readonly options: readonly AskOption[];
  readonly multiSelect: boolean;
  readonly allowFreeText: boolean;
  readonly context?: string;
}


export const ASK_USER_TOOL: ModelToolDefinition = Object.freeze({
  name: ASK_USER,
  // Sent on every call (cached), so kept short. The rules: ask only for ambiguity with different outcomes, real trade-offs,
  // or an unclear target of a hard-to-undo action; not when a default is sensible or the answer can be looked up.
  description: 'Ask the user ONE question and wait. Only when: ambiguous with different outcomes, real trade-offs, or unclear target '
    + 'of a hard-to-undo action (delete, deploy, send, production). Not when a sensible default exists or you can look it up. '
    + 'Call it alone; recommended option first.',
  inputSchema: Object.freeze({
    type: 'object', additionalProperties: false, required: ['question'],
    properties: {
      question: { type: 'string', maxLength: 300 },
      header: { type: 'string', maxLength: 24, description: 'Short chip label' },
      options: { type: 'array', minItems: 2, maxItems: 6, items: { type: 'object', additionalProperties: false, required: ['id', 'label'],
        properties: { id: { type: 'string', maxLength: 32 }, label: { type: 'string', maxLength: 60 },
          description: { type: 'string', maxLength: 200 }, recommended: { type: 'boolean', description: 'One; several only with multiSelect' } } } },
      multiSelect: { type: 'boolean' },
      allowFreeText: { type: 'boolean', description: 'Default true' },
      context: { type: 'string', maxLength: MAX_ASK_CONTEXT, description: 'Why you ask' },
    },
  }) as JsonObject,
}) as ModelToolDefinition;

const isText = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.trim().length >= min && value.length <= max;

function parseOption(value: unknown): AskOption | string {
  const item = value as Record<string, unknown> | null;
  if (!item || typeof item !== 'object' || !isText(item.id, 1, 32) || !isText(item.label, 1, 60)) return 'each option needs an id (1-32) and a label (1-60)';
  if (item.description !== undefined && !isText(item.description, 1, 200)) return 'option description must be 1-200 characters';
  return { id: item.id.trim(), label: item.label.trim(), ...(isText(item.description, 1, 200) ? { description: item.description.trim() } : {}),
    ...(item.recommended === true ? { recommended: true } : {}) };
}

function parseOptions(value: unknown): readonly AskOption[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length < 2 || value.length > 6) return 'options must be 2-6 items';
  const options = value.map(parseOption);
  const error = options.find((option): option is string => typeof option === 'string');
  if (error !== undefined) return error;
  const valid = options as AskOption[];
  if (new Set(valid.map(option => option.id)).size !== valid.length) return 'option ids must be unique';
  return valid;
}

/** Optional short texts: absent, or within their limits. */
function optionalTexts(args: JsonObject): { header?: string; context?: string } | string {
  const header = args['header'], context = args['context'];
  if (header !== undefined && !isText(header, 1, 24)) return 'header must be 1-24 characters';
  if (context !== undefined && !isText(context, 1, MAX_ASK_CONTEXT)) return `context must be 1-${MAX_ASK_CONTEXT} characters`;
  return { ...(typeof header === 'string' ? { header: header.trim() } : {}), ...(typeof context === 'string' ? { context: context.trim() } : {}) };
}

/** The structured request, or the reason it is invalid (sent back to the model as the tool error). */
export function parseAskRequest(args: JsonObject): AskRequest | string {
  if (!isText(args['question'], 1, 300)) return 'question must be 1-300 characters';
  const texts = optionalTexts(args);
  if (typeof texts === 'string') return texts;
  const options = parseOptions(args['options']);
  if (typeof options === 'string') return options;
  const allowFreeText = args['allowFreeText'] !== false;
  if (options.length === 0 && !allowFreeText) return 'without options the user must be allowed to type an answer';
  const multiSelect = args['multiSelect'] === true && options.length > 0;
  return { question: String(args['question']).trim(), ...texts, options: multiSelect ? options : firstRecommendedOnly(options), multiSelect, allowFreeText };
}

/**
 * Several recommended options suit a multi-select question (the recommended set). For a single choice only the first
 * recommendation is kept instead of refusing the question: a cosmetic slip must not cost the model a retry.
 */
function firstRecommendedOnly(options: readonly AskOption[]): readonly AskOption[] {
  const first = options.findIndex(option => option.recommended);
  return options.map((option, index) => {
    if (!option.recommended || index === first) return option;
    const { recommended: _dropped, ...rest } = option;
    return rest;
  });
}

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

const jsonBlock = (message: Message, kind: string): JsonObject | undefined => {
  for (const block of message.content) if (block.type === 'json' && isObject(block.data) && block.data['kind'] === kind) return block.data;
  return undefined;
};

/** The open structured request carried by an assistant message, if any. */
export function askRequestOf(message: Message | undefined): AskRequest | undefined {
  if (message?.role !== 'assistant') return undefined;
  const data = jsonBlock(message, ASK_REQUEST_KIND);
  if (data === undefined) return undefined;
  const parsed = parseAskRequest(data);
  return typeof parsed === 'string' ? undefined : parsed;
}

/** Count questions issued by this run regardless of how the user responded. */
export function countAskRequests(history: readonly Message[], runMessageIds?: readonly Message['id'][]): number {
  const ids = runMessageIds === undefined ? undefined : new Set(runMessageIds);
  return history.filter(message => (ids === undefined || ids.has(message.id)) && askRequestOf(message) !== undefined).length;
}

/** Why an answer does not fit the open request, or undefined when it does. */
export function answerProblem(request: AskRequest, answer: Message): string | undefined {
  const data = jsonBlock(answer, ASK_ANSWER_KIND);
  if (data === undefined) return request.allowFreeText ? undefined : plainSelectionProblem(request, answer);
  const selected = data['selected'];
  const selection = selectionProblem(request, selected);
  if (selection !== undefined) return selection;
  const typed = typedAnswer(request, data['freeText']);
  if (typeof typed !== 'boolean') return typed;
  return (selected as unknown[]).length === 0 && !typed ? 'choose an option or type an answer' : undefined;
}

/** Text-only clients can still choose by number, ID or an unambiguous exact label. */
function plainSelectionProblem(request: AskRequest, answer: Message): string | undefined {
  const text = answer.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim();
  const named = request.options.filter(option => option.id === text || option.label === text);
  if (named.length === 1) return undefined;
  if (!/^\d+(?:\s*,\s*\d+)*$/.test(text)) return 'choose an offered option without free text';
  const selected = [...new Set(text.split(',').map(number => request.options[Number(number) - 1]?.id))];
  if (selected.includes(undefined)) return 'selected contains an option that was not offered';
  return selectionProblem(request, selected);
}

function selectionProblem(request: AskRequest, selected: unknown): string | undefined {
  if (!Array.isArray(selected) || selected.some(id => typeof id !== 'string')) return 'selected must be a list of option ids';
  const ids = new Set(request.options.map(option => option.id));
  if (selected.some(id => !ids.has(String(id)))) return 'selected contains an option that was not offered';
  return !request.multiSelect && selected.length > 1 ? 'only one option may be selected' : undefined;
}

/** Whether a non-empty typed answer was given, or why the typed part is invalid. */
function typedAnswer(request: AskRequest, freeText: unknown): boolean | string {
  if (freeText === undefined) return false;
  if (typeof freeText !== 'string' || freeText.length > 4000) return 'freeText must be text up to 4000 characters';
  const given = freeText.trim().length > 0;
  return given && !request.allowFreeText ? 'a typed answer is not allowed for this question' : given;
}
