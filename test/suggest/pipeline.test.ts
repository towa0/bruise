import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Intensity } from '../../src/core/index.js';
import type { ProgressEvent } from '../../src/progress/events.js';
import { freeApplyTo, guardImport, suggestTests, type SurvivorGroup } from '../../src/suggest/index.js';
import type { TestStyle } from '../../src/suggest/style.js';
import { createWorkspace } from '../../src/suggest/workspace.js';
import { createTestProject, writeFiles, type TestProject } from './project.js';

// Everything here is refused or left out before a probe, so no process is started.
const HIDDEN = 'function hidden(n: number): boolean {\n  return n > 1;\n}\nexport const other = (): number => (hidden(1) ? 1 : 0);\n';

const projects: TestProject[] = [];
afterEach(() => projects.splice(0).forEach((project) => project.cleanup()));

function project(files: Readonly<Record<string, string>>, options: { readonly tsconfig?: boolean } = {}): TestProject {
  const created = createTestProject(files, options);
  projects.push(created);
  return created;
}

function groups(created: TestProject, count: number, snippet = 'n > 1'): SurvivorGroup[] {
  return Array.from({ length: count }, (_, index) => ({
    groupId: `group ${String(index + 1)}`,
    mutants: [{ ...created.site('src/a.ts', snippet), id: `m${String(index + 1)}` }],
  }));
}

function suggest(created: TestProject, targets: readonly SurvivorGroup[], intensity: Intensity = 3) {
  return suggestTests({ repoRoot: created.dir, targetRoot: created.dir, groups: targets, intensity, seed: 1 });
}

describe('the group limit of each level', () => {
  it.each([
    [1, 1],
    [2, 3],
    [3, 10],
  ] as const)('at intensity %i tries %i groups and leaves the rest not attempted', async (intensity, limit) => {
    // The function is eligible and the copy's guard refuses it, so that no process is started and each group is tried.
    const created = aliased((dir) => `${dir.split(path.sep).join('/')}/src`);
    const result = await suggest(created, groups(created, limit + 2), intensity);
    expect(result.suggestions.filter((entry) => entry.status === 'refused').map((entry) => entry.groupId)).toHaveLength(limit);
    expect(result.suggestions.filter((entry) => entry.status === 'not-attempted')).toMatchObject([
      { groupId: `group ${String(limit + 1)}`, reason: 'over the group limit of this level' },
      { groupId: `group ${String(limit + 2)}`, reason: 'over the group limit of this level' },
    ]);
  });

  it('does not count a group it refuses at once, so that refused groups never take the place of one it can try', async () => {
    const created = aliased((dir) => `${dir.split(path.sep).join('/')}/src`);
    writeFiles(created.dir, { 'src/hidden.ts': HIDDEN });
    const refused = Array.from({ length: 4 }, (_, index) => ({ groupId: `refused ${String(index)}`, mutants: [{ ...created.site('src/hidden.ts', 'n > 1'), id: `r${String(index)}` }] }));
    const result = await suggest(created, [...refused, ...groups(created, 2)], 1);
    expect(result.suggestions.map((entry) => [entry.groupId, entry.status, entry.reason])).toEqual([
      ...refused.map((entry): [string, string, string] => [entry.groupId, 'refused', 'the function is not exported']),
      ['group 2', 'not-attempted', 'over the group limit of this level'],
      ['group 1', 'refused', 'module resolves outside the workspace copy'],
    ]);
  });
});

describe('refusals of the pipeline', () => {
  it('names what eligibility refuses, listing every mutant of the group', async () => {
    const created = project({ 'src/a.ts': HIDDEN });
    const only = { ...created.site('src/a.ts', 'n > 1'), id: 'm1' };
    const result = await suggest(created, [{ groupId: 'g', mutants: [only, { ...only, id: 'm2' }] }]);
    expect(result.suggestions).toMatchObject([{ status: 'refused', reason: 'the function is not exported', mutantIds: ['m1', 'm2'], applyTo: null }]);
    expect(result.files).toEqual([]);
  });

  it('refuses every group of a project without a tsconfig', async () => {
    const created = project({ 'src/a.ts': HIDDEN }, { tsconfig: false });
    const result = await suggest(created, groups(created, 2));
    expect(result.suggestions.map((entry) => [entry.status, entry.reason])).toEqual([
      ['refused', 'the project has no tsconfig.json'],
      ['refused', 'the project has no tsconfig.json'],
    ]);
  });

  it('refuses every group of a project with several Vitest projects', async () => {
    const created = project({ 'src/a.ts': HIDDEN, 'vitest.workspace.ts': 'export default [];\n' });
    const result = await suggest(created, groups(created, 1));
    expect(result.suggestions).toMatchObject([{ status: 'refused', reason: 'there are several Vitest projects and none clearly owns the file' }]);
  });

  it('marks groups not attempted once the slice is spent, without trying them', async () => {
    const created = aliased(() => './src');
    let clock = 0;
    const result = await suggestTests({ repoRoot: created.dir, targetRoot: created.dir, groups: groups(created, 1), intensity: 1, now: () => (clock += 60_000) });
    expect(result.suggestions).toMatchObject([{ status: 'not-attempted', reason: 'budget' }]);
  });
});

/** A project whose tests import through an alias that stands for the folder given. */
function aliased(folderOf: (dir: string) => string): TestProject {
  const created = project({ 'src/a.ts': 'export const f = (n: number): boolean => n > 1;\n' });
  writeFiles(created.dir, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2024', module: 'NodeNext', types: [], strict: true, noEmit: true, paths: { '@/*': [`${folderOf(created.dir)}/*`] } },
      include: ['src', 'test'],
    }),
    'test/a.test.ts': "import { f } from '@/a';\n\nf(1);\n",
  });
  return created;
}

const style = (prefix: string): TestStyle => ({ testFn: 'it', describe: true, quote: "'", semicolons: true, indent: '  ', importExtension: '', globals: false, aliases: [{ prefix, folder: 'src/' }], applyToDir: 'test' });

describe('the outside-the-copy guard for a path alias', () => {
  it('refuses an alias that is an absolute path into the original', async () => {
    const created = aliased((dir) => `${dir.split(path.sep).join('/')}/src`);
    const result = await suggest(created, groups(created, 1));
    expect(result.suggestions).toMatchObject([{ status: 'refused', reason: 'module resolves outside the workspace copy' }]);
    expect(result.suggestions[0]?.detail).toContain('@/a resolves to');
  });

  it('accepts an alias that stays inside the copy', () => {
    const created = aliased(() => './src');
    const workspace = createWorkspace({ repoRoot: created.dir, targetRoot: created.dir });
    try {
      expect(guardImport(workspace, style('@/'), 'test/a.bruise.test.ts', 'src/a.ts')).toBeNull();
    } finally {
      workspace.dispose();
    }
  });

  it('refuses an alias that does not resolve', () => {
    const created = aliased(() => './src');
    const workspace = createWorkspace({ repoRoot: created.dir, targetRoot: created.dir });
    try {
      expect(guardImport(workspace, style('~/'), 'test/a.bruise.test.ts', 'src/a.ts')).toMatchObject({ reason: 'project-module-fails-to-load' });
    } finally {
      workspace.dispose();
    }
  });
});

describe('progress of the suggestions', () => {
  it('starts, reports each function once it is finished, and ends', async () => {
    const created = aliased((dir) => `${dir.split(path.sep).join('/')}/src`);
    const events: ProgressEvent[] = [];
    const result = await suggestTests({ repoRoot: created.dir, targetRoot: created.dir, groups: groups(created, 1), intensity: 2, seed: 1, onProgress: (event) => events.push(event) });
    expect(result.suggestions).toMatchObject([{ status: 'refused', reason: 'module resolves outside the workspace copy' }]);
    expect(events.map((event) => event.type)).toEqual(['phase-start', 'function-suggested', 'phase-end']);
    expect(events[0]).toMatchObject({ phase: 'suggestions', budgetMs: 120_000 });
    expect(events[1]).toMatchObject({ file: 'src/a.ts', name: 'f', done: 1, total: 1 });
    expect(events[2]).toMatchObject({ phase: 'suggestions', status: 'completed' });
  });

  it('says the budget ran out when a group is left not attempted', async () => {
    const created = aliased(() => './src');
    const events: ProgressEvent[] = [];
    let clock = 0;
    await suggestTests({ repoRoot: created.dir, targetRoot: created.dir, groups: groups(created, 1), intensity: 1, now: () => (clock += 60_000), onProgress: (event) => events.push(event) });
    expect(events.at(-1)).toMatchObject({ type: 'phase-end', phase: 'suggestions', status: 'budget-exhausted' });
  });

  it('reports nothing when no group is tried', async () => {
    const created = project({ 'src/a.ts': HIDDEN }, { tsconfig: false });
    const events: ProgressEvent[] = [];
    await suggestTests({ repoRoot: created.dir, targetRoot: created.dir, groups: [], intensity: 2, onProgress: (event) => events.push(event) });
    await suggestTests({ repoRoot: created.dir, targetRoot: created.dir, groups: groups(created, 1), intensity: 2, onProgress: (event) => events.push(event) });
    expect(events).toEqual([]);
  });
});

describe('the path a suggestion is meant to be copied to', () => {
  it('is one that no project file has and no other suggestion was given', () => {
    const created = project({ 'src/a.ts': HIDDEN });
    const given = new Set(['test/index.bruise.test.ts']);
    expect(freeApplyTo(created.dir, style('@/'), 'src/one/index.ts', given)).toBe('test/index.bruise-2.test.ts');
    fs.mkdirSync(path.join(created.dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(created.dir, 'test/index.bruise-2.test.ts'), '');
    expect(freeApplyTo(created.dir, style('@/'), 'src/two/index.ts', given)).toBe('test/index.bruise-3.test.ts');
  });
});
