import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claimSandboxRoot,
  clearSandboxes,
  ensureWorkDir,
  realClock,
  excludedMutators,
  PRESETS,
  rangeForLine,
  type SandboxRoot,
  SANDBOX_ROOT_NAME,
  startBudget,
  toPosix,
  type Clock,
  type Intensity,
  type MutantRecord,
  type MutantStatus,
  type ScopeRange,
} from '../core/index.js';
import { NO_TEST_FILES } from '../fault-run/instrumented.js';
import { countMutants, listMutants } from '../plan/mutants.js';
import type { ProgressListener } from '../progress/events.js';
import type { MutationTimings } from '../timings/index.js';
import { planBatches, type Batch } from './batches.js';
import { decideChecker, strykerVersion, type CheckerDecision } from './checker.js';
import { buildStrykerOptions } from './options.js';
import { runWorker, workerPath } from './process.js';
import type { WireMutant, WireTest, WorkerMessage } from './worker.js';

export { escapeGlob, mutatePatterns, planBatches } from './batches.js';
export type { Batch, BatchFile } from './batches.js';
export { decideChecker, resolveCheckerTypeScript, strykerVersion } from './checker.js';
export type { CheckerDecision } from './checker.js';
export { buildStrykerOptions, STRYKER_TEMP_DIR } from './options.js';
export type { WireMutant, WorkerMessage } from './worker.js';

export interface MutationRequest {
  readonly targetRoot: string;
  readonly ranges: readonly ScopeRange[];
  readonly intensity: Intensity;
  readonly ignoreStatic: boolean;
  readonly budgetMs: number;
  /** Stryker's process count for every batch; capped by the batch's mutant count and the cores when omitted. */
  readonly concurrency?: number;
  /** The machine's core count; os.availableParallelism() when omitted. */
  readonly cores?: number;
  /** Replaces the in-memory mutant count that sizes the concurrency. */
  readonly countMutants?: typeof countMutants;
  readonly vitestConfigFile?: string;
  /**
   * Whether the target's Vitest config finds any test file. Stryker fails a batch no test imports; with this true,
   * its mutants are reported as not covered instead.
   */
  readonly hasTestFiles?: () => Promise<boolean>;
  /** Replaces the Stryker child process entry point; it must also be loadable as the reporter plugin. */
  readonly workerEntry?: string;
  /** Measures the budget and times the kills; wall time when omitted. */
  readonly clock?: Clock;
  /** Sees every progress message of a batch after the adapter has recorded it. */
  readonly onWorkerMessage?: (message: WorkerMessage) => void;
  /** Receives what Stryker and the target's tests write to stdout and stderr; it is discarded without one. */
  readonly onTargetOutput?: (text: string) => void;
  /** Orders files of equal prior across batches, which decides what a short budget leaves untested. */
  readonly seed?: number;
  /** Hears of each mutant in scope that gets a result. */
  readonly onProgress?: ProgressListener;
}

/** dry-run-failed: the target's own tests failed or errored with no mutant active, so no mutant was judged. */
export type BatchOutcome = 'completed' | 'failed' | 'dry-run-failed' | 'killed-over-share' | 'killed-budget' | 'not-launched';

export interface BatchReport {
  readonly index: number;
  readonly files: readonly string[];
  readonly outcome: BatchOutcome;
  readonly elapsedMs: number;
  /** null when the batch ended before Stryker had planned its mutants. */
  readonly planned: number | null;
  readonly tested: number;
  readonly error: string | null;
  /** From launching Stryker to the end of its dry run; null when the dry run never finished. */
  readonly strykerStartMs: number | null;
  /** From the end of the dry run to the end of the batch; null when the dry run never finished. */
  readonly mutantsMs: number | null;
  /** Mutants Stryker ran or type-checked after the dry run; ignored ones are not counted. */
  readonly mutantsRun: number;
  /** The concurrency the batch ran with; null when it was not launched. */
  readonly concurrency: number | null;
}

export interface TestInfo {
  readonly id: string;
  readonly name: string;
  /** Repo-relative path with forward slashes. */
  readonly file: string;
}

export interface MutationResult {
  readonly mutants: readonly MutantRecord[];
  readonly tests: readonly TestInfo[];
  readonly batches: readonly BatchReport[];
  readonly notTested: {
    readonly reason: 'budget';
    readonly mutants: number;
    /** Files whose mutants were never planned, so their count is unknown. */
    readonly unplannedFiles: readonly string[];
  };
  readonly staticSkipped: { readonly count: number; readonly reason: string };
  readonly outOfScope: number;
  /** Mutants Stryker listed for mutators the preset excludes; they are not part of the results. */
  readonly excludedByPreset: number;
  readonly checker: CheckerDecision;
  /** Name of the target's own Stryker config file, which bruise does not load; null when there is none. */
  readonly targetConfigIgnored: string | null;
  readonly strykerVersion: string;
  readonly dryRunNetMs: number | null;
  /** Where the phase's time went, summed over the batches. */
  readonly timings: MutationTimings;
}

export const NOT_TESTED_REASON = 'not tested: budget';
const STATIC_REASON = 'static mutants are skipped because ignoreStatic is on';
const OVER_SHARE_FACTOR = 2;
const FINAL_STATUSES = new Set(['Killed', 'Survived', 'NoCoverage', 'CompileError', 'RuntimeError', 'Timeout', 'Ignored']);
const TYPE_CHECK_FAILURE = 'Typescript error(s) found in dry run compilation';
/** What Stryker throws when the initial test run, with no mutant active, has failing tests or errors. */
const DRY_RUN_FAILURES = ['There were failed tests in the initial test run', 'Something went wrong in the initial test run'];
/** What Stryker throws when no test is related to the files of the batch. */
const NO_TESTS_EXECUTED = 'No tests were executed';
export const UNIMPORTED_REASON = 'no test imports this file';
const EMPTY_CONFIG_FILE = 'stryker.config.json';
const SANDBOX_PATH = new RegExp(`^${SANDBOX_ROOT_NAME.replace('.', '\\.')}/[^/]+/(.*)$`);

/** The names Stryker searches for in the working directory, in its order. */
export const TARGET_CONFIG_NAMES: readonly string[] = ['', '.'].flatMap((prefix) =>
  ['.conf', '.config'].flatMap((suffix) =>
    ['json', 'js', 'mjs', 'cjs'].map((extension) => `${prefix}stryker${suffix}.${extension}`),
  ),
);

export function findTargetConfig(targetRoot: string): string | null {
  return TARGET_CONFIG_NAMES.find((name) => fs.existsSync(path.join(targetRoot, name))) ?? null;
}

function relativeFile(targetRoot: string, fileName: string): string {
  return toPosix(path.relative(targetRoot, path.resolve(targetRoot, fileName)));
}

function testFileOf(targetRoot: string, test: WireTest): string {
  if (test.fileName !== null) {
    const relative = relativeFile(targetRoot, test.fileName);
    // Tests run inside Stryker's sandbox copy; their path there mirrors the project layout.
    const sandbox = SANDBOX_PATH.exec(relative);
    return sandbox?.[1] ?? relative;
  }
  return test.id.split('#')[0] ?? test.id;
}

function compareMutants(a: MutantRecord, b: MutantRecord): number {
  const text = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
  return (
    text(a.file, b.file) ||
    a.start.line - b.start.line ||
    a.start.column - b.start.column ||
    a.end.line - b.end.line ||
    a.end.column - b.end.column ||
    text(a.mutatorName, b.mutatorName) ||
    text(a.replacement, b.replacement)
  );
}

export const UNCOVERED_REASON = 'no test runs this mutant: Stryker reported no coverage for its batch';

/**
 * Stryker's Vitest runner reports no coverage at all when no test executes any mutant of the batch.
 * Stryker then treats coverage analysis as off and runs every test against each mutant, which
 * reports an unexecuted mutant as Survived. A kill under that missing coverage would instead mean
 * coverage collection itself broke, so the survivors are only reclassified when nothing was killed.
 */
export function reclassifyUncovered(outcomes: readonly MutantOutcome[], coverageReported: boolean | null): MutantOutcome[] {
  const executed = outcomes.some((outcome) => outcome.status === 'Killed' || outcome.status === 'Timeout');
  if (coverageReported !== false || executed) return [...outcomes];
  return outcomes.map((outcome) =>
    outcome.status === 'Survived' ? { ...outcome, status: 'NoCoverage', statusReason: UNCOVERED_REASON } : outcome,
  );
}

export interface MutantOutcome {
  readonly mutant: WireMutant;
  readonly status: MutantStatus;
  readonly statusReason: string | null;
}

function finalStatus(mutant: WireMutant | undefined): MutantStatus | null {
  const status = mutant?.status ?? null;
  return status !== null && FINAL_STATUSES.has(status) ? (status as MutantStatus) : null;
}

/** Joins the planned mutants with the results that arrived before the batch ended. */
export function resolveOutcomes(
  planned: ReadonlyMap<string, WireMutant>,
  tested: ReadonlyMap<string, WireMutant>,
): MutantOutcome[] {
  const outcomes: MutantOutcome[] = [];
  for (const id of new Set([...planned.keys(), ...tested.keys()])) {
    const finished = tested.get(id);
    const plan = planned.get(id);
    const finishedStatus = finalStatus(finished);
    const earlyStatus = finalStatus(plan);
    if (finished !== undefined && finishedStatus !== null) {
      outcomes.push({ mutant: finished, status: finishedStatus, statusReason: finished.statusReason });
    } else if (plan !== undefined && earlyStatus !== null) {
      outcomes.push({ mutant: plan, status: earlyStatus, statusReason: plan.statusReason });
    } else if (plan !== undefined) {
      outcomes.push({ mutant: plan, status: 'NotTested', statusReason: NOT_TESTED_REASON });
    }
  }
  return outcomes;
}

interface BatchRun {
  readonly report: BatchReport;
  readonly planned: ReadonlyMap<string, WireMutant>;
  readonly tested: ReadonlyMap<string, WireMutant>;
  readonly tests: readonly WireTest[];
  readonly dryRunNetMs: number | null;
  readonly coverageReported: boolean | null;
}

const MAX_CONCURRENCY = 4;

/**
 * Stryker starts as many test runners, and type checkers, as its concurrency allows, and each start costs
 * seconds; more processes than mutants, or than half the cores, only add start-up time and contention.
 */
export function cappedConcurrency(mutants: number | null, cores: number): number {
  const limit = Math.min(Math.floor(cores / 2), MAX_CONCURRENCY);
  return Math.max(1, mutants === null ? limit : Math.min(mutants, limit));
}

async function batchMutantCount(batch: Batch, request: MutationRequest): Promise<number | null> {
  const files = new Set(batch.files.map((entry) => entry.file));
  try {
    const counts = await (request.countMutants ?? countMutants)({
      targetRoot: request.targetRoot,
      ranges: request.ranges.filter((range) => files.has(range.file)),
      intensity: request.intensity,
    });
    return counts.some((entry) => entry.mutants === null) ? null : counts.reduce((total, entry) => total + (entry.mutants ?? 0), 0);
  } catch {
    return null;
  }
}

interface BatchContext {
  readonly request: MutationRequest;
  readonly concurrency: number;
  /** Called once for each mutant with a result other than ignored. */
  readonly onResult: (mutant: WireMutant) => void;
  readonly configFile: string;
  readonly checkerEnabled: boolean;
  readonly shareMs: number;
  readonly remainingMs: number;
  readonly sandboxRoot: SandboxRoot;
}

async function runBatch(batch: Batch, context: BatchContext): Promise<BatchRun> {
  const { request, remainingMs } = context;
  const planned = new Map<string, WireMutant>();
  const tested = new Map<string, WireMutant>();
  let tests: readonly WireTest[] = [];
  let dryRunNetMs: number | null = null;
  let coverageReported: boolean | null = null;
  let plannedCount: number | null = null;
  const clock = request.clock ?? realClock;
  const launchedAt = clock.now();
  let dryRunAt: number | null = null;
  let mutantsRun = 0;

  const entry = request.workerEntry ?? workerPath();
  const overShareMs = context.shareMs * OVER_SHARE_FACTOR;
  const run = await runWorker({
    cwd: request.targetRoot,
    killAfterMs: Math.min(overShareMs, remainingMs),
    entry,
    clock,
    ...(request.onTargetOutput === undefined ? {} : { onOutput: request.onTargetOutput }),
    options: buildStrykerOptions({
      batch,
      preset: PRESETS[request.intensity],
      ignoreStatic: request.ignoreStatic,
      checkerEnabled: context.checkerEnabled,
      pluginPath: entry,
      configFile: context.configFile,
      concurrency: context.concurrency,
      ...(request.vitestConfigFile === undefined ? {} : { vitestConfigFile: request.vitestConfigFile }),
    }),
    onMessage(message) {
      if (message.type === 'dry-run') {
        dryRunAt = clock.now();
        tests = message.tests;
        dryRunNetMs = message.netMs;
        coverageReported = message.coverageReported ?? null;
      } else if (message.type === 'plan') {
        plannedCount = message.mutants.length;
        for (const mutant of message.mutants) planned.set(mutant.id, mutant);
      } else if (message.type === 'mutant') {
        if (message.mutant.status !== 'Ignored' && !tested.has(message.mutant.id)) {
          mutantsRun += 1;
          context.onResult(message.mutant);
        }
        tested.set(message.mutant.id, message.mutant);
      }
      request.onWorkerMessage?.(message);
    },
  });

  const endedAt = clock.now();
  // A killed run never reaches Stryker's own cleanup of its sandbox.
  clearSandboxes(context.sandboxRoot);

  const dryRunFailed = run.outcome === 'failed' && DRY_RUN_FAILURES.some((text) => (run.error ?? '').includes(text));
  const outcome: BatchOutcome =
    run.outcome === 'killed'
      ? overShareMs <= remainingMs
        ? 'killed-over-share'
        : 'killed-budget'
      : dryRunFailed
        ? 'dry-run-failed'
        : run.outcome;
  return {
    planned,
    tested,
    tests,
    dryRunNetMs,
    coverageReported,
    report: {
      index: batch.index,
      files: batch.files.map((file) => file.file),
      outcome,
      elapsedMs: Math.round(run.elapsedMs),
      planned: plannedCount,
      tested: tested.size,
      error: run.error,
      strykerStartMs: dryRunAt === null ? null : Math.round(dryRunAt - launchedAt),
      mutantsMs: dryRunAt === null ? null : Math.round(endedAt - dryRunAt),
      mutantsRun,
      concurrency: context.concurrency,
    },
  };
}

function mutationTimings(reports: readonly BatchReport[], dryRunNetMs: number | null): MutationTimings {
  const started = reports.filter((report) => report.strykerStartMs !== null);
  const sum = (pick: (report: BatchReport) => number | null): number => started.reduce((total, report) => total + (pick(report) ?? 0), 0);
  return {
    batchesStarted: started.length,
    strykerStartMs: sum((report) => report.strykerStartMs),
    dryRunNetMs: Math.round(dryRunNetMs ?? 0),
    mutantsMs: sum((report) => report.mutantsMs),
    mutantsRun: sum((report) => report.mutantsRun),
  };
}

function failedTypeCheck(run: BatchRun): boolean {
  return run.report.outcome === 'failed' && (run.report.error ?? '').includes(TYPE_CHECK_FAILURE);
}

export async function runMutation(request: MutationRequest): Promise<MutationResult> {
  const sandboxRoot = claimSandboxRoot(request.targetRoot);
  try {
    return await runBatches(request, sandboxRoot);
  } finally {
    sandboxRoot.release();
  }
}

async function runBatches(request: MutationRequest, sandboxRoot: SandboxRoot): Promise<MutationResult> {
  const preset = PRESETS[request.intensity];
  const batches = planBatches(request.ranges, preset.maxBatches, request.seed);
  const clock = request.clock ?? realClock;
  const configFile = path.join(ensureWorkDir(request.targetRoot), EMPTY_CONFIG_FILE);
  fs.writeFileSync(configFile, '{}\n');
  let checker = decideChecker(request.targetRoot);

  const hashes = new Map<string, string>();
  const sourceHash = (file: string): string => {
    let hash = hashes.get(file);
    if (hash === undefined) {
      hash = createHash('sha256').update(fs.readFileSync(path.join(request.targetRoot, file))).digest('hex');
      hashes.set(file, hash);
    }
    return hash;
  };

  const reports: BatchReport[] = [];
  const records: MutantRecord[] = [];
  const tests = new Map<string, TestInfo>();
  const unplannedFiles: string[] = [];
  let notTested = 0;
  let outOfScope = 0;
  let excludedByPreset = 0;
  const excluded = new Set<string>(excludedMutators(preset));
  let dryRunNetMs: number | null = null;

  function record(mutant: WireMutant, status: MutantStatus, statusReason: string | null): void {
    if (status === 'Ignored' && excluded.has(mutant.mutatorName)) {
      excludedByPreset += 1;
      return;
    }
    const file = relativeFile(request.targetRoot, mutant.fileName);
    const range = rangeForLine(request.ranges, file, mutant.start.line);
    if (range === null) {
      outOfScope += 1;
      return;
    }
    if (status === 'NotTested') notTested += 1;
    records.push({
      file,
      start: mutant.start,
      end: mutant.end,
      mutatorName: mutant.mutatorName,
      replacement: mutant.replacement,
      status,
      // The failure message of a killed mutant is whichever killing test ran first, so it is not kept.
      statusReason: status === 'Killed' ? null : statusReason,
      coveredBy: [...mutant.coveredBy].sort(),
      killedBy: [...mutant.killedBy].sort(),
      static: mutant.static,
      sourceHash: sourceHash(file),
      scopeKind: range.kind,
    });
  }

  const counts: (number | null)[] = [];
  for (const batch of batches) counts.push(await batchMutantCount(batch, request));
  // Counting is preparation, done in memory; the budget is for the Stryker runs.
  const budget = startBudget(request.budgetMs, () => clock.now());
  const total = counts.some((count) => count === null) ? null : counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
  let tested = 0;
  function onResult(mutant: WireMutant): void {
    if (request.onProgress === undefined) return;
    const file = relativeFile(request.targetRoot, mutant.fileName);
    if (rangeForLine(request.ranges, file, mutant.start.line) === null) return;
    tested += 1;
    request.onProgress({ type: 'mutant-tested', file, status: mutant.status ?? 'unknown', tested, total, at: clock.now() });
  }

  async function runWithinBudget(batch: Batch): Promise<BatchRun> {
    const remainingBatches = batches.length - batch.index;
    const concurrency = request.concurrency ?? cappedConcurrency(counts[batch.index] ?? null, request.cores ?? os.availableParallelism());
    const attempt = (): Promise<BatchRun> => {
      const remainingMs = budget.remainingMs();
      return runBatch(batch, {
        request,
        configFile,
        concurrency,
        onResult,
        checkerEnabled: checker.enabled,
        shareMs: remainingMs / remainingBatches,
        remainingMs,
        sandboxRoot,
      });
    };
    const first = await attempt();
    if (!checker.enabled || !failedTypeCheck(first) || budget.exhausted()) return first;
    checker = {
      ...checker,
      enabled: false,
      reason: `type checker disabled: target does not type-check under bruise's TypeScript ${checker.typescriptVersion ?? 'copy'}`,
    };
    return attempt();
  }

  async function recordUnimported(batch: Batch, run: BatchRun): Promise<BatchReport> {
    const { report } = run;
    if (report.outcome !== 'failed' || !(report.error ?? '').includes(NO_TESTS_EXECUTED) || request.hasTestFiles === undefined) {
      return report;
    }
    if (!(await request.hasTestFiles())) return { ...report, error: NO_TEST_FILES };
    const files = new Set(batch.files.map((entry) => entry.file));
    const lists = await listMutants({
      targetRoot: request.targetRoot,
      ranges: request.ranges.filter((range) => files.has(range.file)),
      intensity: request.intensity,
    });
    if (lists.some((list) => list.mutants === null)) return report;
    const mutants = lists.flatMap((list) => list.mutants ?? []);
    for (const mutant of mutants) {
      if (mutant.status === 'Ignored') record(mutant, 'Ignored', mutant.statusReason);
      else {
        onResult({ ...mutant, status: 'NoCoverage' });
        record(mutant, 'NoCoverage', UNIMPORTED_REASON);
      }
    }
    return { ...report, outcome: 'completed', error: null, planned: mutants.length, tested: mutants.length };
  }

  for (const batch of batches) {
    const files = batch.files.map((entry) => entry.file);
    if (budget.exhausted()) {
      reports.push({
        index: batch.index,
        files,
        outcome: 'not-launched',
        elapsedMs: 0,
        planned: null,
        tested: 0,
        error: null,
        strykerStartMs: null,
        mutantsMs: null,
        mutantsRun: 0,
        concurrency: null,
      });
      unplannedFiles.push(...files);
      continue;
    }
    const run = await runWithinBudget(batch);
    const report = await recordUnimported(batch, run);
    reports.push(report);
    dryRunNetMs = dryRunNetMs === null ? run.dryRunNetMs : dryRunNetMs + (run.dryRunNetMs ?? 0);

    for (const test of run.tests) {
      tests.set(test.id, { id: test.id, name: test.name, file: testFileOf(request.targetRoot, test) });
    }
    if (report.planned === null && report.outcome !== 'completed') unplannedFiles.push(...files);

    for (const outcome of reclassifyUncovered(resolveOutcomes(run.planned, run.tested), run.coverageReported)) {
      record(outcome.mutant, outcome.status, outcome.statusReason);
    }
  }

  fs.rmSync(configFile, { force: true });
  const staticSkipped = records.filter((mutant) => mutant.static && mutant.status === 'Ignored').length;
  return {
    mutants: records.sort(compareMutants),
    tests: [...tests.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    batches: reports,
    notTested: { reason: 'budget', mutants: notTested, unplannedFiles: unplannedFiles.sort() },
    staticSkipped: { count: staticSkipped, reason: STATIC_REASON },
    outOfScope,
    excludedByPreset,
    checker,
    targetConfigIgnored: findTargetConfig(request.targetRoot),
    strykerVersion: strykerVersion(),
    dryRunNetMs,
    timings: mutationTimings(reports, dryRunNetMs),
  };
}
