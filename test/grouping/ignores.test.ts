import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BASELINE_FILE, serializeBaseline, SourceStatements } from '../../src/baseline/index.js';
import { runCli } from '../../src/cli/run.js';
import { exitCodeOf, runBruise, type OrchestratorDeps, type RunOptions, type RunResult } from '../../src/orchestrator/index.js';
import { toJsonReport } from '../../src/reporter/index.js';
import { faultRun, mutant, mutationResult } from '../helpers/run-fixtures.js';
import { createTempRepo, type TempRepo } from '../helpers/temp-repo.js';

const SOURCE = 'export function over(total: number): boolean {\n  return total > 120;\n}\n';

const repos: TempRepo[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

function changedRepo(source = SOURCE): TempRepo {
  const repo = createTempRepo();
  repos.push(repo);
  repo.write('package.json', '{ "type": "module" }\n');
  repo.write('vitest.config.ts', 'export default {};\n');
  repo.write('src/a.ts', SOURCE.replace('120', '100'));
  repo.branch('origin/main', repo.commit('Base'));
  repo.write('src/a.ts', source);
  repo.commit('Change');
  return repo;
}

const REPLACEMENTS = [
  ['ConditionalExpression', 'true'],
  ['EqualityOperator', 'total >= 120'],
  ['EqualityOperator', 'total <= 120'],
] as const;

function deps(line: number): Partial<OrchestratorDeps> {
  const mutants = REPLACEMENTS.map(([mutatorName, replacement]) =>
    mutant({ start: { line, column: 10 }, end: { line, column: 21 }, mutatorName, replacement }),
  );
  return {
    loadVitest: () => Promise.resolve({ version: '5.1.0', node: {} as never }),
    runMutation: () => Promise.resolve(mutationResult({ mutants })),
    runFaults: () => Promise.resolve(faultRun()),
  };
}

function options(repo: TempRepo, line = 2): RunOptions {
  return { cwd: repo.dir, level: 'poke', seed: 1, deps: deps(line) };
}

function shape(result: RunResult): (readonly [string, number])[] {
  return result.findingGroups.map((entry) => [entry.id, entry.members.length] as const);
}

describe('grouping with a baseline and inline ignores', () => {
  it('groups every surviving mutant of a statement', async () => {
    const result = await runBruise(options(changedRepo()));
    expect(shape(result)).toEqual([['src/a.ts:2:3:survived', 3]]);
    expect(result.findings).toHaveLength(3);
    expect(exitCodeOf(result)).toBe(1);
  });

  it('leaves a baselined mutant ignored and out of its group, and the rest reported', async () => {
    const repo = changedRepo();
    const statement = new SourceStatements('src/a.ts', SOURCE).enclosing(2, 10)[0]?.hash ?? '';
    repo.write(
      BASELINE_FILE,
      serializeBaseline([{ source: 'mutation', file: 'src/a.ts', mutator: 'ConditionalExpression', replacement: 'true', statement, reason: 'accepted' }]),
    );
    const result = await runBruise(options(repo));
    expect(result.ignored.map((entry) => entry.finding.mutation?.replacement)).toEqual(['true']);
    expect(shape(result)).toEqual([['src/a.ts:2:3:survived', 2]]);
    const report = toJsonReport(result);
    expect(report.findings.map((entry) => entry.groupId)).toEqual(['src/a.ts:2:3:survived', 'src/a.ts:2:3:survived']);
    expect(report.ignored.map((entry) => entry.groupId)).toEqual([null]);
    expect(report.baseline?.stale).toEqual([]);
  });

  it('forms no group for mutants an inline comment sets aside', async () => {
    const repo = changedRepo(SOURCE.replace('  return', '  // bruise-ignore: checked upstream\n  return'));
    const result = await runBruise(options(repo, 3));
    expect(result.ignored).toHaveLength(3);
    expect(result.findingGroups).toEqual([]);
    expect(exitCodeOf(result)).toBe(0);
  });

  it('still writes one baseline entry for each mutant of a group', async () => {
    const repo = changedRepo();
    const code = await runCli(['baseline', '--level', 'poke', '--cwd', repo.dir], { stdout: () => undefined, stderr: () => undefined }, {
      run: (given) => runBruise({ ...given, deps: deps(2) }),
    });
    expect(code).toBe(0);
    const written = JSON.parse(fs.readFileSync(path.join(repo.dir, BASELINE_FILE), 'utf8')) as { entries: { replacement: string }[] };
    expect(written.entries.map((entry) => entry.replacement).sort()).toEqual(['total <= 120', 'total >= 120', 'true']);
  });
});
