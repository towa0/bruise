import fs from 'node:fs';
import path from 'node:path';
import { functionLabel, toPosix, type ScopeRange } from '../core/index.js';
import { callSiteKey, projectFrames, scopedFrame, type ProjectFrame } from '../fault-recon/call-site.js';
import { patchedBeforeTestsReason, pristineFingerprints, type Fingerprints } from '../fault-recon/conflicts.js';
import type { VitestNodeModule } from '../fault-recon/index.js';
import { priorOf } from '../severity/index.js';
import { hasTestFiles, NO_TEST_FILES, runInstrumented, type TestRecord } from './instrumented.js';
import type { CallSite, Discovery, FileConflict, ReachingTest } from './types.js';

export interface DiscoveryRequest {
  readonly targetRoot: string;
  readonly configFile: string;
  readonly ranges: readonly ScopeRange[];
  readonly vitestNode: VitestNodeModule;
  /** Taken from this process when omitted. */
  readonly pristine?: Fingerprints;
  readonly timeoutMs?: number;
  /** Receives what the target's own tests write to stdout and stderr; it is discarded without one. */
  readonly onTargetOutput?: (text: string) => void;
  /** Replaces the measured duration of a test body, which the order of a site's tests follows. */
  readonly durationOf?: (test: { readonly file: string; readonly name: string }, measuredMs: number) => number;
}

// A call inside a callback, such as a Promise executor, is named after the function around it.
function enclosingFunctionName(frames: readonly ProjectFrame[]): string | null {
  const file = frames[0]?.file;
  return frames.find((frame) => frame.file === file && frame.functionName !== null)?.functionName ?? null;
}

function callerLabel(frames: readonly ProjectFrame[], from: ProjectFrame): string {
  return functionLabel(from.file, from.line, enclosingFunctionName(frames.slice(frames.indexOf(from))));
}

interface SiteBuilder {
  readonly innermost: ProjectFrame;
  readonly functionName: string | null;
  readonly path: 'fetch' | 'http';
  readonly range: ScopeRange;
  readonly frames: Map<string, ProjectFrame>;
  readonly callsByTest: Map<string, number>;
  readonly callersByTest: Map<string, Set<string>>;
  readonly callers: Set<string>;
  unattributedCalls: number;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const EMPTY: Discovery = {
  status: 'completed',
  statusReason: null,
  budgetExhausted: false,
  sites: [],
  outOfScopeSites: 0,
  conflicts: [],
};

export async function discoverCallSites(request: DiscoveryRequest): Promise<Discovery> {
  const { ranges } = request;
  const targetRoot = fs.realpathSync.native(request.targetRoot);
  const scopedFiles = [...new Set(ranges.map((range) => range.file))];
  if (scopedFiles.length === 0) return EMPTY;

  const run = await runInstrumented({
    targetRoot,
    configFile: request.configFile,
    vitestNode: request.vitestNode,
    pristine: request.pristine ?? (await pristineFingerprints()),
    mode: { kind: 'recon' },
    options: { related: scopedFiles.map((file) => path.join(targetRoot, file)), passWithNoTests: true },
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.onTargetOutput === undefined ? {} : { onTargetOutput: request.onTargetOutput }),
  });
  if (run.killed) {
    return {
      ...EMPTY,
      status: 'inconclusive',
      statusReason: 'the budget ran out before call sites were discovered',
      budgetExhausted: true,
    };
  }
  if (run.crash !== null && !run.noTestFiles) {
    return { ...EMPTY, status: 'inconclusive', statusReason: `the unfaulted test run failed: ${run.crash}` };
  }
  // None related to the scoped files means no site; none at all usually means the wrong directory.
  if (run.noTestFiles && !(await hasTestFiles({ ...request, targetRoot }))) {
    return { ...EMPTY, status: 'inconclusive', statusReason: NO_TEST_FILES };
  }

  const patchedByFile = new Map<string, Set<string>>();
  for (const event of run.events) {
    if (event.type !== 'conflict') continue;
    if (event.testFile === null) {
      return {
        ...EMPTY,
        status: 'inconclusive',
        statusReason: patchedBeforeTestsReason(event.patched, event.environment),
      };
    }
    const file = toPosix(path.relative(targetRoot, event.testFile));
    const patched = patchedByFile.get(file) ?? new Set<string>();
    for (const name of event.patched) patched.add(name);
    patchedByFile.set(file, patched);
  }
  const conflicts: FileConflict[] = [...patchedByFile.entries()]
    .map(([testFile, patched]) => ({ testFile, patched: [...patched].sort() }))
    .sort((a, b) => compareText(a.testFile, b.testFile));

  const tests = new Map<string, TestRecord>(run.tests.map((test) => [test.id, test]));
  const durations = new Map<string, number>();
  for (const event of run.events) {
    if (event.type === 'body-end') durations.set(event.testId, event.durationMs);
  }

  const builders = new Map<string, SiteBuilder>();
  const outOfScope = new Set<string>();
  for (const event of run.events) {
    if (event.type !== 'call') continue;
    const frames = projectFrames(event.frames, targetRoot);
    const innermost = frames[0];
    if (innermost === undefined) continue;
    const key = callSiteKey(innermost);
    // Calls that reach the site only through unchanged code are not the change's calls, so they count for nothing.
    const scoped = scopedFrame(frames, ranges);
    if (scoped === null) {
      outOfScope.add(key);
      continue;
    }
    const builder = builders.get(key) ?? {
      innermost,
      functionName: enclosingFunctionName(frames),
      path: event.path,
      range: scoped.range,
      frames: new Map<string, ProjectFrame>(),
      callsByTest: new Map<string, number>(),
      callersByTest: new Map<string, Set<string>>(),
      callers: new Set<string>(),
      unattributedCalls: 0,
    };
    builders.set(key, builder);
    for (const frame of frames) builder.frames.set(callSiteKey(frame), frame);
    const caller = callerLabel(frames, scoped.frame);
    builder.callers.add(caller);

    const test = event.testId === null ? undefined : tests.get(event.testId);
    if (event.testId === null) builder.unattributedCalls += 1;
    else if (test?.state === 'pass' && !patchedByFile.has(test.file)) {
      builder.callsByTest.set(test.id, (builder.callsByTest.get(test.id) ?? 0) + 1);
      const callers = builder.callersByTest.get(test.id) ?? new Set<string>();
      callers.add(caller);
      builder.callersByTest.set(test.id, callers);
    }
  }
  for (const key of builders.keys()) outOfScope.delete(key);

  const sites: CallSite[] = [...builders.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([key, builder]) => {
      const reachedBy: ReachingTest[] = [...builder.callsByTest.entries()]
        .flatMap(([id, calls]) => {
          const test = tests.get(id);
          const measured = durations.get(id);
          if (test === undefined || measured === undefined) return [];
          const durationMs = request.durationOf?.({ file: test.file, name: test.name }, measured) ?? measured;
          return [{ test: { id, file: test.file, name: test.name }, durationMs, calls, reachedFrom: [...(builder.callersByTest.get(id) ?? [])].sort() }];
        })
        .sort(
          (a, b) =>
            a.durationMs - b.durationMs ||
            compareText(a.test.file, b.test.file) ||
            compareText(a.test.name, b.test.name) ||
            compareText(a.test.id, b.test.id),
        );
      const { innermost } = builder;
      return {
        key,
        file: innermost.file,
        line: innermost.line,
        column: innermost.column,
        functionName: builder.functionName,
        path: builder.path,
        frames: [...builder.frames.values()],
        reachedFrom: [...builder.callers].sort(),
        scopeKind: builder.range.kind,
        prior: priorOf(innermost.file, builder.functionName ?? ''),
        reachedBy,
        unattributedCalls: builder.unattributedCalls,
      };
    });

  return { ...EMPTY, sites, outOfScopeSites: outOfScope.size, conflicts };
}
