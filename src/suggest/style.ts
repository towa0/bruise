import path from 'node:path';
import ts from 'typescript';
import { isTestFile, toPosix } from '../core/index.js';

export interface PathAlias {
  /** The part of the specifier before the wildcard, as in "@/". */
  readonly prefix: string;
  /** Repo-relative folder the alias stands for, with a trailing slash. */
  readonly folder: string;
}

export interface TestStyle {
  readonly testFn: 'it' | 'test';
  readonly describe: boolean;
  readonly quote: "'" | '"';
  readonly semicolons: boolean;
  readonly indent: string;
  readonly importExtension: '.js' | '.ts' | '';
  /** The existing tests use Vitest's globals and do not import from vitest. */
  readonly globals: boolean;
  readonly aliases: readonly PathAlias[];
  /** Repo-relative folder the suggestion for this source file is written to, next to its existing tests. */
  readonly applyToDir: string;
}

interface Counter {
  readonly [key: string]: number;
}

function majority<K extends string>(counts: Counter, fallback: K, keys: readonly K[]): K {
  let best = fallback;
  let bestCount = 0;
  for (const key of keys) {
    const count = counts[key] ?? 0;
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function calleeName(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : node.expression;
  return ts.isIdentifier(callee) ? callee.text : null;
}

function aliasesOf(options: ts.CompilerOptions, root: string): PathAlias[] {
  const base = options.pathsBasePath;
  if (typeof base !== 'string' || options.paths === undefined) return [];
  return Object.entries(options.paths).flatMap(([pattern, targets]) => {
    const [target] = targets;
    if (!pattern.endsWith('*') || target === undefined || !target.endsWith('*')) return [];
    const folder = toPosix(path.relative(root, path.resolve(base, target.slice(0, -1))));
    return [{ prefix: pattern.slice(0, -1), folder: folder === '' ? '' : `${folder}/` }];
  });
}

function leadingWhitespace(text: string): string[] {
  return text.split('\n').flatMap((line) => {
    const match = /^([ \t]+)\S/.exec(line);
    return match?.[1] === undefined ? [] : [match[1]];
  });
}

function specifierOf(node: ts.ImportDeclaration): string | null {
  return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
}

/** What the repository's existing tests look like, so that a suggestion reads like one of them. */
export function detectStyle(program: ts.Program, root: string, sourceFile: string): TestStyle {
  const options = program.getCompilerOptions();
  const tests = program.getSourceFiles().filter((file) => {
    const relative = toPosix(path.relative(root, file.fileName));
    return !file.isDeclarationFile && !relative.startsWith('..') && !relative.split('/').includes('node_modules') && isTestFile(relative);
  });
  const aliases = aliasesOf(options, root);
  const calls: Record<string, number> = {};
  const quotes: Record<string, number> = {};
  const extensions: Record<string, number> = {};
  const indents: Record<string, number> = {};
  const folders: Record<string, number> = {};
  let withDescribe = 0;
  let withSemicolons = 0;
  let withoutSemicolons = 0;
  let withVitestImport = 0;
  let usesAlias = false;
  let nextToSource: string | null = null;
  const sourceStem = sourceFile.replace(/\.[cm]?[jt]sx?$/, '');

  for (const test of tests) {
    const relative = toPosix(path.relative(root, test.fileName));
    const folder = path.posix.dirname(relative);
    bump(folders, folder);
    let describes = false;
    let importsVitest = false;
    const visit = (node: ts.Node): void => {
      const name = calleeName(node);
      if (name === 'it' || name === 'test') bump(calls, name);
      if (name === 'describe') describes = true;
      if (ts.isImportDeclaration(node)) {
        const specifier = specifierOf(node);
        if (specifier !== null) {
          bump(quotes, node.moduleSpecifier.getText(test)[0] ?? "'");
          if (node.getText(test).endsWith(';')) withSemicolons += 1;
          else withoutSemicolons += 1;
          if (specifier === 'vitest') importsVitest = true;
          if (specifier.startsWith('.')) {
            bump(extensions, /\.[cm]?js$/.test(specifier) ? '.js' : /\.[cm]?ts$/.test(specifier) ? '.ts' : '');
            const stem = path.posix.join(folder, specifier).replace(/\.[cm]?[jt]sx?$/, '');
            if (stem === sourceStem && nextToSource === null) nextToSource = folder;
          } else if (aliases.some((alias) => specifier.startsWith(alias.prefix))) {
            usesAlias = true;
            const alias = aliases.find((candidate) => specifier.startsWith(candidate.prefix));
            const stem = `${alias?.folder ?? ''}${specifier.slice(alias?.prefix.length ?? 0)}`.replace(/\.[cm]?[jt]sx?$/, '');
            if (stem === sourceStem && nextToSource === null) nextToSource = folder;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(test);
    if (describes) withDescribe += 1;
    if (importsVitest) withVitestImport += 1;
    for (const whitespace of leadingWhitespace(test.text).slice(0, 40)) bump(indents, whitespace.includes('\t') ? '\t' : String(whitespace.length));
  }

  const moduleResolution = options.moduleResolution;
  const nodeNext = moduleResolution === ts.ModuleResolutionKind.NodeNext || moduleResolution === ts.ModuleResolutionKind.Node16;
  const topFolder = Object.entries(folders).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0]?.[0];
  const indentUnit = Object.entries(indents).filter(([key]) => key !== '\t').sort(([a], [b]) => Number(a) - Number(b))[0]?.[0];
  return {
    testFn: majority(calls, 'it', ['it', 'test']),
    describe: tests.length === 0 ? true : withDescribe * 2 >= tests.length,
    quote: majority(quotes, "'", ["'", '"']),
    semicolons: withSemicolons + withoutSemicolons === 0 ? true : withSemicolons >= withoutSemicolons,
    indent: (indents['\t'] ?? 0) > 0 && indentUnit === undefined ? '\t' : ' '.repeat(Number(indentUnit ?? 2)),
    importExtension: Object.keys(extensions).length === 0 ? (nodeNext ? '.js' : '') : majority(extensions, '', ['.js', '.ts', '']),
    globals: tests.length > 0 && withVitestImport === 0,
    aliases: usesAlias ? aliases : [],
    applyToDir: nextToSource ?? topFolder ?? path.posix.dirname(sourceFile),
  };
}

/** Where the suggestion for a source file is meant to be copied to, next to its existing tests. */
export function applyToPath(style: TestStyle, sourceFile: string): string {
  const base = path.posix.basename(sourceFile).replace(/\.[cm]?[jt]sx?$/, '');
  return path.posix.join(style.applyToDir, `${base}.bruise.test.ts`);
}

/** The module specifier a test at applyTo uses to import the source file. */
export function importSpecifier(style: TestStyle, applyTo: string, sourceFile: string): string {
  const stem = sourceFile.replace(/\.[cm]?[jt]sx?$/, '');
  const alias = style.aliases.find((candidate) => stem.startsWith(candidate.folder) && candidate.folder !== '');
  if (alias !== undefined) return `${alias.prefix}${stem.slice(alias.folder.length)}`;
  const relative = path.posix.relative(path.posix.dirname(applyTo), stem);
  return `${relative.startsWith('.') ? relative : `./${relative}`}${style.importExtension}`;
}
