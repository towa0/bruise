import { newRun, onceVisible, reduced, wait } from './motion.js';

const PROMPT = 'npx bruise run --level prod --suggest --show-suggestions';
const MUTANTS_TOTAL = 22;
const FUNCTIONS_TOTAL = 2;
const BAR = 20;
const SPINNER = ['|', '/', '-', '\\'];

const S = (text, role = '') => [text, role];

const PHASES = [
  { title: '== Mutation phase, budget 209.6 s ==', total: MUTANTS_TOTAL, unit: 'mutants', step: 3 },
  { title: '== Fault phase, budget 268.4 s ==', total: 3, unit: 'runs', step: 1, waiting: 'discovering call sites' },
  { title: '== Suggestions, budget 120.0 s ==', total: FUNCTIONS_TOTAL, unit: 'functions', step: 1, waiting: 'copying the project and probing' },
];

const SUMMARY = [
  [S('Summary', 't-title')],
  [S('Mutants  '), S('killed 7', 't-good'), S(', '), S('survived 8', 't-brand'), S(', '), S('invalid 7 (excluded)', 't-warn'), S(', not tested 0')],
  [S('Faults   blackhole: '), S('handled 1', 't-good'), S(', findings 0, inconclusive 0')],
  [S('         http-500: handled 0, '), S('findings 1', 't-brand'), S(', inconclusive 0')],
  [S('         http-429: handled 0, '), S('findings 1', 't-brand'), S(', inconclusive 0')],
  [S('Time     25.5 s of budget 300.0 s + 120.0 s suggestions')],
];

const width = (segments) => segments.reduce((n, [text]) => n + text.length, 0);

function summary(columns) {
  const inner = Math.max(...SUMMARY.map(width));
  if (inner + 4 > columns) return SUMMARY;
  const rule = [S(`+${'-'.repeat(inner + 2)}+`, 't-dim')];
  return [rule, ...SUMMARY.map((row) => [S('| ', 't-dim'), ...row, S(`${' '.repeat(inner - width(row))} |`, 't-dim')]), rule];
}

const CODE = [
  "import { describe, expect, it } from 'vitest';",
  "import { discountPercent } from '../src/discount.js';",
  '',
  "describe('discountPercent', () => {",
  '  // bruise suggestion: kills EqualityOperator at src/discount.ts:2:25; expected value pins current behaviour',
  "  it('returns 10 when orderTotal is 120', () => {",
  '    expect(discountPercent(120)).toBe(10);',
  '  });',
  '});',
];

const REPORT = [
  [S('Prod run, budget 300.0 s + 120.0 s suggestions, spent 25.5 s, seed 7', 't-title')],
  [S('Diff: 499dc7c against origin/main (merge base c1d31e9)')],
  [],
  [S('Scope: 2 changed source files, 0 changed test files', 't-title')],
  [S('  src/clients/inventory.ts')],
  [S('  src/discount.ts')],
  [],
  [S('Coverage: 15 mutants and 1 call site checked', 't-title')],
  [S('  7 invalid mutants failed to compile or crashed the runner; excluded from coverage, each is listed below', 't-warn')],
  [],
  [S('Findings, most severe first:', 't-title')],
  [S('src/clients/inventory.ts:7:28', 't-bold'), S(' '), S('[medium 60]', 't-medium'), S(' in checkStock')],
  [S('    error-status-ignored: the code consumed the body of the 500 response before checking res.ok or res.status', 't-dim')],
  [S('    faulted with http-500 under: test/product-page.test.ts > renders a product page for the requested sku', 't-dim')],
  [S('    also rate-limit-ignored: the same under a 429 response', 't-dim')],
  [S('src/clients/inventory.ts:9:41', 't-bold'), S(' '), S('[medium 55]', 't-medium')],
  [S('    survived: MethodExpression mutant survived every test that covers it: Math.min(0, body.quantity)', 't-dim')],
  [S('src/discount.ts:2:7', 't-bold'), S(' '), S('[medium 55]', 't-medium'), S(' 3 mutants survived here')],
  [S('    mutators: ConditionalExpression, EqualityOperator', 't-dim')],
  [S('    for example: orderTotal >= 0', 't-dim')],
  [S('src/clients/inventory.ts:11:48', 't-bold'), S(' '), S('[low 45]', 't-low'), S(' 4 mutants here are not covered by any test')],
  [S('    mutators: ConditionalExpression, EqualityOperator', 't-dim')],
  [S("    for example: error.name !== 'TimeoutError'", 't-dim')],
  [S('  --all-findings shows each mutant of a group', 't-dim')],
  [],
  [S('Suggested tests (verified):', 't-title')],
  [S('  pins what the code does now; check the expected value is what you want', 't-dim')],
  [S('  src/discount.ts:2:25 kills 1 of 3 mutants here (EqualityOperator)')],
  [S('    returns 10 when orderTotal is 120', 't-good')],
  [S('    .bruise/suggestions/src/discount.bruise.suggestion.ts, copy to test/discount.bruise.test.ts', 't-dim')],
  [S('    2 not killed: passes on mutant (likely equivalent)', 't-dim')],
  ...CODE.map((line) => [S(line === '' ? '' : `      ${line}`)]),
  [],
  [S('Not suggested (1):', 't-title')],
  [S('  refused: the code calls fetch or http (1 item)', 't-dim')],
  [S('    src/clients/inventory.ts:9', 't-dim')],
  [],
  [S('Handled (1):', 't-title')],
  [S('  src/clients/inventory.ts:7:28 in checkStock, blackhole: ', 't-dim'), S('handled-timeout', 't-good'), S(', test passed', 't-dim')],
  [],
];

const RESULT = [[S('Result: 10 findings, coverage complete, 7 invalid mutants excluded (exit 1)', 't-brand t-bold')]];

function render(segments) {
  const line = document.createElement('span');
  line.className = 'term-line';
  const lead = (segments[0]?.[0] ?? '').match(/^ */)[0].length;
  line.style.setProperty('--hang', `${lead + 2}ch`);
  for (const [text, role] of segments) {
    if (!role) {
      line.append(text);
      continue;
    }
    const span = document.createElement('span');
    span.className = role;
    span.textContent = text;
    line.append(span);
  }
  return line;
}

function header() {
  return [render([S('$ ', 't-dim'), S(PROMPT)]), render([S('bruise 0.3.1', 't-title'), S('  find the soft spots in your tests', 't-dim')]), render([])];
}

function status(phase, done, tick) {
  const spin = S(SPINNER[tick % SPINNER.length], 't-brand');
  if (done === 0) return [spin, S(` ${phase.waiting ?? 'starting Stryker and its dry run'}`)];
  const filled = Math.round((done / phase.total) * BAR);
  return [spin, S(' ['), S('#'.repeat(filled), 't-brand'), S('-'.repeat(BAR - filled), 't-dim'), S(`] ${done}/${phase.total} ${phase.unit}`)];
}

export function initTerminal(figure) {
  const body = figure.querySelector('#term');
  const caret = () => {
    const c = document.createElement('span');
    c.className = 'caret';
    return c;
  };
  let run = null;

  let playing = false;

  function columns() {
    const probe = document.createElement('span');
    probe.textContent = '0'.repeat(10);
    body.append(probe);
    const ch = probe.getBoundingClientRect().width / 10;
    probe.remove();
    const style = getComputedStyle(body);
    const room = body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return ch > 0 ? Math.floor(room / ch) : 80;
  }

  function report() {
    return [...REPORT, ...summary(columns()), [], ...RESULT];
  }

  function finalState() {
    body.replaceChildren(...header(), ...report().map(render), caret());
  }

  async function play(current) {
    body.replaceChildren();
    const typed = document.createElement('span');
    const promptLine = render([S('$ ', 't-dim')]);
    const cursor = caret();
    promptLine.append(typed, cursor);
    body.append(promptLine);
    for (let i = 1; i <= PROMPT.length; i++) {
      typed.textContent = PROMPT.slice(0, i);
      await wait(24, current);
    }
    cursor.remove();
    body.append(...header().slice(1));
    let tick = 0;
    for (const phase of PHASES) {
      body.append(render([S(phase.title, 't-title')]));
      let line = render(status(phase, 0, 0));
      body.append(line);
      for (let i = 0; i < 8; i++) {
        await wait(100, current);
        const next = render(status(phase, 0, tick++));
        line.replaceWith(next);
        line = next;
      }
      for (let done = phase.step; done < phase.total + phase.step; done += phase.step) {
        await wait(phase.step === 1 ? 420 : 90, current);
        const next = render(status(phase, Math.min(done, phase.total), tick++));
        line.replaceWith(next);
        line = next;
      }
      await wait(300, current);
      line.replaceWith(render([]));
    }
    for (const segments of report()) {
      body.append(render(segments));
      await wait(segments.length ? 40 : 15, current);
    }
    body.append(caret());
  }

  function start() {
    run = newRun(run);
    playing = false;
    if (reduced()) {
      finalState();
      return;
    }
    playing = true;
    const current = run;
    play(current).then(
      () => {
        if (run === current) playing = false;
      },
      () => {},
    );
  }

  let lastColumns = 0;
  new ResizeObserver(() => {
    const now = columns();
    if (now !== lastColumns && !playing) finalState();
    lastColumns = now;
  }).observe(body);

  finalState();
  figure.querySelector('#term-replay').addEventListener('click', start);
  onceVisible(figure, start, 0.3);
}
