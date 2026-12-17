import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { suggestTests, type SuggestResult, type SurvivorGroup } from '../../src/suggest/index.js';
import { createSampleApp, type SampleApp } from '../helpers/sample-app.js';

const RUN_TIMEOUT_MS = 300_000;

const FLOOR = 'export function atLeastZero(amount: number): number {\n  return amount > 0 ? amount : 0;\n}\n';

let app: SampleApp;
let statusBefore: string;
let result: SuggestResult;

function mutant(id: string, file: string, snippet: string, replacement: string): SurvivorGroup['mutants'][number] {
  const lines = fs.readFileSync(path.join(app.dir, file), 'utf8').split('\n');
  const line = lines.findIndex((text) => text.includes(snippet));
  if (line === -1) throw new Error(`${snippet} not found in ${file}`);
  const column = (lines[line] as string).indexOf(snippet) + 1;
  return { id, file, start: { line: line + 1, column }, end: { line: line + 1, column: column + snippet.length }, mutatorName: 'EqualityOperator', replacement };
}

beforeAll(async () => {
  app = createSampleApp();
  app.write('src/floor.ts', FLOOR);
  app.commit('Add a floor');
  statusBefore = app.git('status', '--porcelain', '--ignored');
  result = await suggestTests({
    repoRoot: app.dir,
    targetRoot: app.dir,
    intensity: 3,
    seed: 1,
    groups: [
      { groupId: 'boundary', mutants: [mutant('m1', 'src/discount.ts', 'orderTotal >= 100', 'orderTotal > 100')] },
      // At zero both sides give 0, so no input tells this one apart.
      { groupId: 'equivalent', mutants: [mutant('m2', 'src/floor.ts', 'amount > 0', 'amount >= 0')] },
    ],
  });
}, RUN_TIMEOUT_MS);

afterAll(() => app.cleanup());

describe('suggestions for survivors of the sample app', () => {
  it('verifies a test at the boundary and names the mutant it kills', () => {
    expect(result.suggestions[0]).toMatchObject({
      groupId: 'boundary',
      status: 'verified',
      mutantIds: ['m1'],
      testName: 'discountPercent returns 10 when orderTotal is 100',
      applyTo: 'test/discount.bruise.test.ts',
    });
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.text).toContain('expect(discountPercent(100)).toBe(10);');
  });

  it('rejects the equivalent mutant because every candidate passes on it', () => {
    expect(result.suggestions[1]).toMatchObject({ groupId: 'equivalent', status: 'rejected', mutantIds: ['m2'], reason: 'passes on mutant' });
  });

  it('writes nothing in the project', () => {
    expect(app.git('status', '--porcelain', '--ignored')).toBe(statusBefore);
    expect(fs.existsSync(path.join(app.dir, 'test/discount.bruise.test.ts'))).toBe(false);
  });
});
