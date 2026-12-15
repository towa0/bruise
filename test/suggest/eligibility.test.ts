import { afterAll, describe, expect, it } from 'vitest';
import { checkEligibility, checkVitestProjects, loadProject } from '../../src/suggest/eligibility.js';
import { REFUSALS, type RefusalReason } from '../../src/suggest/types.js';
import { createTestProject, writeFiles, type TestProject } from './project.js';

const projects: TestProject[] = [];

afterAll(() => {
  for (const project of projects) project.cleanup();
});

function check(source: string, snippet: string): ReturnType<typeof checkEligibility> {
  const created = createTestProject({ 'src/a.ts': source });
  projects.push(created);
  return checkEligibility(created.project, created.site('src/a.ts', snippet));
}

function refusedWith(source: string, snippet: string): RefusalReason | null {
  const result = check(source, snippet);
  return 'refused' in result ? result.refused : null;
}

describe('where the mutant is', () => {
  it.each<[RefusalReason, string, string]>([
    ['not-exported', 'function price(total: number): number {\n  return total >= 100 ? 1 : 0;\n}\n', '>= 100'],
    ['class-method', 'export class Pricing {\n  price(total: number): number {\n    return total >= 100 ? 1 : 0;\n  }\n}\n', '>= 100'],
    ['needs-this', 'export function price(this: { rate: number }, total: number): number {\n  return total >= 100 ? this.rate : 0;\n}\n', '>= 100'],
    ['module-level', 'export const LIMIT = 100 + 1;\n', '100 + 1'],
    ['generator', 'export function* ids(limit: number): Generator<number> {\n  for (let i = 0; i < limit; i += 1) yield i;\n}\n', 'i < limit'],
    ['overloaded', 'export function pick(a: number): number;\nexport function pick(a: string): string;\nexport function pick(a: number | string): number | string {\n  return a === 1 ? 2 : a;\n}\n', 'a === 1'],
  ])('refuses as %s', (reason, source, snippet) => {
    expect(refusedWith(source, snippet)).toBe(reason);
  });

  it('names the reason in words', () => {
    expect(REFUSALS['module-outside-workspace']).toBe('module resolves outside the workspace copy');
    expect(Object.values(REFUSALS).every((text) => text.length > 0)).toBe(true);
  });
});

describe('the parameters', () => {
  const body = ' {\n  return 1 > 0 ? 1 : 0;\n}\n';
  it.each<[RefusalReason, string]>([
    ['parameter-function', `export function f(callback: (n: number) => number): number${body}`],
    ['parameter-generic', `export function f<T>(value: T): number${body}`],
    ['parameter-any', `export function f(value: any): number${body}`],
    ['parameter-any', `export function f(value: unknown): number${body}`],
    ['parameter-rest', `export function f(...values: number[]): number${body}`],
    ['parameter-instance', `export function f(value: Map<string, number>): number${body}`],
    ['parameter-instance', `export function f(value: Set<number>): number${body}`],
    ['parameter-instance', `class Box { value = 1; }\nexport function f(value: Box): number${body}`],
    ['parameter-recursive', `interface Node { next: Node | null; value: number }\nexport function f(node: Node): number${body}`],
    ['parameter-enum-not-exported', `enum Color { Red = 'red', Blue = 'blue' }\nexport function f(color: Color): number${body}`],
  ])('refuses as %s', (reason, source) => {
    expect(refusedWith(source, '1 > 0')).toBe(reason);
  });

  it.each([
    ['numbers, strings, booleans and null', 'export function f(a: number, b: string, c: boolean, d: string | null): number'],
    ['optional parameters', 'export function f(a: number, b?: string, c = 3): number'],
    ['literal unions', "export function f(mode: 'fast' | 'slow' | 1 | 2): number"],
    ['arrays and plain objects', 'export function f(items: number[], options: { limit: number; label?: string }): number'],
    ['interfaces', 'interface Charge { id: string; amount: number }\nexport function f(charge: Charge): number'],
    ['an exported enum', 'export enum Color { Red = 0, Blue = 1 }\nexport function f(color: Color): number'],
  ])('accepts %s', (_label, signature) => {
    const result = check(`${signature}${body}`, '1 > 0');
    expect(result).toHaveProperty('fn');
  });

  it('describes the parameters it accepts and whether the function is async', () => {
    const result = check("export async function f(a: number, b?: string): Promise<number> {\n  return a > 1 ? 1 : 0;\n}\n", 'a > 1');
    expect(result).toMatchObject({
      fn: {
        name: 'f',
        file: 'src/a.ts',
        isAsync: true,
        isDefaultExport: false,
        params: [
          { name: 'a', optional: false, domain: { kind: 'number' } },
          { name: 'b', optional: true, domain: { kind: 'string' } },
        ],
      },
    });
  });

  it('accepts a function exported by a clause, a default export and a const arrow', () => {
    expect(check('function f(a: number): number {\n  return a > 1 ? 1 : 0;\n}\nexport { f as g };\n', 'a > 1')).toMatchObject({ fn: { name: 'g' } });
    expect(check('export default function f(a: number): number {\n  return a > 1 ? 1 : 0;\n}\n', 'a > 1')).toMatchObject({ fn: { name: 'f', isDefaultExport: true } });
    expect(check('export const f = (a: number): number => (a > 1 ? 1 : 0);\n', 'a > 1')).toMatchObject({ fn: { name: 'f' } });
  });

  it('finds the exported function when the mutant is in a callback inside it', () => {
    expect(check('export function f(items: number[]): number {\n  return items.filter((item) => item > 3).length;\n}\n', 'item > 3')).toMatchObject({ fn: { name: 'f' } });
  });
});

describe('the effects of the code', () => {
  const wrap = (body: string, header = ''): string => `${header}export function f(total: number): number {\n${body}\n  return total >= 100 ? 1 : 0;\n}\n`;
  it.each<[RefusalReason, string]>([
    ['effect-network', wrap('  void fetch("http://x");')],
    ['effect-network', wrap('  http.get("http://x");', "import http from 'node:http';\n")],
    ['effect-fs', wrap('  readFileSync("a");', "import { readFileSync } from 'node:fs';\n")],
    ['effect-fs', wrap('  execSync("ls");', "import { execSync } from 'node:child_process';\n")],
    ['effect-env', wrap('  const mode = process.env.MODE;')],
    ['effect-module-state', wrap('  counter += 1;', 'let counter = 0;\n')],
    ['effect-module-state', wrap('  seen.push(total);', 'const seen: number[] = [];\n')],
    ['effect-module-state', wrap('  cache.total = total;', 'const cache = { total: 0 };\n')],
    ['effect-time', wrap('  const t = Date.now();')],
    ['effect-time', wrap('  const t = new Date();')],
    ['effect-time', wrap('  setTimeout(() => undefined, 1);')],
    ['effect-random', wrap('  const r = Math.random();')],
    ['effect-random', wrap('  const r = crypto.randomUUID();')],
    ['effect-locale', wrap('  const s = total.toLocaleString();')],
    ['effect-locale', wrap('  const s = new Intl.NumberFormat("en").format(total);')],
    ['effect-locale', wrap('  const h = new Date(0).getHours();')],
  ])('refuses as %s', (reason, source) => {
    expect(refusedWith(source, '>= 100')).toBe(reason);
  });

  it('follows calls into first-party functions and no further', () => {
    const helper = 'function stamp(): number {\n  return Date.now();\n}\n';
    expect(refusedWith(`${helper}export function f(total: number): number {\n  return stamp() + total >= 100 ? 1 : 0;\n}\n`, '>= 100')).toBe('effect-time');
    const deep = `${helper}function wrapper(): number {\n  return stamp();\n}\nexport function f(total: number): number {\n  return wrapper() + total >= 100 ? 1 : 0;\n}\n`;
    expect(refusedWith(deep, '>= 100')).toBe('effect-time');
    expect(refusedWith('export function f(total: number): number {\n  return Math.max(total, 1) >= 100 ? 1 : 0;\n}\n', '>= 100')).toBeNull();
  });

  it('allows reads of module constants and writes to local state', () => {
    const source = 'const LIMIT = 100;\nexport function f(total: number): number {\n  const local: number[] = [];\n  local.push(total);\n  let count = 0;\n  count += 1;\n  return local.length + count >= LIMIT ? 1 : 0;\n}\n';
    expect(refusedWith(source, '>= LIMIT')).toBeNull();
  });
});

describe('the project', () => {
  it('refuses a project without a tsconfig.json', () => {
    const created = createTestProject({}, { tsconfig: false });
    projects.push(created);
    expect(loadProject(created.dir)).toEqual({ refused: 'project-no-tsconfig', detail: null });
  });

  it('refuses a Vitest config with several projects and a workspace file, and accepts one project or none', () => {
    const created = createTestProject({});
    projects.push(created);
    expect(checkVitestProjects(created.dir)).toBeNull();
    writeFiles(created.dir, { 'vitest.config.ts': "export default { test: { include: ['test/**'] } };\n" });
    expect(checkVitestProjects(created.dir)).toBeNull();
    writeFiles(created.dir, { 'vitest.config.ts': "export default { test: { projects: [{ test: { name: 'a' } }] } };\n" });
    expect(checkVitestProjects(created.dir)).toBeNull();
    writeFiles(created.dir, { 'vitest.config.ts': "export default { test: { projects: [{ test: { name: 'a' } }, { test: { name: 'b' } }] } };\n" });
    expect(checkVitestProjects(created.dir)).toEqual({ refused: 'project-several-vitest-projects', detail: 'vitest.config.ts' });
    writeFiles(created.dir, { 'vitest.config.ts': 'export default {};\n', 'vitest.workspace.ts': 'export default [];\n' });
    expect(checkVitestProjects(created.dir)).toEqual({ refused: 'project-several-vitest-projects', detail: 'vitest.workspace.ts' });
  });
});
