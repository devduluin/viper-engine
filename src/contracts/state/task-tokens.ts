/** Persisted run tree accounting; the root run owns the ceiling. */
export type TaskTokenCommit = 'work' | 'closing' | 'settle';

export interface TaskTokenUsage {
  readonly root: boolean;
  readonly closing: boolean;
  readonly remaining: number;
  readonly workRemaining: number;
}
