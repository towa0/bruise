import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exitCodeOf, runBruise, type OrchestratorDeps } from '../../src/orchestrator/index.js';
import { toJsonReport } from '../../src/reporter/json.js';
import type { SuggestRequest, SuggestResult } from '../../src/suggest/index.js';
import { readTimings } from '../../src/timings/index.js';
import { faultRun, mutant, mutationResult } from '../helpers/run-fixtures.js';
import { createTempRepo, type TempRepo } from '../helpers/temp-repo.js';

const repos: TempRepo[] = [];
afterEach(() => repos.splice(0).forEach((repo) => repo.cleanup()));

function changedRepo(): TempRepo {
  const repo = createTempRepo();
  repos.push(repo);
  repo.write('package.json', '{ "type": "module" }\n');
  repo.write('src/a.ts', 'export function total(a: number, b: number): number {\n  return a + b;\n}\n');
  repo.write('vitest.config.ts', 'export default {};\n');
  repo.branch('origin/main', repo.commit('Base'));
  repo.edit('src/a.ts', 'a + b', 'a - b');
  repo.commit('Change');
  return repo;
}

const SURVIVOR = mutant({ start: { line: 2, column: 10 }, end: { line: 2, column: 15 }, mutatorName: 'ArithmeticOperator', replacement: 'a + b' });

const loadVitest: OrchestratorDeps['loadVitest'] = () =>
  Promise.resolve({ version: '5.1.0', node: {} as Awaited<ReturnType<OrchestratorDeps['loadVitest']>>['node'] });

interface Fake {
  readonly requests: SuggestRequest[];
  run(repo: TempRepo, suggest: boolean): ReturnType<typeof runBruise>;
}

function fake(answer: (request: SuggestRequest) => SuggestResult): Fake {
  const requests: SuggestRequest[] = [];
  let clock = 0;
  return {
    requests,
    run: (repo, suggest) =>
      runBruise({
        cwd: repo.dir,
        level: 'poke',
        seed: 7,
        now: () => clock,
        ...(suggest ? { suggest } : {}),
        deps: {
          loadVitest,
          runMutation: () => Promise.resolve(mutationResult({ mutants: [SURVIVOR] })),
          runFaults: () => Promise.resolve(faultRun()),
          suggestTests: (request) => {
            requests.push(request);
            clock += 30_000;
            return Promise.resolve(answer(request));
          },
        },
      }),
  };
}

const verified = (request: SuggestRequest): SuggestResult => ({
  suggestions: request.groups.map((group) => ({
    groupId: group.groupId,
    status: 'verified',
    mutantIds: group.mutants.map((entry) => entry.id),
    file: 'src/a.ts',
    testName: 'total returns -1 for 1 and 2',
    applyTo: 'test/a.bruise.test.ts',
    reason: null,
    detail: null,
  })),
  files: [{ sourceFile: 'src/a.ts', applyTo: 'test/a.bruise.test.ts', text: 'proven\n' }],
  budgetMs: 60_000,
  spentMs: 30_000,
});

describe('a run with --suggest', () => {
  it('gives the survivors to the engine, writes what it proved and reports it', async () => {
    const repo = changedRepo();
    const engine = fake(verified);
    const result = await engine.run(repo, true);
    expect(engine.requests).toMatchObject([
      {
        intensity: 1,
        seed: 7,
        groups: [{ mutants: [{ file: 'src/a.ts', start: { line: 2, column: 10 }, end: { line: 2, column: 15 }, mutatorName: 'ArithmeticOperator', replacement: 'a + b' }] }],
      },
    ]);
    expect(result.suggestions?.entries).toMatchObject([
      { status: 'verified', line: 2, column: 10, mutators: ['ArithmeticOperator'], path: '.bruise/suggestions/src/a.bruise.suggestion.ts', applyTo: 'test/a.bruise.test.ts' },
    ]);
    expect(fs.readFileSync(path.join(repo.dir, '.bruise/suggestions/src/a.bruise.suggestion.ts'), 'utf8')).toBe('proven\n');
    expect(readTimings(repo.dir).at(-1)?.suggest).toEqual({ groups: 1, totalMs: 30_000 });

    const json = toJsonReport(result);
    expect(json.findings.map((finding) => finding.id)).toEqual(json.suggestions?.[0]?.mutantIds);
    expect(json.suggestionSummary).toEqual({ verified: 1, rejected: 0, refused: 0, notAttempted: 0, budgetMs: 60_000, spentMs: 30_000 });
  });

  it('keeps the status, the exit code and the findings of a run without it', async () => {
    const plain = await fake(verified).run(changedRepo(), false);
    const suggested = await fake(verified).run(changedRepo(), true);
    expect(plain.suggestions).toBeUndefined();
    expect([suggested.status, exitCodeOf(suggested)]).toEqual([plain.status, exitCodeOf(plain)]);
    expect(suggested.findings).toEqual(plain.findings);
  });

  it('counts the time of the suggestions in the time spent, and leaves the phases as they were', async () => {
    const plain = await fake(verified).run(changedRepo(), false);
    const suggested = await fake(verified).run(changedRepo(), true);
    expect(suggested.spentMs).toBe(plain.spentMs + 30_000);
    expect(suggested.phases).toEqual(plain.phases);
    expect(toJsonReport(suggested).spentMs).toBe(plain.spentMs + 30_000);
  });

  it('counts the time of an engine that fails', async () => {
    const plain = await fake(verified).run(changedRepo(), false);
    let clock = 0;
    const result = await runBruise({
      cwd: changedRepo().dir,
      level: 'poke',
      suggest: true,
      now: () => clock,
      deps: {
        loadVitest,
        runMutation: () => Promise.resolve(mutationResult({ mutants: [SURVIVOR] })),
        runFaults: () => Promise.resolve(faultRun()),
        suggestTests: () => {
          clock += 7_000;
          throw new Error('no space left');
        },
      },
    });
    expect(result.spentMs).toBe(plain.spentMs + 7_000);
  });

  it('hands the run\'s progress listener to the engine, and not to one that is not asked for', async () => {
    const onProgress = (): void => undefined;
    const requests: SuggestRequest[] = [];
    const run = (listener: boolean) =>
      runBruise({
        cwd: changedRepo().dir,
        level: 'poke',
        suggest: true,
        ...(listener ? { onProgress } : {}),
        deps: {
          loadVitest,
          runMutation: () => Promise.resolve(mutationResult({ mutants: [SURVIVOR] })),
          runFaults: () => Promise.resolve(faultRun()),
          suggestTests: (request) => {
            requests.push(request);
            return Promise.resolve(verified(request));
          },
        },
      });
    await run(true);
    await run(false);
    expect(requests[0]?.onProgress).toBe(onProgress);
    expect(requests[1]).not.toHaveProperty('onProgress');
  });

  it('turns an engine that fails into a reason and leaves the run as it was', async () => {
    const result = await fake(() => {
      throw new Error('no space left');
    }).run(changedRepo(), true);
    expect(result.status).toBe('completed');
    expect(exitCodeOf(result)).toBe(1);
    expect(result.suggestions?.entries).toMatchObject([{ status: 'rejected', reason: 'runtime error', detail: 'no space left', path: null }]);
  });
});
