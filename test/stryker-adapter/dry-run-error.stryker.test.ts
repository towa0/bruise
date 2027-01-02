import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runBruise } from '../../src/orchestrator/index.js';
import { createTempRepo, type TempRepo } from '../helpers/temp-repo.js';

const RUN_TIMEOUT_MS = 180_000;

let repo: TempRepo | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

/** A package with one changed line, whose source takes `rate` from the given first line. */
async function mutationReason(rateLine: string, expected: number): Promise<string | null | undefined> {
  repo = createTempRepo({ linkNodeModules: true });
  repo.write('.gitignore', 'node_modules\n');
  repo.write('packages/shared/src/tax.ts', 'export const rate = 2;\n');
  repo.write('packages/api/package.json', '{ "type": "module" }\n');
  repo.write('packages/api/vitest.config.ts', "export default { test: { include: ['test/**/*.test.ts'] } };\n");
  repo.write(
    'packages/api/src/cart.ts',
    `${rateLine}\n\nexport function total(amount: number): number {\n  return amount * rate;\n}\n`,
  );
  repo.write(
    'packages/api/test/cart.test.ts',
    `import { expect, it } from 'vitest';\nimport { total } from '../src/cart.js';\n\nit('totals', () => {\n  expect(total(2)).toBe(${String(expected)});\n});\n`,
  );
  repo.branch('origin/main', repo.commit('Add the packages'));
  repo.edit('packages/api/src/cart.ts', 'amount * rate', 'amount * rate + 0');
  repo.commit('Change the total');
  const result = await runBruise({ cwd: path.join(repo.dir, 'packages/api'), level: 'poke' });
  return result.phases.find((phase) => phase.name === 'mutation')?.statusReason;
}

it(
  'names the import that the sandbox copy cannot resolve',
  async () => {
    const reason = await mutationReason("import { rate } from '../../shared/src/tax.ts';", 4);
    expect(reason).toContain('Something went wrong in the initial test run: ');
    expect(reason).toContain('../../shared/src/tax.ts');
    expect(reason).not.toMatch(/bruise-stryker|sandbox-/);
  },
  RUN_TIMEOUT_MS,
);

it(
  'adds no cause to the reason for an ordinary failing test',
  async () => {
    expect(await mutationReason('const rate = 2;', 5)).toBe("the target's own tests fail before any mutant runs: There were failed tests in the initial test run.");
  },
  RUN_TIMEOUT_MS,
);
