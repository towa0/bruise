import { describe, expect, it } from 'vitest';
import type { ReportedSuggestion, SuggestionReport } from '../../src/orchestrator/index.js';
import { renderPlanText, renderText } from '../../src/reporter/index.js';
import { toJsonPlan } from '../../src/reporter/plan-json.js';
import { renderFancyText } from '../../src/terminal/report.js';
import { themeFor } from '../../src/terminal/theme.js';
import { runPlan, runResult } from '../helpers/run-fixtures.js';

const entry = (overrides: Partial<ReportedSuggestion> = {}): ReportedSuggestion => ({
  groupId: 'g1',
  status: 'verified',
  mutantIds: ['m1'],
  file: 'src/discount.ts',
  line: 3,
  column: 7,
  mutators: ['EqualityOperator'],
  testName: 'discountPercent returns 10 for 100',
  path: '.bruise/suggestions/src/discount.bruise.suggestion.ts',
  applyTo: 'test/discount.bruise.test.ts',
  reason: null,
  detail: null,
  ...overrides,
});

const refused = (line: number): ReportedSuggestion =>
  entry({ status: 'refused', line, testName: null, path: null, applyTo: null, reason: 'the function is not exported' });

const suggestions: SuggestionReport = {
  entries: [entry(), entry({ groupId: 'g2', line: 9, testName: 'discountPercent returns 0 for 0' }), refused(20), refused(31)],
  files: [{ path: '.bruise/suggestions/src/discount.bruise.suggestion.ts', applyTo: 'test/discount.bruise.test.ts', text: 'const proven = 1;\n' }],
  budgetMs: 60_000,
  spentMs: 12_000,
};

const result = runResult({ suggestions });

describe('suggested tests in the text report', () => {
  const text = renderText(result);

  it('shows the slice beside the budget', () => {
    expect(text).toContain('Poke run, budget 120.0 s + 60.0 s suggestions, spent 45.3 s');
  });

  it('lists the verified ones after the findings, under the caveat', () => {
    expect(text).toContain(
      [
        'Suggested tests (verified):',
        '  pins what the code does now; check the expected value is what you want',
        '  src/discount.ts:3:7 kills EqualityOperator',
        '    discountPercent returns 10 for 100',
        '    .bruise/suggestions/src/discount.bruise.suggestion.ts, copy to test/discount.bruise.test.ts',
      ].join('\n'),
    );
    expect(text.indexOf('Suggested tests')).toBeGreaterThan(text.indexOf('Findings, most severe first:'));
  });

  it('groups what was not suggested by its reason', () => {
    expect(text).toContain('Not suggested (2):\n  refused: the function is not exported (2 items)\n    src/discount.ts:20, src/discount.ts:31');
  });

  it('prints the code only when asked, once per file', () => {
    expect(text).not.toContain('const proven = 1;');
    expect(renderText(result, { showSuggestions: true }).split('const proven = 1;')).toHaveLength(2);
  });

  it('shows the slice in the Summary box, verified in the good colour and the rest dim', () => {
    const theme = themeFor(24);
    const fancy = renderFancyText(result, {}, theme, 120);
    expect(fancy).toContain('of budget 120.0 s + 60.0 s suggestions');
    expect(fancy).toContain(theme.good('    discountPercent returns 10 for 100'));
    expect(fancy).toContain(theme.dim('  refused: the function is not exported (2 items)'));
  });

  it('says nothing of suggestions when there was no survivor to suggest for', () => {
    const empty = renderText(runResult({ suggestions: { ...suggestions, entries: [], files: [] } }));
    expect(empty).not.toContain('Suggested tests');
    expect(empty).not.toContain('Not suggested');
  });
});

describe('the plan with --suggest', () => {
  const planned = runPlan({ suggestions: { budgetMs: 60_000, maxGroups: 1, estimateMs: 45_000, msPerGroup: 45_000, calibrated: false } });

  it('shows the slice as an upper bound beside the budget', () => {
    const text = renderPlanText(planned);
    expect(text).toContain('Budget: 120.0 s + 60.0 s suggestions; mutation');
    expect(text).toContain('Suggestions: at most 60.0 s on top, only when mutants survive; about 45.0 s for 1 group at 45.0 s assumed each');
  });

  it('carries it in the JSON plan', () => {
    expect(toJsonPlan(planned).suggestions).toEqual({ budgetMs: 60_000, maxGroups: 1, estimateMs: 45_000, msPerGroup: 45_000, calibrated: false });
    expect(toJsonPlan(runPlan())).not.toHaveProperty('suggestions');
  });
});
