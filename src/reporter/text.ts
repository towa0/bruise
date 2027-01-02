import { firstErrorLine, otherCallers, PRESETS } from '../core/index.js';
import type { BaselineEntry } from '../baseline/index.js';
import {
  exitCodeOf,
  LEVELS,
  type ExitOptions,
  type Finding,
  type FindingGroup,
  type Item,
  type PhaseReport,
  type ReportedSuggestion,
  type RunResult,
} from '../orchestrator/index.js';
import { suggestionsStatus } from '../orchestrator/suggest.js';
import type { NotKilled } from '../suggest/index.js';
import { perFaultRunMs, perMutantMs } from '../timings/index.js';

const INDENT = '  ';
const SHORT_SHA = 7;

/** How many findings the text report lists unless asked for all of them. */
export const FINDINGS_SHOWN = 20;

export interface ReportOptions extends ExitOptions {
  /** List every finding instead of the first FINDINGS_SHOWN. */
  readonly allFindings?: boolean;
  /** Print the code of the suggested tests. */
  readonly showSuggestions?: boolean;
}

export const SUGGESTION_CAVEAT = 'pins what the code does now; check the expected value is what you want';

/** The budget as a header shows it: the run's, and the suggestion slice on top of it with --suggest. */
export function budgetText(result: RunResult): string {
  const slice = result.suggestions === undefined ? '' : ` + ${seconds(result.suggestions.budgetMs)} suggestions`;
  return `${seconds(result.budgetMs)}${slice}`;
}

/** How many handled fault sites the text report lists unless asked for all of them. */
export const HANDLED_SHOWN = 10;

export function findingsShown(options: ReportOptions): number {
  return options.allFindings === true ? Number.POSITIVE_INFINITY : FINDINGS_SHOWN;
}

export function hiddenFindingsLine(hidden: number): string {
  return `${plural(hidden, 'more finding')} not shown; --all-findings or --json lists every finding`;
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Reasons can carry a whole error with its stack; the text report shows only their first line. */
function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? text;
}

function phaseReason(reason: string | null): string {
  return reason === null ? '' : `: ${firstErrorLine(reason) ?? reason}`;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function location(file: string, line: number | null, column?: number): string {
  if (line === null) return file;
  return column === undefined ? `${file}:${line}` : `${file}:${line}:${column}`;
}

function notChecked(result: RunResult): number {
  return result.skipped.length + result.inconclusive.length + result.conflicts.length;
}

/** What left a partial run partial; a phase is named only when no single item explains it. */
function partialGaps(result: RunResult): string {
  const counted = [
    notChecked(result) > 0 ? `${notChecked(result)} not checked` : null,
    result.invalid.length > 0 && !result.invalidExcluded ? `${result.invalid.length} invalid` : null,
  ].filter((gap) => gap !== null);
  if (counted.length > 0) return `${counted.join(', ')}, listed above`;
  const unfinished = result.phases.filter((phase) => phase.status !== 'completed' && phase.status !== 'not-run');
  if (unfinished.length === 0) return 'listed above';
  return unfinished.map((phase) => `the ${phase.name} phase ended ${phase.status}`).join(', ');
}

function notTestedLine(result: RunResult): string | null {
  if (result.notTested.length === 0) return null;
  const counted = result.notTested.reduce((total, entry) => total + (entry.mutants ?? 0), 0);
  const unplanned = result.notTested.filter((entry) => entry.mutants === null).length;
  const what = [
    counted > 0 ? `${plural(counted, 'generated mutant')} not tested` : null,
    unplanned > 0 ? `the mutants of ${plural(unplanned, 'file')} never planned` : null,
  ].filter((part) => part !== null);
  const files = result.notTested.map(({ file, mutants }) => `${file} (${mutants ?? 'never planned'})`);
  return `${INDENT}NOT CHECKED: ${what.join(' and ')} before the budget ran out: ${files.join(', ')}`;
}

function excludedNote(result: RunResult): string | null {
  return result.invalidExcluded ? `${plural(result.invalid.length, 'invalid mutant')} excluded` : null;
}

export function verdictLine(result: RunResult, options: ExitOptions): string {
  const code = exitCodeOf(result, options);
  if (result.status === 'error') return `Result: tool error (exit ${code})`;
  if (result.status === 'nothing-in-scope') return `Result: nothing in scope (exit ${code})`;
  const ignored = result.ignored.length;
  const findings = `${plural(result.findings.length, 'finding')}${ignored > 0 ? `, ${ignored} ignored` : ''}`;
  if (result.status === 'inconclusive') {
    const reason = result.statusReason ?? 'a phase failed or nothing in scope could be checked';
    return `Result: inconclusive, ${reason}; ${findings} (exit ${code})`;
  }
  if (result.status === 'nothing-checkable') {
    const strict = options.strict === true ? ', --strict' : '; 2 with --strict';
    return `Result: nothing checkable, ${result.statusReason ?? 'nothing in scope could be checked'} (exit ${code}${strict})`;
  }
  if (result.status === 'partial') {
    const strict = options.strict === true ? ', --strict' : '; 2 with --strict';
    const excluded = excludedNote(result);
    return `Result: ${findings}, coverage partial: ${partialGaps(result)}${excluded === null ? '' : `; ${excluded}`} (exit ${code}${strict})`;
  }
  const excluded = excludedNote(result);
  if (result.status === 'completed' && excluded !== null) {
    if (result.findings.length > 0) return `Result: ${findings}, coverage complete, ${excluded} (exit ${code})`;
    const alsoIgnored = ignored > 0 ? `; ${plural(ignored, 'finding')} ignored` : '';
    return `Result: clean, coverage complete, ${excluded}${alsoIgnored} (exit ${code})`;
  }
  if (result.findings.length > 0) return `Result: ${findings} (exit ${code})`;
  const alsoIgnored = ignored > 0 ? `; ${plural(ignored, 'finding')} ignored` : '';
  return result.status === 'completed'
    ? `Result: clean, everything in scope was checked${alsoIgnored} (exit ${code})`
    : `Result: ${findings} (exit ${code})`;
}

function header(result: RunResult): string[] {
  const preset = PRESETS[LEVELS[result.level]];
  const lines = [`${preset.name} run, budget ${budgetText(result)}, spent ${seconds(result.spentMs)}, seed ${result.seed}`];
  if (result.git !== null) {
    const { base, mergeBase, head, dirty } = result.git;
    const tree = dirty ? ', with uncommitted changes' : '';
    lines.push(`Diff: ${head.slice(0, SHORT_SHA)} against ${base} (merge base ${mergeBase.slice(0, SHORT_SHA)})${tree}`);
  }
  return lines;
}

function scopeSection(result: RunResult): string[] {
  const { scope } = result;
  if (scope === null) return [];
  const lines = [
    scope.mode === 'test-only'
      ? `Scope: only test files changed; mutating the source they reach`
      : `Scope: ${plural(scope.changedSourceFiles.length, 'changed source file')}, ${plural(scope.changedTestFiles.length, 'changed test file')}`,
  ];
  for (const file of scope.changedSourceFiles) lines.push(`${INDENT}${file}`);
  for (const file of scope.changedTestFiles) lines.push(`${INDENT}${file} (test)`);
  for (const file of scope.boundaryFiles) lines.push(`${INDENT}${file} (reached by a changed test)`);
  for (const { file, reason } of scope.ignoredFiles) {
    if (reason === 'config-file') lines.push(`${INDENT}${file} (not checked: a tooling config file)`);
  }
  for (const note of scope.notes) lines.push(`${INDENT}${location(note.file, note.line)}: ${note.message}`);
  return lines;
}

function coverageSection(result: RunResult): string[] {
  if (result.status === 'error' || result.status === 'nothing-in-scope') return [];
  const { mutants, invalidMutants, callSites } = result.checked;
  const lines = [`Coverage: ${plural(mutants, 'mutant')} and ${plural(callSites, 'call site')} checked`];
  if (invalidMutants > 0) {
    const excluded = result.invalidExcluded ? 'excluded from coverage, ' : '';
    lines.push(`${INDENT}${plural(invalidMutants, 'invalid mutant')} failed to compile or crashed the runner; ${excluded}each is listed below`);
  }
  const gaps = [
    result.skipped.length > 0 ? `${result.skipped.length} skipped` : null,
    result.inconclusive.length > 0 ? `${result.inconclusive.length} inconclusive` : null,
    result.conflicts.length > 0 ? plural(result.conflicts.length, 'conflicting test file') : null,
  ].filter((gap) => gap !== null);
  if (gaps.length > 0) lines.push(`${INDENT}NOT CHECKED: ${gaps.join(', ')}; each is listed below`);
  const untested = notTestedLine(result);
  if (untested !== null) lines.push(untested);
  for (const phase of result.phases) {
    if (phase.status === 'completed' || phase.status === 'not-run') continue;
    // A failed phase's reason is an error, shown once under Phases.
    const reason = phase.status === 'error' ? '; the reason is under Phases' : phaseReason(phase.statusReason);
    lines.push(`${INDENT}NOT CHECKED: the ${phase.name} phase ended ${phase.status}${reason}`);
  }
  if (lines.length === 1 && result.status === 'completed') lines.push(`${INDENT}nothing in scope was left unchecked`);
  for (const phase of result.phases) {
    if (phase.name === 'faults' && phase.status === 'completed' && phase.statusReason !== null) {
      lines.push(`${INDENT}no call site to fault: ${phase.statusReason}`);
    }
  }
  return lines;
}

/** What a finding says under its location line: the reason, then how a fault was applied. */
export function findingDetails(finding: Finding): string[] {
  const lines = [`${finding.kind}: ${finding.message}`];
  if (finding.fault !== null) {
    const under = finding.fault.tests.length > 0 ? ` under: ${finding.fault.tests.join('; ')}` : '';
    lines.push(`faulted with ${finding.fault.kind}${under}`);
    const callers = otherCallers(finding.fault.reachedFrom, finding);
    if (callers.length > 0) lines.push(`reached from changed code: ${callers.join(', ')}`);
    if (finding.fault.notFaultedFrom.length > 0) {
      lines.push(`also reached from ${finding.fault.notFaultedFrom.join(', ')}, not faulted at this level`);
    }
  }
  return lines;
}

/** One entry of the findings list: a finding, or more than one listed as one. */
export interface FindingEntry {
  readonly finding: Finding;
  readonly group: FindingGroup | null;
  /** The rate-limit-ignored finding of the same call as an error-status-ignored one. */
  readonly also: Finding | null;
}

export interface FindingList {
  readonly entries: readonly FindingEntry[];
  /** Findings in the entries past the cap. */
  readonly hidden: number;
}

export const GROUP_HINT = '--all-findings shows each mutant of a group';

export function findingList(result: RunResult, options: ReportOptions): FindingList {
  const groups = new Map<Finding, FindingGroup>();
  const pairs = new Map<Finding, Finding>();
  if (options.allFindings !== true) {
    for (const group of result.findingGroups) {
      if (group.members.length > 1) for (const member of group.members) groups.set(member, group);
    }
    for (const finding of result.findings) {
      if (finding.kind !== 'error-status-ignored') continue;
      const also = result.findings.find(
        (other) => other.kind === 'rate-limit-ignored' && other.file === finding.file && other.line === finding.line && other.column === finding.column,
      );
      if (also !== undefined) pairs.set(finding, also);
    }
  }
  const paired = new Set(pairs.values());
  const entries: FindingEntry[] = [];
  const listed = new Set<FindingGroup>();
  for (const finding of result.findings) {
    if (paired.has(finding)) continue;
    const group = groups.get(finding) ?? null;
    if (group !== null && listed.has(group)) continue;
    if (group !== null) listed.add(group);
    entries.push({ finding, group, also: pairs.get(finding) ?? null });
  }
  const shown = entries.slice(0, findingsShown(options));
  const covered = shown.reduce((total, entry) => total + (entry.group?.members.length ?? (entry.also === null ? 1 : 2)), 0);
  return { entries: shown, hidden: result.findings.length - covered };
}

export function groupHeadline(group: FindingGroup): string {
  const what = group.kind === 'survived' ? 'survived here' : 'here are not covered by any test';
  return `${plural(group.members.length, 'mutant')} ${what}`;
}

export function entryDetails({ finding, group, also }: FindingEntry): string[] {
  if (group === null) return [...findingDetails(finding), ...(also === null ? [] : [`also ${also.kind}: the same under a 429 response`])];
  const notes = new Set(group.members.flatMap((member) => member.mutation?.baselineNote ?? []));
  return [`mutators: ${group.mutators.join(', ')}`, `for example: ${group.example.replace(/\s+/g, ' ')}`, ...notes];
}

function findingLines(entry: FindingEntry, rank: number): string[] {
  const { finding, group } = entry;
  const { severity, file, line, column } = group ?? finding;
  const where = location(file, line, column);
  const name = group !== null ? ` ${groupHeadline(group)}` : finding.functionName === null ? '' : ` in ${finding.functionName}`;
  return [
    `${INDENT}${rank}. [${severity.level} ${severity.score}] ${where}${name}`,
    ...entryDetails(entry).map((text) => `${INDENT}${INDENT}${text}`),
  ];
}

function findingsSection(result: RunResult, options: ReportOptions): string[] {
  if (result.findings.length === 0) return [];
  const { entries, hidden } = findingList(result, options);
  const lines = ['Findings, most severe first:'];
  entries.forEach((entry, index) => lines.push(...findingLines(entry, index + 1)));
  if (entries.some((entry) => entry.group !== null)) lines.push(`${INDENT}${GROUP_HINT}`);
  if (hidden > 0) lines.push(`${INDENT}${hiddenFindingsLine(hidden)}`);
  return lines;
}

/** A line of the suggested tests, apart so that the terminal can colour it. */
export interface SuggestionLine {
  readonly text: string;
  readonly role: 'plain' | 'good' | 'secondary';
}

const notKilledCount = (entry: ReportedSuggestion): number => (entry.notKilled ?? []).reduce((sum, left) => sum + left.mutantIds.length, 0);

function notKilledText(left: NotKilled): string {
  const likelyEquivalent = left.status === 'rejected' && left.reason === 'passes on mutant' ? ' (likely equivalent)' : '';
  return `${left.mutantIds.length} not killed: ${left.reason}${likelyEquivalent}`;
}

export function suggestedLines(result: RunResult, options: ReportOptions): SuggestionLine[] {
  const { suggestions } = result;
  const verified = suggestions?.entries.filter((entry) => entry.status === 'verified') ?? [];
  if (suggestions === undefined || verified.length === 0) return [];
  const lines: SuggestionLine[] = [{ text: `${INDENT}${SUGGESTION_CAVEAT}`, role: 'secondary' }];
  // A group is shown once, however many of its mutants its tests leave alone.
  const inGroup = (entry: ReportedSuggestion): number =>
    verified.filter((other) => other.groupId === entry.groupId).reduce((sum, other) => sum + other.mutantIds.length + notKilledCount(other), 0);
  verified.forEach((entry, index) => {
    const total = inGroup(entry);
    const kills = total === entry.mutantIds.length ? `kills ${entry.mutators.join(', ')}` : `kills ${entry.mutantIds.length} of ${total} mutants here (${entry.mutators.join(', ')})`;
    lines.push(
      { text: `${INDENT}${location(entry.file, entry.line, entry.column)} ${kills}`, role: 'plain' },
      { text: `${INDENT}${INDENT}${entry.testName ?? ''}`, role: 'good' },
      { text: `${INDENT}${INDENT}${entry.path ?? ''}, copy to ${entry.applyTo ?? ''}`, role: 'secondary' },
      ...(entry.notKilled ?? []).map((left): SuggestionLine => ({ text: `${INDENT}${INDENT}${notKilledText(left)}`, role: 'secondary' })),
    );
    // The file holds the tests of every entry that names it, so it is printed once, after the last of them.
    if (options.showSuggestions !== true || verified.slice(index + 1).some((later) => later.path === entry.path)) return;
    const file = suggestions.files.find((candidate) => candidate.path === entry.path);
    for (const line of file?.text.trimEnd().split('\n') ?? []) lines.push({ text: line === '' ? '' : `${INDENT}${INDENT}${INDENT}${line}`, role: 'plain' });
  });
  return lines;
}

/** Why each survivor got no suggestion, grouped by the reason like the skipped items. */
export function notSuggestedLines(result: RunResult): { title: string; lines: string[] } | null {
  const entries = result.suggestions?.entries ?? [];
  const proven = new Set(entries.filter((entry) => entry.status === 'verified').map((entry) => entry.groupId));
  const others = entries.filter((entry) => entry.status !== 'verified' && !proven.has(entry.groupId));
  if (others.length === 0) return null;
  const groups = new Map<string, typeof others>();
  for (const entry of others) {
    const key = `${entry.status}: ${entry.reason ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const lines: string[] = [];
  for (const [key, group] of groups) {
    const places = [...new Set(group.map((entry) => location(entry.file, entry.line)))];
    lines.push(`${INDENT}${key} (${plural(group.length, 'item')})`, `${INDENT}${INDENT}${places.join(', ')}`);
  }
  return { title: `Not suggested (${others.length}):`, lines };
}

/** One handled site as its location, then "kind: verdict, evidence"; the verdict is kept apart for the terminal to colour. */
export interface HandledLine {
  readonly lead: string;
  readonly verdict: string;
  readonly tail: string;
}

export function handledLines(result: RunResult, options: ReportOptions): { title: string; lines: HandledLine[]; overflow: string | null } | null {
  const handled = result.faultSites.filter((entry) => entry.outcome === 'handled');
  if (handled.length === 0) return null;
  const shown = options.allFindings === true ? handled : handled.slice(0, HANDLED_SHOWN);
  const hidden = handled.length - shown.length;
  return {
    title: `Handled (${handled.length}):`,
    lines: shown.map((entry) => {
      const name = entry.functionName === null ? '' : ` in ${entry.functionName}`;
      return {
        lead: `${INDENT}${location(entry.file, entry.line, entry.column)}${name}, ${entry.faultKind}: `,
        verdict: entry.verdict,
        tail: `, ${entry.summary}`,
      };
    }),
    overflow: hidden > 0 ? `${INDENT}${plural(hidden, 'more handled site')} not shown; --all-findings or --json lists every site` : null,
  };
}

function handledSection(result: RunResult, options: ReportOptions): string[] {
  const section = handledLines(result, options);
  if (section === null) return [];
  const lines = section.lines.map(({ lead, verdict, tail }) => `${lead}${verdict}${tail}`);
  return [section.title, ...lines, ...(section.overflow === null ? [] : [section.overflow])];
}

function ignoredSection(result: RunResult): string[] {
  if (result.ignored.length === 0) return [];
  const byBaseline = result.ignored.filter((entry) => entry.by === 'baseline').length;
  const inline = result.ignored.length - byBaseline;
  const lines = [`${plural(result.ignored.length, 'finding')} ignored (baseline: ${byBaseline}, inline: ${inline}); --json lists them`];
  if (result.ignored.some((entry) => entry.outdated === true)) {
    lines.push('A baseline entry in an old form still hides a finding; run bruise baseline to rewrite it');
  }
  return lines;
}

function entryLine(entry: BaselineEntry): string {
  if (entry.source === 'mutation') return `${INDENT}${entry.file}: ${entry.mutator} mutant ${entry.replacement}`;
  return `${INDENT}${entry.file}: ${entry.kind} in ${entry.function ?? 'an anonymous function'}`;
}

function baselineSection(result: RunResult): string[] {
  const { baseline } = result;
  if (baseline === null) return [];
  const lines: string[] = [];
  if (baseline.stale.length > 0) {
    lines.push(`Stale baseline entries (${baseline.stale.length}), matching nothing in scope any more; bruise baseline --prune removes them:`);
    lines.push(...baseline.stale.map(entryLine));
  }
  if (baseline.notEvaluated.length > 0) {
    lines.push(`Baseline entries not evaluated (${baseline.notEvaluated.length}), their code was in scope but not fully checked:`);
    lines.push(...baseline.notEvaluated.map(entryLine));
  }
  return lines;
}

/** These lists repeat a reason many times, such as every mutant a budget cut off, so they are grouped by it. */
function groupedSection(title: string, items: readonly Item[], label: (entry: Item) => string): string[] {
  if (items.length === 0) return [];
  const groups = new Map<string, Item[]>();
  for (const entry of items) {
    const key = firstLine(label(entry));
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const lines = [`${title} (${items.length}):`];
  for (const [key, group] of groups) {
    const places = [...new Set(group.map((entry) => location(entry.file, entry.line)))];
    lines.push(`${INDENT}${key} (${plural(group.length, 'item')})`);
    lines.push(`${INDENT}${INDENT}${places.join(', ')}`);
  }
  return lines;
}

function sourceOf(entry: Item): string {
  return entry.faultKind === undefined ? entry.source : `${entry.source} (${entry.faultKind})`;
}

function inconclusiveSection(items: readonly Item[]): string[] {
  if (items.length === 0) return [];
  return [
    `Inconclusive (${items.length}):`,
    ...items.map((entry) => `${INDENT}${location(entry.file, entry.line)} ${sourceOf(entry)}: ${firstLine(entry.reason)}`),
  ];
}

function conflictSection(result: RunResult): string[] {
  if (result.conflicts.length === 0) return [];
  return [
    'Conflicts, calls made under these test files were not faulted:',
    ...result.conflicts.map(({ testFile, patched }) => `${INDENT}${testFile} replaces ${patched.join(', ')}`),
  ];
}

function timingLine(phase: PhaseReport): string | null {
  const { timings } = phase;
  if (timings === undefined) return null;
  if ('mutantsRun' in timings) {
    if (timings.batchesStarted === 0) return 'Stryker did not finish its start and dry run';
    const batches = timings.batchesStarted > 1 ? ` over ${timings.batchesStarted} batches` : '';
    const each = perMutantMs(timings);
    const mutants =
      each === null ? 'no mutant run' : `${plural(timings.mutantsRun, 'mutant')} run in ${seconds(timings.mutantsMs)}, ${seconds(each)} each`;
    return `Stryker start and dry run ${seconds(timings.strykerStartMs)}${batches} (the tests ${seconds(timings.dryRunNetMs)} of it), ${mutants}`;
  }
  const discovery = timings.discoveryMs === null ? 'discovery run did not finish' : `discovery run ${seconds(timings.discoveryMs)}`;
  const each = perFaultRunMs(timings);
  const runs = each === null ? 'no faulted run' : `${plural(timings.faultRuns, 'faulted run')} in ${seconds(timings.faultRunsMs)}, ${seconds(each)} each`;
  return `${discovery}, ${runs}`;
}

function phaseSection(result: RunResult): string[] {
  if (result.phases.length === 0) return [];
  const { suggestions } = result;
  // Without a survivor to try, the slice was never opened and there is nothing to say of it.
  const slice =
    suggestions === undefined || suggestions.entries.length === 0
      ? []
      : [`${INDENT}suggestions ${suggestionsStatus(suggestions)} ${seconds(suggestions.spentMs)} of ${seconds(suggestions.budgetMs)}`];
  return [
    'Phases:',
    ...result.phases.flatMap((phase) => {
      const spent = phase.status === 'not-run' ? '' : ` ${seconds(phase.spentMs)} of ${seconds(phase.budgetMs)}`;
      const timing = timingLine(phase);
      return [
        `${INDENT}${phase.name} ${phase.status}${spent}${phaseReason(phase.statusReason)}`,
        ...(timing === null ? [] : [`${INDENT}${INDENT}${timing}`]),
      ];
    }),
    ...slice,
  ];
}

export type SectionName =
  | 'header'
  | 'error'
  | 'scope'
  | 'coverage'
  | 'findings'
  | 'suggested'
  | 'not-suggested'
  | 'ignored'
  | 'baseline'
  | 'skipped'
  | 'handled'
  | 'invalid'
  | 'inconclusive'
  | 'conflicts'
  | 'phases'
  | 'result';

export interface TextSection {
  readonly name: SectionName;
  readonly lines: readonly string[];
}

/** The report's sections in order, empty ones left out; the plain report joins them with a blank line. */
export function textSections(result: RunResult, options: ReportOptions = {}): TextSection[] {
  const suggested = suggestedLines(result, options).map((line) => line.text);
  const notSuggested = notSuggestedLines(result);
  const sections: TextSection[] = [
    { name: 'header', lines: header(result) },
    { name: 'error', lines: result.status === 'error' ? [`Error: ${firstErrorLine(result.error) ?? 'unknown error'}`] : [] },
    { name: 'scope', lines: scopeSection(result) },
    { name: 'coverage', lines: coverageSection(result) },
    { name: 'findings', lines: findingsSection(result, options) },
    { name: 'suggested', lines: suggested.length === 0 ? [] : ['Suggested tests (verified):', ...suggested] },
    { name: 'not-suggested', lines: notSuggested === null ? [] : [notSuggested.title, ...notSuggested.lines] },
    { name: 'ignored', lines: ignoredSection(result) },
    { name: 'baseline', lines: baselineSection(result) },
    { name: 'skipped', lines: groupedSection('Skipped', result.skipped, (entry) => `${sourceOf(entry)}: ${entry.reason}`) },
    { name: 'handled', lines: handledSection(result, options) },
    { name: 'invalid', lines: groupedSection('Invalid mutants', result.invalid, (entry) => entry.reason) },
    { name: 'inconclusive', lines: inconclusiveSection(result.inconclusive) },
    { name: 'conflicts', lines: conflictSection(result) },
    { name: 'phases', lines: phaseSection(result) },
    { name: 'result', lines: [verdictLine(result, options)] },
  ];
  return sections.filter((section) => section.lines.length > 0);
}

export function renderText(result: RunResult, options: ReportOptions = {}): string {
  return `${textSections(result, options).map((section) => section.lines.join('\n')).join('\n\n')}\n`;
}
