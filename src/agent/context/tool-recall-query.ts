const ALIASES = new Map(Object.entries({
  baris: 'line', bruto: 'gross', jumlah: 'count', kredit: 'credit', kolom: 'field', koreksi: 'adjustment',
  nomor: 'number', rak: 'rack', referensi: 'reference', saldo: 'balance', segel: 'seal', selisih: 'variance',
  tiket: 'ticket', tagihan: 'invoice', galat: 'error', durasi: 'duration',
}));
const GENERIC = new Set(['amount', 'and', 'audit', 'bandingkan', 'code', 'count', 'dan', 'dengan', 'for', 'get', 'invoice', 'laporkan',
  'number', 'periksa', 'record', 'result', 'review', 'show', 'the', 'untuk', 'yang']);
const RECORD_LABELS = new Set(['account', 'asset', 'batch', 'dock', 'invoice', 'item', 'job', 'lot', 'order', 'page', 'rack', 'record', 'ticket']);
const MAX_QUERIES = 8;

export interface ToolRecordQuery { readonly record: string; readonly terms: readonly string[] }

export function recallWords(text: string): string[] {
  const words = text.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .match(/\p{L}[\p{L}\p{N}]*(?:-\d[\p{L}\p{N}-]*)?|\d+/gu) ?? [];
  return words.map(word => ALIASES.get(word) ?? word);
}

export function recordAnchors(words: readonly string[]): readonly string[] {
  const ids = new Set<string>();
  for (const [index, word] of words.entries()) {
    if (/^\p{L}+[\p{L}-]*\d+[\p{L}\p{N}-]*$/u.test(word)) ids.add(word);
    const label = words[index - 1];
    if (/^\d+$/.test(word) && label && RECORD_LABELS.has(label)) ids.add(`${label} ${word}`);
  }
  return [...ids];
}

function query(clause: string): ToolRecordQuery | undefined {
  const words = recallWords(clause);
  const records = recordAnchors(words);
  if (records.length !== 1) return undefined;
  const record = records[0]!;
  const identity = new Set(record.split(' '));
  const terms = [...new Set(words.filter(word => word.length >= 3 && !identity.has(word) && !GENERIC.has(word)))].slice(0, 8);
  return terms.length ? { record, terms } : undefined;
}

export function toolRecordQueries(text: string): readonly ToolRecordQuery[] {
  return text.slice(0, 8192).split(/[,.;!?]|\bdan\b|\band\b/i).flatMap(clause => query(clause) ?? []).slice(0, MAX_QUERIES);
}
