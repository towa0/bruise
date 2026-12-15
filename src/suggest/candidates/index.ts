import { seededOrder } from '../../core/seeded.js';
import type { Candidate, CandidateContext, CandidateGenerator } from '../types.js';
import { boundaries } from './boundaries.js';
import { defaults } from './defaults.js';
import { existingCalls } from './existing-calls.js';

export { boundaries, defaults, existingCalls };

export const GENERATORS: readonly CandidateGenerator[] = [existingCalls, boundaries, defaults];

/** Most candidates tried for one mutant. */
export const MAX_CANDIDATES = 24;

export function candidateKey(candidate: Candidate): string {
  return JSON.stringify(candidate.args.map((arg) => (arg === undefined ? { undefined: true } : arg)));
}

/**
 * The candidates for a mutant, most promising first and without repeats. Candidates of equal rank are ordered by the
 * seed, or by their text without one, so the same seed and repository always give the same list.
 */
export function generateCandidates(
  base: Omit<CandidateContext, 'known'>,
  seed?: number,
  generators: readonly CandidateGenerator[] = GENERATORS,
): Candidate[] {
  let known: readonly Candidate[] = [];
  for (const generator of generators) known = [...known, ...generator.generate({ ...base, known })];
  const order = seededOrder(seed);
  const unique = new Map<string, Candidate>();
  for (const candidate of known) {
    const key = candidateKey(candidate);
    const kept = unique.get(key);
    if (kept === undefined || candidate.rank < kept.rank) unique.set(key, candidate);
  }
  return [...unique.entries()]
    .sort(([keyA, a], [keyB, b]) => a.rank - b.rank || order(keyA, keyB))
    .slice(0, MAX_CANDIDATES)
    .map(([, candidate]) => candidate);
}
