import fs from 'node:fs';
import {
  BASELINE_FILE,
  entryKey,
  loadBaseline,
  repositoryPath,
  serializeBaseline,
  type Baseline,
  type BaselineEntry,
  type MutationEntry,
} from '../baseline/index.js';
import type { FaultFindingKind } from '../core/index.js';
import { BruiseError, EXIT_CLEAN, EXIT_INCONCLUSIVE, type Finding, type RunOptions, type RunResult } from '../orchestrator/index.js';
import { renderText } from '../reporter/index.js';
import type { BaselineCliOptions } from './args.js';

export interface BaselineIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

function entryCount(count: number): string {
  return `${count} ${count === 1 ? 'entry' : 'entries'}`;
}

function messageOf(error: unknown): string {
  if (error instanceof BruiseError) return error.message;
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

type Converted = { readonly entry: BaselineEntry } | { readonly problem: string };

function toEntry(finding: Finding, prefix: string): Converted {
  const where = `${finding.file}:${finding.line} ${finding.kind}`;
  const file = repositoryPath(prefix, finding.file);
  if (finding.kind === 'invalid-ignore') return { problem: `${where}, an ignore comment needs a reason, not a baseline entry` };
  if (finding.mutation !== null) {
    const { mutatorName, replacement, statement, scope, count = 1 } = finding.mutation;
    if (statement === null || scope === undefined) return { problem: `${where}, no enclosing statement was found` };
    return { entry: { source: 'mutation', file, mutator: mutatorName, replacement, statement, scope, ...(count > 1 ? { count } : {}), reason: null } };
  }
  const { statement, scope, count = 1 } = finding.fault ?? {};
  const named = { source: 'fault' as const, file, function: finding.functionName, kind: finding.kind as FaultFindingKind };
  if (statement === undefined || scope === undefined) return { entry: { ...named, reason: null } };
  return { entry: { ...named, statement, scope, ...(count > 1 ? { count } : {}), reason: null } };
}

/** The entry a new one takes over from: the one of its scope, else one without a scope. */
function predecessor(entries: readonly BaselineEntry[], next: BaselineEntry): BaselineEntry | undefined {
  if (next.source === 'fault') {
    if (next.scope === undefined) return undefined;
    return (
      entries.find((entry) => entryKey(entry) === entryKey(next)) ??
      entries.find(
        (entry) =>
          entry.source === 'fault' &&
          entry.scope === undefined &&
          entry.file === next.file &&
          entry.function === next.function &&
          entry.kind === next.kind,
      )
    );
  }
  const same = entries.filter(
    (entry): entry is MutationEntry =>
      entry.source === 'mutation' &&
      entry.file === next.file &&
      entry.mutator === next.mutator &&
      entry.replacement === next.replacement &&
      entry.statement === next.statement,
  );
  return same.find((entry) => entry.scope === next.scope) ?? same.find((entry) => entry.scope === undefined);
}

/** Runs the check and writes its findings to the baseline, keeping what is there and its reasons. */
export async function runBaseline(
  options: BaselineCliOptions,
  io: BaselineIo,
  run: (options: RunOptions) => Promise<RunResult>,
): Promise<number> {
  let baseline: Baseline;
  let result: RunResult;
  try {
    baseline = await loadBaseline(options.cwd);
    result = await run({
      cwd: options.cwd,
      level: options.level,
      ...(options.base === undefined ? {} : { base: options.base }),
      ...(options.seed === undefined ? {} : { seed: options.seed }),
      ...(options.verbose ? { onTargetOutput: (text: string) => io.stderr(text) } : {}),
    });
  } catch (error) {
    io.stderr(`bruise: ${messageOf(error)}\n`);
    return EXIT_INCONCLUSIVE;
  }

  io.stdout(renderText(result));
  if (result.status === 'error' || result.status === 'inconclusive') {
    io.stdout(`\nNothing written: the run is ${result.status}, so its findings are not a baseline\n`);
    return EXIT_INCONCLUSIVE;
  }

  const stale = new Set((result.baseline?.stale ?? []).map(entryKey));
  const current = baseline.entries.filter((entry) => !(options.prune && stale.has(entryKey(entry))));
  const known = new Set(current.map(entryKey));
  const added = new Map<string, BaselineEntry>();
  const replaced = new Set<BaselineEntry>();
  const rewritten = new Set<BaselineEntry>();
  const copied: string[] = [];
  const problems: string[] = [];
  // An ignored finding adds nothing, but the entry that hides it may still need its scope.
  const found = [
    ...result.findings.map((finding) => ({ finding, reported: true })),
    ...result.ignored.map(({ finding }) => ({ finding, reported: false })),
  ];
  for (const { finding, reported } of found) {
    const converted = toEntry(finding, baseline.prefix);
    if ('problem' in converted) {
      if (reported) problems.push(converted.problem);
      continue;
    }
    const { entry } = converted;
    const key = entryKey(entry);
    const old = predecessor(current, entry);
    if (old === undefined) {
      if (reported && !known.has(key)) added.set(key, entry);
      continue;
    }
    if (old.scope !== undefined && (old.count ?? 1) >= ((finding.mutation ?? finding.fault)?.count ?? 1)) continue;
    // An old fault entry may also stand for calls this run did not discover, so it stays in the file.
    if (old.source === 'mutation' || old.scope !== undefined) replaced.add(old);
    else rewritten.add(old);
    added.set(key, { ...entry, reason: old.reason });
    const { mutation } = finding;
    const mutant = mutation === null ? '' : ` (${mutation.mutatorName}: ${mutation.replacement.replace(/\s+/g, ' ')})`;
    copied.push(`Reason copied to ${finding.file}:${finding.line} ${finding.kind}${mutant}: ${old.reason ?? '(no reason)'}`);
  }

  const kept = current.filter((entry) => !replaced.has(entry));
  const marked = kept.map((entry) => (entry.source === 'fault' && rewritten.has(entry) ? { ...entry, rewritten: true as const } : entry));
  const entries = [...marked, ...added.values()];
  fs.writeFileSync(baseline.path, serializeBaseline(entries));
  const pruned = baseline.entries.length - current.length;
  const lines = [
    '',
    `Wrote ${BASELINE_FILE}: ${entryCount(entries.length)}, ${added.size} added, ${kept.length} kept, ${pruned} pruned`,
    ...copied,
    ...baseline.entries.flatMap((entry) =>
      entry.source === 'fault' && !current.includes(entry)
        ? [`Pruned: ${entry.file}: ${entry.kind} in ${entry.function ?? 'an anonymous function'}: ${entry.reason ?? '(no reason)'}`]
        : [],
    ),
    ...problems.map((problem) => `Not written: ${problem}`),
  ];
  if (!options.prune && stale.size > 0) {
    const one = stale.size === 1;
    lines.push(`${stale.size} stale ${one ? 'entry' : 'entries'} kept; bruise baseline --prune removes ${one ? 'it' : 'them'}`);
  }
  if (result.status === 'partial') lines.push('The run was partial: findings in what it did not check are not in the baseline');
  io.stdout(`${lines.join('\n')}\n`);
  return EXIT_CLEAN;
}
