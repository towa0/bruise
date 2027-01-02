import fs from 'node:fs';
import path from 'node:path';
import { FINDING_FAULT_KIND, rangeForLine, type MutantRecord, type ScopeRange } from '../core/index.js';
import type { CallSite, CallSiteResult } from '../fault-run/index.js';
import type { Finding, IgnoredFinding } from '../orchestrator/types.js';
import { severityOf } from '../severity/index.js';
import { entryKey, repositoryPath, targetPath, type Baseline, type BaselineEntry, type FaultEntry } from './file.js';
import { SourceStatements, type StatementInfo } from './statement.js';

export interface IgnoreInput {
  readonly targetRoot: string;
  readonly baseline: Baseline;
  /** Every finding of the run, most severe first. */
  readonly findings: readonly Finding[];
  /** Every mutant the mutation phase considered, killed ones included. */
  readonly mutants: readonly MutantRecord[];
  readonly mutationRanges: readonly ScopeRange[];
  readonly faultRanges: readonly ScopeRange[];
  /** Call sites that were faulted and got a verdict. */
  readonly faulted: readonly CallSiteResult[];
  /** Call sites that were discovered but never faulted. */
  readonly unfaulted: readonly CallSite[];
}

export interface IgnoreOutcome {
  /** What is left to report: findings no ignore matched, and every ignore comment without a reason. */
  readonly findings: readonly Finding[];
  readonly ignored: readonly IgnoredFinding[];
  /** Entries whose code was checked in full and that matched nothing. */
  readonly stale: readonly BaselineEntry[];
  /** Entries whose code was in scope but not checked well enough to tell. */
  readonly notEvaluated: readonly BaselineEntry[];
}

const KILLED = new Set(['Killed', 'Timeout']);
const INVALID_IGNORE = 'bruise-ignore without a reason is not honoured; write // bruise-ignore: <reason>';

class Sources {
  readonly #root: string;
  readonly #parsed = new Map<string, SourceStatements | null>();

  constructor(root: string) {
    this.#root = root;
  }

  get(file: string): SourceStatements | null {
    if (!this.#parsed.has(file)) {
      const full = path.join(this.#root, file);
      this.#parsed.set(file, fs.existsSync(full) ? new SourceStatements(full, fs.readFileSync(full, 'utf8')) : null);
    }
    return this.#parsed.get(file) ?? null;
  }
}

function innermost(sources: Sources, file: string, line: number, column: number): StatementInfo | undefined {
  return sources.get(file)?.enclosing(line, column)[0];
}

/** The file's statements with this hash, in one scope or, without one, anywhere. */
function copies(source: SourceStatements, hash: string, scope: string | undefined): StatementInfo[] {
  return source.all().filter((statement) => statement.hash === hash && (scope === undefined || statement.scope === scope));
}

/** Files whose source is not parsed here, so their fault entries go by name. */
const NAME_ONLY = /\.(vue|svelte)$/;

function withStatement(finding: Finding, sources: Sources): Finding {
  if (finding.fault !== null && !NAME_ONLY.test(finding.file)) {
    const source = sources.get(finding.file);
    const statement = source?.enclosing(finding.line, finding.column)[0];
    if (source === null || statement === undefined) return finding;
    const { hash, scope } = statement;
    return { ...finding, fault: { ...finding.fault, statement: hash, scope, count: copies(source, hash, scope).length } };
  }
  if (finding.mutation === null) return finding;
  const source = sources.get(finding.file);
  const statement = source?.enclosing(finding.line, finding.column)[0];
  if (source === null || statement === undefined) return { ...finding, mutation: { ...finding.mutation, statement: null } };
  const { hash, scope } = statement;
  return { ...finding, mutation: { ...finding.mutation, statement: hash, scope, count: copies(source, hash, scope).length } };
}

function inlineReason(sources: Sources, finding: Finding): string | null {
  const source = sources.get(finding.file);
  if (source === null) return null;
  const valid = new Map(source.directives().filter((entry) => entry.reason !== null).map((entry) => [entry.line, entry.reason]));
  for (const statement of source.enclosing(finding.line, finding.column)) {
    const reason = valid.get(statement.startLine - 1);
    if (reason !== undefined && reason !== null) return reason;
  }
  return null;
}

function inScope(ranges: readonly ScopeRange[], file: string, line: number): boolean {
  return rangeForLine(ranges, file, line) !== null;
}

function invalidIgnores(sources: Sources, input: IgnoreInput): Finding[] {
  const ranges = [...input.mutationRanges, ...input.faultRanges];
  const files = [...new Set(ranges.map((range) => range.file))].sort();
  const findings: Finding[] = [];
  for (const file of files) {
    for (const directive of sources.get(file)?.directives() ?? []) {
      if (directive.reason !== null) continue;
      if (!inScope(ranges, file, directive.line) && !inScope(ranges, file, directive.line + 1)) continue;
      findings.push({
        source: 'mutation',
        kind: 'invalid-ignore',
        file,
        line: directive.line,
        column: 1,
        functionName: null,
        message: INVALID_IGNORE,
        severity: severityOf('invalid-ignore', 0),
        mutation: null,
        fault: null,
      });
    }
  }
  return findings;
}

function matches(entry: BaselineEntry, prefix: string, finding: Finding): boolean {
  if (entry.file !== repositoryPath(prefix, finding.file)) return false;
  if (entry.source === 'mutation') {
    const { mutation } = finding;
    return (
      mutation !== null &&
      entry.mutator === mutation.mutatorName &&
      entry.replacement === mutation.replacement &&
      entry.statement === mutation.statement
    );
  }
  const { fault } = finding;
  if (fault === null || finding.kind !== entry.kind) return false;
  if (entry.scope === undefined) return finding.functionName === entry.function;
  return entry.statement === fault.statement && entry.scope === fault.scope;
}

const REVIEW = 'review these findings BEFORE running bruise baseline, which accepts them';

/** Why the entry for this finding's statement no longer hides it; null when it does. */
function refusal(entry: BaselineEntry, finding: Finding, sources: Sources): string | null {
  const source = sources.get(finding.file);
  const detail = finding.mutation ?? finding.fault;
  if (source === null || detail === null) return null;
  if (entry.scope === undefined) {
    if (entry.source === 'fault') return null;
    const found = copies(source, entry.statement, undefined).length;
    if (found === 1) return null;
    return `not hidden by the baseline: its entry has no scope (version 1) and this statement appears ${found} times in the file; ${REVIEW}`;
  }
  const accepted = entry.count ?? 1;
  const found = detail.count ?? 1;
  if (found <= accepted) return null;
  const where = entry.scope === '' ? 'top-level code' : entry.scope;
  return `not hidden by the baseline: it accepts ${accepted} of this statement in ${where}, which now holds ${found}; ${REVIEW}`;
}

function oldFaultRefusal(entry: FaultEntry, finding: Finding, calls: readonly CallSite[]): string | null {
  if (entry.scope !== undefined || NAME_ONLY.test(finding.file)) return null;
  if (entry.rewritten === true) {
    return `not hidden by the baseline: its old entry (reason: ${entry.reason ?? 'none'}) was rewritten for another call; ${REVIEW}`;
  }
  const named = calls.filter((call) => call.file === finding.file && call.functionName === entry.function).length;
  return named > 1 ? `not hidden by the baseline: its old entry matches ${named} calls; ${REVIEW}` : null;
}

/** The entry that names a finding, and why it does not hide it; an entry of the finding's scope comes first. */
function entryFor(
  entries: readonly BaselineEntry[],
  prefix: string,
  finding: Finding,
  sources: Sources,
  calls: readonly CallSite[],
): { readonly entry: BaselineEntry | undefined; readonly note: string | null } {
  const named = entries.filter((candidate) => matches(candidate, prefix, finding));
  const entry =
    named.find((candidate) =>
      candidate.source === 'mutation' ? candidate.scope === finding.mutation?.scope : candidate.scope !== undefined,
    ) ?? named.find((candidate) => candidate.scope === undefined);
  if (entry === undefined) return { entry, note: null };
  const old = entry.source === 'fault' ? oldFaultRefusal(entry, finding, calls) : null;
  return { entry, note: old ?? refusal(entry, finding, sources) };
}

/** Whether the entry that hides a finding is one bruise baseline can rewrite. */
function outdated(entry: BaselineEntry, finding: Finding): boolean {
  return entry.scope === undefined && !NAME_ONLY.test(finding.file) && (finding.mutation ?? finding.fault)?.scope !== undefined;
}

function withNote(finding: Finding, note: string): Finding {
  const message = `${finding.message}; ${note}`;
  if (finding.mutation === null) return { ...finding, message };
  return { ...finding, message, mutation: { ...finding.mutation, baselineNote: note } };
}

type Verdict = 'stale' | 'not-evaluated' | 'untouched';

function mutationVerdict(entry: BaselineEntry & { source: 'mutation' }, file: string, input: IgnoreInput, sources: Sources): Verdict {
  const source = sources.get(file);
  if (source === null) return 'stale';
  if (!input.mutationRanges.some((range) => range.file === file)) return 'untouched';
  const statements = copies(source, entry.statement, entry.scope);
  if (statements.length === 0) return 'stale';
  // Without a scope nothing says which copy was accepted, so no run can judge the entry.
  if (entry.scope === undefined && statements.length > 1) return 'untouched';
  const scoped = statements.some((statement) =>
    input.mutationRanges.some((range) => range.file === file && range.startLine <= statement.endLine && range.endLine >= statement.startLine),
  );
  if (!scoped) return 'untouched';
  const candidates = input.mutants.flatMap((mutant) => {
    if (mutant.file !== file || mutant.mutatorName !== entry.mutator || mutant.replacement !== entry.replacement) return [];
    const statement = innermost(sources, file, mutant.start.line, mutant.start.column);
    const named = statement?.hash === entry.statement && (entry.scope === undefined || statement.scope === entry.scope);
    return named ? [{ statement, status: mutant.status }] : [];
  });
  // A copy the run tested no such mutant in may be the one that was accepted.
  const everyCopyTested = statements.every((copy) =>
    candidates.some(({ statement }) => statement.startLine === copy.startLine && statement.startColumn === copy.startColumn),
  );
  return everyCopyTested && candidates.every(({ status }) => KILLED.has(status)) ? 'stale' : 'not-evaluated';
}

function faultVerdict(entry: FaultEntry, file: string, input: IgnoreInput, sources: Sources, calls: readonly CallSite[]): Verdict {
  const faulted = input.faulted.filter(
    (result) => result.kind === FINDING_FAULT_KIND[entry.kind] && result.site.file === file && result.verdict !== 'inconclusive',
  );
  if (entry.scope === undefined || entry.statement === undefined) {
    const named = faulted.filter((result) => result.site.functionName === entry.function);
    return named.length > 0 && named.every((result) => result.findingKind !== entry.kind) ? 'stale' : 'untouched';
  }
  const source = sources.get(file);
  if (source === null) return 'stale';
  if (faulted.length === 0 && !input.faultRanges.some((range) => range.file === file)) return 'untouched';
  const statements = copies(source, entry.statement, entry.scope);
  if (statements.length === 0) return 'stale';
  const candidates = calls.flatMap((call) => {
    if (call.file !== file) return [];
    const statement = innermost(sources, file, call.line, call.column);
    if (statement === undefined || statement.hash !== entry.statement || statement.scope !== entry.scope) return [];
    return [{ statement, result: faulted.find((result) => result.site.key === call.key) }];
  });
  const everyCopyFaulted = statements.every((copy) =>
    candidates.some(({ statement }) => statement.startLine === copy.startLine && statement.startColumn === copy.startColumn),
  );
  // A call without a conclusive verdict may be the accepted one.
  const noneLeft = candidates.every(({ result }) => result !== undefined && result.findingKind !== entry.kind);
  return everyCopyFaulted && noneLeft ? 'stale' : 'untouched';
}

/**
 * Sets aside the findings an inline comment or a baseline entry accepts, keeps them listed, and
 * sorts the baseline's unmatched entries into stale ones and ones this run could not judge.
 */
export function applyIgnores(input: IgnoreInput): IgnoreOutcome {
  const sources = new Sources(input.targetRoot);
  const { prefix, entries } = input.baseline;
  const kept: Finding[] = [];
  const ignored: IgnoredFinding[] = [];
  const matched = new Set<string>();
  const sites = [...input.faulted.map((result) => result.site), ...input.unfaulted];
  const calls = [...new Map(sites.map((site) => [site.key, site])).values()];

  for (const original of input.findings) {
    const finding = withStatement(original, sources);
    const inline = inlineReason(sources, finding);
    const { entry, note } = entryFor(entries, prefix, finding, sources, calls);
    // A refused entry still names code that is there, so it is neither stale nor not evaluated.
    if (entry !== undefined) matched.add(entryKey(entry));
    if (inline !== null) ignored.push({ finding, by: 'inline', reason: inline });
    else if (entry !== undefined && note === null) {
      ignored.push({ finding, by: 'baseline', reason: entry.reason, ...(outdated(entry, finding) ? { outdated: true } : {}) });
    }
    else kept.push(note === null ? finding : withNote(finding, note));
  }

  const stale: BaselineEntry[] = [];
  const notEvaluated: BaselineEntry[] = [];
  for (const entry of entries) {
    if (matched.has(entryKey(entry)) || (entry.source === 'fault' && entry.rewritten === true)) continue;
    const file = targetPath(prefix, entry.file);
    if (file === null) continue;
    const verdict = entry.source === 'mutation' ? mutationVerdict(entry, file, input, sources) : faultVerdict(entry, file, input, sources, calls);
    if (verdict === 'stale') stale.push(entry);
    else if (verdict === 'not-evaluated') notEvaluated.push(entry);
  }

  return { findings: [...invalidIgnores(sources, input), ...kept], ignored, stale, notEvaluated };
}
