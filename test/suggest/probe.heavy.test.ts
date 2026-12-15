import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateCandidates } from '../../src/suggest/candidates/index.js';
import { checkEligibility, loadProject, type Project } from '../../src/suggest/eligibility.js';
import { ProbeError, probeFunction, type ProbeResult } from '../../src/suggest/probe.js';
import { applyToPath, detectStyle, type TestStyle } from '../../src/suggest/style.js';
import type { Candidate, TargetFunction } from '../../src/suggest/types.js';
import { createWorkspace, type Workspace } from '../../src/suggest/workspace.js';
import { createSampleApp, type SampleApp } from '../helpers/sample-app.js';

const PROBE_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 120_000;

const EXTRA: Record<string, string> = {
  'src/limits.ts': [
    'export function checked(amount: number): number {',
    '  if (amount < 0) {',
    "    throw new RangeError('amount is negative');",
    '  }',
    '  return amount * 2;',
    '}',
    '',
    'export async function delayed(amount: number): Promise<number> {',
    '  await Promise.resolve();',
    '  return amount > 10 ? 1 : 0;',
    '}',
    '',
    'export function ratio(amount: number): number {',
    '  return amount / 0;',
    '}',
    '',
    'export function nothing(amount: number): void {',
    '  if (amount > 1) {',
    '    return;',
    '  }',
    '}',
    '',
    'export function whenStarted(amount: number): number {',
    '  const origin = (globalThis as { performance: { timeOrigin: number } }).performance.timeOrigin;',
    '  return Math.floor(origin) + amount;',
    '}',
    '',
    'export function stampedByAlias(amount: number): number {',
    '  const clock = globalThis.Date;',
    '  return amount > 1 ? clock.now() : 0;',
    '}',
    '',
    'export function reachOut(amount: number): Promise<number> {',
    "  const send = (globalThis as unknown as Record<string, (url: string) => Promise<unknown>>)['fet' + 'ch'];",
    "  return send('http://127.0.0.1:1/').then(() => amount > 1 ? 1 : 0);",
    '}',
    '',
  ].join('\n'),
  'src/broken.ts': "import { missing } from './does-not-exist.js';\n\nexport function broken(amount: number): number {\n  return missing(amount) > 1 ? 1 : 0;\n}\n",
};

let app: SampleApp;
let project: Project;
let workspace: Workspace;
let style: TestStyle;
let statusBefore: string;

beforeAll(() => {
  app = createSampleApp();
  for (const [file, content] of Object.entries(EXTRA)) app.write(file, content);
  statusBefore = app.git('status', '--porcelain', '--ignored');
  const loaded = loadProject(app.dir);
  if ('refused' in loaded) throw new Error(loaded.refused);
  project = loaded;
  style = detectStyle(project.program, project.root, 'src/discount.ts');
  workspace = createWorkspace({ repoRoot: app.dir, targetRoot: app.dir });
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  workspace.dispose();
  app.cleanup();
});

function target(file: string, snippet: string): { fn: TargetFunction; candidates: Candidate[] } {
  const site = { ...siteOf(file, snippet) };
  const eligible = checkEligibility(project, site);
  if (!('fn' in eligible)) throw new Error(`not eligible: ${eligible.refused}`);
  const candidates = generateCandidates({ fn: eligible.fn, mutant: site, program: project.program, root: project.root });
  return { fn: eligible.fn, candidates };
}

function siteOf(file: string, snippet: string): { file: string; start: { line: number; column: number }; end: { line: number; column: number }; mutatorName: string; replacement: string } {
  const text = fs.readFileSync(path.join(app.dir, file), 'utf8');
  const index = text.indexOf(snippet);
  if (index === -1) throw new Error(`${snippet} not found in ${file}`);
  const before = text.slice(0, index).split('\n');
  const after = text.slice(0, index + snippet.length).split('\n');
  return {
    file,
    start: { line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1 },
    end: { line: after.length, column: (after[after.length - 1]?.length ?? 0) + 1 },
    mutatorName: 'EqualityOperator',
    replacement: 'mutated',
  };
}

function probe(fn: TargetFunction, candidates: readonly Candidate[]): Promise<ProbeResult> {
  return probeFunction({ workspace, fn, style, applyTo: applyToPath(style, fn.file), candidates, timeoutMs: PROBE_TIMEOUT_MS });
}

function values(result: ProbeResult): [unknown, unknown][] {
  if ('refused' in result) throw new Error(`refused: ${result.refused.refused}`);
  return result.probed.map(({ candidate, outcome }) => [candidate.args[0], outcome.kind === 'value' ? outcome.json : outcome.kind === 'throws' ? outcome.text : outcome.kind]);
}

describe('the probe in the workspace copy', () => {
  it(
    'records what the real function returns for each candidate, from two separate plain Vitest runs',
    async () => {
      const { fn, candidates } = target('src/discount.ts', 'orderTotal >= 100');
      const result = await probe(fn, candidates);
      const byInput = new Map(values(result));
      expect(byInput.get(100)).toBe(10);
      expect(byInput.get(99)).toBe(0);
      expect(byInput.get(101)).toBe(10);
      expect(result).toMatchObject({ judged: { usable: expect.any(Array) as unknown[] } });
    },
    PROBE_TIMEOUT_MS * 2,
  );

  it(
    'records what a function throws, by name and message, and what an async function resolves to',
    async () => {
      const checked = target('src/limits.ts', 'amount < 0');
      const thrown = new Map(values(await probe(checked.fn, checked.candidates)));
      expect(thrown.get(-1)).toBe('throws RangeError: amount is negative');
      expect(thrown.get(1)).toBe(2);
      const delayed = target('src/limits.ts', 'amount > 10');
      const resolved = new Map(values(await probe(delayed.fn, delayed.candidates)));
      expect(resolved.get(11)).toBe(1);
      expect(resolved.get(10)).toBe(0);
    },
    PROBE_TIMEOUT_MS * 4,
  );

  it(
    'refuses an output that is Infinity and one that is undefined, naming which',
    async () => {
      const ratio = target('src/limits.ts', 'amount / 0');
      expect(await probe(ratio.fn, ratio.candidates)).toMatchObject({ judged: { refused: 'output-infinity' } });
      const nothing = target('src/limits.ts', 'if (amount > 1) {');
      const result = await probe(nothing.fn, nothing.candidates.slice(0, 3));
      expect(result).toMatchObject({ judged: { refused: 'output-void' } });
    },
    PROBE_TIMEOUT_MS * 4,
  );

  it(
    'refuses a function whose output changes between the two runs, a clock value the static walk cannot see',
    async () => {
      const started = target('src/limits.ts', 'Math.floor(origin) + amount');
      expect(await probe(started.fn, started.candidates)).toMatchObject({ judged: { refused: 'output-differs' } });
      const aliased = target('src/limits.ts', 'amount > 1 ? clock.now()');
      const result = await probe(aliased.fn, aliased.candidates.filter(({ args }) => (args[0] as number) > 1));
      expect(result).toMatchObject({ judged: { refused: 'output-differs' } });
    },
    PROBE_TIMEOUT_MS * 6,
  );

  it(
    'blocks the network while it probes',
    async () => {
      const reach = target('src/limits.ts', 'amount > 1 ? 1 : 0)');
      const result = await probe(reach.fn, reach.candidates.slice(0, 2));
      expect(result).toMatchObject({ judged: { refused: 'output-always-throws' } });
      const thrown = values(result).map(([, text]) => text);
      expect(thrown.every((text) => String(text).includes('the network is blocked while bruise probes'))).toBe(true);
    },
    PROBE_TIMEOUT_MS * 4,
  );

  it(
    'refuses a module that fails to load, with what failed',
    async () => {
      const broken = target('src/broken.ts', 'missing(amount) > 1');
      const result = await probe(broken.fn, broken.candidates.slice(0, 2));
      expect(result).toMatchObject({ refused: { refused: 'project-module-fails-to-load', detail: expect.stringContaining('does-not-exist') as string } });
    },
    PROBE_TIMEOUT_MS * 4,
  );

  it(
    'fails with a named error, not a verdict, when the run does not finish in time',
    async () => {
      const { fn, candidates } = target('src/discount.ts', 'orderTotal >= 100');
      await expect(probeFunction({ workspace, fn, style, applyTo: applyToPath(style, fn.file), candidates, timeoutMs: 1 })).rejects.toThrow(ProbeError);
    },
    PROBE_TIMEOUT_MS,
  );

  it('writes nothing outside the copy and leaves no probe file in it', () => {
    expect(app.git('status', '--porcelain', '--ignored')).toBe(statusBefore);
    const leftovers = (dir: string): string[] => fs.readdirSync(dir).filter((entry) => entry.includes('bruise-probe'));
    expect(leftovers(path.join(workspace.targetRoot, 'test'))).toEqual([]);
    expect(leftovers(workspace.root)).toEqual([]);
    expect(leftovers(app.dir)).toEqual([]);
  });
});
