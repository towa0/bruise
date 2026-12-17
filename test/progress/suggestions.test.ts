import { describe, expect, it } from 'vitest';
import type { ProgressEvent } from '../../src/progress/events.js';
import { applyEvent, INITIAL_STATE, phaseFooter, phaseHeader, renderStatus } from '../../src/progress/render.js';
import { startProgress, type ProgressTerminal } from '../../src/progress/terminal.js';
import { PLAIN } from '../../src/terminal/theme.js';

const EVENTS: readonly ProgressEvent[] = [
  { type: 'phase-start', phase: 'suggestions', budgetMs: 120_000, at: 0 },
  { type: 'function-suggested', file: 'src/discount.ts', name: 'discountPercent', done: 1, total: 3, at: 9_000 },
  { type: 'function-suggested', file: 'src/pricing/tax.ts', name: 'vat', done: 2, total: 3, at: 21_000 },
  { type: 'phase-end', phase: 'suggestions', status: 'completed', spentMs: 30_000, at: 30_000 },
];

const stateAfter = (count: number) => EVENTS.slice(0, count).reduce(applyEvent, INITIAL_STATE);

describe('suggestion progress', () => {
  it('counts functions and names the one that just finished', () => {
    expect(stateAfter(3)).toEqual({ phase: 'suggestions', startedAt: 0, budgetMs: 120_000, done: 2, total: 3, current: 'src/pricing/tax.ts vat' });
    expect(stateAfter(4)).toEqual(INITIAL_STATE);
    expect(renderStatus(stateAfter(3), { now: 21_000, columns: 120 })).toBe('- [#############-------] 2/3 functions  21.0 s / 120.0 s  src/pricing/tax.ts vat');
  });

  it('says what it waits for before the first function', () => {
    expect(renderStatus(stateAfter(1), { now: 0, columns: 80 })).toBe('| copying the project and probing  0.0 s / 120.0 s');
  });

  it('prints a header and a footer like a phase, in ASCII', () => {
    const [start, , , end] = [EVENTS[0], EVENTS[1], EVENTS[2], EVENTS[3]];
    if (start?.type !== 'phase-start' || end?.type !== 'phase-end') throw new Error('unexpected events');
    expect(phaseHeader(start, PLAIN)).toBe('== Suggestions, budget 120.0 s ==');
    expect(phaseFooter(end, PLAIN)).toBe('   suggestions completed in 30.0 s');
  });

  it('is drawn on the terminal like the phases, and stays off it without one', () => {
    let output = '';
    let tick: (() => void) | null = null;
    const terminal: ProgressTerminal = {
      write: (text) => {
        output += text;
      },
      columns: () => 100,
      onResize: () => () => undefined,
      onExit: () => () => undefined,
      now: () => 9_000,
      setInterval: (callback) => {
        tick = callback;
        return 1;
      },
      clearInterval: () => {
        tick = null;
      },
    };
    const display = startProgress(terminal, PLAIN);
    for (const event of EVENTS) display.listener(event);
    display.stop();
    expect(output).toContain('== Suggestions, budget 120.0 s ==\n');
    expect(output).toContain('2/3 functions');
    expect(output).toContain('   suggestions completed in 30.0 s\n');
    expect(tick).toBeNull();
  });
});
