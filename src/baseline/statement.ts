import { createHash } from 'node:crypto';
import ts from 'typescript';

/** A statement, or class member, that encloses a position: its hash, its scope and where it starts and ends. */
export interface StatementInfo {
  readonly hash: string;
  /** The named path around the statement, such as PaymentClient.charge or app.get('/a'); empty at the top level. */
  readonly scope: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
}

export interface IgnoreDirective {
  /** One-based line of the comment. */
  readonly line: number;
  /** null when the comment has no reason, which makes it invalid. */
  readonly reason: string | null;
}

const HASH_LENGTH = 16;
const DIRECTIVE = /^\s*\/\/\s*bruise-ignore(?![\w-])(.*)$/;

function scriptKind(fileName: string): ts.ScriptKind {
  if (/\.[cm]?tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.[cm]?jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isAnchor(node: ts.Node): boolean {
  return (ts.isStatement(node) && !ts.isBlock(node)) || ts.isClassElement(node);
}

function literalText(node: ts.Expression): string | null {
  if (ts.isStringLiteralLike(node)) return `'${node.text}'`;
  return ts.isNumericLiteral(node) || ts.isRegularExpressionLiteral(node) ? node.text : null;
}

function callName(call: ts.CallExpression | ts.NewExpression): string {
  const literal = call.arguments?.map(literalText).find((text) => text !== null);
  return `${calleeName(call.expression)}(${literal ?? ''})`;
}

// Never the callee's source text: in a chain it holds the earlier callbacks, which change with any edit.
function calleeName(node: ts.Expression): string {
  if (ts.isPropertyAccessExpression(node)) return `${calleeName(node.expression)}.${node.name.text}`;
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) return callName(node);
  if (ts.isIdentifier(node)) return node.text;
  return node.kind === ts.SyntaxKind.ThisKeyword ? 'this' : '';
}

// A formatter may requote or unquote a name, which must not change the scope.
function nameText(node: ts.Node, file: ts.SourceFile): string {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  return node.getText(file).replace(/\s+/g, '').replace(/["`]/g, "'");
}

/** What an ancestor adds to the scope of a statement reached through child; null for blocks and the like. */
function scopeSegment(node: ts.Node, child: ts.Node, file: ts.SourceFile): string | null {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) return child === node.expression ? null : callName(node);
  if (ts.isBinaryExpression(node)) {
    const assigns = node.operatorToken.kind === ts.SyntaxKind.EqualsToken && child === node.right;
    return assigns ? nameText(node.left, file) : null;
  }
  if (ts.isExportAssignment(node)) return 'default';
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isGetAccessorDeclaration(node)) return `get ${nameText(node.name, file)}`;
  if (ts.isSetAccessorDeclaration(node)) return `set ${nameText(node.name, file)}`;
  const named =
    ts.isClassLike(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertyAssignment(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isModuleDeclaration(node);
  return named && node.name !== undefined ? nameText(node.name, file) : null;
}

function scopeOf(node: ts.Node, file: ts.SourceFile): string {
  const segments: string[] = [];
  for (let child = node; !ts.isSourceFile(child.parent); child = child.parent) {
    const segment = scopeSegment(child.parent, child, file);
    if (segment !== null) segments.unshift(segment);
  }
  return segments.join('.');
}

/** The parsed source of one file, with the statements that enclose each position. */
export class SourceStatements {
  readonly #file: ts.SourceFile;
  readonly #printer = ts.createPrinter({ removeComments: true });
  readonly #hashes = new Map<ts.Node, string>();
  readonly #lines: readonly string[];
  #all: readonly StatementInfo[] | null = null;

  constructor(fileName: string, text: string) {
    this.#file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
    this.#lines = text.split(/\r?\n/);
  }

  /** Enclosing statements of a one-based line and column, innermost first. */
  enclosing(line: number, column: number): StatementInfo[] {
    const lineCount = this.#file.getLineStarts().length;
    if (line < 1 || line > lineCount) return [];
    const position = this.#file.getPositionOfLineAndCharacter(line - 1, Math.max(0, column - 1));
    const chain: ts.Node[] = [];
    const visit = (node: ts.Node): void => {
      if (position < node.getStart(this.#file) || position >= node.getEnd()) return;
      if (isAnchor(node)) chain.push(node);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(this.#file, visit);
    return chain.reverse().map((node) => this.#info(node));
  }

  /** Every statement and class member in the file. */
  all(): readonly StatementInfo[] {
    if (this.#all !== null) return this.#all;
    const found: StatementInfo[] = [];
    const visit = (node: ts.Node): void => {
      if (isAnchor(node)) found.push(this.#info(node));
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(this.#file, visit);
    this.#all = found;
    return found;
  }

  /** The bruise-ignore comments of the file, valid or not. */
  directives(): IgnoreDirective[] {
    const found: IgnoreDirective[] = [];
    this.#lines.forEach((text, index) => {
      const match = DIRECTIVE.exec(text);
      if (match === null) return;
      const reason = /^:\s*(\S.*?)\s*$/.exec(match[1] ?? '')?.[1] ?? null;
      found.push({ line: index + 1, reason });
    });
    return found;
  }

  #info(node: ts.Node): StatementInfo {
    let hash = this.#hashes.get(node);
    if (hash === undefined) {
      const printed = this.#printer.printNode(ts.EmitHint.Unspecified, node, this.#file);
      // A formatter that reflows a statement over lines changes spacing and trailing commas, never the code.
      const normalized = printed
        .replace(/\s+/g, ' ')
        .replace(/\s*([()[\]{},;])\s*/g, '$1')
        .replace(/,([)\]}])/g, '$1');
      hash = createHash('sha256').update(normalized).digest('hex').slice(0, HASH_LENGTH);
      this.#hashes.set(node, hash);
    }
    const start = this.#file.getLineAndCharacterOfPosition(node.getStart(this.#file));
    const end = this.#file.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    return { hash, scope: scopeOf(node, this.#file), startLine: start.line + 1, startColumn: start.character + 1, endLine: end };
  }
}
