import path from 'node:path';
import ts from 'typescript';
import { fits, numericDomain } from '../domains.js';
import type { Arg, Candidate, CandidateContext, CandidateGenerator, JsonValue, MutationSite } from '../types.js';
import { baseArguments } from './defaults.js';
import { literalOf } from './literals.js';

type LeafPath = readonly (number | string)[];

interface Leaf {
  readonly path: LeafPath;
  readonly value: number;
}

interface Link {
  readonly path: LeafPath;
  readonly constant: number | string;
}

const COMPARISONS = new Set([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.PercentToken,
]);

function nearby(value: number): number[] {
  const step = Number.isInteger(value) ? 1 : 0.01;
  const around = (offset: number): number => Number((value + offset).toPrecision(12));
  return [value, around(-step), around(step)];
}

function stringsNear(value: string): string[] {
  return [...new Set([value, value.slice(0, -1), `${value}${value}`])];
}

function leavesOf(args: readonly Arg[]): Leaf[] {
  const found: Leaf[] = [];
  const visit = (value: Arg, at: LeafPath): void => {
    if (typeof value === 'number') found.push({ path: at, value });
    else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      for (const [key, entry] of Object.entries(value as { readonly [key: string]: JsonValue })) visit(entry, [...at, key]);
    }
  };
  args.forEach((arg, index) => visit(arg, [index]));
  return found;
}

function withValue(args: readonly Arg[], at: LeafPath, value: number | string): Arg[] {
  const [index, ...keys] = at as [number, ...string[]];
  const replace = (current: Arg, remaining: readonly string[]): Arg => {
    const [key, ...rest] = remaining;
    if (key === undefined) return value;
    const record = current as { readonly [key: string]: JsonValue };
    return { ...record, [key]: replace(record[key], rest) as JsonValue };
  };
  return args.map((arg, position) => (position === index ? replace(arg, keys) : arg));
}

function nodeAt(source: ts.SourceFile, site: MutationSite): ts.Node | null {
  const start = source.getPositionOfLineAndCharacter(site.start.line - 1, Math.max(0, site.start.column - 1));
  const end = source.getPositionOfLineAndCharacter(site.end.line - 1, Math.max(0, site.end.column - 1));
  let best: ts.Node | null = null;
  const visit = (node: ts.Node): void => {
    if (node.getStart() <= start && end <= node.getEnd()) {
      best = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(source);
  return best;
}

function constantOf(node: ts.Expression, checker: ts.TypeChecker): number | string | null {
  const value = literalOf(node, checker);
  return typeof value === 'number' || typeof value === 'string' ? value : null;
}

/** The parameter, and the property path inside it, an expression reads; null for anything else. */
function parameterPath(node: ts.Expression, context: CandidateContext): LeafPath | null {
  const checker = context.program.getTypeChecker();
  const keys: string[] = [];
  let current: ts.Expression = node;
  while (ts.isPropertyAccessExpression(current)) {
    keys.unshift(current.name.text);
    current = current.expression;
  }
  if (!ts.isIdentifier(current)) return null;
  const declaration = checker.getSymbolAtLocation(current)?.valueDeclaration;
  if (declaration === undefined || !ts.isParameter(declaration) || declaration.parent !== context.fn.node) return null;
  const index = context.fn.node.parameters.filter((parameter) => !(ts.isIdentifier(parameter.name) && parameter.name.text === 'this')).indexOf(declaration);
  return index === -1 ? null : [index, ...keys];
}

function constantsAndLinks(mutated: ts.Node, context: CandidateContext): { constants: number[]; links: Link[] } {
  const checker = context.program.getTypeChecker();
  const constants: number[] = [];
  const links: Link[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNumericLiteral(node)) constants.push(Number(node.text));
    else if (ts.isIdentifier(node) && parameterPath(node, context) === null) {
      const value = literalOf(node, checker);
      if (typeof value === 'number') constants.push(value);
    }
    if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
      for (const [side, other] of [[node.left, node.right], [node.right, node.left]] as const) {
        const at = parameterPath(side, context);
        const constant = constantOf(other, checker);
        if (at !== null && constant !== null) links.push({ path: at, constant });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(mutated);
  return { constants: [...new Set(constants)], links };
}

/** After the boundaries traced to a parameter, before the others. */
const DERIVED_RANK = 1.5;

const ARITHMETIC = new Set([ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken]);

function arithmeticIn(node: ts.Node | null): Set<ts.SyntaxKind> {
  const found = new Set<ts.SyntaxKind>();
  const visit = (current: ts.Node): void => {
    if (ts.isBinaryExpression(current) && ARITHMETIC.has(current.operatorToken.kind)) found.add(current.operatorToken.kind);
    ts.forEachChild(current, visit);
  };
  if (node !== null) visit(node);
  return found;
}

/** The values of one operand that make `operand op other` equal the constant, for each arithmetic operator in the expression. */
function solutions(operators: ReadonlySet<ts.SyntaxKind>, constant: number, other: number): number[] {
  const values: number[] = [];
  if (operators.has(ts.SyntaxKind.SlashToken)) values.push(constant * other, ...(constant === 0 ? [] : [other / constant]));
  if (operators.has(ts.SyntaxKind.AsteriskToken) && other !== 0) values.push(constant / other);
  if (operators.has(ts.SyntaxKind.MinusToken)) values.push(constant + other, other - constant);
  if (operators.has(ts.SyntaxKind.PlusToken)) values.push(constant - other);
  return values.filter(Number.isFinite);
}

function candidate(args: readonly Arg[], rank: number): Candidate {
  return { args, source: 'boundary', rank };
}

/** Values around the numbers in the mutated expression, put where the expression reads them from. */
export const boundaries: CandidateGenerator = {
  source: 'boundary',
  generate(context: CandidateContext): readonly Candidate[] {
    const { fn, mutant, program } = context;
    const source = program.getSourceFile(path.join(context.root, mutant.file));
    const mutated = source === undefined ? null : nodeAt(source, mutant);
    const plain = baseArguments(context);
    const bases: (readonly Arg[])[] = [...context.known.filter(({ source: origin }) => origin === 'existing-call').map(({ args }) => args), ...(plain === null ? [] : [plain])];
    const { constants, links } = mutated === null ? { constants: [], links: [] } : constantsAndLinks(mutated, context);
    const found: Candidate[] = [];
    const operators = arithmeticIn(mutated);

    for (const base of bases) {
      for (const link of links) {
        const values = typeof link.constant === 'number' ? nearby(link.constant) : stringsNear(link.constant);
        for (const value of values) found.push(candidate(withValue(base, link.path, value), 1));
      }
    }

    for (const base of bases) {
      const leaves = leavesOf(base);
      const targets = new Set<number>(constants);
      for (const leaf of leaves) targets.add(leaf.value);
      for (const [index, first] of leaves.entries()) {
        for (const second of leaves.slice(index + 1)) {
          targets.add(first.value - second.value);
          targets.add(second.value - first.value);
          targets.add(first.value + second.value);
        }
      }
      // Where a parameter must sit for an expression such as a / b >= c to land exactly on c, given the other arguments.
      for (const leaf of leaves) {
        const exact = new Set<number>();
        for (const constant of constants) {
          for (const other of leaves) {
            if (other === leaf) continue;
            for (const value of solutions(operators, constant, other.value)) exact.add(Number(value.toPrecision(12)));
          }
        }
        for (const value of [...exact].sort((a, b) => a - b)) found.push(candidate(withValue(base, leaf.path, value), DERIVED_RANK));
      }
      for (const leaf of leaves) {
        for (const target of [...targets].sort((a, b) => a - b)) {
          for (const value of nearby(target)) found.push(candidate(withValue(base, leaf.path, value), 2));
        }
        for (const value of [0, -1]) found.push(candidate(withValue(base, leaf.path, value), 2));
      }
      for (const [index, param] of fn.params.entries()) {
        const extras: Arg[] = param.domain.kind === 'string' ? [''] : param.domain.kind === 'array' ? [[]] : numericDomain(param.domain) ? [0, -1] : [];
        for (const extra of extras) found.push(candidate(base.map((arg, position) => (position === index ? extra : arg)), 2));
      }
    }

    return found.filter(({ args }) => fn.params.every((param, index) => fits(param.domain, args[index]) || (param.optional && args[index] === undefined)));
  },
};
