import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { typecheckFile } from '../../src/suggest/typecheck.js';
import { createTestProject, type TestProject } from './project.js';

let project: TestProject;

beforeAll(() => {
  project = createTestProject({
    'src/a.ts': 'export const double = (n: number): number => n * 2;\n',
    'src/broken.ts': "export const wrong: number = 'no';\n",
    'test/good.ts': "import { double } from '../src/a.js';\n\ndouble(1);\n",
    'test/bad.ts': "import { double } from '../src/a.js';\n\ndouble('x');\n",
  });
});

afterAll(() => project.cleanup());

describe('the type check of a suggestion file', () => {
  it('passes a file that type-checks, whatever else in the project does not', () => {
    expect(typecheckFile(project.dir, path.join(project.dir, 'test/good.ts'))).toEqual([]);
  });

  it('reports the line of a problem in the file', () => {
    expect(typecheckFile(project.dir, path.join(project.dir, 'test/bad.ts'))).toMatchObject([{ line: 3, message: expect.stringContaining('not assignable') as string }]);
  });
});
