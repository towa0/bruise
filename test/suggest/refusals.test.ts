import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REFUSALS } from '../../src/suggest/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Test files of the suggestion engine other than this one. */
const SUITE = fs
  .readdirSync(here)
  .filter((entry) => entry.endsWith('.test.ts') && entry !== 'refusals.test.ts')
  .map((entry) => fs.readFileSync(path.join(here, entry), 'utf8'));

describe('every refusal the engine can name', () => {
  it.each(Object.keys(REFUSALS))('%s has a test that expects it', (reason) => {
    expect(SUITE.some((text) => text.includes(`'${reason}'`))).toBe(true);
  });

  it('has words for the report that name no reason twice', () => {
    const words = Object.values(REFUSALS);
    expect(new Set(words).size).toBe(words.length);
    expect(words.every((text) => text.length > 10)).toBe(true);
  });
});
