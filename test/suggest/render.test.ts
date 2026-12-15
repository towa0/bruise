import { afterAll, describe, expect, it } from 'vitest';
import { checkEligibility } from '../../src/suggest/eligibility.js';
import { renderSuggestion, renderValue, testName, type RenderedCase, type RenderRequest } from '../../src/suggest/render.js';
import { applyToPath, detectStyle, importSpecifier, type TestStyle } from '../../src/suggest/style.js';
import type { MutationSite } from '../../src/suggest/types.js';
import { createTestProject, type TestProject } from './project.js';

const projects: TestProject[] = [];

afterAll(() => {
  for (const project of projects) project.cleanup();
});

const PRICING = 'export function shipping(total: number): number {\n  return total >= 120 ? 0 : 5;\n}\n';

function project(files: Record<string, string>, tsconfig?: Record<string, unknown>): TestProject {
  const created = createTestProject({ 'src/pricing.ts': PRICING, ...files, ...(tsconfig === undefined ? {} : { 'tsconfig.json': JSON.stringify(tsconfig) }) });
  projects.push(created);
  return created;
}

const NODE_NEXT = { compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, types: [], skipLibCheck: true }, include: ['src', 'test'] };

describe('the style of the existing tests', () => {
  it('reads describe and it, single quotes, semicolons, two spaces and .js specifiers, and writes next to the test of the source', () => {
    const created = project({
      'test/pricing.test.ts': "import { describe, expect, it } from 'vitest';\nimport { shipping } from '../src/pricing.js';\n\ndescribe('shipping', () => {\n  it('is free', () => {\n    expect(shipping(200)).toBe(0);\n  });\n});\n",
    });
    const style = detectStyle(created.project.program, created.project.root, 'src/pricing.ts');
    expect(style).toEqual({ testFn: 'it', describe: true, quote: "'", semicolons: true, indent: '  ', importExtension: '.js', globals: false, aliases: [], applyToDir: 'test' });
    expect(applyToPath(style, 'src/pricing.ts')).toBe('test/pricing.bruise.test.ts');
    expect(importSpecifier(style, 'test/pricing.bruise.test.ts', 'src/pricing.ts')).toBe('../src/pricing.js');
  });

  it('reads test without describe, double quotes, no semicolons, four spaces, globals, bare specifiers and a path alias', () => {
    const created = project(
      {
        'test/unit/pricing.test.ts': 'import { shipping } from "@/pricing"\n\ntest("is free", () => {\n    expect(shipping(200)).toBe(0)\n})\n',
        'test/unit/other.test.ts': 'import { shipping } from "@/pricing"\n\ntest("is paid", () => {\n    expect(shipping(1)).toBe(5)\n})\n',
      },
      { compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, types: [], baseUrl: '.', paths: { '@/*': ['src/*'] } }, include: ['src', 'test'] },
    );
    const style = detectStyle(created.project.program, created.project.root, 'src/pricing.ts');
    expect(style).toMatchObject({ testFn: 'test', describe: false, quote: '"', semicolons: false, indent: '    ', globals: true, applyToDir: 'test/unit' });
    expect(style.aliases).toEqual([{ prefix: '@/', folder: 'src/' }]);
    expect(importSpecifier(style, 'test/unit/pricing.bruise.test.ts', 'src/pricing.ts')).toBe('@/pricing');
  });

  it('falls back to a plain style next to the source when there are no tests, with .js specifiers under NodeNext', () => {
    const created = project({}, NODE_NEXT);
    const style = detectStyle(created.project.program, created.project.root, 'src/pricing.ts');
    expect(style).toMatchObject({ testFn: 'it', describe: true, quote: "'", semicolons: true, indent: '  ', importExtension: '.js', globals: false, applyToDir: 'src' });
    expect(applyToPath(style, 'src/pricing.ts')).toBe('src/pricing.bruise.test.ts');
  });
});

const STYLE: TestStyle = { testFn: 'it', describe: true, quote: "'", semicolons: true, indent: '  ', importExtension: '.js', globals: false, aliases: [], applyToDir: 'test' };
const SITE: MutationSite = { file: 'src/pricing.ts', start: { line: 2, column: 10 }, end: { line: 2, column: 24 }, mutatorName: 'EqualityOperator', replacement: 'total > 120' };

function request(overrides: Partial<RenderRequest> & { readonly cases: readonly RenderedCase[] }): RenderRequest {
  return {
    style: STYLE,
    applyTo: 'test/pricing.bruise.test.ts',
    sourceFile: 'src/pricing.ts',
    exportName: 'shipping',
    isDefaultExport: false,
    isAsync: false,
    params: [{ name: 'total', optional: false, domain: { kind: 'number' } }],
    ...overrides,
  };
}

describe('the suggestion file', () => {
  it('is one test per case with the one comment line above it, in the repository style', () => {
    const text = renderSuggestion(
      request({
        cases: [
          { args: [120], outcome: { kind: 'value', json: 0 }, kills: [SITE] },
          { args: [119], outcome: { kind: 'value', json: 5 }, kills: [SITE] },
        ],
      }),
    );
    expect(text).toBe(
      [
        "import { describe, expect, it } from 'vitest';",
        "import { shipping } from '../src/pricing.js';",
        '',
        "describe('shipping', () => {",
        '  // bruise suggestion: kills EqualityOperator at src/pricing.ts:2:10; expected value pins current behaviour',
        "  it('shipping returns 0 for 120', () => {",
        '    expect(shipping(120)).toBe(0);',
        '  });',
        '',
        '  // bruise suggestion: kills EqualityOperator at src/pricing.ts:2:10; expected value pins current behaviour',
        "  it('shipping returns 5 for 119', () => {",
        '    expect(shipping(119)).toBe(5);',
        '  });',
        '});',
        '',
      ].join('\n'),
    );
  });

  it('lists every mutant a test kills on its one comment line', () => {
    const other: MutationSite = { ...SITE, mutatorName: 'ConditionalExpression', start: { line: 2, column: 3 } };
    const text = renderSuggestion(request({ cases: [{ args: [120], outcome: { kind: 'value', json: 0 }, kills: [SITE, other] }] }));
    expect(text.split('\n').filter((line) => line.includes('bruise suggestion'))).toEqual([
      '  // bruise suggestion: kills EqualityOperator at src/pricing.ts:2:10, ConditionalExpression at src/pricing.ts:2:3; expected value pins current behaviour',
    ]);
    expect(text.match(/\/\//g)).toHaveLength(1);
  });

  it('uses toEqual for objects and arrays, toThrow for errors, and await for async code', () => {
    const style: TestStyle = { ...STYLE, describe: false, testFn: 'test', quote: '"', semicolons: false, indent: '    ' };
    const text = renderSuggestion(
      request({
        style,
        isAsync: true,
        params: [{ name: 'id', optional: false, domain: { kind: 'string' } }],
        exportName: 'load',
        cases: [
          { args: ['a'], outcome: { kind: 'value', json: { id: 'a', tags: ['x'] } }, kills: [SITE] },
          { args: [''], outcome: { kind: 'throws', text: 'throws RangeError: id is empty' }, kills: [SITE] },
          { args: ['b'], outcome: { kind: 'value', json: [1, 2] }, kills: [SITE] },
        ],
      }),
    );
    expect(text).toContain('expect(await load("a")).toEqual({ id: "a", tags: ["x"] })');
    expect(text).toContain('await expect(load("")).rejects.toThrow("id is empty")');
    expect(text).toContain('expect(await load("b")).toEqual([1, 2])');
    expect(text).toContain('test("load throws RangeError for \'\'", async () => {');
    expect(text).not.toContain('describe');
    expect(text.split('\n').filter((line) => line.endsWith(';'))).toEqual([]);
    expect(text.split('\n')[0]).toBe('import { expect, test } from "vitest"');
  });

  it('throws synchronously for a sync function and leaves out vitest imports when the tests use globals', () => {
    const text = renderSuggestion(
      request({ style: { ...STYLE, globals: true, describe: false }, cases: [{ args: [-1], outcome: { kind: 'throws', text: 'throws Error: negative total' }, kills: [SITE] }] }),
    );
    expect(text).toContain("expect(() => shipping(-1)).toThrow('negative total')");
    expect(text).not.toContain("from 'vitest'");
  });

  it('writes a default export as a default import, and an enum parameter as the member', () => {
    const text = renderSuggestion(
      request({
        isDefaultExport: true,
        exportName: 'paint',
        params: [{ name: 'color', optional: false, domain: { kind: 'enum', name: 'Color', members: [{ name: 'Color.Red', value: 'red' }, { name: 'Color.Blue', value: 'blue' }] } }],
        cases: [{ args: ['red'], outcome: { kind: 'value', json: 1 }, kills: [SITE] }],
      }),
    );
    expect(text).toContain("import paint, { Color } from '../src/pricing.js';");
    expect(text).toContain('expect(paint(Color.Red)).toBe(1)');
  });

  it('leaves trailing omitted optional arguments out of the call', () => {
    const text = renderSuggestion(
      request({
        params: [
          { name: 'total', optional: false, domain: { kind: 'number' } },
          { name: 'rate', optional: true, domain: { kind: 'number' } },
        ],
        cases: [{ args: [5, undefined], outcome: { kind: 'value', json: 1 }, kills: [SITE] }],
      }),
    );
    expect(text).toContain('expect(shipping(5)).toBe(1)');
  });
});

describe('values and names', () => {
  it('quotes strings in the repository quote style and escapes what needs it', () => {
    expect(renderValue("it's\n", { quote: "'" })).toBe("'it\\'s\\n'");
    expect(renderValue('say "hi"', { quote: '"' })).toBe('"say \\"hi\\""');
  });

  it('writes keys that are not identifiers in quotes', () => {
    expect(renderValue({ 'a-b': 1, c: undefined as never }, { quote: "'" })).toBe("{ 'a-b': 1, c: undefined }");
  });

  it('names a test by what the function returns for the inputs, shortening long ones', () => {
    const rendered: RenderedCase = { args: ['a'.repeat(60), 2], outcome: { kind: 'value', json: true }, kills: [SITE] };
    expect(testName({ exportName: 'check', params: [] }, rendered, STYLE)).toBe(`check returns true for "${'a'.repeat(36)}... and 2`);
  });
});

describe('a suggestion for a real function', () => {
  it('is rendered from the eligibility result without an edit by hand', () => {
    const created = project({});
    const result = checkEligibility(created.project, created.site('src/pricing.ts', 'total >= 120'));
    if (!('fn' in result)) throw new Error('not eligible');
    const text = renderSuggestion({
      style: STYLE,
      applyTo: 'test/pricing.bruise.test.ts',
      sourceFile: result.fn.file,
      exportName: result.fn.name,
      isDefaultExport: result.fn.isDefaultExport,
      isAsync: result.fn.isAsync,
      params: result.fn.params,
      cases: [{ args: [120], outcome: { kind: 'value', json: 0 }, kills: [SITE] }],
    });
    expect(text).toContain("it('shipping returns 0 for 120', () => {");
  });
});
