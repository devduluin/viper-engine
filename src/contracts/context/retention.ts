/** Versioned rendering IDs written to the context checkpoint for intra-turn compaction. */
export type IntraTurnMode = 'summary' | 'header_facts_v1' | 'header' | 'args_only_v1';

export function isIntraTurnMode(value: unknown): value is IntraTurnMode {
  return value === 'summary' || value === 'header_facts_v1' || value === 'header' || value === 'args_only_v1';
}
