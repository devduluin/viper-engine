import type { Message } from '../../contracts/messages/message.js';

const ENCODER = new TextEncoder();

export function utf8Bytes(text: string): number {
  return ENCODER.encode(text).byteLength;
}

/** UTF8 byte prefix without splitting a Unicode code point. Excerpts never fetch media references. */
export function clipUtf8(text: string, maximum: number): string {
  if (text.length * 3 <= maximum) return text;
  let end = 0; let size = 0;
  while (end < text.length) {
    const point = text.codePointAt(end)!;
    size += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4; // a lone surrogate encodes as U+FFFD: 3 bytes
    if (size > maximum) break;
    end += point < 0x10000 ? 1 : 2;
  }
  return text.slice(0, end);
}

export function messageContent(message: Message): string {
  return message.content.map(block => block.type === 'text' ? block.text : block.type === 'json' ? JSON.stringify(block.data) : `[${block.type} omitted]`).join('\n');
}

export function evidence(message: Message): string {
  const outcome = message.role === 'tool' ? ` outcome=${message.outcome}` : '';
  const calls = message.role === 'assistant' ? (message.toolCalls ?? []).map(call => call.name).join(',') : '';
  return `${message.role} id=${message.id}${outcome}${calls === '' ? '' : ` tools=${calls}`}: ${messageContent(message)}`;
}
