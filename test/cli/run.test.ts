import { describe, expect, it } from 'vitest';
import { packageVersion, runCli, type CliDeps } from '../../src/cli/run.js';
import type { RunOptions, RunResult } from '../../src/orchestrator/index.js';
import type { PlanOptions, RunPlan } from '../../src/plan/index.js';
import { runPlan, runResult } from '../helpers/run-fixtures.js';

interface Captured {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: RunOptions[];
  readonly plans: PlanOptions[];
}

async function cli(argv: string[], result: RunResult | Error = runResult(), planned: RunPlan | Error = runPlan()): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const calls: RunOptions[] = [];
  const plans: PlanOptions[] = [];
  const deps: Partial<CliDeps> = {
    cwd: '/work',
    version: () => '9.9.9',
    run: (options) => {
      calls.push(options);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    plan: (options) => {
      plans.push(options);
      return planned instanceof Error ? Promise.reject(planned) : Promise.resolve(planned);
    },
  };
  const code = await runCli(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) }, deps);
  return { code, stdout, stderr, calls, plans };
}

const partial = runResult({
  status: 'partial',
  findings: [],
  skipped: [{ source: 'fault', file: 'src/b.ts', line: 3, reason: 'not faulted: over the preset cap of 3 call sites' }],
});

describe('the run command', () => {
  it('passes the options through and prints the text report', async () => {
    const run = await cli(['run', '--level', 'prod', '--base', 'main', '--seed', '5']);
    expect(run.calls).toEqual([{ cwd: expect.stringContaining('work') as string, level: 'prod', base: 'main', seed: 5 }]);
    expect(run.stdout).toContain('Findings, most severe first:');
    expect(run.stderr).toBe('');
    expect(run.code).toBe(1);
  });

  it('prints the JSON report with --json', async () => {
    const run = await cli(['run', '--level', 'poke', '--json']);
    expect(JSON.parse(run.stdout)).toMatchObject({ schemaVersion: 1, exitCode: 1, strict: false });
    expect(run.code).toBe(1);
  });

  it('exits by findings on a partial run, and 2 with --strict', async () => {
    expect((await cli(['run', '--level', 'poke'], partial)).code).toBe(0);
    const strict = await cli(['run', '--level', 'poke', '--strict', '--json'], partial);
    expect(strict.code).toBe(2);
    expect(JSON.parse(strict.stdout)).toMatchObject({ exitCode: 2, strict: true });
  });

  it('exits 0 on a clean run and 2 on a tool error or an inconclusive run', async () => {
    expect((await cli(['run', '--level', 'poke'], runResult({ findings: [] }))).code).toBe(0);
    const failed = await cli(['run', '--level', 'poke'], runResult({ status: 'error', error: 'not a git repository', findings: [] }));
    expect(failed.code).toBe(2);
    expect(failed.stdout).toContain('Error: not a git repository');
    expect((await cli(['run', '--level', 'poke'], runResult({ status: 'inconclusive', findings: [] }))).code).toBe(2);
  });

  it('reports an unexpected exception on stderr and exits 2', async () => {
    const run = await cli(['run', '--level', 'poke'], new Error('kaboom'));
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('bruise: Error: kaboom');
    expect(run.stdout).toBe('');
  });
});

describe('the run command with --plan', () => {
  it('plans instead of running, with the same options, and prints the text plan', async () => {
    const run = await cli(['run', '--plan', '--level', 'prod', '--base', 'main', '--seed', '5']);
    expect(run.calls).toEqual([]);
    expect(run.plans).toEqual([{ cwd: expect.stringContaining('work') as string, level: 'prod', base: 'main', seed: 5 }]);
    expect(run.stdout).toContain('nothing was run');
    expect(run.code).toBe(0);
  });

  it('prints the JSON plan with --json', async () => {
    const run = await cli(['run', '--plan', '--level', 'poke', '--json']);
    expect(JSON.parse(run.stdout)).toMatchObject({ report: 'plan', schemaVersion: 1, exitCode: 0 });
  });

  it('exits 2 when the plan cannot be computed', async () => {
    const failed = await cli(['run', '--plan', '--level', 'poke'], runResult(), runPlan({ status: 'error', error: 'not a git repository' }));
    expect(failed.code).toBe(2);
    expect(failed.stdout).toContain('Error: not a git repository');
  });

  it('reports an unexpected exception while planning on stderr and exits 2', async () => {
    const run = await cli(['run', '--plan', '--level', 'poke'], runResult(), new Error('plan kaboom'));
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('bruise: Error: plan kaboom');
    expect(run.stdout).toBe('');
  });
});

describe('the run command with --suggest', () => {
  it('asks the run and the plan for suggestions', async () => {
    expect((await cli(['run', '--level', 'poke', '--suggest'])).calls[0]?.suggest).toBe(true);
    expect((await cli(['run', '--plan', '--level', 'poke', '--suggest'])).plans[0]?.suggest).toBe(true);
  });

  it('names both options in the help', async () => {
    const run = await cli(['--help']);
    expect(run.stdout).toContain('--suggest       run only: propose tests for surviving mutants');
    expect(run.stdout).toContain('--show-suggestions  with --suggest');
  });
});

describe('target test output', () => {
  it('is not passed on without --verbose', async () => {
    const run = await cli(['run', '--level', 'poke']);
    expect(run.calls[0]?.onTargetOutput).toBeUndefined();
  });

  it('goes to stderr with --verbose, so that --json output on stdout stays parseable', async () => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(
      ['run', '--level', 'poke', '--json', '--verbose'],
      { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) },
      {
        cwd: '/work',
        run: (options) => {
          options.onTargetOutput?.('Not implemented: HTMLCanvasElement getContext\n');
          return Promise.resolve(runResult());
        },
      },
    );
    expect(code).toBe(1);
    expect(stderr).toBe('Not implemented: HTMLCanvasElement getContext\n');
    expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1 });
  });
});

describe('argument errors', () => {
  it('print the problem and the usage on stderr and exit 2 without running anything', async () => {
    const run = await cli(['run', '--level', 'gentle']);
    expect(run.code).toBe(2);
    expect(run.stderr.startsWith("bruise: --level must be poke, prod or shake, not 'gentle'\n\nUsage: bruise run")).toBe(true);
    expect(run.stdout).toBe('');
    expect(run.calls).toEqual([]);
  });
});

describe('help and version', () => {
  it('prints the usage and exits 0', async () => {
    const run = await cli(['--help']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Usage: bruise run --level poke|prod|shake');
    expect(run.stdout).toContain('--strict');
  });

  it('prints the version and exits 0', async () => {
    expect(await cli(['--version'])).toMatchObject({ code: 0, stdout: '9.9.9\n' });
  });

  it('reads the version from the package manifest', () => {
    expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('writes only printable ASCII', async () => {
    const outputs = [await cli(['--help']), await cli(['run', '--level', 'x']), await cli(['run', '--level', 'poke'], partial)];
    for (const output of outputs) expect(output.stdout + output.stderr).toMatch(/^[\n\x20-\x7e]*$/);
  });
});
