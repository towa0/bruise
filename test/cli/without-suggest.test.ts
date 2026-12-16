import { describe, expect, it } from 'vitest';
import { runCli, type CliDeps, type CliTerminal } from '../../src/cli/run.js';
import { faultSite, mutationFinding, runPlan, runResult } from '../helpers/run-fixtures.js';

// The golden files were written by the code as it was before --suggest existed.
const result = runResult({ faultSites: [faultSite()], findings: [mutationFinding()] });

const TERMINAL: CliTerminal = {
  stdoutIsTTY: true,
  stderrIsTTY: true,
  env: {},
  stdoutColumns: () => 100,
  stderrColumns: () => 100,
  stdoutColorDepth: () => 24,
  stderrColorDepth: () => 24,
  onResize: () => () => undefined,
  onExit: () => () => undefined,
};

async function output(argv: string[], terminal?: CliTerminal): Promise<string> {
  let stdout = '';
  let stderr = '';
  const deps: Partial<CliDeps> = {
    cwd: '/work',
    version: () => '9.9.9',
    run: (options) => {
      expect(Object.keys(options)).not.toContain('suggest');
      return Promise.resolve(result);
    },
    plan: (options) => {
      expect(Object.keys(options)).not.toContain('suggest');
      return Promise.resolve(runPlan());
    },
  };
  const io = { stdout: (text: string) => (stdout += text), stderr: (text: string) => (stderr += text), ...(terminal === undefined ? {} : { terminal }) };
  const code = await runCli(argv, io, deps);
  // The progress display redraws on a timer, so only the header is taken from stderr.
  return `exit ${String(code)}\n--- stderr\n${stderr.split('\n')[0] ?? ''}\n--- stdout\n${stdout}`;
}

describe('output without --suggest is byte-identical to before it existed', () => {
  it.each([
    ['text', ['run', '--level', 'poke'], undefined],
    ['terminal', ['run', '--level', 'poke'], TERMINAL],
    ['json', ['run', '--level', 'poke', '--json'], undefined],
    ['plan-text', ['run', '--plan', '--level', 'poke'], undefined],
    ['plan-json', ['run', '--plan', '--level', 'poke', '--json'], undefined],
  ] as const)('%s', async (name, argv, terminal) => {
    await expect(await output([...argv], terminal)).toMatchFileSnapshot(`golden/without-suggest-${name}.txt`);
  });
});
