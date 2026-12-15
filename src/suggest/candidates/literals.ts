import ts from 'typescript';
import type { Arg, JsonValue } from '../types.js';

export const NOT_LITERAL = Symbol('not a literal');

const MAX_DEPTH = 4;

/** The value of an expression that is a literal, a constant that holds one, or an array or object of them. */
export function literalOf(node: ts.Expression, checker: ts.TypeChecker, depth = 0): Arg | typeof NOT_LITERAL {
  if (depth > MAX_DEPTH) return NOT_LITERAL;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
    return literalOf(node.expression, checker, depth + 1);
  }
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  if (ts.isIdentifier(node)) {
    if (node.text === 'undefined') return undefined;
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) {
      return literalOf(declaration.initializer, checker, depth + 1);
    }
    return NOT_LITERAL;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items: JsonValue[] = [];
    for (const element of node.elements) {
      const value = literalOf(element, checker, depth + 1);
      if (value === NOT_LITERAL || value === undefined) return NOT_LITERAL;
      items.push(value);
    }
    return items;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const record: Record<string, JsonValue> = {};
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return NOT_LITERAL;
      const value = literalOf(property.initializer, checker, depth + 1);
      if (value === NOT_LITERAL || value === undefined) return NOT_LITERAL;
      record[property.name.text] = value;
    }
    return record;
  }
  return NOT_LITERAL;
}
