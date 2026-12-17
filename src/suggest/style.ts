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

type Counts = Record<string, number>;

/** What one existing test file shows of the style, before any choice between files is made. */
interface FileFacts {
  readonly relative: string;
  readonly folder: string;
  readonly calls: Counts;
  readonly quotes: Counts;
  readonly extensions: Counts;
  readonly indents: Counts;
  readonly describes: boolean;
  readonly importsVitest: boolean;
  readonly withSemicolons: number;
  readonly withoutSemicolons: number;
  readonly usesAlias: boolean;
  readonly importsSource: boolean;
}

function bump(counts: Counts, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

function sum(into: Counts, from: Counts): void {
  for (const [key, count] of Object.entries(from)) bump(into, key, count);
}

function majority<K extends string>(counts: Counts, fallback: K, keys: readonly K[]): K {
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

function total(counts: Counts): number {
  return Object.values(counts).reduce((all, count) => all + count, 0);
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

const STEM = /\.[cm]?[jt]sx?$/;

function factsOf(test: ts.SourceFile, relative: string, aliases: readonly PathAlias[], sourceStem: string): FileFacts {
  const folder = path.posix.dirname(relative);
  const calls: Counts = {};
  const quotes: Counts = {};
  const extensions: Counts = {};
  const indents: Counts = {};
  let describes = false;
  let importsVitest = false;
  let withSemicolons = 0;
  let withoutSemicolons = 0;
  let usesAlias = false;
  let importsSource = false;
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
          if (path.posix.join(folder, specifier).replace(STEM, '') === sourceStem) importsSource = true;
        } else {
          const alias = aliases.find((candidate) => specifier.startsWith(candidate.prefix));
          if (alias !== undefined) {
            usesAlias = true;
            if (`${alias.folder}${specifier.slice(alias.prefix.length)}`.replace(STEM, '') === sourceStem) importsSource = true;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(test);
  for (const whitespace of leadingWhitespace(test.text).slice(0, 40)) bump(indents, whitespace.includes('\t') ? '\t' : String(whitespace.length));
  return { relative, folder, calls, quotes, extensions, indents, describes, importsVitest, withSemicolons, withoutSemicolons, usesAlias, importsSource };
}

/** The folders a test of this source file is found in: its own, and the mirror of it under a test root. */
function nearFolders(sourceFile: string): { same: string; mirrored: string } {
  const folder = path.posix.dirname(sourceFile);
  const [, ...rest] = folder.split('/');
  return { same: folder, mirrored: rest.join('/') };
}

function isMirrored(testFolder: string, mirrored: string): boolean {
  if (mirrored === '') return false;
  const [, ...rest] = testFolder.split('/');
  return rest.join('/') === mirrored;
}

/**
 * The existing test file closest to the source file: one that imports it, else one in its folder, else one in the
 * mirrored folder under a test root. Among equals, the one named after the source, then the first by path.
 */
function nearest(files: readonly FileFacts[], sourceFile: string): FileFacts | null {
  const { same, mirrored } = nearFolders(sourceFile);
  const base = path.posix.basename(sourceFile).replace(STEM, '');
  const scored = files.flatMap((file) => {
    const near = file.folder === same || isMirrored(file.folder, mirrored);
    const rank = file.importsSource ? 0 : file.folder === same ? 1 : isMirrored(file.folder, mirrored) ? 2 : null;
    if (rank === null) return [];
    const named = path.posix.basename(file.relative).replace(/\.(test|spec)\.[cm]?[jt]sx?$/, '') === base ? 0 : 1;
    return [{ file, key: [rank, named, near ? 0 : 1] as const }];
  });
  scored.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || (a.file.relative < b.file.relative ? -1 : 1));
  return scored[0]?.file ?? null;
}

/**
 * What the repository's existing tests look like, so that a suggestion reads like one of them. The style comes from
 * the test file nearest to the source; what that file does not show falls back to what most of the tests do.
 */
export function detectStyle(program: ts.Program, root: string, sourceFile: string): TestStyle {
  const options = program.getCompilerOptions();
  const aliases = aliasesOf(options, root);
  const sourceStem = sourceFile.replace(STEM, '');
  const files = program
    .getSourceFiles()
    .flatMap((file) => {
      const relative = toPosix(path.relative(root, file.fileName));
      const isTest = !file.isDeclarationFile && !relative.startsWith('..') && !relative.split('/').includes('node_modules') && isTestFile(relative);
      return isTest ? [{ file, relative }] : [];
    })
    .sort((a, b) => (a.relative < b.relative ? -1 : 1))
    .map(({ file, relative }) => factsOf(file, relative, aliases, sourceStem));

  const all = {
    calls: {} as Counts,
    quotes: {} as Counts,
    extensions: {} as Counts,
    indents: {} as Counts,
    folders: {} as Counts,
    describes: 0,
    importsVitest: 0,
    withSemicolons: 0,
    withoutSemicolons: 0,
    usesAlias: false,
  };
  for (const file of files) {
    sum(all.calls, file.calls);
    sum(all.quotes, file.quotes);
    sum(all.extensions, file.extensions);
    sum(all.indents, file.indents);
    bump(all.folders, file.folder);
    if (file.describes) all.describes += 1;
    if (file.importsVitest) all.importsVitest += 1;
    all.withSemicolons += file.withSemicolons;
    all.withoutSemicolons += file.withoutSemicolons;
    all.usesAlias ||= file.usesAlias;
  }

  const near = nearest(files, sourceFile);
  const own = <T>(counts: Counts | undefined, pick: (counts: Counts) => T, fallback: T): T =>
    counts !== undefined && total(counts) > 0 ? pick(counts) : fallback;
  const nearCalls = near?.calls;
  const nearQuotes = near?.quotes;
  const nearExtensions = near?.extensions;
  const nearIndents = near?.indents;

  const indentUnitOf = (indents: Counts): string | undefined =>
    Object.keys(indents)
      .filter((key) => key !== '\t')
      .sort((a, b) => Number(a) - Number(b))[0];
  const indentOf = (indents: Counts): string => {
    const unit = indentUnitOf(indents);
    return (indents['\t'] ?? 0) > 0 && unit === undefined ? '\t' : ' '.repeat(Number(unit ?? 2));
  };
  const moduleResolution = options.moduleResolution;
  const nodeNext = moduleResolution === ts.ModuleResolutionKind.NodeNext || moduleResolution === ts.ModuleResolutionKind.Node16;
  const topFolder = Object.entries(all.folders).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0]?.[0];
  const semicolonsOf = (withSemicolons: number, withoutSemicolons: number): boolean => (withSemicolons + withoutSemicolons === 0 ? true : withSemicolons >= withoutSemicolons);

  const fromAll = {
    testFn: majority(all.calls, 'it', ['it', 'test']),
    quote: majority(all.quotes, "'", ["'", '"']),
    importExtension: total(all.extensions) === 0 ? (nodeNext ? '.js' : '') : majority(all.extensions, '', ['.js', '.ts', '']),
    indent: indentOf(all.indents),
    semicolons: semicolonsOf(all.withSemicolons, all.withoutSemicolons),
    describe: files.length === 0 ? true : all.describes * 2 >= files.length,
    globals: files.length > 0 && all.importsVitest === 0,
    usesAlias: all.usesAlias,
  } as const;

  const hasTests = near !== null && total(near.calls) > 0;
  return {
    testFn: own(nearCalls, (counts) => majority(counts, 'it', ['it', 'test']), fromAll.testFn),
    describe: hasTests ? near.describes : fromAll.describe,
    quote: own(nearQuotes, (counts) => majority(counts, "'", ["'", '"']), fromAll.quote),
    semicolons: near !== null && near.withSemicolons + near.withoutSemicolons > 0 ? semicolonsOf(near.withSemicolons, near.withoutSemicolons) : fromAll.semicolons,
    indent: own(nearIndents, indentOf, fromAll.indent),
    importExtension: own(nearExtensions, (counts) => majority(counts, '', ['.js', '.ts', '']), fromAll.importExtension),
    globals: hasTests ? !near.importsVitest : fromAll.globals,
    aliases: (near !== null && total(near.quotes) > 0 ? near.usesAlias : fromAll.usesAlias) ? aliases : [],
    applyToDir: near?.folder ?? topFolder ?? path.posix.dirname(sourceFile),
  };
}

/** Where the suggestion for a source file is meant to be copied to, next to its existing tests. */
export function applyToPath(style: TestStyle, sourceFile: string): string {
  const base = path.posix.basename(sourceFile).replace(STEM, '');
  return path.posix.join(style.applyToDir, `${base}.bruise.test.ts`);
}

/** The module specifier a test at applyTo uses to import the source file. */
export function importSpecifier(style: TestStyle, applyTo: string, sourceFile: string): string {
  const stem = sourceFile.replace(STEM, '');
  const alias = style.aliases.find((candidate) => stem.startsWith(candidate.folder) && candidate.folder !== '');
  if (alias !== undefined) return `${alias.prefix}${stem.slice(alias.folder.length)}`;
  const relative = path.posix.relative(path.posix.dirname(applyTo), stem);
  return `${relative.startsWith('.') ? relative : `./${relative}`}${style.importExtension}`;
}
