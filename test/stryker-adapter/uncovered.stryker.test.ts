import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exitCodeOf, runBruise, type RunResult } from '../../src/orchestrator/index.js';
import { createSampleApp, type SampleApp } from '../helpers/sample-app.js';

const RUN_TIMEOUT_MS = 180_000;
const UNTESTED = 'export function isFraud(cents: number): boolean {\n  return cents > 10000;\n}\n';
const TYPE_ONLY = 'export interface A {\n  b: number;\n}\n';

const apps: SampleApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.cleanup();
});

function sampleApp(source: string): SampleApp {
  const app = createSampleApp();
  apps.push(app);
  app.write('src/fraud.ts', source);
  return app;
}

function run(app: SampleApp): Promise<RunResult> {
  return runBruise({ cwd: app.dir, level: 'prod' });
}

describe('a new file that no test imports', () => {
  it(
    'is reported as not covered',
    async () => {
      const app = sampleApp(UNTESTED);
      app.commit('Add a fraud check');
      const result = await run(app);

      expect(result.status).toBe('completed');
      expect(result.findings.length).toBeGreaterThan(0);
      expect(result.findings.every((finding) => finding.kind === 'no-coverage' && finding.file === 'src/fraud.ts')).toBe(true);
      expect(exitCodeOf(result)).toBe(1);
    },
    RUN_TIMEOUT_MS,
  );

  it(
    'does not make the run inconclusive when it only declares types',
    async () => {
      const app = sampleApp(TYPE_ONLY);
      app.commit('Add a type');
      const result = await run(app);

      expect(result.status).toBe('nothing-checkable');
      expect(result.skipped).toEqual([]);
      expect(exitCodeOf(result)).toBe(0);
    },
    RUN_TIMEOUT_MS,
  );

  it(
    'is reported together with a changed file that has tests',
    async () => {
      const app = sampleApp(UNTESTED);
      app.edit('src/discount.ts', 'orderTotal >= 100', 'orderTotal >= 120');
      app.commit('Add a fraud check and raise the threshold');
      const result = await run(app);

      expect(result.status).toBe('completed');
      expect(new Set(result.findings.map((finding) => finding.file))).toEqual(new Set(['src/discount.ts', 'src/fraud.ts']));
    },
    RUN_TIMEOUT_MS,
  );

  it.each([
    ['code', UNTESTED],
    ['only types', TYPE_ONLY],
  ])(
    'stays an error suggesting --cwd when the config finds no test file, for a file with %s',
    async (_label, source) => {
      const app = sampleApp(source);
      fs.rmSync(path.join(app.dir, 'test'), { recursive: true });
      app.commit('Add a file and drop the tests');
      const result = await run(app);

      expect(exitCodeOf(result)).toBe(2);
      for (const phase of result.phases.filter((entry) => entry.status !== 'completed')) {
        expect(phase.statusReason).toContain('finds no test files');
        expect(phase.statusReason).toContain('--cwd');
      }
      expect(result.phases.some((phase) => phase.status !== 'completed')).toBe(true);
      expect(result.findings).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );
});
