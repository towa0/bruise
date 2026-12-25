import { describe, expect, it } from 'vitest';
import type { ReportedSuggestion, SuggestionReport } from '../../src/orchestrator/index.js';
import { renderPlanText, renderText, toJsonReport } from '../../src/reporter/index.js';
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
  entry({ status: 'refused', groupId: `r${String(line)}`, line, testName: null, path: null, applyTo: null, reason: 'the function is not exported' });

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

  it('lists the suggestion slice under Phases like the other phases', () => {
    expect(text).toContain('Phases:\n  mutation completed 30.0 s of 84.0 s\n  faults completed 15.0 s of 90.0 s\n  suggestions completed 12.0 s of 60.0 s\n');
    const ranOut = renderText(runResult({ suggestions: { ...suggestions, spentMs: 60_200, entries: [...suggestions.entries, entry({ status: 'not-attempted', groupId: 'g9', testName: null, path: null, applyTo: null, reason: 'budget' })] } }));
    expect(ranOut).toContain('  suggestions budget-exhausted 60.2 s of 60.0 s\n');
  });

  it('has no suggestions line under Phases without --suggest', () => {
    expect(renderText(runResult())).not.toContain('  suggestions ');
  });

  it('says once how many of its group a test kills, and what it left alone', () => {
    const partial = renderText(
      runResult({
        suggestions: {
          ...suggestions,
          entries: [
            entry({ mutantIds: ['m1', 'm2'], notKilled: [{ mutantIds: ['m3', 'm4'], status: 'rejected', reason: 'passes on mutant', detail: null }] }),
          ],
        },
      }),
    );
    expect(partial).toContain(
      [
        '  src/discount.ts:3:7 kills 2 of 4 mutants here (EqualityOperator)',
        '    discountPercent returns 10 for 100',
        '    .bruise/suggestions/src/discount.bruise.suggestion.ts, copy to test/discount.bruise.test.ts',
        '    2 not killed: passes on mutant (likely equivalent)',
      ].join('\n'),
    );
    expect(partial).not.toContain('Not suggested');
  });

  it('counts a group with several tests as one group of mutants', () => {
    const several = renderText(
      runResult({
        suggestions: {
          ...suggestions,
          entries: [
            entry({ mutantIds: ['m1'], notKilled: [{ mutantIds: ['m3'], status: 'refused', reason: 'the code calls fetch or http', detail: null }] }),
            entry({ mutantIds: ['m2'], line: 9, testName: 'discountPercent returns 0 for 0' }),
          ],
        },
      }),
    );
    expect(several).toContain('src/discount.ts:3:7 kills 1 of 3 mutants here (EqualityOperator)');
    expect(several).toContain('    1 not killed: the code calls fetch or http\n');
  });

  it('keeps the plain line for a test that kills every mutant of its group', () => {
    expect(text).toContain('  src/discount.ts:3:7 kills EqualityOperator\n');
    expect(text).not.toContain('not killed');
  });

  it('says nothing of suggestions when there was no survivor to suggest for', () => {
    const empty = renderText(runResult({ suggestions: { ...suggestions, entries: [], files: [] } }));
    expect(empty).not.toContain('Suggested tests');
    expect(empty).not.toContain('Not suggested');
  });
});

describe('suggested tests in the JSON report', () => {
  const partial = entry({ mutantIds: ['m1', 'm2'], notKilled: [{ mutantIds: ['m3', 'm4'], status: 'rejected', reason: 'passes on mutant', detail: 'it passed' }] });
  const json = toJsonReport(runResult({ suggestions: { ...suggestions, entries: [partial, refused(20)] } }));

  it('lists the mutants a test kills and the ones it does not', () => {
    expect(json.suggestions?.[0]).toMatchObject({
      status: 'verified',
      mutantIds: ['m1', 'm2'],
      killedMutantIds: ['m1', 'm2'],
      unkilledMutantIds: ['m3', 'm4'],
      unkilled: [{ mutantIds: ['m3', 'm4'], status: 'rejected', reason: 'passes on mutant', detail: 'it passed' }],
    });
  });

  it('has no killed mutant in an entry without a test', () => {
    expect(json.suggestions?.[1]).toMatchObject({ status: 'refused', killedMutantIds: [], unkilledMutantIds: ['m1'], unkilled: [] });
  });

  it('counts only the entries it lists, so that a partly killed group is not also rejected', () => {
    expect(json.suggestionSummary).toMatchObject({ verified: 1, rejected: 0, refused: 1 });
  });

  it('lists the suggestions among the phases, with the time they took', () => {
    expect(json.phases.at(-1)).toEqual({ name: 'suggestions', status: 'completed', statusReason: null, detail: null, budgetMs: 60_000, spentMs: 12_000, timings: null });
    expect(toJsonReport(runResult()).phases.map((phase) => phase.name)).toEqual(['mutation', 'faults']);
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
