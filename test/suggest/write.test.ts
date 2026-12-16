import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTree } from '../../src/core/index.js';
import { writeSuggestions } from '../../src/suggest/write.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(removeTree));

function target(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bruise-write-test-'));
  dirs.push(dir);
  return dir;
}

const read = (dir: string, file: string): string => fs.readFileSync(path.join(dir, file), 'utf8');
const file = (sourceFile: string, text: string) => ({ sourceFile, applyTo: `test/${path.basename(sourceFile)}`, text });

describe('writing suggestion files', () => {
  it('writes one per source file under .bruise/suggestions, with how to apply them', () => {
    const dir = target();
    const written = writeSuggestions(dir, [file('src/pricing.ts', 'one\n'), file('src/pricing.tsx', 'two\n')]);
    expect(written.map((entry) => entry.path)).toEqual([
      '.bruise/suggestions/src/pricing.bruise.suggestion.ts',
      '.bruise/suggestions/src/pricing-2.bruise.suggestion.ts',
    ]);
    expect(read(dir, '.bruise/suggestions/src/pricing.bruise.suggestion.ts')).toBe('one\n');
    expect(read(dir, '.bruise/suggestions/README.md')).toContain('copy to');
    expect(read(dir, '.bruise/.gitignore')).toBe('*\n');
  });

  it('removes what an earlier run wrote, and nothing else', () => {
    const dir = target();
    writeSuggestions(dir, [file('src/old.ts', 'old\n')]);
    fs.writeFileSync(path.join(dir, '.bruise/suggestions/notes.txt'), 'mine');
    writeSuggestions(dir, []);
    expect(fs.existsSync(path.join(dir, '.bruise/suggestions/src/old.bruise.suggestion.ts'))).toBe(false);
    expect(read(dir, '.bruise/suggestions/notes.txt')).toBe('mine');
  });
});
