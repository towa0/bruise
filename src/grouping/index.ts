import fs from 'node:fs';
import path from 'node:path';
import { SourceStatements } from '../baseline/statement.js';
import type { Finding, FindingGroup, LocationRange } from '../orchestrator/types.js';
import type { MutationFindingKind } from '../severity/index.js';

/** Replacements that say little on their own, so another member is preferred as the example. */
const BARE_REPLACEMENT = /^(?:true|false|\{\}|\[\]|""|''|``)?$/;

interface Member {
  readonly finding: Finding;
  readonly mutatorName: string;
  readonly replacement: string;
  readonly endLine: number;
  readonly endColumn: number;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byLocation(a: Member, b: Member): number {
  return (
    a.finding.line - b.finding.line ||
    a.finding.column - b.finding.column ||
    compareText(a.mutatorName, b.mutatorName) ||
    compareText(a.replacement, b.replacement)
  );
}

function rangeOf(members: readonly Member[]): LocationRange {
  const [start] = members.map((member) => member.finding).toSorted((a, b) => a.line - b.line || a.column - b.column);
  const [end] = members.toSorted((a, b) => b.endLine - a.endLine || b.endColumn - a.endColumn);
  if (start === undefined || end === undefined) throw new Error('a group has a member');
  return { startLine: start.line, startColumn: start.column, endLine: end.endLine, endColumn: end.endColumn };
}

function groupOf(id: string, kind: MutationFindingKind, unordered: readonly Member[]): FindingGroup {
  const members = unordered.toSorted(byLocation);
  const example = members.find((member) => !BARE_REPLACEMENT.test(member.replacement)) ?? members[0];
  const [severity] = members.map((member) => member.finding.severity).toSorted((a, b) => b.score - a.score);
  if (example === undefined || severity === undefined) throw new Error('a group has a member');
  return {
    id,
    file: example.finding.file,
    line: example.finding.line,
    column: example.finding.column,
    kind,
    severity,
    mutators: [...new Set(members.map((member) => member.mutatorName))],
    example: example.replacement,
    range: rangeOf(members),
    members: members.map((member) => member.finding),
  };
}

/**
 * Puts the mutation findings of one kind that share their innermost statement into one group, or those at
 * one position when the statement cannot be read. It changes no finding, so ignores stay per mutant.
 */
export function groupFindings(targetRoot: string, findings: readonly Finding[]): FindingGroup[] {
  const sources = new Map<string, SourceStatements | null>();
  const sourceOf = (file: string): SourceStatements | null => {
    let source = sources.get(file);
    if (source === undefined) {
      const full = path.join(targetRoot, file);
      source = fs.existsSync(full) ? new SourceStatements(full, fs.readFileSync(full, 'utf8')) : null;
      sources.set(file, source);
    }
    return source;
  };

  const groups = new Map<string, { kind: MutationFindingKind; members: Member[] }>();
  for (const finding of findings) {
    const { mutation, kind } = finding;
    if (mutation === null || (kind !== 'survived' && kind !== 'no-coverage')) continue;
    const statement = sourceOf(finding.file)?.enclosing(finding.line, finding.column)[0];
    const line = statement?.startLine ?? finding.line;
    const column = statement?.startColumn ?? finding.column;
    const id = `${finding.file}:${line}:${column}:${kind}`;
    const group = groups.get(id) ?? { kind, members: [] };
    const { mutatorName, replacement, endLine, endColumn } = mutation;
    group.members.push({ finding, mutatorName, replacement, endLine, endColumn });
    groups.set(id, group);
  }

  return [...groups]
    .map(([id, { kind, members }]) => groupOf(id, kind, members))
    .sort((a, b) => b.severity.score - a.severity.score || compareText(a.file, b.file) || a.line - b.line || a.column - b.column || compareText(a.id, b.id));
}
