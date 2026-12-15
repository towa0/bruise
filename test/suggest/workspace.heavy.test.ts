import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from '../../src/core/index.js';
import { createWorkspace, resolveInWorkspace, type Workspace } from '../../src/suggest/workspace.js';
import { repoNodeModules } from '../helpers/temp-repo.js';

const SETUP_TIMEOUT_MS = 60_000;
const SHIPPING_SOURCE = 'export const shipping = (total: number): number => (total >= 120 ? 0 : 5);\n';
const BOUNDARY_TEST = 'charges no shipping at exactly 120';

interface Layout {
  readonly name: string;
  /** Where the workspace links to the library live, as the package manager lays them out. */
  readonly linksAt: string;
}

const LAYOUTS: readonly Layout[] = [
  { name: 'npm workspaces, links hoisted to the root node_modules', linksAt: 'node_modules/@spike' },
  { name: "pnpm workspaces, links in the package's own node_modules", linksAt: 'packages/app/node_modules/@spike' },
];

function link(target: string, at: string): void {
  fs.symlinkSync(target, at, 'junction');
}

function write(root: string, file: string, content: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function linkToolsInto(nodeModules: string): void {
  fs.mkdirSync(nodeModules, { recursive: true });
  for (const entry of fs.readdirSync(repoNodeModules, { withFileTypes: true })) {
    if (entry.isDirectory()) link(path.join(repoNodeModules, entry.name), path.join(nodeModules, entry.name));
  }
}

function buildOriginal(root: string, layout: Layout): void {
  write(root, 'package.json', JSON.stringify({ name: 'spike', private: true, type: 'module', workspaces: ['packages/*'] }));
  write(root, 'packages/lib/package.json', JSON.stringify({ name: '@spike/lib', type: 'module', exports: { '.': './src/index.ts' } }));
  write(root, 'packages/lib/src/index.ts', SHIPPING_SOURCE);
  write(root, 'packages/app/package.json', JSON.stringify({ name: '@spike/app', type: 'module' }));
  write(root, 'packages/app/vitest.config.ts', "export default { test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/setup.ts'] } };\n");
  write(root, 'packages/app/test/setup.ts', "import { MARK } from '../src/mark.js';\n\n(globalThis as { setupMark?: string }).setupMark = MARK;\n");
  write(root, 'packages/app/src/mark.ts', "export const MARK = 'setup-ran';\n");
  write(root, 'packages/app/src/pricing.ts', "import { shipping } from '@spike/lib';\n\nexport const total = (items: number): number => items + shipping(items);\n");
  write(
    root,
    'packages/app/test/pricing.bruise.test.ts',
    [
      "import fs from 'node:fs';",
      "import { expect, it } from 'vitest';",
      "import { total } from '../src/pricing.js';",
      '',
      "it('ran the setup file', () => {",
      "  expect((globalThis as { setupMark?: string }).setupMark).toBe('setup-ran');",
      '});',
      '',
      "it('probes through the plain runner', () => {",
      "  fs.writeFileSync('probe.json', JSON.stringify({ at120: total(120), at100: total(100) }));",
      '});',
      '',
      `it('${BOUNDARY_TEST}', () => {`,
      '  expect(total(120)).toBe(120);',
      '});',
      '',
    ].join('\n'),
  );
  write(root, '.git/HEAD', 'ref: refs/heads/main\n');
  write(root, '.bruise/timings.json', '{}');
  write(root, '.bruise-stryker/sandbox-x/copy.ts', 'export {};\n');
  write(root, 'packages/app/dist/out.js', 'export {};\n');
  linkToolsInto(path.join(root, 'node_modules'));
  const links = path.join(root, layout.linksAt);
  fs.mkdirSync(links, { recursive: true });
  link(path.join(root, 'packages/lib'), path.join(links, 'lib'));
  link(path.join(root, 'packages/app'), path.join(links, 'app'));
}

let base: string;
let original: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bruise-workspace-'));
  original = path.join(base, 'original');
  fs.mkdirSync(original);
});

afterEach(() => {
  removeTree(base);
});

function vitestIn(root: string): Record<string, string> {
  const entry = path.join(root, 'node_modules/vitest/vitest.mjs');
  const cwd = path.join(root, 'packages/app');
  const report = path.join(cwd, 'report.json');
  fs.rmSync(report, { force: true });
  const run = spawnSync(process.execPath, [entry, 'run', '--reporter=json', `--outputFile=${report}`], { cwd, encoding: 'utf8', windowsHide: true });
  if (!fs.existsSync(report)) throw new Error(`no JSON report: ${run.stdout}${run.stderr}`);
  const parsed = JSON.parse(fs.readFileSync(report, 'utf8')) as { testResults: { assertionResults: { title: string; status: string }[] }[] };
  return Object.fromEntries(parsed.testResults.flatMap((file) => file.assertionResults.map((test) => [test.title, test.status])));
}

function workspaceOf(): Workspace {
  return createWorkspace({ repoRoot: original, targetRoot: path.join(original, 'packages/app'), tempParent: base });
}

describe.each(LAYOUTS)('the workspace copy of $name', (layout) => {
  let workspace: Workspace;

  beforeEach(() => {
    buildOriginal(original, layout);
    workspace = workspaceOf();
  }, SETUP_TIMEOUT_MS);

  afterEach(() => {
    workspace.dispose();
  });

  it('places the target at its path in the copy and leaves out what is not copied', () => {
    expect(workspace.targetRoot).toBe(path.join(workspace.root, 'packages/app'));
    expect(fs.existsSync(path.join(workspace.targetRoot, 'src/pricing.ts'))).toBe(true);
    for (const left of ['.git', '.bruise', '.bruise-stryker', 'packages/app/dist']) {
      expect(fs.existsSync(path.join(workspace.root, left)), left).toBe(false);
    }
  });

  it("runs the target's setup files and the plain Vitest probe in the copy, through the node_modules link", () => {
    expect(vitestIn(workspace.root)).toEqual({
      'ran the setup file': 'passed',
      'probes through the plain runner': 'passed',
      [BOUNDARY_TEST]: 'passed',
    });
    expect(JSON.parse(fs.readFileSync(path.join(workspace.targetRoot, 'probe.json'), 'utf8'))).toEqual({ at120: 120, at100: 105 });
    expect(fs.existsSync(path.join(original, 'packages/app/probe.json'))).toBe(false);
  });

  it('resolves the workspace package to the copy: a change there is seen by the copy and never by the original', () => {
    fs.writeFileSync(path.join(workspace.root, 'packages/lib/src/index.ts'), SHIPPING_SOURCE.replace('>= 120', '> 120'));
    expect(vitestIn(workspace.root)[BOUNDARY_TEST]).toBe('failed');
    expect(vitestIn(original)[BOUNDARY_TEST]).toBe('passed');
    expect(fs.readFileSync(path.join(original, 'packages/lib/src/index.ts'), 'utf8')).toBe(SHIPPING_SOURCE);
  });

  it('confirms that an import by package name and a relative import resolve inside the copy', () => {
    const importer = 'packages/app/test/pricing.bruise.test.ts';
    const lib = resolveInWorkspace(workspace, importer, '@spike/lib');
    expect(lib).toEqual({ file: fs.realpathSync(path.join(workspace.root, 'packages/lib/src/index.ts')) });
    const source = resolveInWorkspace(workspace, importer, '../src/pricing.js');
    expect(source).toEqual({ file: fs.realpathSync(path.join(workspace.root, 'packages/app/src/pricing.ts')) });
  });

  it('is removed on dispose without touching the original or the tools it links to', () => {
    const toolCount = fs.readdirSync(repoNodeModules).length;
    const { root } = workspace;
    workspace.dispose();
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.readdirSync(repoNodeModules)).toHaveLength(toolCount);
    expect(fs.readFileSync(path.join(original, 'packages/lib/src/index.ts'), 'utf8')).toBe(SHIPPING_SOURCE);
    expect(fs.existsSync(path.join(original, 'node_modules/vitest/package.json'))).toBe(true);
  });
});

describe('the guard that a module resolves inside the copy', () => {
  it('fires when a plain link to the original node_modules makes a workspace package resolve to the original', () => {
    buildOriginal(original, LAYOUTS[0] as Layout);
    const copy = path.join(base, 'plain-copy');
    fs.cpSync(original, copy, { recursive: true, filter: (source) => path.basename(source) !== 'node_modules' });
    link(path.join(original, 'node_modules'), path.join(copy, 'node_modules'));
    fs.writeFileSync(path.join(copy, 'packages/lib/src/index.ts'), SHIPPING_SOURCE.replace('>= 120', '> 120'));
    expect(vitestIn(copy)[BOUNDARY_TEST]).toBe('passed');
    const plain: Workspace = { root: copy, targetRoot: path.join(copy, 'packages/app'), dispose: () => undefined };
    expect(resolveInWorkspace(plain, 'packages/app/test/pricing.bruise.test.ts', '@spike/lib')).toEqual({
      refused: 'module-outside-workspace',
      detail: expect.stringContaining('@spike/lib resolves to') as string,
    });
    expect(resolveInWorkspace(plain, 'packages/app/test/pricing.bruise.test.ts', '../src/pricing.js')).toHaveProperty('file');
  });

  it('fires when a source folder in the copy is a link to a folder outside it', () => {
    buildOriginal(original, LAYOUTS[0] as Layout);
    const outside = path.join(base, 'outside');
    write(outside, 'pricing.ts', 'export const total = 1;\n');
    fs.rmSync(path.join(original, 'packages/app/src'), { recursive: true });
    link(outside, path.join(original, 'packages/app/src'));
    const workspace = workspaceOf();
    try {
      expect(resolveInWorkspace(workspace, 'packages/app/test/pricing.bruise.test.ts', '../src/pricing.js')).toMatchObject({
        refused: 'module-outside-workspace',
      });
    } finally {
      workspace.dispose();
    }
  });

  it('names a module that does not resolve at all as one that fails to load', () => {
    buildOriginal(original, LAYOUTS[0] as Layout);
    const workspace = workspaceOf();
    try {
      expect(resolveInWorkspace(workspace, 'packages/app/test/pricing.bruise.test.ts', '../src/missing.js')).toMatchObject({
        refused: 'project-module-fails-to-load',
      });
    } finally {
      workspace.dispose();
    }
  });
});

describe('workspace cleanup', () => {
  it('removes a copy a crashed run left and keeps one whose process is still running', () => {
    buildOriginal(original, LAYOUTS[0] as Layout);
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const crashed = path.join(base, `bruise-suggest-${String(dead)}-leftover`);
    write(crashed, 'repo/file.ts', 'export {};\n');
    const running = path.join(base, `bruise-suggest-${String(process.ppid)}-running`);
    write(running, 'repo/file.ts', 'export {};\n');
    const workspace = workspaceOf();
    try {
      expect(fs.existsSync(crashed)).toBe(false);
      expect(fs.existsSync(running)).toBe(true);
    } finally {
      workspace.dispose();
    }
  });

  it('removes the copy from an exit handler when the process ends without disposing it, and not twice', () => {
    buildOriginal(original, LAYOUTS[0] as Layout);
    const before = new Set(process.listeners('exit'));
    const workspace = workspaceOf();
    const added = process.listeners('exit').filter((listener) => !before.has(listener));
    expect(added).toHaveLength(1);
    added[0]?.(0);
    expect(fs.existsSync(workspace.root)).toBe(false);
    workspace.dispose();
    expect(process.listeners('exit').filter((listener) => !before.has(listener))).toHaveLength(0);
  });

  it('is removed when copying fails', () => {
    buildOriginal(original, LAYOUTS[0] as Layout);
    const before = fs.readdirSync(base).filter((entry) => entry.startsWith('bruise-suggest-'));
    expect(() => createWorkspace({ repoRoot: path.join(base, 'missing'), targetRoot: path.join(base, 'missing'), tempParent: base })).toThrow();
    expect(fs.readdirSync(base).filter((entry) => entry.startsWith('bruise-suggest-'))).toEqual(before);
  });
});
