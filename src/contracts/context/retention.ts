/** The profile is also the versioned rendering ID written to the checkpoint. */
export const TOOL_FACT_PROFILES = {
  facts_v1_6_256: { lines: 6, minimumBytes: 256 },
  facts_v1_6_400: { lines: 6, minimumBytes: 400 },
  facts_v1_12_256: { lines: 12, minimumBytes: 256 },
  facts_v1_12_400: { lines: 12, minimumBytes: 400 },
} as const;

export type ToolFactProfile = keyof typeof TOOL_FACT_PROFILES;
export type IntraTurnMode = ToolFactProfile | 'summary' | 'header' | 'header_v1' | 'micro_v1' | 'args_only_v1';

export function isToolFactProfile(value: unknown): value is ToolFactProfile {
  return typeof value === 'string' && Object.hasOwn(TOOL_FACT_PROFILES, value);
}

export function isIntraTurnMode(value: unknown): value is IntraTurnMode {
  return value === 'summary' || value === 'header' || value === 'header_v1' || value === 'micro_v1'
    || value === 'args_only_v1' || isToolFactProfile(value);
}
