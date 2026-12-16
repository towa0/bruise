import path from 'node:path';
import ts from 'typescript';

export interface TypeProblem {
  /** 1-based line in the checked file; null when the problem is not at a place in it. */
  readonly line: number | null;
  readonly message: string;
}

/**
 * Type-checks one test file of the workspace copy with the project's tsconfig. Only problems of that file are
 * reported: errors the project already has elsewhere say nothing about the suggestion.
 */
export function typecheckFile(targetRoot: string, testFile: string): readonly TypeProblem[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(targetRoot, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  });
  if (parsed === undefined) return [{ line: null, message: 'tsconfig.json could not be read' }];
  const program = ts.createProgram({
    rootNames: [...new Set([...parsed.fileNames, testFile])],
    options: { ...parsed.options, noEmit: true },
  });
  const source = program.getSourceFile(testFile);
  if (source === undefined) return [{ line: null, message: 'the suggestion file is not part of the program' }];
  return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map((diagnostic) => ({
    line: diagnostic.start === undefined ? null : source.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  }));
}
