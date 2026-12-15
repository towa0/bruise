import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { toPosix } from '../core/index.js';
import { domainOf, isRefusal } from './domains.js';
import type { Domain, MutationSite, ParamInfo, Refusal, RefusalReason, TargetFunction } from './types.js';

export interface Project {
  /** Real path of the project root, where its tsconfig.json is. */
  readonly root: string;
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
}

export type Eligibility = { readonly fn: TargetFunction } | Refusal;

const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'child_process', 'node:child_process']);
const NETWORK_MODULES = new Set([
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
  'net',
  'node:net',
  'dgram',
  'node:dgram',
  'undici',
  'axios',
  'node-fetch',
  'got',
  'ky',
]);
const TIMER_CALLS = new Set(['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'requestAnimationFrame']);
const NETWORK_GLOBALS = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource']);
const RANDOM_CRYPTO = new Set(['randomUUID', 'randomBytes', 'getRandomValues', 'randomInt', 'randomFillSync', 'randomFill']);
const LOCALE_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString', 'toLocaleUpperCase', 'toLocaleLowerCase', 'localeCompare', 'getTimezoneOffset']);
const DATE_LOCAL_METHODS = new Set(['getHours', 'getMinutes', 'getSeconds', 'getDate', 'getDay', 'getMonth', 'getFullYear', 'toString', 'toDateString', 'toTimeString']);
const MUTATING_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'set', 'add', 'delete', 'clear', 'sort', 'reverse', 'fill', 'copyWithin']);
const MAX_FUNCTIONS = 400;

function refuse(refused: RefusalReason, detail: string | null = null): Refusal {
  return { refused, detail };
}

export function loadProject(root: string): Project | Refusal {
  const configPath = path.join(root, 'tsconfig.json');
  if (!fs.existsSync(configPath)) return refuse('project-no-tsconfig');
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  );
  if (parsed === undefined) return refuse('project-no-tsconfig', 'tsconfig.json could not be read');
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, ...(parsed.projectReferences === undefined ? {} : { projectReferences: parsed.projectReferences }) });
  return { root: fs.realpathSync(root), program, checker: program.getTypeChecker() };
}

/** Several Vitest projects in the config, or a workspace file, leave no clear owner for a new test file. */
export function checkVitestProjects(root: string): Refusal | null {
  const names = fs.readdirSync(root);
  const workspace = names.find((name) => /^vitest\.workspace\.[cm]?[jt]s$/.test(name));
  if (workspace !== undefined) return refuse('project-several-vitest-projects', workspace);
  const config = names.find((name) => /^(?:vitest|vite)\.config\.[cm]?[jt]s$/.test(name));
  if (config === undefined) return null;
  const file = ts.createSourceFile(config, fs.readFileSync(path.join(root, config), 'utf8'), ts.ScriptTarget.Latest, true);
  let projects = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'projects') {
      projects = Math.max(projects, ts.isArrayLiteralExpression(node.initializer) ? node.initializer.elements.length : 2);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return projects > 1 ? refuse('project-several-vitest-projects', config) : null;
}

function innermostAt(node: ts.Node, position: number): ts.Node {
  const child = node.getChildren().find((entry) => entry.getStart() <= position && position < entry.getEnd());
  return child === undefined ? node : innermostAt(child, position);
}

function positionOf(source: ts.SourceFile, site: MutationSite): number {
  return source.getPositionOfLineAndCharacter(site.start.line - 1, Math.max(0, site.start.column - 1));
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

interface Declared {
  readonly fn: ts.FunctionLikeDeclaration;
  readonly name: string;
  /** The statement that carries the export keyword, when the declaration has one. */
  readonly statement: ts.Statement;
}

function declaredAtTopLevel(node: ts.FunctionLikeDeclaration): Declared | null {
  if (ts.isFunctionDeclaration(node) && ts.isSourceFile(node.parent)) {
    return { fn: node, name: node.name?.text ?? 'default', statement: node };
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
    const list = node.parent.parent;
    const statement = list.parent;
    if (ts.isVariableDeclarationList(list) && ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent)) {
      return { fn: node, name: node.parent.name.text, statement };
    }
  }
  return null;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

interface ExportInfo {
  readonly exportName: string;
  readonly isDefault: boolean;
}

function exportOf(declared: Declared, source: ts.SourceFile): ExportInfo | null {
  if (hasModifier(declared.statement, ts.SyntaxKind.ExportKeyword)) {
    return { exportName: declared.name, isDefault: hasModifier(declared.statement, ts.SyntaxKind.DefaultKeyword) };
  }
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier === undefined && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if ((element.propertyName ?? element.name).text === declared.name) {
          return { exportName: element.name.text, isDefault: element.name.text === 'default' };
        }
      }
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals && ts.isIdentifier(statement.expression) && statement.expression.text === declared.name) {
      return { exportName: declared.name, isDefault: true };
    }
  }
  return null;
}

function usesThis(fn: ts.FunctionLikeDeclaration): boolean {
  if (ts.isArrowFunction(fn)) return false;
  if (fn.parameters.some((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === 'this')) return true;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (node.kind === ts.SyntaxKind.ThisKeyword) found = true;
    else if (!ts.isFunctionDeclaration(node) && !ts.isFunctionExpression(node) && !ts.isClassLike(node)) ts.forEachChild(node, visit);
  };
  if (fn.body !== undefined) visit(fn.body);
  return found;
}

function withoutUndefined(type: ts.Type): ts.Type {
  if (!type.isUnion()) return type;
  const kept = type.types.filter((member) => !(member.flags & ts.TypeFlags.Undefined));
  return kept.length === type.types.length || kept.length === 0 ? type : kept.length === 1 ? (kept[0] as ts.Type) : type;
}

function enumNames(domain: Domain): string[] {
  if (domain.kind === 'enum') return [domain.name];
  if (domain.kind === 'array') return enumNames(domain.element);
  if (domain.kind === 'object') return domain.properties.flatMap((property) => enumNames(property.domain));
  if (domain.kind === 'union') return domain.members.flatMap(enumNames);
  return [];
}

function exportsEnum(source: ts.SourceFile, name: string): boolean {
  return source.statements.some((statement) => ts.isEnumDeclaration(statement) && statement.name.text === name && hasModifier(statement, ts.SyntaxKind.ExportKeyword));
}

function parametersOf(fn: ts.FunctionLikeDeclaration, project: Project, source: ts.SourceFile): ParamInfo[] | Refusal {
  const params: ParamInfo[] = [];
  for (const parameter of fn.parameters) {
    if (ts.isIdentifier(parameter.name) && parameter.name.text === 'this') continue;
    if (parameter.dotDotDotToken !== undefined) return refuse('parameter-rest', parameter.name.getText());
    const optional = parameter.questionToken !== undefined || parameter.initializer !== undefined;
    const type = project.checker.getTypeAtLocation(parameter);
    const built = domainOf(optional ? withoutUndefined(type) : type, project.checker);
    if (isRefusal(built)) return { refused: built.refused, detail: built.detail ?? parameter.name.getText() };
    const missing = enumNames(built.domain).find((name) => !exportsEnum(source, name));
    if (missing !== undefined) return refuse('parameter-enum-not-exported', missing);
    params.push({ name: parameter.name.getText(), optional, domain: built.domain });
  }
  return params;
}

function rootIdentifier(node: ts.Expression): ts.Identifier | null {
  let current = node;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current) || ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current : null;
}

function declaredAtModuleLevel(identifier: ts.Identifier, checker: ts.TypeChecker): { readonly viaConst: boolean } | null {
  const declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;
  if (declaration === undefined || !ts.isVariableDeclaration(declaration)) return null;
  const statement = declaration.parent.parent;
  if (!ts.isVariableStatement(statement) || !ts.isSourceFile(statement.parent)) return null;
  return { viaConst: (declaration.parent.flags & ts.NodeFlags.Const) !== 0 };
}

function importedFrom(identifier: ts.Identifier, checker: ts.TypeChecker): string | null {
  const declaration = checker.getSymbolAtLocation(identifier)?.declarations?.[0];
  if (declaration === undefined) return null;
  let node: ts.Node | undefined = declaration;
  while (node !== undefined && !ts.isImportDeclaration(node)) node = node.parent;
  return node !== undefined && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
}

function propertyPath(node: ts.Expression): string {
  return ts.isPropertyAccessExpression(node) ? `${propertyPath(node.expression)}.${node.name.text}` : ts.isIdentifier(node) ? node.text : '';
}

function effectOf(node: ts.Node, project: Project): RefusalReason | null {
  const { checker } = project;
  if (ts.isIdentifier(node)) {
    const module = importedFrom(node, checker);
    if (module !== null && FS_MODULES.has(module)) return 'effect-fs';
    if (module !== null && NETWORK_MODULES.has(module)) return 'effect-network';
    return null;
  }
  if (ts.isPropertyAccessExpression(node)) {
    const text = propertyPath(node);
    if (text === 'process.env') return 'effect-env';
    if (text.startsWith('Intl.')) return 'effect-locale';
    if (text === 'Math.random') return 'effect-random';
    if (['Date.now', 'performance.now', 'process.hrtime', 'process.uptime'].includes(text)) return 'effect-time';
    if (/^(?:globalThis\.)?crypto\./.test(text) && RANDOM_CRYPTO.has(node.name.text)) return 'effect-random';
    if (RANDOM_CRYPTO.has(node.name.text) && ts.isIdentifier(node.expression) && importedFrom(node.expression, checker)?.replace('node:', '') === 'crypto') return 'effect-random';
    if (LOCALE_METHODS.has(node.name.text)) return 'effect-locale';
    if (DATE_LOCAL_METHODS.has(node.name.text) && checker.getTypeAtLocation(node.expression).symbol?.getName() === 'Date') return 'effect-locale';
    return null;
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    if (NETWORK_GLOBALS.has(node.expression.text) && importedFrom(node.expression, checker) === null) return 'effect-network';
    if (TIMER_CALLS.has(node.expression.text)) return 'effect-time';
    return null;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
    if (node.expression.text === 'Date' && (node.arguments?.length ?? 0) === 0) return 'effect-time';
    if (NETWORK_GLOBALS.has(node.expression.text)) return 'effect-network';
    return null;
  }
  const written = writtenRoot(node);
  if (written !== null) {
    const declared = declaredAtModuleLevel(written.target, checker);
    if (declared !== null && (!declared.viaConst || written.deep)) return 'effect-module-state';
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MUTATING_METHODS.has(node.expression.name.text)) {
    const root = rootIdentifier(node.expression.expression);
    if (root !== null && declaredAtModuleLevel(root, checker) !== null) return 'effect-module-state';
  }
  return null;
}

function writtenRoot(node: ts.Node): { readonly target: ts.Identifier; readonly deep: boolean } | null {
  let target: ts.Expression | null = null;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) target = node.left;
  else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) target = node.operand;
  else if (ts.isDeleteExpression(node)) target = node.expression;
  if (target === null) return null;
  const root = rootIdentifier(target);
  return root === null ? null : { target: root, deep: !ts.isIdentifier(target) };
}

function calleeDeclaration(node: ts.Node, project: Project): ts.FunctionLikeDeclaration | null {
  if (!ts.isCallExpression(node)) return null;
  const declaration = project.checker.getResolvedSignature(node)?.declaration;
  if (declaration === undefined || !isFunctionLike(declaration)) return null;
  const file = declaration.getSourceFile();
  const relative = path.relative(project.root, file.fileName);
  return file.isDeclarationFile || relative.startsWith('..') || relative.split(path.sep).includes('node_modules') ? null : declaration;
}

/** The first effect the function or any first-party function it calls has, or null when it has none. */
export function findEffect(fn: ts.FunctionLikeDeclaration, project: Project): RefusalReason | null {
  const visited = new Set<ts.Node>();
  const queue: ts.FunctionLikeDeclaration[] = [fn];
  while (queue.length > 0 && visited.size < MAX_FUNCTIONS) {
    const current = queue.shift() as ts.FunctionLikeDeclaration;
    if (visited.has(current)) continue;
    visited.add(current);
    let found: RefusalReason | null = null;
    const visit = (node: ts.Node): void => {
      if (found !== null) return;
      found = effectOf(node, project);
      if (found !== null) return;
      const callee = calleeDeclaration(node, project);
      if (callee !== null && !visited.has(callee)) queue.push(callee);
      ts.forEachChild(node, visit);
    };
    if (current.body !== undefined) visit(current.body);
    if (found !== null) return found;
  }
  return null;
}

/** Finds the exported function a mutant is in, or the one named reason a test for it cannot be suggested. */
export function checkEligibility(project: Project, mutant: MutationSite): Eligibility {
  const source = project.program.getSourceFile(path.join(project.root, mutant.file));
  if (source === undefined) return refuse('module-level', `${mutant.file} is not part of the project`);
  let outermost: ts.FunctionLikeDeclaration | null = null;
  for (let node: ts.Node | undefined = innermostAt(source, positionOf(source, mutant)); node !== undefined; node = node.parent) {
    if (isFunctionLike(node)) outermost = node;
  }
  if (outermost === null) return refuse('module-level');
  if (ts.isMethodDeclaration(outermost) || ts.isConstructorDeclaration(outermost) || ts.isGetAccessorDeclaration(outermost) || ts.isSetAccessorDeclaration(outermost)) {
    return refuse('class-method');
  }
  const declared = declaredAtTopLevel(outermost);
  if (declared === null) return refuse('module-level');
  const exported = exportOf(declared, source);
  if (exported === null) return refuse('not-exported', declared.name);
  if (usesThis(outermost)) return refuse('needs-this', declared.name);
  if (outermost.asteriskToken !== undefined) return refuse('generator', declared.name);
  if (ts.isFunctionDeclaration(outermost)) {
    const symbol = outermost.name === undefined ? undefined : project.checker.getSymbolAtLocation(outermost.name);
    if ((symbol?.declarations ?? []).filter(ts.isFunctionDeclaration).length > 1) return refuse('overloaded', declared.name);
  }
  const params = parametersOf(outermost, project, source);
  if (!Array.isArray(params)) return params;
  const effect = findEffect(outermost, project);
  if (effect !== null) return refuse(effect, declared.name);
  const returnType = project.checker.getReturnTypeOfSignature(project.checker.getSignatureFromDeclaration(outermost) as ts.Signature);
  const isAsync = hasModifier(outermost, ts.SyntaxKind.AsyncKeyword) || returnType.symbol?.getName() === 'Promise';
  return {
    fn: {
      file: toPosix(mutant.file),
      name: exported.exportName,
      isDefaultExport: exported.isDefault,
      isAsync,
      params,
      node: outermost,
    },
  };
}
