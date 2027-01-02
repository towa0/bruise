import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyIgnores,
  BASELINE_FILE,
  loadBaseline,
  parseBaseline,
  serializeBaseline,
  SourceStatements,
  type BaselineEntry,
  type MutationEntry,
} from '../../src/baseline/index.js';
import { parseCliArgs } from '../../src/cli/args.js';
import { runCli } from '../../src/cli/run.js';
import type { Finding, RunOptions, RunResult } from '../../src/orchestrator/index.js';
import { severityOf } from '../../src/severity/index.js';
import { faultFinding, mutant, mutationFinding, runResult } from '../helpers/run-fixtures.js';
import { createTempRepo, type TempRepo } from '../helpers/temp-repo.js';

const repos: TempRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

function repo(): TempRepo {
  const created = createTempRepo();
  repos.push(created);
  created.write('README.md', '# a\n');
  created.commit('Base');
  return created;
}

function survivor(statement: string | null, replacement = 'orderTotal > 120'): Finding {
  return mutationFinding({
    file: 'src/discount.ts',
    mutation: { mutatorName: 'EqualityOperator', replacement, status: 'Survived', endLine: 3, endColumn: 24, coveredBy: [], statement, scope: '' },
  });
}

const MUTATION_ENTRY: BaselineEntry = {
  source: 'mutation',
  file: 'src/discount.ts',
  mutator: 'EqualityOperator',
  replacement: 'orderTotal > 120',
  statement: 'aaaaaaaaaaaaaaaa',
  scope: '',
  reason: null,
};

function hashOf(statement: string): string {
  const hash = new SourceStatements('src/a.ts', statement).enclosing(1, 1)[0]?.hash;
  if (hash === undefined) throw new Error('no statement');
  return hash;
}

function entryFor(statement: string, overrides: Partial<MutationEntry> = {}): MutationEntry {
  return { source: 'mutation', file: 'src/discount.ts', mutator: 'EqualityOperator', replacement: 'amount >= 0', statement: hashOf(statement), reason: null, ...overrides };
}

function functionWith(name: string, body: string): string {
  return `export function ${name}(amount: number) {\n  ${body}\n}\n`;
}

/** A run whose baseline verdicts come from the real matching, over every line of src/discount.ts that compares amount. */
async function checked(target: TempRepo): Promise<RunResult> {
  const loaded = await loadBaseline(target.dir);
  const source = target.read('src/discount.ts').split('\n');
  const at = source.flatMap((text, index) => (text.includes('amount >') ? [{ line: index + 1, column: text.indexOf('amount >') + 1 }] : []));
  const mutation = { mutatorName: 'EqualityOperator', replacement: 'amount >= 0', status: 'Survived', endLine: 1, endColumn: 1, coveredBy: [], statement: null } as const;
  const outcome = applyIgnores({
    targetRoot: target.dir,
    baseline: loaded,
    findings: at.map(({ line, column }) => mutationFinding({ file: 'src/discount.ts', line, column, mutation })),
    mutants: at.map((start) => mutant({ file: 'src/discount.ts', start, replacement: 'amount >= 0' })),
    mutationRanges: [{ file: 'src/discount.ts', startLine: 1, endLine: source.length, kind: 'changed', staticRegion: false }],
    faultRanges: [],
    faulted: [],
    unfaulted: [],
  });
  return runResult({
    findings: outcome.findings,
    ignored: outcome.ignored,
    baseline: { file: BASELINE_FILE, present: true, entries: loaded.entries.length, stale: outcome.stale, notEvaluated: outcome.notEvaluated },
  });
}

interface Captured {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: RunOptions[];
}

async function baseline(argv: string[], result: RunResult): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const calls: RunOptions[] = [];
  const code = await runCli(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) }, {
    run: (options) => {
      calls.push(options);
      return Promise.resolve(result);
    },
  });
  return { code, stdout, stderr, calls };
}

function written(target: TempRepo): BaselineEntry[] {
  return parseBaseline(fs.readFileSync(path.join(target.dir, BASELINE_FILE), 'utf8'));
}

describe('bruise baseline', () => {
  it('runs with the given options and writes the current findings to the baseline at the repository root', async () => {
    const target = repo();
    const fault = faultFinding({ file: 'src/clients/ledger.ts', functionName: 'postLedgerEntry' });
    const run = await baseline(['baseline', '--level', 'prod', '--seed', '3', '--cwd', target.dir], runResult({ findings: [fault, survivor('aaaaaaaaaaaaaaaa')] }));
    expect(run.calls).toMatchObject([{ cwd: target.dir, level: 'prod', seed: 3 }]);
    expect(written(target)).toEqual([
      { source: 'fault', file: 'src/clients/ledger.ts', function: 'postLedgerEntry', kind: 'hang-no-timeout', reason: null },
      MUTATION_ENTRY,
    ]);
    expect(run.stdout).toContain('Wrote bruise-baseline.json: 2 entries, 2 added, 0 kept, 0 pruned');
    expect(run.code).toBe(0);
  });

  it('keeps existing entries with their reasons and does not add a finding twice', async () => {
    const target = repo();
    const kept = { ...MUTATION_ENTRY, reason: 'equivalent: the bound is checked upstream' };
    target.write(BASELINE_FILE, serializeBaseline([kept]));
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], runResult({ findings: [survivor('aaaaaaaaaaaaaaaa'), survivor('bbbbbbbbbbbbbbbb', 'false')] }));
    expect(written(target)).toEqual([{ ...MUTATION_ENTRY, replacement: 'false', statement: 'bbbbbbbbbbbbbbbb' }, kept]);
    expect(run.stdout).toContain('2 entries, 1 added, 1 kept, 0 pruned');
  });

  it('keeps stale entries without --prune and says how to remove them', async () => {
    const target = repo();
    target.write(BASELINE_FILE, serializeBaseline([MUTATION_ENTRY]));
    const result = runResult({
      findings: [],
      baseline: { file: BASELINE_FILE, present: true, entries: 1, stale: [MUTATION_ENTRY], notEvaluated: [] },
    });
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], result);
    expect(written(target)).toEqual([MUTATION_ENTRY]);
    expect(run.stdout).toContain('1 stale entry kept; bruise baseline --prune removes it');
  });

  it('removes only the stale entries with --prune, never the ones it could not evaluate', async () => {
    const target = repo();
    const unknown: BaselineEntry = { source: 'fault', file: 'src/b.ts', function: 'load', kind: 'fire-and-forget', reason: 'later' };
    target.write(BASELINE_FILE, serializeBaseline([MUTATION_ENTRY, unknown]));
    const result = runResult({
      findings: [],
      baseline: { file: BASELINE_FILE, present: true, entries: 2, stale: [MUTATION_ENTRY], notEvaluated: [unknown] },
    });
    const run = await baseline(['baseline', '--level', 'poke', '--prune', '--cwd', target.dir], result);
    expect(written(target)).toEqual([unknown]);
    expect(run.stdout).toContain('1 entry, 0 added, 1 kept, 1 pruned');
    expect(run.code).toBe(0);
  });

  it('does not write findings that cannot be baselined, and says so', async () => {
    const target = repo();
    const invalid = mutationFinding({ kind: 'invalid-ignore', mutation: null, severity: severityOf('invalid-ignore', 0), line: 4, message: 'bruise-ignore without a reason' });
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], runResult({ findings: [invalid, survivor(null)] }));
    expect(written(target)).toEqual([]);
    expect(run.stdout).toContain('Not written: src/discount.ts:4 invalid-ignore, an ignore comment needs a reason, not a baseline entry');
    expect(run.stdout).toContain('Not written: src/discount.ts:3 survived, no enclosing statement was found');
  });

  it('prefixes paths with the target directory when the target is not the repository root', async () => {
    const target = repo();
    target.write('packages/api/package.json', '{}\n');
    await baseline(['baseline', '--level', 'poke', '--cwd', path.join(target.dir, 'packages/api')], runResult({ findings: [survivor('aaaaaaaaaaaaaaaa')] }));
    expect(written(target)).toEqual([{ ...MUTATION_ENTRY, file: 'packages/api/src/discount.ts' }]);
  });

  it.each(['error', 'inconclusive'] as const)('writes nothing and exits 2 when the run is %s', async (status) => {
    const target = repo();
    target.write(BASELINE_FILE, serializeBaseline([MUTATION_ENTRY]));
    const before = target.read(BASELINE_FILE);
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], runResult({ status, error: status === 'error' ? 'boom' : null, findings: [] }));
    expect(run.code).toBe(2);
    expect(run.stdout).toContain(`Nothing written: the run is ${status}`);
    expect(target.read(BASELINE_FILE)).toBe(before);
  });

  it('writes nothing and exits 2 when the existing baseline cannot be read', async () => {
    const target = repo();
    target.write(BASELINE_FILE, '{ "version": 3, "entries": [] }\n');
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], runResult({ findings: [survivor('aaaaaaaaaaaaaaaa')] }));
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('bruise: bruise-baseline.json has version 3; this version of bruise reads baseline versions 1 and 2');
    expect(target.read(BASELINE_FILE)).toBe('{ "version": 3, "entries": [] }\n');
  });

  it('rewrites a version 1 file as version 2, copies reasons, lists them and prunes only stale entries', async () => {
    const target = repo();
    target.write('src/discount.ts', functionWith('refundAmount', 'return amount > 0;') + functionWith('storeCredit', 'return amount > 0;') + functionWith('bonus', 'return amount > 1;'));
    target.write('src/other.ts', 'export const other = 1;\n');
    const outside = entryFor('return amount > 9;', { file: 'src/other.ts', reason: 'outside' });
    const entries = [entryFor('return amount > 0;', { reason: 'checked upstream' }), entryFor('return amount > 1;'), entryFor('return amount > 7;'), outside];
    target.write(BASELINE_FILE, JSON.stringify({ version: 1, entries }));

    const run = await baseline(['baseline', '--level', 'poke', '--prune', '--cwd', target.dir], await checked(target));

    expect(JSON.parse(target.read(BASELINE_FILE))).toMatchObject({ version: 2 });
    expect(written(target)).toHaveLength(4);
    expect(written(target)).toEqual(
      expect.arrayContaining([
        outside,
        entryFor('return amount > 0;', { scope: 'refundAmount', reason: 'checked upstream' }),
        entryFor('return amount > 0;', { scope: 'storeCredit', reason: 'checked upstream' }),
        entryFor('return amount > 1;', { scope: 'bonus' }),
      ]),
    );
    expect(run.stdout).toContain('1 pruned');
    expect(run.stdout).toContain('Reason copied to src/discount.ts:2 survived (EqualityOperator: amount >= 0): checked upstream');
    expect(run.stdout).toContain('Reason copied to src/discount.ts:5 survived (EqualityOperator: amount >= 0): checked upstream');
    expect(run.stdout).toContain('Reason copied to src/discount.ts:8 survived (EqualityOperator: amount >= 0): (no reason)');

    const after = await checked(target);
    expect(after.findings).toEqual([]);
    const text = target.read(BASELINE_FILE);
    await baseline(['baseline', '--level', 'poke', '--prune', '--cwd', target.dir], after);
    expect(target.read(BASELINE_FILE)).toBe(text);
  });

  it('replaces an entry whose scope now holds more copies, keeping its reason', async () => {
    const target = repo();
    target.write('src/discount.ts', functionWith('refundAmount', 'return amount > 0;\n  return amount > 0;'));
    target.write(BASELINE_FILE, serializeBaseline([entryFor('return amount > 0;', { scope: 'refundAmount', reason: 'r' })]));
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], await checked(target));
    expect(written(target)).toEqual([entryFor('return amount > 0;', { scope: 'refundAmount', count: 2, reason: 'r' })]);
    expect(run.stdout).toContain('Reason copied to src/discount.ts:2 survived (EqualityOperator: amount >= 0): r');
    expect(run.stdout).toContain('Reason copied to src/discount.ts:3 survived (EqualityOperator: amount >= 0): r');
  });

  it('migrates a unique version 1 entry although its finding is ignored', async () => {
    const target = repo();
    target.write('src/discount.ts', functionWith('refundAmount', 'return amount > 0;'));
    target.write(BASELINE_FILE, JSON.stringify({ version: 1, entries: [entryFor('return amount > 0;', { reason: 'u' })] }));
    const run = await baseline(['baseline', '--level', 'poke', '--cwd', target.dir], await checked(target));
    expect(written(target)).toEqual([entryFor('return amount > 0;', { scope: 'refundAmount', reason: 'u' })]);
    expect(run.stdout).toContain('Reason copied to src/discount.ts:2 survived (EqualityOperator: amount >= 0): u');
  });
});

describe('baseline arguments', () => {
  const CWD = path.resolve('/work/project');

  it('reads the baseline command with --prune and the run flags it shares', () => {
    expect(parseCliArgs(['baseline', '--level', 'poke', '--prune', '--seed', '2', '--base', 'main'], CWD)).toMatchObject({
      kind: 'baseline',
      options: { level: 'poke', prune: true, seed: 2, base: 'main', cwd: CWD },
    });
    expect(parseCliArgs(['baseline', '--level', 'shake'], CWD)).toMatchObject({ kind: 'baseline', options: { prune: false } });
  });

  it.each([
    [['run', '--level', 'poke', '--prune'], '--prune only applies to bruise baseline'],
    [['baseline', '--level', 'poke', '--plan'], '--plan only applies to bruise run'],
    [['baseline', '--level', 'poke', '--json'], '--json only applies to bruise run'],
    [['baseline', '--level', 'poke', '--strict'], '--strict only applies to bruise run'],
    [['baseline'], '--level is required: poke, prod or shake'],
    [['scan'], "unknown command 'scan'; the commands are run and baseline"],
  ])('rejects %j', (argv, message) => {
    expect(parseCliArgs(argv, CWD)).toEqual({ kind: 'error', message });
  });
});
