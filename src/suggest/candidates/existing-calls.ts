import path from 'node:path';
import ts from 'typescript';
import { isTestFile, toPosix } from '../../core/index.js';
import { fits } from '../domains.js';
import type { Arg, Candidate, CandidateContext, CandidateGenerator } from '../types.js';
import { literalOf, NOT_LITERAL } from './literals.js';

function functionSymbol(node: ts.FunctionLikeDeclaration, checker: ts.TypeChecker): ts.Symbol | undefined {
  const named = ts.isFunctionDeclaration(node) ? node.name : ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined;
  return named === undefined ? undefined : checker.getSymbolAtLocation(named);
}

function resolved(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): ts.Symbol | undefined {
  return symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/** The literal arguments the repository's own tests already pass to the function. */
export const existingCalls: CandidateGenerator = {
  source: 'existing-call',
  generate(context: CandidateContext): readonly Candidate[] {
    const { program, fn, root } = context;
    const checker = program.getTypeChecker();
    const target = resolved(functionSymbol(fn.node, checker), checker);
    if (target === undefined) return [];
    const found: Candidate[] = [];
    const files = program
      .getSourceFiles()
      .filter((file) => !file.isDeclarationFile && isTestFile(toPosix(path.relative(root, file.fileName))))
      .sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
    for (const file of files) {
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && node.arguments.length <= fn.params.length) {
          const callee = ts.isIdentifier(node.expression) ? node.expression : ts.isPropertyAccessExpression(node.expression) ? node.expression.name : null;
          if (callee !== null && resolved(checker.getSymbolAtLocation(callee), checker) === target) {
            const args: Arg[] = [];
            let usable = true;
            for (const [index, argument] of node.arguments.entries()) {
              const value = literalOf(argument, checker);
              const param = fn.params[index];
              if (value === NOT_LITERAL || param === undefined || !fits(param.domain, value)) usable = false;
              else args.push(value);
            }
            if (usable && fn.params.every((param, index) => index < args.length || param.optional)) found.push({ args, source: 'existing-call', rank: 0 });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    return found;
  },
};
