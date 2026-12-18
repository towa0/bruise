import type { Arg, Domain, JsonValue, MutationSite, ParamInfo, ProbeOutcome } from './types.js';
import { importSpecifier, type TestStyle } from './style.js';

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface RenderedCase {
  readonly args: readonly Arg[];
  readonly outcome: Extract<ProbeOutcome, { kind: 'value' | 'throws' }>;
  /** The mutants this case kills; each gets its comment line. */
  readonly kills: readonly MutationSite[];
  /** The test's name; derived from the inputs and the outcome when omitted. */
  readonly name?: string;
}

export interface RenderRequest {
  readonly style: TestStyle;
  /** Repo-relative path the suggestion is meant to be copied to. */
  readonly applyTo: string;
  readonly sourceFile: string;
  readonly exportName: string;
  readonly isDefaultExport: boolean;
  readonly isAsync: boolean;
  readonly params: readonly ParamInfo[];
  readonly cases: readonly RenderedCase[];
}

export function quote(text: string, style: Pick<TestStyle, 'quote'>): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .split(style.quote)
    .join(`\\${style.quote}`);
  return `${style.quote}${escaped}${style.quote}`;
}

function enumReference(domain: Domain, value: Arg): string | null {
  if (domain.kind === 'enum') return domain.members.find((member) => member.value === value)?.name ?? null;
  if (domain.kind === 'union') {
    for (const member of domain.members) {
      const found = enumReference(member, value);
      if (found !== null) return found;
    }
  }
  return null;
}

/** Source text of a value; enum members are written as the member, not as the value it stands for. */
export function renderValue(value: Arg, style: Pick<TestStyle, 'quote'>, domain: Domain | null = null): string {
  if (value === undefined) return 'undefined';
  const member = domain === null ? null : enumReference(domain, value);
  if (member !== null) return member;
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return quote(value, style);
  if (Array.isArray(value)) {
    const element = domain?.kind === 'array' ? domain.element : domain?.kind === 'union' ? (domain.members.find((entry) => entry.kind === 'array') as { element: Domain } | undefined)?.element ?? null : null;
    return `[${(value as readonly JsonValue[]).map((entry) => renderValue(entry, style, element)).join(', ')}]`;
  }
  const record = value as { readonly [key: string]: JsonValue };
  const shape = domain?.kind === 'object' ? domain : domain?.kind === 'union' ? domain.members.find((entry) => entry.kind === 'object') : undefined;
  const entries = Object.entries(record).map(([key, entry]) => {
    const property = shape?.kind === 'object' ? shape.properties.find((candidate) => candidate.name === key) : undefined;
    const name = IDENTIFIER.test(key) ? key : quote(key, style);
    return `${name}: ${renderValue(entry, style, property?.domain ?? null)}`;
  });
  return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
}

export function renderArguments(args: readonly Arg[], params: readonly ParamInfo[], style: TestStyle): string {
  let last = args.length;
  while (last > 0 && args[last - 1] === undefined && params[last - 1]?.optional === true) last -= 1;
  return args
    .slice(0, last)
    .map((arg, index) => renderValue(arg, style, params[index]?.domain ?? null))
    .join(', ');
}

/** Strings in a test name are quoted with the other quote, so the name needs no escapes. */
function describeValue(value: Arg, style: TestStyle): string {
  const text = renderValue(value, { quote: style.quote === "'" ? '"' : "'" });
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

const PLAIN_NAME = /^[A-Za-z_$][\w$]*$/;

/** The inputs of a test name, each with the name of its parameter: "total is 120 and cap is 0". */
function describeInputs(args: readonly Arg[], params: readonly ParamInfo[], style: TestStyle): string {
  let last = args.length;
  while (last > 0 && args[last - 1] === undefined && params[last - 1]?.optional === true) last -= 1;
  if (last === 0) return 'called with no arguments';
  return args
    .slice(0, last)
    .map((arg, index) => {
      const name = params[index]?.name;
      return `${name !== undefined && PLAIN_NAME.test(name) ? name : `argument ${String(index + 1)}`} is ${describeValue(arg, style)}`;
    })
    .join(' and ');
}

/** The test's name: what the function does, and for which inputs, in terms of the parameters and the values themselves. */
export function testName(request: Pick<RenderRequest, 'exportName' | 'params'>, rendered: RenderedCase, style: TestStyle): string {
  const inputs = describeInputs(rendered.args, request.params, style);
  const when = inputs.startsWith('called') ? inputs : `when ${inputs}`;
  const subject = style.describe ? '' : `${request.exportName} `;
  if (rendered.outcome.kind === 'throws') {
    const [, name] = /^throws ([^:]+):/.exec(rendered.outcome.text) ?? [];
    return `${subject}throws ${name ?? 'an error'} ${when}`;
  }
  return `${subject}returns ${describeValue(rendered.outcome.json, style)} ${when}`;
}

/** "ArithmeticOperator at src/a.ts:13:20 and 14:23": the sites of one mutator in one file are named together. */
function describeKills(sites: readonly MutationSite[]): string {
  const groups = new Map<string, { head: string; positions: string[] }>();
  for (const site of sites) {
    const key = `${site.mutatorName}\0${site.file}`;
    const group = groups.get(key) ?? { head: `${site.mutatorName} at ${site.file}:`, positions: [] };
    const position = `${String(site.start.line)}:${String(site.start.column)}`;
    if (!group.positions.includes(position)) group.positions.push(position);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map(({ head, positions }) => `${head}${positions.length === 1 ? (positions[0] ?? '') : `${positions.slice(0, -1).join(', ')} and ${positions.at(-1) ?? ''}`}`)
    .join(', ');
}

function assertion(request: RenderRequest, rendered: RenderedCase): string {
  const { style } = request;
  const call = `${request.exportName}(${renderArguments(rendered.args, request.params, style)})`;
  if (rendered.outcome.kind === 'throws') {
    const message = rendered.outcome.text.replace(/^throws [^:]*: ?/, '');
    return request.isAsync
      ? `await expect(${call}).rejects.toThrow(${quote(message, style)})`
      : `expect(() => ${call}).toThrow(${quote(message, style)})`;
  }
  const actual = request.isAsync ? `await ${call}` : call;
  const { json } = rendered.outcome;
  const matcher = typeof json === 'object' && json !== null ? 'toEqual' : 'toBe';
  return `expect(${actual}).${matcher}(${renderValue(json, style)})`;
}

export function importedEnums(request: Pick<RenderRequest, 'params'>): string[] {
  const names = new Set<string>();
  const visit = (domain: Domain): void => {
    if (domain.kind === 'enum') names.add(domain.name);
    else if (domain.kind === 'array') visit(domain.element);
    else if (domain.kind === 'object') domain.properties.forEach((property) => visit(property.domain));
    else if (domain.kind === 'union') domain.members.forEach(visit);
  };
  request.params.forEach((param) => visit(param.domain));
  return [...names].sort();
}

export interface RenderedBlock {
  /** Lines of this case in the file, 1-based and inclusive, from its comment to its closing line. */
  readonly startLine: number;
  readonly endLine: number;
}

export interface RenderedFile {
  readonly text: string;
  /** One entry per case, in the order of the requests and of their cases. */
  readonly blocks: readonly RenderedBlock[];
}

/**
 * The text of a suggestion file for one source file: one test per case, in the repository's own style. The
 * requests are one per exported function and share the style, the source file and the path.
 */
export function renderFile(requests: readonly RenderRequest[]): RenderedFile {
  const [first] = requests;
  if (first === undefined) return { text: '', blocks: [] };
  const { style } = first;
  const semi = style.semicolons ? ';' : '';
  const q = (text: string): string => quote(text, style);
  const lines: string[] = [];
  const vitestNames = [...(style.describe ? ['describe'] : []), 'expect', style.testFn].sort();
  if (!style.globals) lines.push(`import { ${vitestNames.join(', ')} } from ${q('vitest')}${semi}`);
  const specifier = importSpecifier(style, first.applyTo, first.sourceFile);
  const defaultName = requests.find((request) => request.isDefaultExport)?.exportName;
  const named = [
    ...new Set([
      ...requests.filter((request) => !request.isDefaultExport).map((request) => request.exportName),
      ...requests.flatMap((request) => importedEnums(request)),
    ]),
  ];
  const braces = named.length > 0 ? `{ ${named.join(', ')} }` : null;
  const imports = [defaultName ?? null, braces].filter((part) => part !== null).join(', ');
  lines.push(`import ${imports} from ${q(specifier)}${semi}`, '');

  const indent = style.describe ? style.indent : '';
  const blocks: RenderedBlock[] = [];
  for (const [index, request] of requests.entries()) {
    if (index > 0) lines.push('');
    if (style.describe) lines.push(`describe(${q(request.exportName)}, () => {`);
    for (const [position, rendered] of request.cases.entries()) {
      if (position > 0) lines.push('');
      const startLine = lines.length + 1;
      lines.push(`${indent}// bruise suggestion: kills ${describeKills(rendered.kills)}; expected value pins current behaviour`);
      lines.push(`${indent}${style.testFn}(${q(rendered.name ?? testName(request, rendered, style))}, ${request.isAsync ? 'async ' : ''}() => {`);
      lines.push(`${indent}${style.indent}${assertion(request, rendered)}${semi}`);
      lines.push(`${indent}})${semi}`);
      blocks.push({ startLine, endLine: lines.length });
    }
    if (style.describe) lines.push(`})${semi}`);
  }
  lines.push('');
  return { text: lines.join('\n'), blocks };
}

/** The text of a suggestion file for one function. */
export function renderSuggestion(request: RenderRequest): string {
  return renderFile([request]).text;
}
