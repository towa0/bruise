import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { realNow, startBudget, toPosix, type Budget, type Intensity } from '../core/index.js';
import type { ProgressListener } from '../progress/events.js';
import { SUGGEST_LIMITS } from './budget.js';
import { candidateKey, generateCandidates } from './candidates/index.js';
import { checkEligibility, checkVitestProjects, loadProject, type Project } from './eligibility.js';
import { NETWORK_BLOCKED_MESSAGE, probeFunction } from './probe.js';
import { applyToPath, detectStyle, importSpecifier, type TestStyle } from './style.js';
import { REFUSALS, type Candidate, type RefusalReason, type TargetFunction } from './types.js';
import { REJECTIONS, verifyFile, type TargetMutant, type VerifyFunction, type VerifyMutant } from './verify.js';
import { createWorkspace, resolveInWorkspace, type Workspace } from './workspace.js';

export { checkEligibility, checkVitestProjects, findEffect, loadProject } from './eligibility.js';
export type { Eligibility, Project } from './eligibility.js';
export { domainOf, fits, sampleValues } from './domains.js';
export { generateCandidates, GENERATORS, MAX_CANDIDATES } from './candidates/index.js';
export { estimateSuggestMs, SUGGEST_LIMITS } from './budget.js';
export type { SuggestLimits, SuggestTimings } from './budget.js';
export { probeFunction, ProbeError } from './probe.js';
export type { ProbeRequest, ProbeResult } from './probe.js';
export { compareRuns, judgeProbe, SERIALIZER_SOURCE } from './serialize.js';
export { renderFile, renderSuggestion, renderValue, testName } from './render.js';
export type { RenderedCase, RenderRequest } from './render.js';
export { applyToPath, detectStyle, importSpecifier } from './style.js';
export type { TestStyle } from './style.js';
export { greedyCover, REJECTIONS, verifyFile } from './verify.js';
export type { TargetMutant } from './verify.js';
export { createWorkspace, resolveInWorkspace } from './workspace.js';
export type { Workspace } from './workspace.js';
export { REFUSALS } from './types.js';
export type * from './types.js';

export type SuggestionStatus = 'verified' | 'rejected' | 'refused' | 'not-attempted';

export interface SurvivorGroup {
  readonly groupId: string;
  readonly mutants: readonly TargetMutant[];
}

/** Mutants of a group with a verified test that the test does not kill, and why. */
export interface NotKilled {
  readonly mutantIds: readonly string[];
  readonly status: Exclude<SuggestionStatus, 'verified'>;
  readonly reason: string;
  readonly detail: string | null;
}

export interface Suggestion {
  readonly groupId: string;
  readonly status: SuggestionStatus;
  /** The mutants the entry speaks for; for a verified test, the ones it kills. */
  readonly mutantIds: readonly string[];
  /** On the first verified test of a group: the rest of the group's mutants. */
  readonly notKilled?: readonly NotKilled[];
  readonly file: string;
  readonly testName: string | null;
  /** Repo-relative path the suggestion is meant to be copied to. */
  readonly applyTo: string | null;
  /** Why it is not verified, as the report shows it. */
  readonly reason: string | null;
  readonly detail: string | null;
}

/** The proven bytes for one source file. */
export interface SuggestionFile {
  readonly sourceFile: string;
  readonly applyTo: string;
  readonly text: string;
}

export interface SuggestRequest {
  /** Real path of the repository the target is in. */
  readonly repoRoot: string;
  /** Real path of the target. */
  readonly targetRoot: string;
  /** Survivors, most severe first. */
  readonly groups: readonly SurvivorGroup[];
  readonly intensity: Intensity;
  readonly seed?: number;
  readonly vitestConfigFile?: string;
  /** Replaces the clock the slice is measured with. */
  readonly now?: () => number;
  /** Hears when the suggestions start, after each function, and when they end. */
  readonly onProgress?: ProgressListener;
}

export interface SuggestResult {
  readonly suggestions: readonly Suggestion[];
  readonly files: readonly SuggestionFile[];
  readonly budgetMs: number;
  readonly spentMs: number;
}

interface FunctionWork {
  readonly fn: TargetFunction;
  readonly mutants: VerifyMutant[];
}

interface FileWork {
  readonly file: string;
  readonly members: readonly VerifyMutant[];
  /** Survivors that are refused before anything runs. */
  readonly refused: readonly Suggestion[];
  readonly functions: ReadonlyMap<string, FunctionWork>;
}

function classify(check: (member: VerifyMutant) => ReturnType<typeof checkEligibility>, file: string, members: readonly VerifyMutant[]): FileWork {
  const refused: Suggestion[] = [];
  const functions = new Map<string, FunctionWork>();
  for (const member of members) {
    const eligible = check(member);
    if ('refused' in eligible) {
      refused.push(unverified(member, 'refused', REFUSALS[eligible.refused], eligible.detail));
      continue;
    }
    const entry = functions.get(eligible.fn.name) ?? { fn: eligible.fn, mutants: [] };
    entry.mutants.push(member);
    functions.set(eligible.fn.name, entry);
  }
  return { file, members, refused, functions };
}

function unverified(member: VerifyMutant, status: SuggestionStatus, reason: string, detail: string | null): Suggestion {
  return { groupId: member.groupId, status, mutantIds: [member.mutant.id], file: member.mutant.file, testName: null, applyTo: null, reason, detail };
}

/**
 * One entry per group, status and reason, listing every mutant it speaks for. What a group with a verified test
 * did not get killed is not an entry of its own: it is listed on the group's first test.
 */
export function mergeSuggestions(suggestions: readonly Suggestion[]): Suggestion[] {
  const merged = new Map<string, Suggestion>();
  for (const suggestion of suggestions) {
    const key = JSON.stringify([suggestion.groupId, suggestion.status, suggestion.testName, suggestion.applyTo, suggestion.reason]);
    const kept = merged.get(key);
    merged.set(key, kept === undefined ? suggestion : { ...kept, mutantIds: [...kept.mutantIds, ...suggestion.mutantIds] });
  }
  const entries = [...merged.values()];
  const owner = new Map<string, Suggestion>();
  for (const entry of entries) if (entry.status === 'verified' && !owner.has(entry.groupId)) owner.set(entry.groupId, entry);
  const left = new Map<Suggestion, NotKilled[]>();
  for (const entry of entries) {
    const first = owner.get(entry.groupId);
    if (entry.status === 'verified' || first === undefined) continue;
    left.set(first, [...(left.get(first) ?? []), { mutantIds: entry.mutantIds, status: entry.status, reason: entry.reason ?? '', detail: entry.detail }]);
  }
  return entries.flatMap((entry) => {
    if (entry.status !== 'verified') return owner.has(entry.groupId) ? [] : [entry];
    const notKilled = left.get(entry);
    return [notKilled === undefined ? entry : { ...entry, notKilled }];
  });
}

/**
 * A path for the suggestion that no file of the project has and no other suggestion of this run was given, so that
 * copying it never overwrites one.
 */
export function freeApplyTo(targetRoot: string, style: TestStyle, sourceFile: string, taken: ReadonlySet<string> = new Set()): string {
  const first = applyToPath(style, sourceFile);
  let result = first;
  for (let count = 2; taken.has(result) || fs.existsSync(path.join(targetRoot, result)); count += 1) {
    result = first.replace(/\.bruise\.test\.ts$/, `.bruise-${String(count)}.test.ts`);
  }
  return result;
}

/** Confirms that what the suggestion imports is the copy's module, where the mutant is, and not the original's. */
export function guardImport(workspace: Workspace, style: TestStyle, applyTo: string, sourceFile: string): { reason: RefusalReason; detail: string | null } | null {
  const importer = toPosix(path.join(path.relative(workspace.root, workspace.targetRoot), applyTo));
  const specifier = importSpecifier(style, applyTo, sourceFile);
  if (specifier.startsWith('.')) {
    const resolved = resolveInWorkspace(workspace, importer, specifier);
    return 'refused' in resolved ? { reason: resolved.refused, detail: resolved.detail } : null;
  }
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(workspace.targetRoot, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
  const found = ts.resolveModuleName(specifier, path.join(workspace.root, importer), parsed?.options ?? {}, ts.sys).resolvedModule;
  if (found === undefined) return { reason: 'project-module-fails-to-load', detail: `${specifier} does not resolve from ${importer}` };
  const real = fs.realpathSync(found.resolvedFileName);
  const relative = path.relative(fs.realpathSync(workspace.root), real);
  return relative.startsWith('..') || path.isAbsolute(relative) ? { reason: 'module-outside-workspace', detail: `${specifier} resolves to ${real}` } : null;
}

interface Run {
  readonly request: SuggestRequest;
  readonly project: Project;
  readonly workspace: Workspace;
  readonly budget: Budget;
  /** applyTo paths already given to a suggestion file of this run. */
  readonly taken: Set<string>;
  /** Marks a function as finished, for the progress line. */
  readonly finished: (file: string, fn: TargetFunction) => void;
}

async function suggestForFile(run: Run, work: FileWork): Promise<{ suggestions: Suggestion[]; file: SuggestionFile | null }> {
  const { request, project, workspace, budget } = run;
  const suggestions: Suggestion[] = [...work.refused];
  const refuse = (members: readonly VerifyMutant[], reason: RefusalReason, detail: string | null): void => {
    for (const member of members) suggestions.push(unverified(member, 'refused', REFUSALS[reason], detail));
  };

  const byFunction = work.functions;
  if (byFunction.size === 0) return { suggestions, file: null };

  const style = detectStyle(project.program, project.root, work.file);
  const applyTo = freeApplyTo(request.targetRoot, style, work.file, run.taken);
  const eligibleMembers = [...byFunction.values()].flatMap((entry) => entry.mutants);
  const outside = guardImport(workspace, style, applyTo, work.file);
  if (outside !== null) {
    refuse(eligibleMembers, outside.reason, outside.detail);
    for (const { fn } of byFunction.values()) run.finished(work.file, fn);
    return { suggestions, file: null };
  }

  // Probed just before it is verified, so that a budget that runs out keeps what was proven before it.
  async function* probedFunctions(): AsyncGenerator<VerifyFunction> {
    for (const { fn, mutants } of byFunction.values()) {
      if (budget.exhausted()) {
        for (const member of mutants) suggestions.push(unverified(member, 'not-attempted', 'budget', null));
        run.finished(work.file, fn);
        continue;
      }
      const unique = new Map<string, Candidate>();
      for (const { mutant } of mutants) {
        for (const candidate of generateCandidates({ fn, mutant, program: project.program, root: project.root }, request.seed)) {
          const key = candidateKey(candidate);
          if (candidate.rank < (unique.get(key)?.rank ?? Infinity)) unique.set(key, candidate);
        }
      }
      const candidates = [...unique.values()].sort((a, b) => a.rank - b.rank);
      try {
        const probed = await probeFunction({ workspace, fn, style, applyTo, candidates, timeoutMs: budget.remainingMs() });
        if ('refused' in probed) {
          refuse(mutants, probed.refused.refused, probed.refused.detail);
          run.finished(work.file, fn);
          continue;
        }
        if ('refused' in probed.judged) {
          refuse(mutants, probed.judged.refused, fn.name);
          run.finished(work.file, fn);
          continue;
        }
        const cases = probed.judged.usable.flatMap(({ candidate, outcome }): VerifyFunction['cases'][number][] => {
          if (outcome.kind === 'value') return [{ candidate, outcome }];
          // A throw from the blocked network is bruise's doing, not the function's behaviour.
          return outcome.kind === 'throws' && !outcome.text.includes(NETWORK_BLOCKED_MESSAGE) ? [{ candidate, outcome }] : [];
        });
        yield { fn, mutants, cases };
      } catch (error) {
        const spent = budget.exhausted();
        for (const member of mutants) {
          suggestions.push(
            spent
              ? unverified(member, 'not-attempted', 'budget', null)
              : unverified(member, 'rejected', REJECTIONS['runtime-error'], error instanceof Error ? error.message : String(error)),
          );
        }
        run.finished(work.file, fn);
      }
    }
  }

  const result = await verifyFile({
    workspace,
    style,
    applyTo,
    sourceFile: work.file,
    functions: probedFunctions(),
    budget,
    onFunction: (fn) => run.finished(work.file, fn),
    ...(request.vitestConfigFile === undefined ? {} : { vitestConfigFile: request.vitestConfigFile }),
  });
  for (const test of result.verified) {
    suggestions.push({ groupId: test.groupId, status: 'verified', mutantIds: test.mutantIds, file: work.file, testName: test.testName, applyTo, reason: null, detail: null });
  }
  for (const entry of result.unproven) {
    const reason = entry.reason === 'budget' ? 'budget' : REJECTIONS[entry.reason];
    suggestions.push({ groupId: entry.groupId, status: entry.status, mutantIds: entry.mutantIds, file: work.file, testName: null, applyTo: null, reason, detail: entry.detail });
  }
  if (result.text === null) return { suggestions, file: null };
  run.taken.add(applyTo);
  return { suggestions, file: { sourceFile: work.file, applyTo, text: result.text } };
}

/**
 * Suggests verified tests for survivor groups, one source file at a time in the order of the most severe group,
 * within the level's own slice. Nothing in the target is written: every run happens in a copy of the repository.
 */
export async function suggestTests(request: SuggestRequest): Promise<SuggestResult> {
  const limits = SUGGEST_LIMITS[request.intensity];
  const budget = startBudget(limits.budgetMs, request.now);
  const suggestions: Suggestion[] = [];
  const files: SuggestionFile[] = [];
  const result = (): SuggestResult => ({ suggestions: mergeSuggestions(suggestions), files, budgetMs: limits.budgetMs, spentMs: Math.round(budget.spentMs()) });
  const members = (groups: readonly SurvivorGroup[]): VerifyMutant[] => groups.flatMap(({ groupId, mutants }) => mutants.map((mutant) => ({ groupId, mutant })));

  if (request.groups.length === 0) return result();

  const loaded = loadProject(request.targetRoot);
  const refusal = 'refused' in loaded ? loaded : checkVitestProjects(request.targetRoot);
  if (refusal !== null || 'refused' in loaded) {
    for (const member of members(request.groups)) {
      if (refusal !== null) suggestions.push(unverified(member, 'refused', REFUSALS[refusal.refused], refusal.detail));
    }
    return result();
  }

  // The group limit counts the groups bruise can try; a group it refuses at once costs no time and no place.
  const verdicts = new Map<string, ReturnType<typeof checkEligibility>>();
  const eligibility = (member: VerifyMutant): ReturnType<typeof checkEligibility> => {
    const known = verdicts.get(member.mutant.id) ?? checkEligibility(loaded, member.mutant);
    verdicts.set(member.mutant.id, known);
    return known;
  };
  const tried: VerifyMutant[] = [];
  let triedGroups = 0;
  for (const group of request.groups) {
    const own = members([group]);
    if (own.every((member) => 'refused' in eligibility(member))) {
      for (const member of own) {
        const verdict = eligibility(member);
        if ('refused' in verdict) suggestions.push(unverified(member, 'refused', REFUSALS[verdict.refused], verdict.detail));
      }
    } else if (triedGroups < limits.maxGroups) {
      triedGroups += 1;
      tried.push(...own);
    } else {
      for (const member of own) suggestions.push(unverified(member, 'not-attempted', 'over the group limit of this level', null));
    }
  }
  if (tried.length === 0) return result();

  const grouped = new Map<string, VerifyMutant[]>();
  for (const member of tried) grouped.set(member.mutant.file, [...(grouped.get(member.mutant.file) ?? []), member]);
  const work = [...grouped].map(([file, fileMembers]) => classify(eligibility, file, fileMembers));
  const total = work.reduce((sum, entry) => sum + entry.functions.size, 0);

  const clock = request.now ?? realNow;
  const finishedFunctions = new Set<string>();
  const finished = (file: string, fn: TargetFunction): void => {
    const key = `${file}\0${fn.name}`;
    if (finishedFunctions.has(key)) return;
    finishedFunctions.add(key);
    request.onProgress?.({ type: 'function-suggested', file, name: fn.name, done: finishedFunctions.size, total, at: clock() });
  };

  request.onProgress?.({ type: 'phase-start', phase: 'suggestions', budgetMs: limits.budgetMs, at: clock() });
  const workspace = createWorkspace({ repoRoot: request.repoRoot, targetRoot: request.targetRoot });
  const taken = new Set<string>();
  try {
    for (const entry of work) {
      if (budget.exhausted()) {
        for (const member of entry.members) suggestions.push(unverified(member, 'not-attempted', 'budget', null));
        continue;
      }
      try {
        const done = await suggestForFile({ request, project: loaded, workspace, budget, taken, finished }, entry);
        suggestions.push(...done.suggestions);
        if (done.file !== null) files.push(done.file);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        for (const member of entry.members) suggestions.push(unverified(member, 'rejected', REJECTIONS['runtime-error'], detail));
      }
    }
  } finally {
    workspace.dispose();
    const ranOut = suggestions.some((entry) => entry.status === 'not-attempted' && entry.reason === 'budget');
    request.onProgress?.({ type: 'phase-end', phase: 'suggestions', status: ranOut ? 'budget-exhausted' : 'completed', spentMs: Math.round(budget.spentMs()), at: clock() });
  }
  return result();
}
