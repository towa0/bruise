import type { BaselineEntry } from '../baseline/index.js';
import { PRESETS, type FaultKind } from '../core/index.js';
import { findingId } from '../orchestrator/findings.js';
import { suggestionsStatus } from '../orchestrator/suggest.js';
import { perFaultRunMs, perMutantMs } from '../timings/index.js';
import {
  exitCodeOf,
  LEVELS,
  type ExitOptions,
  type Finding,
  type FindingGroup,
  type IgnoredFinding,
  type Item,
  type PhaseReport,
  type RunResult,
} from '../orchestrator/index.js';

/** Bumped on any change that removes, renames or retypes a field; adding a field keeps the version. */
export const SCHEMA_VERSION = 1;

export interface JsonSuggestion {
  readonly groupId: string;
  readonly status: 'verified' | 'rejected' | 'refused' | 'not-attempted';
  /** The ids of the findings this speaks for; for a verified test, the ones it kills. */
  readonly mutantIds: readonly string[];
  /** The mutants the test kills; empty unless verified. */
  readonly killedMutantIds: readonly string[];
  /** For a verified test, the other mutants of its group that it does not kill; otherwise every mutant of the entry. */
  readonly unkilledMutantIds: readonly string[];
  /** Why the verified test leaves those mutants alone; empty unless verified. */
  readonly unkilled: readonly { readonly mutantIds: readonly string[]; readonly status: 'rejected' | 'refused' | 'not-attempted'; readonly reason: string; readonly detail: string | null }[];
  readonly file: string;
  readonly testName: string | null;
  /** The suggestion file; null unless verified. */
  readonly path: string | null;
  /** Where to copy it; null unless verified. */
  readonly applyTo: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
}

export interface JsonSuggestionSummary {
  /** Entries of suggestions by status. */
  readonly verified: number;
  readonly rejected: number;
  readonly refused: number;
  readonly notAttempted: number;
  readonly budgetMs: number;
  readonly spentMs: number;
}

export interface JsonFinding {
  /** Present only with --suggest: what suggestions[].mutantIds refers to. */
  readonly id?: string;
  readonly source: Finding['source'];
  readonly kind: Finding['kind'];
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly functionName: string | null;
  readonly message: string;
  /** The id of the finding group a mutation finding is in; null for a fault, an invalid-ignore and an ignored finding. */
  readonly groupId: string | null;
  readonly severity: { readonly score: number; readonly level: Finding['severity']['level']; readonly base: number; readonly prior: number };
  readonly mutation: {
    readonly mutatorName: string;
    readonly replacement: string;
    readonly status: string;
    readonly endLine: number;
    readonly endColumn: number;
    readonly coveredBy: readonly string[];
    readonly statement: string | null;
  } | null;
  readonly fault: {
    readonly kind: FaultKind;
    readonly verdict: string;
    readonly path: 'fetch' | 'http';
    readonly tests: readonly string[];
    /** The changed functions that put the faulted calls in scope, as "file function": the site's own function when the call itself changed, else the changed callers a wrapper was reached through. */
    readonly reachedFrom: readonly string[];
    /** Changed functions that also reach the site, but through none of the faulted tests. */
    readonly notFaultedFrom: readonly string[];
  } | null;
}

export interface JsonFindingGroup {
  readonly id: string;
  readonly file: string;
  /** Where the mutant the example comes from is. */
  readonly line: number;
  readonly column: number;
  readonly kind: FindingGroup['kind'];
  /** The highest severity of its members. */
  readonly severity: JsonFinding['severity'];
  /** How many findings carry this group's id. */
  readonly count: number;
  readonly mutators: readonly string[];
  readonly example: string;
  /** The span that covers every member's mutated code; the end column is exclusive. */
  readonly range: { readonly startLine: number; readonly startColumn: number; readonly endLine: number; readonly endColumn: number };
}

export interface JsonIgnoredFinding extends JsonFinding {
  readonly ignoredBy: IgnoredFinding['by'];
  readonly ignoreReason: string | null;
}

export type JsonBaselineEntry =
  | {
      readonly source: 'mutation';
      readonly file: string;
      readonly mutator: string;
      readonly replacement: string;
      readonly statement: string;
      readonly reason: string | null;
    }
  | { readonly source: 'fault'; readonly file: string; readonly function: string | null; readonly kind: string; readonly reason: string | null };

export interface JsonBaseline {
  readonly file: string;
  readonly present: boolean;
  readonly entries: number;
  readonly stale: readonly JsonBaselineEntry[];
  readonly notEvaluated: readonly JsonBaselineEntry[];
}

export interface JsonItem {
  readonly source: Item['source'];
  readonly file: string;
  readonly line: number | null;
  readonly reason: string;
  /** The fault kind the item is about; null when it applies to every kind or is not about a fault. */
  readonly faultKind: FaultKind | null;
}

export interface JsonPhase {
  /** suggestions only with --suggest, and not part of the run's status. */
  readonly name: PhaseReport['name'] | 'suggestions';
  readonly status: PhaseReport['status'];
  readonly statusReason: string | null;
  /** The full error of a failed phase, such as its stack; null otherwise. */
  readonly detail: string | null;
  readonly budgetMs: number;
  readonly spentMs: number;
  /** Where the phase's time went; null when the phase did not run or failed before reporting it. */
  readonly timings: JsonMutationTimings | JsonFaultTimings | null;
}

export interface JsonMutationTimings {
  readonly batchesStarted: number;
  /** From launching Stryker to the end of its dry run, over the batches that got that far. */
  readonly strykerStartMs: number;
  readonly dryRunNetMs: number;
  readonly mutantsMs: number;
  readonly mutantsRun: number;
  readonly msPerMutant: number | null;
}

export interface JsonFaultTimings {
  readonly discoveryMs: number | null;
  readonly faultRuns: number;
  readonly faultRunsMs: number;
  readonly msPerFaultRun: number | null;
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : Math.round(value);
}

function phaseTimings(timings: PhaseReport['timings']): JsonPhase['timings'] {
  if (timings === undefined) return null;
  if ('mutantsRun' in timings) {
    const { batchesStarted, strykerStartMs, dryRunNetMs, mutantsMs, mutantsRun } = timings;
    return { batchesStarted, strykerStartMs, dryRunNetMs, mutantsMs, mutantsRun, msPerMutant: roundOrNull(perMutantMs(timings)) };
  }
  const { discoveryMs, faultRuns, faultRunsMs } = timings;
  return { discoveryMs, faultRuns, faultRunsMs, msPerFaultRun: roundOrNull(perFaultRunMs(timings)) };
}

export interface JsonCoverage {
  readonly checked: { readonly mutants: number; readonly invalidMutants: number; readonly callSites: number };
  /** Mutants that could not run, each with "compile error: " or "runtime error: " and the first error line. */
  readonly invalid: readonly JsonItem[];
  /** True when at least one valid mutant ran, so the invalid mutants are listed but are not a gap and do not make the run partial. */
  readonly invalidExcluded: boolean;
  /** Per file, mutants generated but never tested before the budget ran out; mutants is null for a file never planned. */
  readonly notTested: readonly { readonly file: string; readonly mutants: number | null }[];
  readonly skipped: readonly JsonItem[];
  readonly inconclusive: readonly JsonItem[];
  readonly conflicts: readonly { readonly testFile: string; readonly patched: readonly string[] }[];
  /** Every faulted call site and kind that got a verdict, handled or a finding, by location. */
  readonly faultSites: readonly JsonFaultSite[];
}

export interface JsonFaultSite {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly functionName: string | null;
  readonly faultKind: FaultKind;
  readonly verdict: string;
  /** handled: the fault did not escape, which does not judge the fallback; finding: the verdict is a finding, ignored or not. */
  readonly outcome: 'handled' | 'finding';
  readonly findingKind: string | null;
  readonly reason: string;
  /** The evidence in a few words, such as "threw at src/a.ts:31". */
  readonly summary: string;
  readonly path: 'fetch' | 'http';
  readonly tests: readonly string[];
  readonly reachedFrom: readonly string[];
}

export interface JsonReport {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly status: RunResult['status'];
  /** Why the run is inconclusive or nothing-checkable; null otherwise. */
  readonly statusReason: string | null;
  readonly exitCode: number;
  /** Whether the exit code was computed with --strict, under which a partial run also exits 2. */
  readonly strict: boolean;
  readonly error: string | null;
  readonly level: RunResult['level'];
  readonly preset: { readonly name: string; readonly budgetMs: number; readonly mutationShare: number };
  readonly budgetMs: number;
  readonly spentMs: number;
  readonly seed: number;
  readonly git: { readonly base: string; readonly mergeBase: string; readonly head: string; readonly dirty: boolean } | null;
  readonly scope: {
    readonly mode: 'diff' | 'test-only';
    readonly changedSourceFiles: readonly string[];
    readonly changedTestFiles: readonly string[];
    readonly boundaryFiles: readonly string[];
    readonly ignoredFiles: readonly { readonly file: string; readonly reason: string }[];
    readonly notes: readonly { readonly file: string; readonly line: number; readonly message: string }[];
  } | null;
  readonly phases: readonly JsonPhase[];
  readonly findings: readonly JsonFinding[];
  /** The mutation findings grouped by statement, most severe first; a group of one included. */
  readonly findingGroups: readonly JsonFindingGroup[];
  /** Findings the baseline or an inline comment set aside; they do not count toward the exit code. */
  readonly ignored: readonly JsonIgnoredFinding[];
  readonly baseline: JsonBaseline | null;
  /** What was checked, and everything in scope that was not, each with its reason. */
  readonly coverage: JsonCoverage;
  /** Present only with --suggest, as is suggestionSummary. */
  readonly suggestions?: readonly JsonSuggestion[];
  readonly suggestionSummary?: JsonSuggestionSummary;
}

function suggestionFields(report: NonNullable<RunResult['suggestions']>): Required<Pick<JsonReport, 'suggestions' | 'suggestionSummary'>> {
  const count = (status: JsonSuggestion['status']): number => report.entries.filter((entry) => entry.status === status).length;
  return {
    suggestions: report.entries.map(({ groupId, status, mutantIds, notKilled, file, testName, path, applyTo, reason, detail }) => ({
      groupId,
      status,
      mutantIds: [...mutantIds],
      killedMutantIds: status === 'verified' ? [...mutantIds] : [],
      unkilledMutantIds: status === 'verified' ? (notKilled ?? []).flatMap((left) => left.mutantIds) : [...mutantIds],
      unkilled: (notKilled ?? []).map(({ mutantIds: ids, status: why, reason: text, detail: more }) => ({ mutantIds: [...ids], status: why, reason: text, detail: more })),
      file,
      testName,
      path,
      applyTo,
      reason,
      detail,
    })),
    suggestionSummary: {
      verified: count('verified'),
      rejected: count('rejected'),
      refused: count('refused'),
      notAttempted: count('not-attempted'),
      budgetMs: Math.round(report.budgetMs),
      spentMs: Math.round(report.spentMs),
    },
  };
}

/** The slice of the suggestions beside the run's phases, once any survivor was tried or turned away. */
function suggestionsPhase({ suggestions }: RunResult): JsonPhase[] {
  if (suggestions === undefined || suggestions.entries.length === 0) return [];
  return [
    {
      name: 'suggestions',
      status: suggestionsStatus(suggestions),
      statusReason: null,
      detail: null,
      budgetMs: Math.round(suggestions.budgetMs),
      spentMs: Math.round(suggestions.spentMs),
      timings: null,
    },
  ];
}

function severityFields({ score, level, base, prior }: Finding['severity']): JsonFinding['severity'] {
  return { score, level, base, prior };
}

function findingGroup(group: FindingGroup): JsonFindingGroup {
  const { startLine, startColumn, endLine, endColumn } = group.range;
  return {
    id: group.id,
    file: group.file,
    line: group.line,
    column: group.column,
    kind: group.kind,
    severity: severityFields(group.severity),
    count: group.members.length,
    mutators: [...group.mutators],
    example: group.example,
    range: { startLine, startColumn, endLine, endColumn },
  };
}

function finding(entry: Finding, groupId: string | null): JsonFinding {
  const { severity, mutation, fault } = entry;
  return {
    source: entry.source,
    kind: entry.kind,
    file: entry.file,
    line: entry.line,
    column: entry.column,
    functionName: entry.functionName,
    message: entry.message,
    groupId,
    severity: severityFields(severity),
    mutation:
      mutation === null
        ? null
        : {
            mutatorName: mutation.mutatorName,
            replacement: mutation.replacement,
            status: mutation.status,
            endLine: mutation.endLine,
            endColumn: mutation.endColumn,
            coveredBy: [...mutation.coveredBy],
            statement: mutation.statement,
          },
    fault:
      fault === null
        ? null
        : {
            kind: fault.kind,
            verdict: fault.verdict,
            path: fault.path,
            tests: [...fault.tests],
            reachedFrom: [...fault.reachedFrom],
            notFaultedFrom: [...fault.notFaultedFrom],
          },
  };
}

function baselineEntry(entry: BaselineEntry): JsonBaselineEntry {
  return entry.source === 'mutation'
    ? {
        source: entry.source,
        file: entry.file,
        mutator: entry.mutator,
        replacement: entry.replacement,
        statement: entry.statement,
        reason: entry.reason,
      }
    : { source: entry.source, file: entry.file, function: entry.function, kind: entry.kind, reason: entry.reason };
}

function item(entry: Item): JsonItem {
  return { source: entry.source, file: entry.file, line: entry.line, reason: entry.reason, faultKind: entry.faultKind ?? null };
}

/** The versioned report, built field by field so that a change to the internal types cannot reshape it unnoticed. */
export function toJsonReport(result: RunResult, options: ExitOptions = {}): JsonReport {
  const preset = PRESETS[LEVELS[result.level]];
  const { git, scope, checked } = result;
  const groupIds = new Map(result.findingGroups.flatMap((group) => group.members.map((member) => [member, group.id] as const)));
  return {
    schemaVersion: SCHEMA_VERSION,
    status: result.status,
    statusReason: result.statusReason,
    exitCode: exitCodeOf(result, options),
    strict: options.strict === true,
    error: result.error,
    level: result.level,
    preset: { name: preset.name, budgetMs: preset.budgetMs, mutationShare: preset.mutationShare },
    budgetMs: Math.round(result.budgetMs),
    spentMs: Math.round(result.spentMs),
    seed: result.seed,
    git: git === null ? null : { base: git.base, mergeBase: git.mergeBase, head: git.head, dirty: git.dirty },
    scope:
      scope === null
        ? null
        : {
            mode: scope.mode,
            changedSourceFiles: [...scope.changedSourceFiles],
            changedTestFiles: [...scope.changedTestFiles],
            boundaryFiles: [...scope.boundaryFiles],
            ignoredFiles: scope.ignoredFiles.map(({ file, reason }) => ({ file, reason })),
            notes: scope.notes.map(({ file, line, message }) => ({ file, line, message })),
          },
    phases: [
      ...result.phases.map(({ name, status, statusReason, detail, budgetMs, spentMs, timings }): JsonPhase => ({
        name,
        status,
        statusReason,
        detail: detail ?? null,
        budgetMs: Math.round(budgetMs),
        spentMs: Math.round(spentMs),
        timings: phaseTimings(timings),
      })),
      ...suggestionsPhase(result),
    ],
    findings: result.findings.map((entry) => ({
      ...(result.suggestions === undefined ? {} : { id: findingId(entry) }),
      ...finding(entry, groupIds.get(entry) ?? null),
    })),
    findingGroups: result.findingGroups.map(findingGroup),
    ignored: result.ignored.map((entry) => ({ ...finding(entry.finding, null), ignoredBy: entry.by, ignoreReason: entry.reason })),
    baseline:
      result.baseline === null
        ? null
        : {
            file: result.baseline.file,
            present: result.baseline.present,
            entries: result.baseline.entries,
            stale: result.baseline.stale.map(baselineEntry),
            notEvaluated: result.baseline.notEvaluated.map(baselineEntry),
          },
    coverage: {
      checked: { mutants: checked.mutants, invalidMutants: checked.invalidMutants, callSites: checked.callSites },
      invalid: result.invalid.map(item),
      invalidExcluded: result.invalidExcluded,
      notTested: result.notTested.map(({ file, mutants }) => ({ file, mutants })),
      skipped: result.skipped.map(item),
      inconclusive: result.inconclusive.map(item),
      conflicts: result.conflicts.map(({ testFile, patched }) => ({ testFile, patched: [...patched] })),
      faultSites: result.faultSites.map((entry) => ({
        file: entry.file,
        line: entry.line,
        column: entry.column,
        functionName: entry.functionName,
        faultKind: entry.faultKind,
        verdict: entry.verdict,
        outcome: entry.outcome,
        findingKind: entry.findingKind,
        reason: entry.reason,
        summary: entry.summary,
        path: entry.path,
        tests: [...entry.tests],
        reachedFrom: [...entry.reachedFrom],
      })),
    },
    ...(result.suggestions === undefined ? {} : suggestionFields(result.suggestions)),
  };
}

export function renderJson(result: RunResult, options: ExitOptions = {}): string {
  return `${JSON.stringify(toJsonReport(result, options), null, 2)}\n`;
}
