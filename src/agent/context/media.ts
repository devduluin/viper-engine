import type { ContentBlock } from '../../contracts/messages/content.js';
import type { Message } from '../../contracts/messages/message.js';

/**
 * Media in the model's view of the conversation (canonical history is never edited). Images from tools (screenshots)
 * and users reach the model natively, but only the most recent ones: every image is re-sent on every step, so older
 * ones become a short text note. A model that cannot take a block type gets the same note instead of the whole
 * conversation failing. Budgets count each media block as a fixed allowance instead of its base64 size.
 */
export const MAX_INLINE_MEDIA = 4;
/** Unseen media in the latest unread tail (e.g. parallel os_image_read batch) is delivered at least once up to this cap. */
export const MAX_UNSEEN_MEDIA = 8;
/**
 * Media is inline only in the newest messages. With a count limit alone, every new image turned the oldest kept one into a
 * note wherever it was, often 40-100 messages back, and the provider prompt cache was rewritten from there (measured
 * 2026-11-30: 4 of 5 deep prefix breaks on Claude, ~120k tokens each). Staying at 6 keeps transitions inside Anthropic's
 * 16-block history anchor lag even with multi-block adaptive thinking messages.
 */
export const MAX_MEDIA_AGE_MESSAGES = 6;
/** Conservative per-image estimate (a ~1.1 MP screenshot is ~1,500 tokens on current providers). */
export const MEDIA_TOKEN_ALLOWANCE = 1600;
export const MEDIA_BYTE_ALLOWANCE = 4096;
/** Hard ceiling per inline block (base64 characters); larger media is never sent (provider per-image maximum). */
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const originalMediaMessages = new WeakMap<Message, Message>();

/** Canonical source for a view whose media may have changed with age or model capabilities. */
export function mediaSourceMessage(message: Message): Message {
  return originalMediaMessages.get(message) ?? message;
}

export function isMedia(block: ContentBlock): block is Extract<ContentBlock, { type: 'image' | 'audio' }> {
  return block.type === 'image' || block.type === 'audio';
}

const NOTES = {
  older: `omitted from context: no longer visible (only the ${MAX_INLINE_MEDIA} most recent images of the last ${MAX_MEDIA_AGE_MESSAGES} messages stay visible; up to ${MAX_UNSEEN_MEDIA} in the latest unread batch). Do NOT describe or claim visual contents of this omitted image without reading/capturing it again.`,
  unsupported: 'omitted: the current model does not accept this input. Use the text description in this result.',
  oversize: 'omitted: larger than the per-image limit. Capture a smaller region (selector, no fullPage).',
} as const;

function note(block: ContentBlock, reason: keyof typeof NOTES): ContentBlock {
  return { type: 'text', text: `[${block.type === 'audio' ? 'Audio' : 'Image'} ${NOTES[reason]}]` };
}

const oversize = (block: Extract<ContentBlock, { type: 'image' | 'audio' }>) => block.source.kind === 'inline' && block.source.data.length > MAX_MEDIA_BYTES;

/**
 * Messages the model has not answered yet: everything after the last assistant message (a parallel tool batch plus any
 * steering user message appended at the step boundary). The window is bounded so that, once the model answers, an image
 * that leaves the stretched window turns into a note at most MAX_UNSEEN_TAIL_MESSAGES (+ the new step) back, still inside
 * the provider's 16-block cache anchor lag; unseen media further back in a huge batch follows the normal age rule.
 */
export const MAX_UNSEEN_TAIL_MESSAGES = 10;

function unseenTailMessages(messages: readonly Message[]): number {
  let tail = 0;
  for (let i = messages.length - 1; i >= 0 && messages[i]!.role !== 'assistant'; i--) tail++;
  return Math.min(tail, MAX_UNSEEN_TAIL_MESSAGES);
}

/** Keeps the newest MAX_INLINE_MEDIA supported media blocks of the last MAX_MEDIA_AGE_MESSAGES messages inline (and up to MAX_UNSEEN_MEDIA in an unread tail); the rest become notes. */
export function projectMedia(messages: readonly Message[], contentTypes: readonly ContentBlock['type'][]): readonly Message[] {
  let inline = 0;
  const unseen = unseenTailMessages(messages);
  const projected = [...messages].reverse().map((message, age) => {
    if (!message.content.some(isMedia)) return message;
    const withinAge = age < unseen || age < MAX_MEDIA_AGE_MESSAGES;
    const cap = age < unseen ? MAX_UNSEEN_MEDIA : MAX_INLINE_MEDIA;
    const content = [...message.content].reverse().map(block => {
      if (!isMedia(block)) return block;
      if (!contentTypes.includes(block.type)) return note(block, 'unsupported');
      if (oversize(block)) return note(block, 'oversize');
      if (withinAge && inline < cap) { inline++; return block; }
      return note(block, 'older');
    }).reverse();
    const view = { ...message, content } as Message;
    originalMediaMessages.set(view, mediaSourceMessage(message));
    return view;
  });
  return Object.freeze(projected.reverse());
}

/** Request size with each media block counted as MEDIA_BYTE_ALLOWANCE (provider image limits are separate). */
export function measuredBytes(value: unknown): number {
  let media = 0;
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (item !== null && typeof item === 'object' && 'type' in item && (item.type === 'image' || item.type === 'audio') && 'source' in item) {
      media++; return { type: item.type };
    }
    return item;
  });
  return new TextEncoder().encode(text).byteLength + media * MEDIA_BYTE_ALLOWANCE;
}
