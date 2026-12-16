import type { Intensity } from '../core/index.js';

export interface SuggestLimits {
  /** Most finding groups a run tries to suggest tests for. */
  readonly maxGroups: number;
  /** A slice of its own, on top of the level's budget. */
  readonly budgetMs: number;
}

export const SUGGEST_LIMITS: Readonly<Record<Intensity, SuggestLimits>> = {
  1: { maxGroups: 1, budgetMs: 60_000 },
  2: { maxGroups: 3, budgetMs: 120_000 },
  3: { maxGroups: 10, budgetMs: 240_000 },
};

/** What an earlier run measured. */
export interface SuggestTimings {
  readonly groups: number;
  readonly totalMs: number;
}

/** Used until a run has measured its own: a workspace copy, two probes, three Vitest runs and two Stryker runs. */
export const DEFAULT_GROUP_MS = 45_000;

/** An upper bound on the suggestion time for a number of groups; never above the slice. */
export function estimateSuggestMs(intensity: Intensity, groups: number, timings: SuggestTimings | null = null): number {
  const limits = SUGGEST_LIMITS[intensity];
  const perGroup = timings !== null && timings.groups > 0 ? timings.totalMs / timings.groups : DEFAULT_GROUP_MS;
  return Math.round(Math.min(limits.budgetMs, Math.min(groups, limits.maxGroups) * perGroup));
}
