import type { BaselineEntry } from '../baseline/file.js';
import type { FaultFindingKind, FaultKind, FaultVerdictKind, Intensity, MutantStatus } from '../core/index.js';
import type { IgnoredFile, ScopeNote } from '../diff-scoper/index.js';
import type { FileConflict } from '../fault-run/index.js';
import type { FindingKind, MutationFindingKind, Severity } from '../severity/index.js';
import type { NotKilled, SuggestionStatus } from '../suggest/index.js';
import type { FaultTimings, MutationTimings } from '../timings/index.js';

export type Level = 'poke' | 'prod' | 'shake';

export const LEVELS: Readonly<Record<Level, Intensity>> = { poke: 1, prod: 2, shake: 3 };

export type PhaseName = 'mutation' | 'faults';

/** not-run means the phase had nothing in scope; every other status other than completed leaves evidence missing. */
export type PhaseStatus = 'completed' | 'budget-exhausted' | 'inconclusive' | 'error' | 'not-run';

export interface PhaseReport {
  readonly name: PhaseName;
  readonly status: PhaseStatus;
  readonly statusReason: string | null;
  /** The full error of a failed phase, such as its stack; the reason holds its first line. */
  readonly detail?: string;
  readonly budgetMs: number;
  readonly spentMs: number;
  /** Where the phase's time went; absent when the phase did not run or failed before reporting it. */
  readonly timings?: MutationTimings | FaultTimings;
}

export type FindingSource = 'mutation' | 'fault';

export interface MutationDetail {
  readonly mutatorName: string;
  readonly replacement: string;
  readonly status: MutantStatus;
  readonly endLine: number;
  readonly endColumn: number;
  readonly coveredBy: readonly string[];
  /** Hash of the normalized source of the innermost statement around the mutant; null when none was found. */
  readonly statement: string | null;
  /** The named path around that statement, and how many identical ones it holds; filled in with the baseline. */
  readonly scope?: string;
  readonly count?: number;
  /** Why a baseline entry for this statement does not hide the finding; also part of its message. */
  readonly baselineNote?: string;
}

export interface FaultDetail {
  readonly kind: FaultKind;
  readonly verdict: FaultVerdictKind;
  readonly path: 'fetch' | 'http';
  readonly tests: readonly string[];
  /** The changed functions that put the faulted calls in scope, as "file function": the site's own function when the call itself changed, else the changed callers a wrapper was reached through. */
  readonly reachedFrom: readonly string[];
  /** Changed functions that also reach the site, but through none of the faulted tests. */
  readonly notFaultedFrom: readonly string[];
  /** The statement around the call, as on a mutation finding; absent where the source is not parsed. Not in the JSON report. */
  readonly statement?: string;
  readonly scope?: string;
  readonly count?: number;
}

export interface Finding {
  readonly source: FindingSource;
  readonly kind: FindingKind;
  /** Repo-relative path with forward slashes. */
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly functionName: string | null;
  readonly message: string;
  readonly severity: Severity;
  readonly mutation: MutationDetail | null;
  readonly fault: FaultDetail | null;
}

/** One-based lines and columns; the end column is exclusive. */
export interface LocationRange {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

/** The mutation findings of one kind in one statement, which the reports list as one. */
export interface FindingGroup {
  /** "file:line:column:kind", from where the statement starts. */
  readonly id: string;
  readonly file: string;
  /** Where the mutant the example comes from is, which in a long statement is not where the statement starts. */
  readonly line: number;
  readonly column: number;
  readonly kind: MutationFindingKind;
  /** The highest severity of its members. */
  readonly severity: Severity;
  readonly mutators: readonly string[];
  /** The replacement of the mutant at line and column. */
  readonly example: string;
  /** The smallest span that covers every member's mutated code. */
  readonly range: LocationRange;
  /** The same objects as in the run's findings, by location. */
  readonly members: readonly Finding[];
}

/**
 * A call site and fault kind that got a verdict. handled: the fault did not escape, which says nothing
 * of whether the fallback the code chose is right; finding: the verdict is a finding, ignored or not.
 */
export interface FaultSite {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly functionName: string | null;
  readonly faultKind: FaultKind;
  readonly verdict: FaultVerdictKind;
  readonly outcome: 'handled' | 'finding';
  readonly findingKind: FaultFindingKind | null;
  readonly reason: string;
  /** The evidence in a few words, such as "threw at src/a.ts:31" or "test failed its own check". */
  readonly summary: string;
  readonly path: 'fetch' | 'http';
  readonly tests: readonly string[];
  readonly reachedFrom: readonly string[];
}

/** Something in scope that produced no verdict, with the reason. */
export interface Item {
  readonly source: FindingSource;
  readonly file: string;
  /** null when the item is a whole file, such as one whose mutants were never planned. */
  readonly line: number | null;
  readonly reason: string;
  /** The fault kind the item is about; absent when it applies to every kind or is not about a fault. */
  readonly faultKind?: FaultKind;
}

export type ScopeModeName = 'diff' | 'test-only';

export interface RunScope {
  readonly mode: ScopeModeName;
  readonly changedSourceFiles: readonly string[];
  readonly changedTestFiles: readonly string[];
  readonly ignoredFiles: readonly IgnoredFile[];
  readonly notes: readonly ScopeNote[];
  /** Source files mutated because a changed test reaches them; empty outside test-only mode. */
  readonly boundaryFiles: readonly string[];
}

export interface GitInfo {
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
  readonly dirty: boolean;
}

/**
 * completed: everything in scope was checked, invalid mutants aside once a valid mutant ran. partial: something in scope was not checked, but the
 * run still checked something. inconclusive: a phase failed, or nothing in scope could be checked.
 * nothing-checkable: source was in scope, but it produced no mutant and makes no outgoing call.
 */
export type RunStatus = 'completed' | 'partial' | 'inconclusive' | 'nothing-checkable' | 'nothing-in-scope' | 'error';

export interface Checked {
  /** Mutants that got a verdict: killed, survived, uncovered or timed out. */
  readonly mutants: number;
  /** Mutants Stryker could not run, because they failed to compile or crashed the runner. */
  readonly invalidMutants: number;
  /** Call sites that were faulted and got a verdict. */
  readonly callSites: number;
}

export type IgnoredBy = 'baseline' | 'inline';

/** A finding a baseline entry or a bruise-ignore comment accepts; it is listed, but not counted. */
export interface IgnoredFinding {
  readonly finding: Finding;
  readonly by: IgnoredBy;
  readonly reason: string | null;
  /** Set when the entry that hides the finding is in an old form that bruise baseline rewrites. */
  readonly outdated?: true;
}

export interface BaselineReport {
  /** Path of the baseline file from the repository root. */
  readonly file: string;
  readonly present: boolean;
  readonly entries: number;
  /** Entries that no longer match anything in scope; `bruise baseline --prune` removes them. */
  readonly stale: readonly BaselineEntry[];
  /** Entries whose code was in scope but not checked well enough to tell whether they still match. */
  readonly notEvaluated: readonly BaselineEntry[];
}

export interface FaultTally {
  readonly kind: FaultKind;
  /** Sites the fault was handled at. */
  readonly handled: number;
  /** Sites whose verdict is a finding, ignored ones included. */
  readonly findings: number;
  readonly inconclusive: number;
}

/** Verdict counts for the summary at the end of a report. */
export interface Tally {
  /** Mutants killed or timed out. */
  readonly killed: number;
  /** Mutants that survived or that no test covers. */
  readonly survived: number;
  /** One entry per fault kind that got a verdict, in the order they ran. */
  readonly faults: readonly FaultTally[];
}

/** A scoped file with mutants that were generated but never tested, which leaves the mutation phase unfinished. */
export interface NotTestedFile {
  readonly file: string;
  /** null when the file's mutants were never planned, so their number is unknown. */
  readonly mutants: number | null;
}

/** A suggestion, or why there is none, for some survivors of one finding group. */
export interface ReportedSuggestion {
  readonly groupId: string;
  readonly status: SuggestionStatus;
  /** The mutants the entry speaks for; for a verified test, the ones it kills. */
  readonly mutantIds: readonly string[];
  /** On the first verified test of a group: the rest of the group's mutants, which that test does not kill. */
  readonly notKilled?: readonly NotKilled[];
  readonly file: string;
  /** Where the first of its mutants is. */
  readonly line: number;
  readonly column: number;
  readonly mutators: readonly string[];
  readonly testName: string | null;
  /** Repo-relative path of the suggestion file; null unless verified. */
  readonly path: string | null;
  /** Repo-relative path the suggestion is meant to be copied to; null unless verified. */
  readonly applyTo: string | null;
  /** Why it is not verified; null when it is. */
  readonly reason: string | null;
  /** What was seen, such as the compiler's message; null when there is no more to say. */
  readonly detail: string | null;
}

export interface SuggestionReport {
  readonly entries: readonly ReportedSuggestion[];
  /** The proven bytes of each suggestion file written. */
  readonly files: readonly { readonly path: string; readonly applyTo: string; readonly text: string }[];
  /** A slice of its own, on top of the run's budget. */
  readonly budgetMs: number;
  readonly spentMs: number;
}

export interface RunResult {
  readonly status: RunStatus;
  /** Why the run is inconclusive or nothing-checkable; null for the other statuses. */
  readonly statusReason: string | null;
  /** Set when status is error: why the run could not be carried out. */
  readonly error: string | null;
  readonly level: Level;
  readonly budgetMs: number;
  readonly spentMs: number;
  readonly seed: number;
  readonly git: GitInfo | null;
  readonly scope: RunScope | null;
  readonly phases: readonly PhaseReport[];
  readonly checked: Checked;
  /** Most severe first. */
  readonly findings: readonly Finding[];
  /** Every mutation finding is in exactly one; a fault or invalid-ignore finding is in none. */
  readonly findingGroups: readonly FindingGroup[];
  /** Mutants that could not run, each with whether it failed to compile or crashed, and the first error line. */
  readonly invalid: readonly Item[];
  /** True when at least one valid mutant ran, so the invalid ones are listed but are not a gap in coverage. */
  readonly invalidExcluded: boolean;
  readonly tally: Tally;
  /** Per file, the mutants the budget left untested; each mutant is also listed in `skipped`. */
  readonly notTested: readonly NotTestedFile[];
  readonly skipped: readonly Item[];
  readonly inconclusive: readonly Item[];
  readonly conflicts: readonly FileConflict[];
  /** Every faulted call site and kind that got a verdict, handled or a finding, by location. */
  readonly faultSites: readonly FaultSite[];
  /** Findings set aside by the baseline or an inline comment; not in `findings` and not in the exit code. */
  readonly ignored: readonly IgnoredFinding[];
  /** null when the run stopped before the baseline was read. */
  readonly baseline: BaselineReport | null;
  /** Present only with --suggest. Suggestions never change the status or the exit code. */
  readonly suggestions?: SuggestionReport;
}
