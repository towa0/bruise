import fs from 'node:fs';
import path from 'node:path';
import { claimSandboxRoot, ensureWorkDir, realClock, toPosix, type Clock, type MutantStatus, type Position } from '../core/index.js';
import { escapeGlob } from './batches.js';
import { STRYKER_TEMP_DIR } from './options.js';
import { runWorker, workerPath, type WorkerOutcome } from './process.js';
import { STREAM_REPORTER, type StrykerOptions, type WireMutant, type WireTest } from './worker.js';

export interface Span {
  readonly file: string;
  readonly start: Position;
  readonly end: Position;
}

export interface SpanRunRequest {
  /** A workspace copy of the target: Stryker runs with it as the working directory. */
  readonly targetRoot: string;
  readonly spans: readonly Span[];
  /** The only test files that run, relative to targetRoot. */
  readonly testFiles: readonly string[];
  readonly killAfterMs: number;
  readonly vitestConfigFile?: string;
  readonly clock?: Clock;
  readonly onTargetOutput?: (text: string) => void;
}

export interface SpanMutant {
  readonly file: string;
  readonly start: Position;
  readonly end: Position;
  readonly mutatorName: string;
  readonly replacement: string;
  readonly status: MutantStatus;
  /** Names of the tests that failed with this mutant active. */
  readonly killedBy: readonly string[];
}

export interface SpanRun {
  readonly outcome: WorkerOutcome;
  readonly error: string | null;
  readonly mutants: readonly SpanMutant[];
}

/** Stryker reads a column range as 0-based; a mutant's position here is 1-based. */
export function spanPattern(span: Span): string {
  const { start, end } = span;
  return `${escapeGlob(span.file)}:${String(start.line)}:${String(start.column - 1)}-${String(end.line)}:${String(end.column - 1)}`;
}

type LogLevel = NonNullable<StrykerOptions['logLevel']>;

// Stryker types the level as an enum that only its api package exports; the value is this string.
const LOG_OFF = 'off' as LogLevel;

/**
 * Mutates the given spans and runs only the given test files against them, with every mutator on and bail off,
 * so that each mutant reports every test that kills it.
 */
export async function runSpans(request: SpanRunRequest): Promise<SpanRun> {
  const sandboxRoot = claimSandboxRoot(request.targetRoot);
  const configFile = path.join(ensureWorkDir(request.targetRoot), 'stryker.config.json');
  try {
    fs.writeFileSync(configFile, '{}\n');
    const entry = workerPath();
    const options: StrykerOptions & { configFile: string } = {
      configFile,
      mutate: [...new Set(request.spans.map(spanPattern))],
      testFiles: request.testFiles.map(escapeGlob),
      testRunner: 'vitest',
      ...(request.vitestConfigFile === undefined ? {} : { vitest: { configFile: request.vitestConfigFile } }),
      checkers: [],
      coverageAnalysis: 'perTest',
      ignoreStatic: false,
      disableBail: true,
      reporters: [STREAM_REPORTER],
      appendPlugins: [entry],
      tempDirName: STRYKER_TEMP_DIR,
      cleanTempDir: 'always',
      ignorePatterns: ['.bruise', STRYKER_TEMP_DIR],
      incremental: false,
      logLevel: LOG_OFF,
      fileLogLevel: LOG_OFF,
      allowConsoleColors: false,
      concurrency: 1,
    };
    const tests = new Map<string, WireTest>();
    const tested = new Map<string, WireMutant>();
    const run = await runWorker({
      cwd: request.targetRoot,
      killAfterMs: request.killAfterMs,
      entry,
      clock: request.clock ?? realClock,
      ...(request.onTargetOutput === undefined ? {} : { onOutput: request.onTargetOutput }),
      options,
      onMessage(message) {
        if (message.type === 'dry-run') for (const test of message.tests) tests.set(test.id, test);
        else if (message.type === 'mutant') tested.set(message.mutant.id, message.mutant);
      },
    });
    const mutants = [...tested.values()].map((mutant): SpanMutant => ({
      file: toPosix(path.relative(request.targetRoot, path.resolve(request.targetRoot, mutant.fileName))),
      start: mutant.start,
      end: mutant.end,
      mutatorName: mutant.mutatorName,
      replacement: mutant.replacement,
      status: (mutant.status ?? 'NotTested') as MutantStatus,
      killedBy: mutant.killedBy.flatMap((id) => tests.get(id)?.name ?? []),
    }));
    return { outcome: run.outcome, error: run.error, mutants };
  } finally {
    fs.rmSync(configFile, { force: true });
    sandboxRoot.release();
  }
}
