import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../src/core/index.js';
import { loadProject, type Project } from '../../src/suggest/eligibility.js';
import type { MutationSite } from '../../src/suggest/types.js';
import { repoNodeModules } from '../helpers/temp-repo.js';

export interface TestProject {
  readonly dir: string;
  readonly project: Project;
  /** A mutation site that starts where the snippet starts and ends where it ends. */
  site(file: string, snippet: string): MutationSite;
  cleanup(): void;
}

const TSCONFIG = JSON.stringify({
  compilerOptions: { target: 'ES2024', lib: ['ES2024'], module: 'NodeNext', moduleResolution: 'NodeNext', types: [], strict: true, skipLibCheck: true, noEmit: true },
  include: ['src', 'test'],
});

export function writeFiles(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

export function createTestProject(files: Readonly<Record<string, string>>, options: { readonly tsconfig?: boolean } = {}): TestProject {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bruise-suggest-test-'));
  fs.symlinkSync(repoNodeModules, path.join(dir, 'node_modules'), 'junction');
  writeFiles(dir, { ...(options.tsconfig === false ? {} : { 'tsconfig.json': TSCONFIG }), ...files });
  const loaded = options.tsconfig === false ? null : loadProject(dir);
  if (loaded !== null && 'refused' in loaded) throw new Error(`cannot load the test project: ${loaded.refused}`);
  return {
    dir,
    project: loaded as Project,
    site(file, snippet) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const index = text.indexOf(snippet);
      if (index === -1) throw new Error(`"${snippet}" not found in ${file}`);
      const position = (offset: number): { line: number; column: number } => {
        const before = text.slice(0, offset).split('\n');
        return { line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1 };
      };
      return { file, start: position(index), end: position(index + snippet.length), mutatorName: 'EqualityOperator', replacement: 'mutated' };
    },
    cleanup() {
      removeTree(dir);
    },
  };
}
