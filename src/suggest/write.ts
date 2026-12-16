import fs from 'node:fs';
import path from 'node:path';
import { ensureWorkDir, WORK_DIR_NAME } from '../core/index.js';
import type { SuggestionFile } from './index.js';

/** Where suggestion files go, from the target root; inside bruise's git-ignored work directory. */
export const SUGGESTIONS_DIR = `${WORK_DIR_NAME}/suggestions`;
// Not .test.ts: Vitest's default include would pick such a file up even inside .bruise/.
const SUFFIX = '.bruise.suggestion.ts';

const README = `# Suggested tests

Each ${SUFFIX} file here holds tests bruise proved: they pass on your code as it is now and fail on the mutant
named above each test.

To apply one:

1. Copy it to the "copy to" path the report names (the applyTo field of the JSON report). The imports are written
   for that path.
2. The name there ends in .bruise.test.ts, so your test run picks it up.
3. Check that each expected value is what you want. A suggestion pins what the code does now; it does not say the
   code is right.

bruise overwrites this folder on every run with --suggest.
`;

export interface WrittenSuggestion {
  readonly sourceFile: string;
  /** Repo-relative path from the target root of the file written. */
  readonly path: string;
  readonly applyTo: string;
  readonly text: string;
}

function removeEarlier(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) removeEarlier(full);
    else if (entry.name.endsWith(SUFFIX)) fs.rmSync(full);
  }
}

/** Writes one file per source file and removes those of earlier runs, which may no longer be proven. */
export function writeSuggestions(targetRoot: string, files: readonly SuggestionFile[]): WrittenSuggestion[] {
  ensureWorkDir(targetRoot);
  const root = path.join(targetRoot, SUGGESTIONS_DIR);
  fs.mkdirSync(root, { recursive: true });
  removeEarlier(root);
  if (files.length === 0) return [];
  fs.writeFileSync(path.join(root, 'README.md'), README);
  const taken = new Set<string>();
  return files.map(({ sourceFile, applyTo, text }) => {
    const stem = sourceFile.replace(/\.[cm]?[jt]sx?$/, '');
    let name = `${stem}${SUFFIX}`;
    // pricing.ts and pricing.tsx would share a name.
    for (let count = 2; taken.has(name); count += 1) name = `${stem}-${String(count)}${SUFFIX}`;
    taken.add(name);
    const written = `${SUGGESTIONS_DIR}/${name}`;
    fs.mkdirSync(path.dirname(path.join(targetRoot, written)), { recursive: true });
    fs.writeFileSync(path.join(targetRoot, written), text);
    return { sourceFile, path: written, applyTo, text };
  });
}
