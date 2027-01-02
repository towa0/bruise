import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { callSiteKey, type ProjectFrame } from '../fault-recon/call-site.js';

function nameText(name: ts.Node): string {
  return ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
    ? name.text
    : name.getText();
}

function sourceName(node: ts.Node): string | null {
  if (!ts.isFunctionLike(node)) return null;
  if (ts.isConstructorDeclaration(node)) return node.parent.name === undefined ? 'constructor' : `new ${node.parent.name.text}`;
  if (node.name !== undefined) return nameText(node.name);
  if (ts.isFunctionDeclaration(node)) return 'default';

  let value: ts.Node = node;
  while (ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent) || ts.isSatisfiesExpression(value.parent)) {
    value = value.parent;
  }
  const parent = value.parent;
  if (ts.isExportAssignment(parent)) return 'default';
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === value) {
    return nameText(ts.isPropertyAccessExpression(parent.left) ? parent.left.name : parent.left);
  }
  const holds =
    ts.isVariableDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isBindingElement(parent);
  return holds && parent.initializer === value ? nameText(parent.name) : null;
}

// V8 runs field initializers and static blocks as functions of their own, which only the stack can name.
function isContainer(node: ts.Node): boolean {
  return ts.isFunctionLike(node) || ts.isPropertyDeclaration(node) || ts.isClassStaticBlockDeclaration(node);
}

// Node 22 calls the class "Function" in the frame of its static block; Node 24 uses the class's own name.
function withClassName(node: ts.Node, stackName: string): string {
  if (stackName !== 'Function.<static_initializer>') return stackName;
  const owner = ts.findAncestor(node, ts.isClassLike)?.name?.text;
  return owner === undefined ? stackName : `${owner}.<static_initializer>`;
}

/** The functions around the position, innermost first. */
function enclosing(source: ts.SourceFile, line: number, column: number): ts.Node[] {
  const position = (source.getLineStarts()[line - 1] ?? source.end) + column - 1;
  const chain: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (position < node.getStart(source) || position >= node.end) return;
    if (isContainer(node)) chain.push(node);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return chain.reverse();
}

function parse(targetRoot: string, file: string): ts.SourceFile | null {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return null;
  try {
    return ts.createSourceFile(file, fs.readFileSync(path.join(targetRoot, file), 'utf8'), ts.ScriptTarget.Latest, true);
  } catch {
    return null;
  }
}

/**
 * Names a frame after the innermost function containing it that the source names, never after a caller. A name only
 * the stack knows counts when there is none. For the form of a name, the site's own stacks come before the others,
 * which matter for a retry's stack that no longer holds the function. Without a source to read, the first named
 * frame of the file is taken.
 */
export function functionNamer(
  targetRoot: string,
  stacks: readonly (readonly ProjectFrame[])[],
): (frames: readonly ProjectFrame[], from: ProjectFrame) => string | null {
  const sources = new Map<string, ts.SourceFile | null>();
  const locate = ({ file, line, column }: ProjectFrame): ts.Node[] | null => {
    let source = sources.get(file);
    if (source === undefined) {
      source = parse(targetRoot, file);
      sources.set(file, source);
    }
    return source === null ? null : enclosing(source, line, column);
  };

  const anySite = new Map<ts.Node, string>();
  const bySite = new Map<string, Map<ts.Node, string>>();
  for (const frames of stacks) {
    const innermost = frames[0];
    if (innermost === undefined) continue;
    const key = callSiteKey(innermost);
    const ofSite = bySite.get(key) ?? new Map<ts.Node, string>();
    bySite.set(key, ofSite);
    for (const frame of frames) {
      if (frame.functionName === null) continue;
      const own = locate(frame)?.[0];
      if (own === undefined) continue;
      for (const names of [ofSite, anySite]) if (!names.has(own)) names.set(own, frame.functionName);
    }
  }

  return (frames, from) => {
    const chain = locate(from);
    if (chain === null) {
      return frames.slice(frames.indexOf(from)).find((frame) => frame.file === from.file && frame.functionName !== null)?.functionName ?? null;
    }
    const site = frames[0] === undefined ? undefined : bySite.get(callSiteKey(frames[0]));
    let stackOnly: string | null = null;
    for (const node of chain) {
      const stackName = site?.get(node) ?? anySite.get(node);
      const name = sourceName(node);
      // An initializer is a function the source cannot name, not a callback some helper runs.
      if (name !== null || (stackName !== undefined && !ts.isFunctionLike(node))) return stackName === undefined ? name : withClassName(node, stackName);
      stackOnly ??= stackName ?? null;
    }
    return stackOnly;
  };
}
