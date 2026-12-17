import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { exitCodeOf, runBruise, type RunResult } from '../../src/orchestrator/index.js';
import { renderText } from '../../src/reporter/index.js';
import { SUGGESTION_CAVEAT } from '../../src/reporter/text.js';
import { createSampleApp, history, type SampleApp } from '../helpers/sample-app.js';

const RUN_TIMEOUT_MS = 900_000;
const SUGGESTION = '.bruise/suggestions/src/discount.bruise.suggestion.ts';
const APPLY_TO = 'test/discount.bruise.test.ts';

let app: SampleApp | undefined;

afterEach(() => {
  app?.cleanup();
  app = undefined;
});

function run(target: SampleApp, suggest: boolean): Promise<RunResult> {
  return runBruise({ cwd: target.dir, level: 'prod', seed: 7, ...(suggest ? { suggest } : {}) });
}

function survivors(result: RunResult): string[] {
  return result.findings.filter((finding) => finding.kind === 'survived').map((finding) => finding.mutation?.replacement ?? '');
}

it(
  'proves a test for the untested boundary of a correct change, and the next run kills that mutant once it is copied in',
  async () => {
    app = createSampleApp();
    history.boundaryChange(app);

    const plain = await run(app, false);
    expect(plain.suggestions).toBeUndefined();
    expect(survivors(plain)).toEqual(['orderTotal > 120']);

    const first = await run(app, true);
    expect(first.error).toBeNull();
    expect(exitCodeOf(first)).toBe(1);
    expect(survivors(first)).toEqual(['orderTotal > 120']);
    expect(first.status).toBe(plain.status);
    expect(first.suggestions?.entries).toMatchObject([
      { status: 'verified', file: 'src/discount.ts', mutators: ['EqualityOperator'], path: SUGGESTION, applyTo: APPLY_TO, reason: null },
    ]);
    const text = fs.readFileSync(path.join(app.dir, SUGGESTION), 'utf8');
    expect(text).toContain('discountPercent(120)');
    expect(text).toContain('.toBe(10)');
    expect(renderText(first)).toContain('Suggested tests (verified):');
    expect(renderText(first)).toContain(SUGGESTION_CAVEAT);
    expect(app.git('status', '--porcelain')).toBe('');

    app.write(APPLY_TO, text);
    app.commit('Add the suggested test');
    const second = await run(app, false);
    expect(second.error).toBeNull();
    expect(survivors(second)).toEqual([]);
    expect(exitCodeOf(second)).toBe(0);
  },
  RUN_TIMEOUT_MS,
);

it(
  'pins the value of a buggy change and says so: the suggestion records what the code does, right or wrong',
  async () => {
    app = createSampleApp();
    app.edit('src/discount.ts', 'orderTotal >= 100', 'orderTotal > 120');
    app.commit('Raise the discount threshold, wrongly');

    const result = await run(app, true);
    const verified = result.suggestions?.entries.filter((entry) => entry.status === 'verified') ?? [];
    expect(verified.length).toBeGreaterThan(0);
    const text = fs.readFileSync(path.join(app.dir, SUGGESTION), 'utf8');
    expect(text).toContain('discountPercent(120)');
    expect(text).toContain('.toBe(0)');
    const report = renderText(result);
    expect(report).toContain(SUGGESTION_CAVEAT);
    expect(report).toContain('Suggested tests (verified):');
  },
  RUN_TIMEOUT_MS,
);

it(
  'writes the same suggestion for the same seed',
  async () => {
    app = createSampleApp();
    history.boundaryChange(app);
    await run(app, true);
    const first = fs.readFileSync(path.join(app.dir, SUGGESTION), 'utf8');
    fs.rmSync(path.join(app.dir, '.bruise'), { recursive: true, force: true });
    await run(app, true);
    expect(fs.readFileSync(path.join(app.dir, SUGGESTION), 'utf8')).toBe(first);
  },
  RUN_TIMEOUT_MS,
);
