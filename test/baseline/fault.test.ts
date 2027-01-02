import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyIgnores,
  BASELINE_FILE,
  loadBaseline,
  parseBaseline,
  serializeBaseline,
  type BaselineEntry,
  type FaultEntry,
} from '../../src/baseline/index.js';
import { runCli } from '../../src/cli/run.js';
import type { RunResult } from '../../src/orchestrator/index.js';
import { renderText } from '../../src/reporter/index.js';
import { faultFinding, runResult, site, siteResult } from '../helpers/run-fixtures.js';
import { createTempRepo, type TempRepo } from '../helpers/temp-repo.js';

const repos: TempRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

const FILE = 'src/a.ts';
const HINT = 'run bruise baseline to rewrite it';

function repo(source: string): TempRepo {
  const created = createTempRepo();
  repos.push(created);
  created.write(FILE, source);
  created.commit('Base');
  return created;
}

const old = (fn: string | null, overrides: Partial<FaultEntry> = {}): FaultEntry => ({
  source: 'fault',
  file: FILE,
  function: fn,
  kind: 'hang-no-timeout',
  reason: 'accepted',
  ...overrides,
});

function lines(...body: string[]): string {
  return `${body.join('\n')}\n`;
}

const load = (...body: string[]): string => lines('export async function load() {', ...body.map((line) => `  ${line}`), '}');

interface Options {
  /** The function of the nth `fetch(` of the file. */
  readonly names?: readonly (string | null)[];
  /** Calls, by position, discovered but never faulted. */
  readonly skipped?: readonly number[];
  /** Calls, by position, the run never discovered. */
  readonly unseen?: readonly number[];
  /** Calls, by position, that handled the fault. */
  readonly handled?: readonly number[];
  /** Calls, by position, whose faulted run decided nothing. */
  readonly inconclusive?: readonly number[];
}

/** A run over every `fetch(` of the file, judged by the real matching. */
async function checked(target: TempRepo, options: Options = {}): Promise<RunResult> {
  const loaded = await loadBaseline(target.dir);
  const calls = target
    .read(FILE)
    .split('\n')
    .flatMap((text, index) => [...text.matchAll(/fetch\(/g)].map((match) => ({ line: index + 1, column: match.index + 1 })))
    .map(({ line, column }, n) => {
      const functionName = options.names === undefined ? 'load' : (options.names[n] ?? null);
      return site({ key: `${FILE}:${line}:${column}`, file: FILE, line, column, functionName });
    });
  const seen = calls.flatMap((call, n) => (options.unseen?.includes(n) || options.skipped?.includes(n) ? [] : [{ call, n }]));
  const outcome = applyIgnores({
    targetRoot: target.dir,
    baseline: loaded,
    findings: seen
      .filter(({ n }) => !options.handled?.includes(n) && !options.inconclusive?.includes(n))
      .map(({ call }) => faultFinding({ file: FILE, line: call.line, column: call.column, functionName: call.functionName })),
    mutants: [],
    mutationRanges: [],
    faultRanges: [{ file: FILE, startLine: 1, endLine: 100, kind: 'changed', staticRegion: false }],
    faulted: seen.map(({ call, n }) =>
      options.inconclusive?.includes(n)
        ? siteResult({ site: call, verdict: 'inconclusive', findingKind: null })
        : siteResult({ site: call, findingKind: options.handled?.includes(n) ? null : 'hang-no-timeout' }),
    ),
    unfaulted: calls.filter((_, n) => options.skipped?.includes(n)),
  });
  return runResult({
    findings: outcome.findings,
    ignored: outcome.ignored,
    baseline: { file: BASELINE_FILE, present: true, entries: loaded.entries.length, stale: outcome.stale, notEvaluated: outcome.notEvaluated },
  });
}

async function accept(target: TempRepo, result: RunResult, ...flags: string[]): Promise<string> {
  let stdout = '';
  const code = await runCli(
    ['baseline', '--level', 'poke', ...flags, '--cwd', target.dir],
    { stdout: (text) => (stdout += text), stderr: () => undefined },
    { run: () => Promise.resolve(result) },
  );
  expect(code).toBe(0);
  return stdout;
}

const written = (target: TempRepo): BaselineEntry[] => parseBaseline(fs.readFileSync(path.join(target.dir, BASELINE_FILE), 'utf8'));
const reportedLines = (result: RunResult): number[] => result.findings.map(({ line }) => line);

/** Accepts every finding of the first source, then checks the second against that baseline. */
async function acceptedThen(before: string, after: string, options: Options = {}, later: Options = options): Promise<RunResult> {
  const target = repo(before);
  await accept(target, await checked(target, options));
  target.write(FILE, after);
  return checked(target, later);
}

describe('a fault baseline entry only hides the accepted call', () => {
  it('reports a second fetch in the same function', async () => {
    const result = await acceptedThen(load("await fetch('/a');"), load("await fetch('/a');", "await fetch('/b');"));
    expect(reportedLines(result)).toEqual([3]);
    expect(result.ignored).toHaveLength(1);
  });

  it('tells unnamed route callbacks apart', async () => {
    const get = "app.get('/a', async () => { await fetch(url); });";
    const post = "app.post('/a', async () => { await fetch(url); });";
    const result = await acceptedThen(lines(get), lines(get, post), { names: [] });
    expect(reportedLines(result)).toEqual([2]);
  });

  it('tells same-named methods of different objects apart', async () => {
    const card = 'const card = { async charge() { await fetch(url); } };';
    const bank = 'const bank = { async charge() { await fetch(url); } };';
    const result = await acceptedThen(lines(card), lines(card, bank), { names: ['charge', 'charge'] });
    expect(reportedLines(result)).toEqual([2]);
  });

  it('reports every copy once the scope holds a third identical one', async () => {
    const two = ['await fetch(url);', 'await fetch(url);'];
    const result = await acceptedThen(load(...two), load(...two, 'await fetch(url);'));
    expect(reportedLines(result)).toEqual([2, 3, 4]);
    expect(result.findings[0]?.message).toContain('accepts 2 of this statement in load, which now holds 3');
    expect(result.baseline).toMatchObject({ stale: [], notEvaluated: [] });
  });

  it('hides nothing for an old entry that matches two calls, even when only one has the finding', async () => {
    const target = repo(load("await fetch('/a');", "await fetch('/b');"));
    target.write(BASELINE_FILE, serializeBaseline([old('load')]));
    for (const options of [{}, { handled: [1] }, { skipped: [1] }]) {
      const result = await checked(target, options);
      expect(result.ignored).toEqual([]);
      expect(result.findings[0]?.message).toContain('BEFORE running bruise baseline');
      expect(renderText(result)).not.toContain(HINT);
    }
  });

  it('keeps a moved or reformatted call hidden', async () => {
    const result = await acceptedThen(load("await fetch('/a', { method: 'GET' });"), lines('const x = 1;', load("await fetch('/a', {", "  method: 'GET',", '});')));
    expect(result.findings).toEqual([]);
    expect(result.ignored).toHaveLength(1);
  });

  it('keeps two copies accepted together, and one call reached by two callers, hidden', async () => {
    const source = load('await fetch(url);', 'await fetch(url);');
    expect((await acceptedThen(source, source)).findings).toEqual([]);
    const target = repo(load('await fetch(url);'));
    const result = await checked(target);
    await accept(target, runResult({ ...result, findings: [...result.findings, ...result.findings] }));
    expect(written(target)).toHaveLength(1);
    expect((await checked(target)).findings).toEqual([]);
  });
});

describe('old fault entries', () => {
  it('keep hiding their only call and say once to rewrite the entry', async () => {
    const target = repo(load("await fetch('/a');"));
    target.write(BASELINE_FILE, serializeBaseline([old('load')]));
    const result = await checked(target);
    expect(result.findings).toEqual([]);
    expect(renderText(result).split(HINT)).toHaveLength(2);

    const stdout = await accept(target, result);
    expect(stdout).toContain('Reason copied to src/a.ts:2 hang-no-timeout: accepted');
    expect(written(target)).toHaveLength(2);
    const after = await checked(target);
    expect(after.findings).toEqual([]);
    expect(after.baseline).toMatchObject({ stale: [], notEvaluated: [] });
    expect(renderText(after)).not.toContain(HINT);
  });

  it('give no rewrite hint when nothing is old', async () => {
    const source = load("await fetch('/a');");
    expect(renderText(await acceptedThen(source, source))).not.toContain(HINT);
  });

  it('hide nothing once rewritten, and pass their reason on', async () => {
    const target = repo(load("await fetch('/a');"));
    target.write(BASELINE_FILE, serializeBaseline([old('load')]));
    await accept(target, await checked(target));
    target.write(FILE, load("await fetch('/b');"));
    const result = await checked(target);
    expect(reportedLines(result)).toEqual([2]);
    expect(result.findings[0]?.message).toContain('accepted');
    expect(result.baseline?.notEvaluated).toEqual([]);
    await accept(target, result);
    expect((await checked(target)).ignored).toMatchObject([{ reason: 'accepted' }]);
  });

  it('stay rewritten after --prune removes the entry that replaced them', async () => {
    const target = repo(load("await fetch('/a');"));
    target.write(BASELINE_FILE, serializeBaseline([old('load')]));
    await accept(target, await checked(target));
    await accept(target, await checked(target, { handled: [0] }), '--prune');
    const marked = old('load', { rewritten: true });
    expect(written(target)).toEqual([marked]);

    target.write(FILE, load("await fetch('/new');"));
    const result = await checked(target);
    expect(result.ignored).toEqual([]);
    expect(result.findings[0]?.message).toContain('reason: accepted');
    expect(result.baseline).toMatchObject({ stale: [], notEvaluated: [] });
    const handled = await checked(target, { handled: [0] });
    expect(handled.baseline).toMatchObject({ stale: [], notEvaluated: [] });
    await accept(target, result);
    expect((await checked(target)).ignored).toMatchObject([{ reason: 'accepted' }]);
    expect(() => parseBaseline(JSON.stringify({ version: 1, entries: [marked] }))).toThrow('unknown field "rewritten"');
  });

  it('survive bruise baseline on a narrow diff, with their reasons', async () => {
    const target = repo(load("await fetch('/a');", "await fetch('/b');"));
    target.write(BASELINE_FILE, serializeBaseline([old('load')]));
    await accept(target, await checked(target, { unseen: [1] }), '--prune');
    expect(written(target)).toContainEqual(old('load', { rewritten: true }));
    const result = await checked(target, { unseen: [0] });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.message).toContain('accepted');
  });

  it('are kept when they match no call, and printed when --prune removes an old entry', async () => {
    const target = repo(load("await fetch('/a');"));
    const renamed = old('oldName', { reason: 'why' });
    const handled = old('load', { reason: 'fine' });
    target.write(BASELINE_FILE, serializeBaseline([renamed, handled]));
    const result = await checked(target, { handled: [0] });
    await accept(target, result);
    expect(written(target)).toHaveLength(2);
    const stdout = await accept(target, result, '--prune');
    expect(written(target)).toEqual([renamed]);
    expect(stdout).toContain('Pruned: src/a.ts: hang-no-timeout in load: fine');
  });
});

describe('scoped fault entries', () => {
  it('are stale when the statement is gone or every copy handles the fault, and kept otherwise', async () => {
    const source = load('await fetch(url);', 'await fetch(url);');
    const target = repo(source);
    await accept(target, await checked(target));
    expect((await checked(target, { handled: [0], skipped: [1] })).baseline?.stale).toEqual([]);
    expect((await checked(target, { handled: [0, 1] })).baseline?.stale).toHaveLength(1);
    target.write(FILE, load('await other();'));
    expect((await checked(target)).baseline?.stale).toHaveLength(1);
  });

  it('are not stale while a call in the statement has no conclusive verdict', async () => {
    const source = load("await Promise.all([fetch('/a'), fetch('/b')]);");
    const target = repo(source);
    const first = await checked(target);
    await accept(target, runResult({ ...first, findings: first.findings.slice(1) }));
    for (const options of [{ skipped: [1] }, { inconclusive: [1] }]) {
      expect((await checked(target, { handled: [0], ...options })).baseline?.stale).toEqual([]);
    }
    expect((await checked(target, { handled: [0, 1] })).baseline?.stale).toHaveLength(1);
  });

  it('--prune removes only the stale entries of a mixed file', async () => {
    const target = repo(load("await fetch('/a');"));
    await accept(target, await checked(target));
    const scoped = written(target);
    const unknown = old('elsewhere', { file: 'src/a.ts' });
    target.write(BASELINE_FILE, serializeBaseline([...scoped, unknown]));
    target.write(FILE, load("await fetch('/b');"));
    const stdout = await accept(target, await checked(target, { handled: [0] }), '--prune');
    expect(written(target)).toEqual([unknown]);
    expect(stdout).toContain('1 pruned');
  });
});
