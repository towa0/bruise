import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { createTempRepo, repoNodeModules, type TempRepo } from '../helpers/temp-repo.js';

const RUN_TIMEOUT_MS = 600_000;

interface JsonReport {
  readonly status: string;
  readonly exitCode: number;
  readonly findings: readonly { readonly kind: string; readonly file: string; readonly mutation: { readonly replacement: string } | null }[];
  readonly phases: readonly { readonly name: string; readonly status: string }[];
}

let repo: TempRepo | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

const PACKAGE_SRC = [
  'export function discounted(total: number): number {',
  '  return total >= 100 ? total * 0.9 : total;',
  '}',
  '',
].join('\n');

const PACKAGE_TEST = [
  "import { expect, it } from 'vitest';",
  "import { discounted } from '../src/price.js';",
  '',
  "it('leaves a small order alone', () => {",
  '  expect(discounted(10)).toBe(10);',
  '});',
  '',
  "it('discounts a large order', () => {",
  '  expect(discounted(200)).toBe(180);',
  '});',
  '',
].join('\n');

/** packages/app extends a base config and references a sibling project, both outside its own folder. */
function createMonorepo(): TempRepo {
  const created = createTempRepo();
  fs.symlinkSync(repoNodeModules, path.join(created.dir, 'node_modules'), 'junction');
  created.write('.gitignore', 'node_modules\n');
  created.write('package.json', JSON.stringify({ name: 'monorepo', private: true, type: 'module' }, null, 2));
  created.write(
    'tsconfig.base.json',
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2024',
          lib: ['ES2024'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: ['node'],
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
      },
      null,
      2,
    ),
  );
  created.write(
    'packages/lib/tsconfig.json',
    JSON.stringify({ extends: '../../tsconfig.base.json', compilerOptions: { composite: true, declaration: true, noEmit: false, outDir: 'out' }, include: ['src'] }, null, 2),
  );
  created.write('packages/lib/src/index.ts', 'export const unit = 1;\n');
  created.write(
    'packages/app/tsconfig.json',
    JSON.stringify({ extends: '../../tsconfig.base.json', include: ['src', 'test', 'vitest.config.ts'], references: [{ path: '../lib' }] }, null, 2),
  );
  created.write('packages/app/package.json', JSON.stringify({ name: 'app', private: true, type: 'module' }, null, 2));
  created.write(
    'packages/app/vitest.config.ts',
    ["import { defineConfig } from 'vitest/config';", '', "export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });", ''].join('\n'),
  );
  created.write('packages/app/src/price.ts', PACKAGE_SRC.replace('>= 100', '>= 50'));
  created.write('packages/app/test/price.test.ts', PACKAGE_TEST);
  const base = created.commit('Add the monorepo');
  created.branch('origin/main', base);
  created.edit('packages/app/src/price.ts', '>= 50', '>= 100');
  created.commit('Raise the discount threshold');
  return created;
}

async function bruise(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
  return { code, stdout, stderr };
}

it(
  'measures a package whose tsconfig extends a file outside its folder and references a sibling project',
  async () => {
    repo = createMonorepo();
    const target = path.join(repo.dir, 'packages/app');
    const run = await bruise(['run', '--level', 'poke', '--json', '--seed', '1', '--cwd', target]);
    expect(run.stderr).toBe('');
    const report = JSON.parse(run.stdout) as JsonReport;

    expect(report.phases.map((phase) => [phase.name, phase.status])).toEqual([
      ['mutation', 'completed'],
      ['faults', 'completed'],
    ]);
    expect(report).toMatchObject({ status: 'completed', exitCode: 1 });
    expect(report.findings.map((finding) => [finding.kind, finding.mutation?.replacement])).toEqual([['survived', 'total > 100']]);
    expect(repo.git('status', '--porcelain')).toBe('');
  },
  RUN_TIMEOUT_MS,
);
