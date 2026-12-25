import fs from 'node:fs';
import { git, type Intensity } from '../core/index.js';
import type { ProgressListener } from '../progress/events.js';
import { SUGGEST_LIMITS } from '../suggest/budget.js';
import type { SuggestRequest, SuggestResult, Suggestion, SurvivorGroup } from '../suggest/index.js';
import { writeSuggestions } from '../suggest/write.js';
import type { SuggestTimings } from '../timings/index.js';
import { findingId } from './findings.js';
import type { Finding, FindingGroup, ReportedSuggestion, SuggestionReport } from './types.js';

export interface SuggestionRequest {
  readonly targetRoot: string;
  readonly groups: readonly FindingGroup[];
  readonly intensity: Intensity;
  readonly seed: number;
  readonly now: () => number;
  readonly onProgress?: ProgressListener;
  readonly suggestTests: (request: SuggestRequest) => Promise<SuggestResult>;
}

export interface SuggestionOutcome {
  readonly report: SuggestionReport;
  /** What to remember for the next estimate; null when no group was tried. */
  readonly timings: SuggestTimings | null;
}

export function emptySuggestions(intensity: Intensity): SuggestionReport {
  return { entries: [], files: [], budgetMs: SUGGEST_LIMITS[intensity].budgetMs, spentMs: 0 };
}

/** completed, or budget-exhausted when the slice ran out before every group it could try was tried. */
export function suggestionsStatus(report: SuggestionReport): 'completed' | 'budget-exhausted' {
  const ranOut = (entry: { readonly status: string; readonly reason: string | null }): boolean => entry.status === 'not-attempted' && entry.reason === 'budget';
  return report.entries.some((entry) => ranOut(entry) || (entry.notKilled ?? []).some(ranOut)) ? 'budget-exhausted' : 'completed';
}

/** The groups of survivors, most severe first; an uncovered mutant has no test to strengthen and is left out. */
function survivorGroups(groups: readonly FindingGroup[]): SurvivorGroup[] {
  return groups
    .filter((group) => group.kind === 'survived')
    .map((group) => ({
      groupId: group.id,
      mutants: group.members.flatMap((finding) => {
        const { mutation } = finding;
        if (mutation === null) return [];
        return [
          {
            id: findingId(finding),
            file: finding.file,
            start: { line: finding.line, column: finding.column },
            end: { line: mutation.endLine, column: mutation.endColumn },
            mutatorName: mutation.mutatorName,
            replacement: mutation.replacement,
          },
        ];
      }),
    }));
}

function reported(suggestion: Suggestion, findings: ReadonlyMap<string, Finding>, path: string | null): ReportedSuggestion {
  const members = suggestion.mutantIds.flatMap((id) => findings.get(id) ?? []).toSorted((a, b) => a.line - b.line || a.column - b.column);
  return {
    ...suggestion,
    line: members[0]?.line ?? 0,
    column: members[0]?.column ?? 0,
    mutators: [...new Set(members.flatMap((finding) => finding.mutation?.mutatorName ?? []))],
    path,
  };
}

/** Suggests tests for the survivors and writes the proven files. It never fails the run: an error is a reason. */
export async function suggestForSurvivors(request: SuggestionRequest): Promise<SuggestionOutcome> {
  const groups = survivorGroups(request.groups);
  if (groups.length === 0) return { report: emptySuggestions(request.intensity), timings: null };
  const findings = new Map(request.groups.flatMap((group) => group.members.map((finding) => [findingId(finding), finding] as const)));
  const startedAt = request.now();
  try {
    const top = await git(request.targetRoot, ['rev-parse', '--show-toplevel']);
    const result = await request.suggestTests({
      repoRoot: fs.realpathSync.native(top.trim()),
      targetRoot: fs.realpathSync.native(request.targetRoot),
      groups,
      intensity: request.intensity,
      seed: request.seed,
      now: request.now,
      ...(request.onProgress === undefined ? {} : { onProgress: request.onProgress }),
    });
    const written = writeSuggestions(request.targetRoot, result.files);
    const pathOf = new Map(written.map((file) => [file.applyTo, file.path]));
    const entries = result.suggestions.map((entry) => reported(entry, findings, entry.applyTo === null ? null : (pathOf.get(entry.applyTo) ?? null)));
    const tried = new Set(result.suggestions.filter((entry) => entry.status === 'verified' || entry.status === 'rejected').map((entry) => entry.groupId));
    return {
      report: {
        entries,
        files: written.map(({ path, applyTo, text }) => ({ path, applyTo, text })),
        budgetMs: result.budgetMs,
        spentMs: result.spentMs,
      },
      timings: tried.size === 0 ? null : { groups: tried.size, totalMs: result.spentMs },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const entries = groups.map((group) =>
      reported(
        { groupId: group.groupId, status: 'rejected', mutantIds: group.mutants.map((mutant) => mutant.id), file: group.mutants[0]?.file ?? '', testName: null, applyTo: null, reason: 'runtime error', detail },
        findings,
        null,
      ),
    );
    return { report: { ...emptySuggestions(request.intensity), entries, spentMs: Math.round(request.now() - startedAt) }, timings: null };
  }
}
