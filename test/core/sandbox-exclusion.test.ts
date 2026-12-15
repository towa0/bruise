import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { claimSandboxRoot, removeTree, SANDBOX_ROOT_NAME, type SandboxRoot } from '../../src/core/index.js';
import { repoNodeModules } from '../helpers/temp-repo.js';

let target: string;
let sandboxRoot: SandboxRoot;

function run(bin: string, args: readonly string[]): string {
  const result = spawnSync(process.execPath, [path.join(repoNodeModules, bin), ...args], { cwd: target, encoding: 'utf8', windowsHide: true });
  return `${result.stdout}${result.stderr}`.replace(/\\/g, '/');
}

function vitestConfig(exclude: readonly string[]): void {
  const config = { test: { include: ['**/*.test.ts'], exclude: ['**/node_modules/**', ...exclude] } };
  fs.writeFileSync(path.join(target, 'vitest.config.ts'), `export default ${JSON.stringify(config)};\n`);
}

beforeAll(() => {
  target = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bruise-exclusion-'));
  fs.symlinkSync(repoNodeModules, path.join(target, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ type: 'module' }));
  fs.writeFileSync(path.join(target, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, strict: true, skipLibCheck: true, types: [] } }));
  fs.writeFileSync(path.join(target, 'real.test.ts'), "import { it } from 'vitest';\nit('real', () => {});\n");
  fs.writeFileSync(path.join(target, 'real.js'), 'export const real = 1;\n');
  sandboxRoot = claimSandboxRoot(target);
  const copy = path.join(sandboxRoot.dir, 'sandbox-x');
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy, 'copy.test.ts'), "import { it } from 'vitest';\nit('copy', () => {});\n");
  fs.writeFileSync(path.join(copy, 'copy.js'), 'export const copy = 1;\n');
});

afterAll(() => {
  sandboxRoot.release();
  fs.unlinkSync(path.join(target, 'node_modules'));
  removeTree(target);
});

it('keeps the sandbox copy out of the files tsc compiles under a default include', () => {
  const listed = run('typescript/bin/tsc', ['--noEmit', '--listFilesOnly']);
  expect(listed).toContain('real.test.ts');
  expect(listed).not.toContain(SANDBOX_ROOT_NAME);
});

it('lets the target\'s Vitest find the sandbox copy under a catch-all include, and keeps it out once the folder is excluded', () => {
  vitestConfig([]);
  expect(run('vitest/vitest.mjs', ['list', '--filesOnly'])).toContain(`${SANDBOX_ROOT_NAME}/sandbox-x/copy.test.ts`);
  vitestConfig([`${SANDBOX_ROOT_NAME}/**`]);
  const listed = run('vitest/vitest.mjs', ['list', '--filesOnly']);
  expect(listed).toContain('real.test.ts');
  expect(listed).not.toContain(SANDBOX_ROOT_NAME);
});

it('lets the target\'s ESLint lint the sandbox copy, and keeps it out once the folder is ignored', () => {
  const lint = (ignores: readonly string[]): string[] => {
    fs.writeFileSync(path.join(target, 'eslint.config.js'), `export default [{ ignores: ${JSON.stringify(ignores)} }, { rules: { 'no-undef': 'error' } }];\n`);
    fs.writeFileSync(path.join(target, 'real.js'), 'export const real = missing;\n');
    fs.writeFileSync(path.join(sandboxRoot.dir, 'sandbox-x', 'copy.js'), 'export const copy = missing;\n');
    const report = JSON.parse(run('eslint/bin/eslint.js', ['.', '--format', 'json', '--no-warn-ignored'])) as { filePath: string }[];
    return report.map((entry) => entry.filePath.replace(/\\/g, '/')).filter((file) => file.endsWith('.js') && !file.endsWith('eslint.config.js'));
  };
  expect(lint([]).some((file) => file.includes(SANDBOX_ROOT_NAME))).toBe(true);
  const ignored = lint([`${SANDBOX_ROOT_NAME}/`]);
  expect(ignored).toHaveLength(1);
  expect(ignored[0]).toMatch(/real\.js$/);
});
