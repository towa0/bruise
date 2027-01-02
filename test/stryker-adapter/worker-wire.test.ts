import { afterEach, describe, expect, it } from 'vitest';
import { causeLine, strykerPlugins, type WorkerMessage } from '../../src/stryker-adapter/worker.js';

type Reporter = Record<string, (event: unknown) => void>;

const reporter = strykerPlugins[0]?.value as unknown as Reporter;
const host = process as { send?: unknown };
const originalSend = host.send;

function captured(call: () => void): WorkerMessage[] {
  const messages: WorkerMessage[] = [];
  host.send = (message: WorkerMessage): boolean => {
    messages.push(message);
    return true;
  };
  call();
  return messages;
}

afterEach(() => {
  host.send = originalSend;
});

const mutant = {
  id: '1',
  fileName: '/repo/src/a.ts',
  mutatorName: 'EqualityOperator',
  replacement: 'a > b',
  coveredBy: [],
  killedBy: [],
  static: false,
};

describe('worker wire positions', () => {
  it('sends a planned mutant at the same 1-based position as its tested result', () => {
    // Stryker plans mutants at its internal 0-based positions and reports tested ones 1-based.
    const [plan] = captured(() =>
      reporter.onMutationTestingPlanReady?.({
        mutantPlans: [{ mutant: { ...mutant, location: { start: { line: 66, column: 8 }, end: { line: 66, column: 26 } } } }],
      }),
    );
    const [tested] = captured(() =>
      reporter.onMutantTested?.({ ...mutant, status: 'Survived', location: { start: { line: 67, column: 9 }, end: { line: 67, column: 27 } } }),
    );

    expect(plan).toMatchObject({ type: 'plan', mutants: [{ start: { line: 67, column: 9 }, end: { line: 67, column: 27 } }] });
    expect(tested).toMatchObject({ type: 'mutant', mutant: { start: { line: 67, column: 9 }, end: { line: 67, column: 27 } } });
  });
});

describe('the cause of a dry run error', () => {
  it('is the first line, with sandbox paths made project-relative and the length limited', () => {
    const message = "Cannot find module 'x' imported from C:\\My App\\.bruise-stryker\\sandbox-a1\\src\\a.ts\n    at load";
    expect(causeLine(message, 'c:\\my app')).toBe("Cannot find module 'x' imported from src/a.ts");
    expect(causeLine('at /repo/.bruise-stryker/sandbox-a1/src/a.ts', '/repo')).toBe('at src/a.ts');
    expect(causeLine('a'.repeat(400), '/repo')).toBe(`${'a'.repeat(300)}...`);
  });
});

describe('the text around a sandbox path in a dry run error', () => {
  it('keeps every backslash outside the sandbox path', () => {
    const regex = 'Invalid regular expression: /\\d+(/: Unterminated group';
    expect(causeLine(regex, '/repo')).toBe(regex);
    expect(causeLine(`${regex} in C:\\repo\\.bruise-stryker\\sandbox-a1\\src\\a.ts at \\n`, 'C:\\repo')).toBe(`${regex} in src/a.ts at \\n`);
  });

  it('strips a percent-encoded file URL of the sandbox', () => {
    expect(causeLine('at file:///C:/My%20App/.bruise-stryker/sandbox-a1/src/a.ts', 'C:\\My App')).toBe('at src/a.ts');
  });
});
