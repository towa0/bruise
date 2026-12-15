import { describe, expect, it } from 'vitest';
import type { Finding, FindingGroup, RunResult } from '../../src/orchestrator/index.js';
import { renderText, toJsonReport } from '../../src/reporter/index.js';
import { PLAIN } from '../../src/terminal/theme.js';
import { renderFancyText } from '../../src/terminal/report.js';
import { faultFinding, mutationFinding, runResult } from '../helpers/run-fixtures.js';

function group(members: readonly Finding[], overrides: Partial<FindingGroup> = {}): FindingGroup {
  const [first] = members;
  if (first === undefined) throw new Error('a group has a member');
  return {
    id: `${first.file}:${first.line}:3:survived`,
    file: first.file,
    line: first.line,
    column: first.column,
    kind: 'survived',
    severity: first.severity,
    mutators: [...new Set(members.map((member) => member.mutation?.mutatorName ?? ''))],
    example: first.mutation?.replacement ?? '',
    range: { startLine: first.line, startColumn: first.column, endLine: first.line, endColumn: 24 },
    members,
    ...overrides,
  };
}

function survivors(line: number, count: number): Finding[] {
  return Array.from({ length: count }, (_, index) =>
    mutationFinding({
      line,
      message: `mutant ${index} survived every test that covers it`,
      mutation: {
        mutatorName: index === 0 ? 'EqualityOperator' : 'ConditionalExpression',
        replacement: index === 0 ? 'orderTotal >= 120' : `replacement ${index}`,
        status: 'Survived',
        endLine: line,
        endColumn: 24,
        coveredBy: [],
        statement: null,
      },
    }),
  );
}

function grouped(overrides: Partial<RunResult> = {}): RunResult {
  const members = survivors(3, 7);
  return runResult({ findings: [faultFinding(), ...members], findingGroups: [group(members)], ...overrides });
}

describe('grouped survivors in the text report', () => {
  it('lists a group as one finding with its mutators and one example', () => {
    expect(renderText(grouped())).toContain(
      [
        '  2. [medium 55] src/discount.ts:3:7 7 mutants survived here',
        '    mutators: EqualityOperator, ConditionalExpression',
        '    for example: orderTotal >= 120',
        '  --all-findings shows each mutant of a group',
        '',
      ].join('\n'),
    );
    expect(renderText(grouped())).not.toContain('replacement 1');
    expect(renderText(grouped())).toContain('Result: 8 findings (exit 1)');
  });

  it('shows each mutant with allFindings', () => {
    const text = renderText(grouped(), { allFindings: true });
    expect(text).toContain('  8. [medium 55] src/discount.ts:3:7\n');
    expect(text).toContain('survived: mutant 6 survived every test that covers it');
    expect(text).not.toContain('mutants survived here');
    expect(text).not.toContain('shows each mutant');
  });

  it('renders a group of one as the finding itself', () => {
    const [only] = survivors(3, 1);
    if (only === undefined) throw new Error('one survivor');
    const result = runResult({ findings: [only], findingGroups: [group([only])] });
    expect(renderText(result)).toBe(renderText(runResult({ findings: [only] })));
  });

  it('says a group of uncovered mutants is not covered', () => {
    const members = survivors(3, 2);
    const result = runResult({ findings: members, findingGroups: [group(members, { kind: 'no-coverage' })] });
    expect(renderText(result)).toContain('src/discount.ts:3:7 2 mutants here are not covered by any test');
  });

  it('keeps a replacement that spans lines on one line', () => {
    const members = survivors(3, 2);
    const result = runResult({ findings: members, findingGroups: [group(members, { example: 'a\n  .b()' })] });
    expect(renderText(result)).toContain('    for example: a .b()\n');
  });

  it('counts entries toward the cap and mutants in the line that says what is hidden', () => {
    const groups = Array.from({ length: 21 }, (_, index) => survivors(index + 1, 2));
    const result = runResult({ findings: groups.flat(), findingGroups: groups.map((members) => group(members)) });
    const text = renderText(result);
    expect(text).toContain('src/discount.ts:20:7 2 mutants survived here');
    expect(text).not.toContain('src/discount.ts:21:7');
    expect(text).toContain('2 more findings not shown; --all-findings or --json lists every finding');
  });

  it('lists a group as one finding on a terminal too, and leaves the mutant counts of the summary alone', () => {
    const text = renderFancyText(grouped(), {}, PLAIN, 100);
    expect(text).toContain('src/discount.ts:3:7 [medium 55] 7 mutants survived here\n    mutators: EqualityOperator, ConditionalExpression');
    expect(text).toContain('  --all-findings shows each mutant of a group');
    expect(text).toContain('| Mutants  killed 9, survived 3, invalid 0, not tested 0');
  });
});

describe('grouped survivors in the JSON report', () => {
  it('keeps every finding, gives each mutant one its group id, and lists the groups', () => {
    const report = toJsonReport(grouped());
    expect(report.schemaVersion).toBe(1);
    expect(report.findings).toHaveLength(8);
    expect(report.findings.map((entry) => entry.groupId)).toEqual([null, ...Array.from({ length: 7 }, () => 'src/discount.ts:3:3:survived')]);
    expect(report.findingGroups).toEqual([
      {
        id: 'src/discount.ts:3:3:survived',
        file: 'src/discount.ts',
        line: 3,
        column: 7,
        kind: 'survived',
        severity: { score: 55, level: 'medium', base: 55, prior: 0 },
        count: 7,
        mutators: ['EqualityOperator', 'ConditionalExpression'],
        example: 'orderTotal >= 120',
        range: { startLine: 3, startColumn: 7, endLine: 3, endColumn: 24 },
      },
    ]);
  });
});
