import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runFaults } from '../../src/fault-run/index.js';
import { exitCodeOf, runBruise } from '../../src/orchestrator/index.js';
import { renderText } from '../../src/reporter/index.js';
import { runMutation } from '../../src/stryker-adapter/index.js';
import { createSampleApp, history, type SampleApp } from '../helpers/sample-app.js';

const RUN_TIMEOUT_MS = 600_000;

let app: SampleApp | undefined;

afterEach(() => {
  app?.cleanup();
  app = undefined;
});

it(
  'reports the surviving boundary mutant and finds no call to fault on a pure logic change',
  async () => {
    app = createSampleApp();
    history.boundaryChange(app);
    const result = await runBruise({ cwd: app.dir, level: 'poke', seed: 3 });

    expect(result.error).toBeNull();
    expect(result.phases.map((phase) => [phase.name, phase.status])).toEqual([
      ['mutation', 'completed'],
      ['faults', 'completed'],
    ]);
    expect(result.findings.map((finding) => [finding.source, finding.kind, finding.file, finding.mutation?.replacement])).toEqual([
      ['mutation', 'survived', 'src/discount.ts', 'orderTotal > 120'],
    ]);
    expect(result).toMatchObject({ status: 'completed', skipped: [], inconclusive: [], conflicts: [], seed: 3 });
    expect(exitCodeOf(result)).toBe(1);
    expect(app.git('status', '--porcelain')).toBe('');
  },
  RUN_TIMEOUT_MS,
);

it(
  'reports the hanging and detached calls of a client change, and the conflict as a coverage gap',
  async () => {
    app = createSampleApp();
    history.clientChanges(app);
    const result = await runBruise({ cwd: app.dir, level: 'prod' });

    expect(result.error).toBeNull();
    const faults = result.findings.filter((finding) => finding.source === 'fault');
    expect(faults.map((finding) => [finding.kind, finding.fault?.kind, finding.file, finding.functionName])).toEqual([
      ['hang-no-timeout', 'blackhole', 'src/clients/ledger.ts', 'postLedgerEntry'],
      ['hang-no-timeout', 'blackhole', 'src/clients/profile.ts', 'fetchProfile'],
      ['error-status-ignored', 'http-500', 'src/clients/inventory.ts', 'checkStock'],
      ['rate-limit-ignored', 'http-429', 'src/clients/inventory.ts', 'checkStock'],
      ['fire-and-forget', 'blackhole', 'src/telemetry.ts', 'trackEvent'],
    ]);
    for (const finding of faults) expect(finding.fault?.reachedFrom).toEqual([`${finding.file} ${finding.functionName}`]);
    const text = renderText(result);
    expect(text).toContain(
      [
        ' in checkStock',
        '    error-status-ignored: the code consumed the body of the 500 response before checking res.ok or res.status',
        '    faulted with http-500 under: test/product-page.test.ts > renders a product page for the requested sku',
        '    also rate-limit-ignored: the same under a 429 response',
      ].join('\n'),
    );
    expect(text.match(/rate-limit-ignored/g)).toHaveLength(1);
    expect(text).toContain(`Result: ${result.findings.length} findings,`);
    const handled = result.faultSites.filter((entry) => entry.outcome === 'handled' && entry.faultKind === 'http-500');
    expect(handled.map((entry) => [entry.functionName, entry.verdict, entry.summary])).toEqual([
      ['postLedgerEntry', 'status-checked', 'test failed its own check'],
      ['fetchProfile', 'status-checked', `threw at src/clients/profile.ts:${app.lineOf('src/clients/profile.ts', 'throw new Error(')}`],
      ['trackEvent', 'response-unused', 'test passed'],
    ]);
    expect(result.conflicts).toEqual([{ testFile: 'test/notifications.test.ts', patched: ['fetch'] }]);
    expect(result.status).toBe('partial');
    expect(exitCodeOf(result)).toBe(1);
    expect(exitCodeOf(result, { strict: true })).toBe(2);
    const scores = result.findings.map((finding) => finding.severity.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(app.git('status', '--porcelain')).toBe('');
  },
  RUN_TIMEOUT_MS,
);

it(
  'has removed the Stryker sandbox folder before the fault phase runs the target\'s own Vitest',
  async () => {
    app = createSampleApp();
    history.clientChanges(app);
    const sandboxRoot = path.join(app.dir, '.bruise-stryker');
    const seen: { mutationBatches: number; presentAtFaultStart: boolean; presentAtFaultEnd: boolean }[] = [];
    let mutationBatches = 0;
    const result = await runBruise({
      cwd: app.dir,
      level: 'poke',
      seed: 1,
      deps: {
        runMutation: async (request) => {
          const mutation = await runMutation(request);
          mutationBatches = mutation.batches.filter((batch) => batch.outcome === 'completed').length;
          return mutation;
        },
        runFaults: async (request) => {
          const presentAtFaultStart = fs.existsSync(sandboxRoot);
          const faults = await runFaults(request);
          seen.push({ mutationBatches, presentAtFaultStart, presentAtFaultEnd: fs.existsSync(sandboxRoot) });
          return faults;
        },
      },
    });

    expect(result.error).toBeNull();
    expect(seen).toEqual([{ mutationBatches: expect.any(Number) as number, presentAtFaultStart: false, presentAtFaultEnd: false }]);
    expect(seen[0]?.mutationBatches).toBeGreaterThan(0);
  },
  RUN_TIMEOUT_MS,
);
