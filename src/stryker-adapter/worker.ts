import { Stryker } from '@stryker-mutator/core';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type StrykerOptions = ConstructorParameters<typeof Stryker>[0];
type StrykerMutant = Awaited<ReturnType<Stryker['runMutationTest']>>[number];

export interface WireMutant {
  readonly id: string;
  readonly fileName: string;
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
  readonly mutatorName: string;
  readonly replacement: string;
  readonly status: string | null;
  readonly statusReason: string | null;
  readonly coveredBy: readonly string[];
  readonly killedBy: readonly string[];
  readonly static: boolean;
  readonly testsCompleted: number | null;
}

export interface WireTest {
  readonly id: string;
  readonly name: string;
  readonly fileName: string | null;
  readonly timeSpentMs: number;
}

export type WorkerMessage =
  | {
      readonly type: 'dry-run';
      readonly netMs: number;
      readonly tests: readonly WireTest[];
      /** Whether the test runner reported mutant coverage at all; Stryker then decides which tests cover each mutant. */
      readonly coverageReported?: boolean;
    }
  | { readonly type: 'plan'; readonly mutants: readonly WireMutant[] }
  | { readonly type: 'mutant'; readonly mutant: WireMutant }
  | { readonly type: 'done' }
  | { readonly type: 'error'; readonly message: string };

export interface StartMessage {
  readonly type: 'start';
  readonly options: StrykerOptions;
}

export const STREAM_REPORTER = 'bruise-stream';

interface DryRunEvent {
  readonly timing: { readonly net: number };
  readonly result: {
    readonly mutantCoverage?: unknown;
    readonly tests: readonly {
      readonly id: string;
      readonly name: string;
      readonly fileName?: string;
      readonly timeSpentMs: number;
    }[];
  };
}

interface PlanEvent {
  readonly mutantPlans: readonly { readonly mutant: Partial<StrykerMutant> & Pick<StrykerMutant, 'id' | 'fileName'> }[];
}

function send(message: WorkerMessage): void {
  process.send?.(message);
}

type PlanMutant = PlanEvent['mutantPlans'][number]['mutant'];

interface Position {
  readonly line: number;
  readonly column: number;
}

function toWire(mutant: PlanMutant, convert: (position: Position) => Position): WireMutant {
  const zero = { line: 0, column: 0 };
  return {
    id: mutant.id,
    fileName: mutant.fileName,
    start: mutant.location === undefined ? zero : convert(mutant.location.start),
    end: mutant.location === undefined ? zero : convert(mutant.location.end),
    mutatorName: mutant.mutatorName ?? '',
    replacement: mutant.replacement ?? '',
    status: mutant.status ?? null,
    statusReason: mutant.statusReason ?? null,
    coveredBy: mutant.coveredBy ?? [],
    killedBy: mutant.killedBy ?? [],
    static: mutant.static ?? false,
    testsCompleted: mutant.testsCompleted ?? null,
  };
}

/** A planned mutant carries Stryker's internal 0-based position; a tested one already carries the 1-based one. */
export function plannedToWire(mutant: PlanMutant): WireMutant {
  return toWire(mutant, (position) => ({ line: position.line + 1, column: position.column + 1 }));
}

export function testedToWire(mutant: StrykerMutant): WireMutant {
  return toWire(mutant, (position) => position);
}

const streamReporter = {
  onDryRunCompleted(event: DryRunEvent): void {
    send({
      type: 'dry-run',
      netMs: event.timing.net,
      coverageReported: event.result.mutantCoverage !== undefined,
      tests: event.result.tests.map((test) => ({
        id: test.id,
        name: test.name,
        fileName: test.fileName ?? null,
        timeSpentMs: test.timeSpentMs,
      })),
    });
  },
  onMutationTestingPlanReady(event: PlanEvent): void {
    send({ type: 'plan', mutants: event.mutantPlans.map((plan) => plannedToWire(plan.mutant)) });
  },
  onMutantTested(result: StrykerMutant): void {
    send({ type: 'mutant', mutant: testedToWire(result) });
  },
};

// Stryker loads this file as a plugin, in this process and in each of its own worker processes.
export const strykerPlugins = [{ kind: 'Reporter', name: STREAM_REPORTER, value: streamReporter }];

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const here = fileURLToPath(import.meta.url);
  const same = (a: string, b: string): boolean =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  return same(path.resolve(entry), here);
}

function exitAfterFlush(code: number): void {
  if (process.connected) process.disconnect();
  process.exit(code);
}

const MAX_CAUSE_LENGTH = 300;

/** The first line of a dry run error, with paths into the sandbox copy made project-relative. */
export function causeLine(errorMessage: string, projectRoot: string): string {
  const line = errorMessage.trim().split(/\r?\n/)[0] ?? '';
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The root may be written with either separator, or percent-encoded in a file URL.
  const root = projectRoot
    .split(/[\\/]/)
    .map((part) => `(?:${escape(part)}|${escape(encodeURI(part))})`)
    .join('[\\\\/]');
  // SANDBOX_ROOT_NAME, repeated: this file has no local imports so that Node can run it uncompiled.
  const sandboxPath = new RegExp(
    `(?:(?:file:///?)?${root}[\\\\/])?\\.bruise-stryker[\\\\/]sandbox-[^\\\\/\\s'"]*((?:[\\\\/][^\\\\/\\s'":]*)*)`,
    'gi',
  );
  const relative = line.replace(sandboxPath, (_, rest: string) => rest.slice(1).replaceAll('\\', '/'));
  return relative.length > MAX_CAUSE_LENGTH ? `${relative.slice(0, MAX_CAUSE_LENGTH)}...` : relative;
}

interface DryRunExecutorModule {
  readonly DryRunExecutor: { readonly prototype: { logErrorsInInitialRun(runResult: { readonly errorMessage?: string }): void } };
}

/** Stryker only logs the cause of a dry run error, and bruise runs it with logging off. */
async function captureDryRunError(keep: (errorMessage: string) => void): Promise<void> {
  try {
    const manifest = createRequire(import.meta.url).resolve('@stryker-mutator/core/package.json');
    // The package exports hide this module, so it is loaded by file URL.
    const file = path.join(path.dirname(manifest), 'dist/src/process/3-dry-run-executor.js');
    const { DryRunExecutor } = (await import(pathToFileURL(file).href)) as DryRunExecutorModule;
    const executor = DryRunExecutor.prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = executor.logErrorsInInitialRun;
    if (typeof original !== 'function') return;
    executor.logErrorsInInitialRun = function (runResult) {
      if (typeof runResult.errorMessage === 'string') keep(runResult.errorMessage);
      original.call(this, runResult);
    };
  } catch {
    // Without the cause the run reports what it did before.
  }
}

async function run(options: StrykerOptions): Promise<void> {
  let cause = '';
  await captureDryRunError((errorMessage) => {
    cause = causeLine(errorMessage, process.cwd());
  });
  try {
    await new Stryker(options).runMutationTest();
    process.send?.({ type: 'done' } satisfies WorkerMessage, () => exitAfterFlush(0));
  } catch (error) {
    let message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    // The first line is the one the report shows.
    if (cause !== '') message = message.replace(/^.*/, (first) => `${first}: ${cause}`);
    process.send?.({ type: 'error', message } satisfies WorkerMessage, () => exitAfterFlush(1));
  }
}

if (isEntryPoint()) {
  process.once('message', (message: StartMessage) => {
    void run(message.options);
  });
}
