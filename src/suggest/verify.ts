import fs from 'node:fs';
import path from 'node:path';
import type { Budget, MutantStatus } from '../core/index.js';
import { runSpans, type SpanMutant, type SpanRun } from '../stryker-adapter/spans.js';
import { candidateKey } from './candidates/index.js';
import { renderFile, testName, type RenderedCase, type RenderedFile, type RenderRequest } from './render.js';
import type { TestStyle } from './style.js';
import { typecheckFile, type TypeProblem } from './typecheck.js';
import type { Candidate, MutationSite, ProbeOutcome, TargetFunction } from './types.js';
import { runTestFile, type FileRun } from './vitest-run.js';
import type { Workspace } from './workspace.js';

export const REJECTIONS = {
  'passes-on-mutant': 'passes on mutant',
  'fails-on-original': 'fails on original',
  flaky: 'flaky',
  'type-error': 'type error',
  timeout: 'timeout',
  'runtime-error': 'runtime error',
} as const;

export type RejectionReason = keyof typeof REJECTIONS;

export interface TargetMutant extends MutationSite {
  readonly id: string;
}

export interface VerifyMutant {
  readonly groupId: string;
  readonly mutant: TargetMutant;
}

export type PinnedOutcome = Extract<ProbeOutcome, { kind: 'value' | 'throws' }>;

export interface VerifyFunction {
  readonly fn: TargetFunction;
  readonly mutants: readonly VerifyMutant[];
  /** Probed candidates that can be pinned, most promising first. */
  readonly cases: readonly { readonly candidate: Candidate; readonly outcome: PinnedOutcome }[];
}

export interface VerifyRequest {
  readonly workspace: Workspace;
  readonly style: TestStyle;
  /** Repo-relative path, from the target root, the suggestion is meant to be copied to. */
  readonly applyTo: string;
  readonly sourceFile: string;
  /** Pulled one at a time, each after the one before it is proven, so that probing can happen just in time. */
  readonly functions: Iterable<VerifyFunction> | AsyncIterable<VerifyFunction>;
  readonly budget: Budget;
  readonly vitestConfigFile?: string;
  /** Hears of each function once it is proven or given up on. */
  readonly onFunction?: (fn: TargetFunction) => void;
  /** Replaces the processes verification starts. */
  readonly tools?: Partial<VerifyTools>;
}

export interface VerifyTools {
  runTestFile(testFile: string, timeoutMs: number): Promise<FileRun>;
  runSpans(mutants: readonly MutationSite[], testFile: string, timeoutMs: number): Promise<SpanRun>;
  typecheck(testFile: string): readonly TypeProblem[];
}

export interface VerifiedTest {
  readonly groupId: string;
  readonly testName: string;
  readonly mutantIds: readonly string[];
}

export interface Unproven {
  readonly groupId: string;
  readonly mutantIds: readonly string[];
  /** not-attempted: the slice ran out first. */
  readonly status: 'rejected' | 'not-attempted';
  readonly reason: RejectionReason | 'budget';
  readonly detail: string | null;
}

export interface VerifyResult {
  readonly verified: readonly VerifiedTest[];
  readonly unproven: readonly Unproven[];
  /** The proven bytes of the suggestion file; null when nothing was proven. */
  readonly text: string | null;
}

interface Case {
  readonly id: number;
  readonly fn: TargetFunction;
  readonly candidate: Candidate;
  readonly outcome: PinnedOutcome;
  readonly testName: string;
}

interface Failure {
  readonly reason: RejectionReason;
  readonly detail: string | null;
}

class OutOfBudget extends Error {
  override readonly name = 'OutOfBudget';
}

/** Every case in the file failed for one reason, which no other case can get around. */
class Broken extends Error {
  override readonly name = 'Broken';
  constructor(readonly failure: Failure) {
    super(failure.detail ?? failure.reason);
  }
}

const CANDIDATE_NAME = 'bruise candidate ';

/**
 * Stryker names a test with the describe blocks around it, joined by " > " or, with Vitest 4, by a space; the
 * suggestion names its own tests without them.
 */
function killedByTest(killedBy: readonly string[], name: string): boolean {
  return killedBy.some((killer) => killer === name || killer.endsWith(` ${name}`));
}

function mutantKey(site: MutationSite | SpanMutant): string {
  return JSON.stringify([site.file, site.start.line, site.start.column, site.end.line, site.end.column, site.mutatorName, site.replacement]);
}

function renderRequests(request: VerifyRequest, cases: readonly Case[], named: (entry: Case) => RenderedCase): { requests: RenderRequest[]; order: Case[] } {
  const requests: RenderRequest[] = [];
  const order: Case[] = [];
  for (const fn of new Set(cases.map((entry) => entry.fn))) {
    const own = cases.filter((entry) => entry.fn === fn);
    if (own.length === 0) continue;
    order.push(...own);
    requests.push({
      style: request.style,
      applyTo: request.applyTo,
      sourceFile: request.sourceFile,
      exportName: fn.name,
      isDefaultExport: fn.isDefaultExport,
      isAsync: fn.isAsync,
      params: fn.params,
      cases: own.map(named),
    });
  }
  return { requests, order };
}

function defaultTools(request: VerifyRequest): VerifyTools {
  const { workspace } = request;
  return {
    runTestFile: (testFile, timeoutMs) => runTestFile(workspace, testFile, timeoutMs),
    runSpans: (mutants, testFile, timeoutMs) =>
      runSpans({
        targetRoot: workspace.targetRoot,
        spans: mutants,
        testFiles: [path.relative(workspace.targetRoot, testFile).split(path.sep).join('/')],
        killAfterMs: timeoutMs,
        ...(request.vitestConfigFile === undefined ? {} : { vitestConfigFile: request.vitestConfigFile }),
      }),
    typecheck: (testFile) => typecheckFile(workspace.targetRoot, testFile),
  };
}

function remaining(budget: Budget): number {
  if (budget.exhausted()) throw new OutOfBudget();
  return budget.remainingMs();
}

/** The names of the tests of one plain Vitest run that did not pass. */
async function failing(tools: VerifyTools, budget: Budget, testFile: string): Promise<Map<string, string>> {
  const run = await tools.runTestFile(testFile, remaining(budget));
  if (run.timedOut) {
    if (budget.exhausted()) throw new OutOfBudget();
    throw new Broken({ reason: 'timeout', detail: 'the test run did not finish' });
  }
  if (run.file === null || run.file.tests.length === 0) {
    throw new Broken({ reason: 'runtime-error', detail: run.file?.message || 'no test ran: check that the Vitest include matches the file' });
  }
  return new Map(run.file.tests.filter((test) => !test.passed).map((test) => [test.name, test.message]));
}

async function mutate(tools: VerifyTools, budget: Budget, mutants: readonly MutationSite[], testFile: string): Promise<ReadonlyMap<string, SpanMutant>> {
  const run = await tools.runSpans(mutants, testFile, remaining(budget));
  if (run.outcome === 'killed') throw new OutOfBudget();
  if (run.outcome === 'failed') throw new Broken({ reason: 'runtime-error', detail: run.error?.split('\n')[0] ?? null });
  return new Map(run.mutants.map((mutant) => [mutantKey(mutant), mutant]));
}

const STATUS_FAILURES: Partial<Record<MutantStatus, RejectionReason>> = {
  Survived: 'passes-on-mutant',
  NoCoverage: 'passes-on-mutant',
  Timeout: 'timeout',
  CompileError: 'type-error',
  RuntimeError: 'runtime-error',
  NotTested: 'timeout',
};

function statusFailure(result: SpanMutant | undefined): Failure {
  if (result === undefined) return { reason: 'runtime-error', detail: 'the mutant was not produced again' };
  return { reason: STATUS_FAILURES[result.status] ?? 'passes-on-mutant', detail: null };
}

/**
 * The fewest cases that kill the most mutants, chosen greedily. Ties go to a case already chosen for another
 * group, then to the lower rank, to a returned value over a thrown error and to the shorter arguments.
 */
export function greedyCover<T extends { readonly id: number; readonly candidate: Candidate; readonly outcome: PinnedOutcome }>(
  mutants: readonly string[],
  cases: readonly T[],
  kills: (entry: T, mutant: string) => boolean,
  chosen: ReadonlySet<number> = new Set(),
): { readonly entry: T; readonly mutants: readonly string[] }[] {
  const size = (entry: T): number => candidateKey(entry.candidate).length;
  const preference = (a: T, b: T): number =>
    Number(chosen.has(b.id)) - Number(chosen.has(a.id)) ||
    a.candidate.rank - b.candidate.rank ||
    Number(a.outcome.kind === 'throws') - Number(b.outcome.kind === 'throws') ||
    size(a) - size(b) ||
    a.id - b.id;
  const ordered = [...cases].sort(preference);
  const uncovered = new Set(mutants);
  const picked: { entry: T; mutants: string[] }[] = [];
  while (uncovered.size > 0) {
    let best: { entry: T; mutants: string[] } | null = null;
    for (const entry of ordered) {
      const killed = [...uncovered].filter((mutant) => kills(entry, mutant));
      if (killed.length > (best?.mutants.length ?? 0)) best = { entry, mutants: killed };
    }
    if (best === null) break;
    picked.push(best);
    for (const mutant of best.mutants) uncovered.delete(mutant);
  }
  return picked;
}

function uniqueName(name: string, taken: Set<string>): string {
  let result = name;
  for (let count = 2; taken.has(result); count += 1) result = `${name} (${String(count)})`;
  taken.add(result);
  return result;
}

/** The cases of one function, numbered from firstId, with names no other case of the file has. */
function casesOf({ fn, cases }: VerifyFunction, style: TestStyle, firstId: number, names: Set<string>): Case[] {
  return cases.map(({ candidate, outcome }, index) => {
    const rendered: RenderedCase = { args: candidate.args, outcome, kills: [] };
    const name = uniqueName(testName({ exportName: fn.name, params: fn.params }, rendered, style), names);
    return { id: firstId + index, fn, candidate, outcome, testName: name };
  });
}

type Member = VerifyMutant & { readonly fn: TargetFunction };

interface Selection {
  readonly groups: readonly { readonly groupId: string; readonly entry: Case; readonly mutants: readonly VerifyMutant[] }[];
  readonly cases: readonly Case[];
}

const NOTHING: Selection = { groups: [], cases: [] };

function sameSelection(a: Selection, b: Selection): boolean {
  const key = (selection: Selection): string => JSON.stringify(selection.groups.map((group) => [group.entry.id, group.mutants.map((member) => member.mutant.id)]));
  return key(a) === key(b);
}

/**
 * Proves tests for the survivors of one source file. A test is verified only when the final bytes of the file pass
 * twice on the original code, type-check, and fail on every mutant the test claims to kill. Functions are proven one
 * after another, each added to the bytes already proven, so that running out of budget loses only unfinished ones.
 */
export async function verifyFile(request: VerifyRequest): Promise<VerifyResult> {
  const { budget, workspace } = request;
  const tools: VerifyTools = { ...defaultTools(request), ...request.tools };
  const testFile = path.join(workspace.targetRoot, request.applyTo);
  const all: Member[] = [];
  const cases: Case[] = [];
  const names = new Set<string>();
  const banned = new Map<number, Failure>();
  const matrix = new Map<number, Set<string>>();
  const results = new Map<string, SpanMutant>();
  /** Functions whose verification ran to its end; what they left unproven is rejected, not unfinished. */
  const finished = new Set<TargetFunction>();
  const broken = new Map<TargetFunction, Failure>();
  let proven: { selection: Selection; text: string | null } = { selection: NOTHING, text: null };
  const kills = (entry: Case, key: string): boolean => matrix.get(entry.id)?.has(key) ?? false;

  const write = (text: string): void => {
    fs.mkdirSync(path.dirname(testFile), { recursive: true });
    fs.writeFileSync(testFile, text);
  };
  const candidateFile = (entries: readonly Case[]): string => {
    const { requests } = renderRequests(request, entries, (entry) => ({
      args: entry.candidate.args,
      outcome: entry.outcome,
      kills: [],
      name: `${CANDIDATE_NAME}${String(entry.id)}`,
    }));
    return renderFile(requests).text;
  };

  const select = (): Selection => {
    const taken = new Set<number>();
    const groups: Selection['groups'][number][] = [];
    for (const groupId of new Set(all.map((entry) => entry.groupId))) {
      const members = all.filter((entry) => entry.groupId === groupId);
      for (const fn of new Set(members.map((member) => member.fn))) {
        const own = members.filter((member) => member.fn === fn);
        const usable = cases.filter((entry) => entry.fn === fn && !banned.has(entry.id));
        const cover = greedyCover(own.map((member) => mutantKey(member.mutant)), usable, kills, taken);
        for (const { entry, mutants } of cover) {
          taken.add(entry.id);
          groups.push({ groupId, entry, mutants: own.filter((member) => mutants.includes(mutantKey(member.mutant))) });
        }
      }
    }
    return { groups, cases: cases.filter((entry) => taken.has(entry.id)) };
  };

  const render = (selection: Selection): { file: RenderedFile; order: readonly Case[] } => {
    const { requests, order } = renderRequests(request, selection.cases, (entry) => ({
      args: entry.candidate.args,
      outcome: entry.outcome,
      kills: selection.groups.filter((group) => group.entry === entry).flatMap((group) => group.mutants.map((member) => member.mutant)),
      name: entry.testName,
    }));
    return { file: renderFile(requests), order };
  };

  /** What keeps the chosen tests from being proven, by case; empty when all of them are. */
  const confirm = async (selection: Selection): Promise<{ failures: Map<number, Failure>; text: string }> => {
    const { file, order } = render(selection);
    write(file.text);
    const failures = new Map<number, Failure>();
    const first = await failing(tools, budget, testFile);
    const second = await failing(tools, budget, testFile);
    for (const entry of order) {
      const once = first.get(entry.testName);
      const again = second.get(entry.testName);
      if (once !== undefined && again !== undefined) failures.set(entry.id, { reason: 'fails-on-original', detail: once });
      else if (once !== undefined || again !== undefined) failures.set(entry.id, { reason: 'flaky', detail: once ?? again ?? null });
    }
    for (const problem of tools.typecheck(testFile)) {
      const index = file.blocks.findIndex((block) => problem.line !== null && problem.line >= block.startLine && problem.line <= block.endLine);
      const hit = index === -1 ? order : order.slice(index, index + 1);
      for (const entry of hit) failures.set(entry.id, { reason: 'type-error', detail: problem.message });
    }
    if (failures.size === 0) {
      const mutants = selection.groups.flatMap((group) => group.mutants.map((member) => member.mutant));
      const again = await mutate(tools, budget, mutants, testFile);
      for (const group of selection.groups) {
        const survived = group.mutants.find((member) => !killedByTest(again.get(mutantKey(member.mutant))?.killedBy ?? [], group.entry.testName));
        if (survived !== undefined) failures.set(group.entry.id, { reason: 'flaky', detail: 'the test did not kill the mutant a second time' });
      }
    }
    return { failures, text: file.text };
  };

  const finish = (): VerifyResult => {
    const { selection, text } = proven;
    const verified: VerifiedTest[] = selection.groups.map((group) => ({
      groupId: group.groupId,
      testName: group.entry.testName,
      mutantIds: group.mutants.map((member) => member.mutant.id),
    }));
    const covered = new Set(verified.flatMap((test) => test.mutantIds));
    const unproven = new Map<string, { groupId: string; mutantIds: string[]; status: Unproven['status']; reason: Unproven['reason']; detail: string | null }>();
    for (const member of all) {
      if (covered.has(member.mutant.id)) continue;
      const why = finished.has(member.fn) ? (broken.get(member.fn) ?? failureOf(member.mutant, member.fn)) : 'budget';
      const status = why === 'budget' ? 'not-attempted' : 'rejected';
      const reason = why === 'budget' ? 'budget' : why.reason;
      const key = JSON.stringify([member.groupId, reason]);
      const entry = unproven.get(key) ?? { groupId: member.groupId, mutantIds: [], status, reason, detail: why === 'budget' ? null : why.detail };
      entry.mutantIds.push(member.mutant.id);
      unproven.set(key, entry);
    }
    return { verified, unproven: [...unproven.values()], text };
  };

  function failureOf(mutant: TargetMutant, fn: TargetFunction): Failure {
    const own = cases.filter((entry) => entry.fn === fn);
    const key = mutantKey(mutant);
    // A case that killed this mutant and was then dropped says more than the mutant's own status.
    const dropped = own.find((entry) => banned.has(entry.id) && kills(entry, key));
    const cause = dropped === undefined ? undefined : banned.get(dropped.id);
    if (cause !== undefined) return cause;
    if (own.every((entry) => banned.has(entry.id))) {
      const [first] = own;
      return (first === undefined ? undefined : banned.get(first.id)) ?? { reason: 'passes-on-mutant', detail: 'no candidate could be tried' };
    }
    const result = results.get(key);
    // Killed here means a test did kill it, but the file it was in could not be proven as a whole.
    if (result?.status === 'Killed') return { reason: 'flaky', detail: 'the suggestion file was not proven' };
    return statusFailure(result);
  }

  /** Tries the cases of one function and adds what it can to the proven file. */
  const prove = async (members: readonly Member[], own: readonly Case[]): Promise<void> => {
    if (own.length === 0) return;
    write(candidateFile(own));
    const failed = await failing(tools, budget, testFile);
    for (const entry of own) {
      const message = failed.get(`${CANDIDATE_NAME}${String(entry.id)}`);
      if (message !== undefined) banned.set(entry.id, { reason: 'fails-on-original', detail: message });
    }
    const usable = own.filter((entry) => !banned.has(entry.id));
    if (usable.length === 0) return;
    write(candidateFile(usable));
    const mutated = await mutate(tools, budget, members.map((entry) => entry.mutant), testFile);
    for (const [key, result] of mutated) results.set(key, result);
    for (const entry of usable) {
      const name = `${CANDIDATE_NAME}${String(entry.id)}`;
      matrix.set(entry.id, new Set([...mutated].filter(([, mutant]) => killedByTest(mutant.killedBy, name)).map(([key]) => key)));
    }

    // Confirm the chosen bytes; drop what fails, render again and confirm once more.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const selection = select();
      if (sameSelection(selection, proven.selection)) return;
      const { failures, text } = await confirm(selection);
      if (failures.size === 0) {
        proven = { selection, text };
        return;
      }
      for (const [id, failure] of failures) banned.set(id, failure);
      // A test that was proven and now fails was not proven after all, and neither is the file that holds it.
      if (proven.selection.cases.some((entry) => failures.has(entry.id))) proven = { selection: NOTHING, text: null };
    }
  };

  try {
    // Every function is probed first, then all of them are proven together: one candidate run, one mutation run to
    // find what kills what and one confirmation serve the whole file, where each of them costs a Stryker start.
    const functions: TargetFunction[] = [];
    for await (const batch of request.functions) {
      all.push(...batch.mutants.map((mutant) => ({ ...mutant, fn: batch.fn })));
      cases.push(...casesOf(batch, request.style, cases.length, names));
      functions.push(batch.fn);
    }
    try {
      await prove(all, cases);
      for (const fn of functions) finished.add(fn);
    } catch (error) {
      // Out of budget leaves every function unfinished, so that each is reported as not attempted.
      if (!(error instanceof OutOfBudget)) {
        const failure = error instanceof Broken ? error.failure : { reason: 'runtime-error' as const, detail: error instanceof Error ? error.message : String(error) };
        for (const fn of functions) {
          broken.set(fn, failure);
          finished.add(fn);
        }
      }
    }
    for (const fn of functions) request.onFunction?.(fn);
  } finally {
    fs.rmSync(testFile, { force: true });
  }
  return finish();
}
