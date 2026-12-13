/** Versioned rendering IDs written to the context checkpoint for intra-turn compaction. */
export type IntraTurnMode = 'summary' | 'header' | 'args_only_v1';

export function isIntraTurnMode(value: unknown): value is IntraTurnMode {
  return value === 'summary' || value === 'header' || value === 'args_only_v1';
}
