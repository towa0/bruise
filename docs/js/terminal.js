import { newRun, onceVisible, reduced, wait } from './motion.js';

const PROMPT = 'npx bruise run --level prod';
const MUTANTS_TOTAL = 108;
const BAR = 20;
const SPINNER = ['|', '/', '-', '\\'];

const S = (text, role = '') => [text, role];

const box = (() => {
  const rows = [
    [S('Summary', 't-title')],
    [S('Mutants  '), S('killed 41', 't-good'), S(', '), S('survived 28', 't-brand'), S(', '), S('invalid 39 (excluded)', 't-warn')],
    [S('Faults   blackhole: '), S('handled 4', 't-good'), S(', '), S('findings 3', 't-brand'), S(', '), S('inconclusive 1', 't-warn')],
    [S('         http-500: '), S('handled 6', 't-good'), S(', '), S('findings 2', 't-brand'), S(', inconclusive 0')],
    [S('Time     251.3 s of 300.0 s')],
  ];
  const width = Math.max(...rows.map((row) => row.reduce((n, [text]) => n + text.length, 0)));
  const rule = [S(`+${'-'.repeat(width + 2)}+`, 't-dim')];
  return [
    rule,
    ...rows.map((row) => {
      const length = row.reduce((n, [text]) => n + text.length, 0);
      return [S('| ', 't-dim'), ...row, S(`${' '.repeat(width - length)} |`, 't-dim')];
    }),
    rule,
  ];
})();

const REPORT = [
  [S('Findings, most severe first:', 't-title')],
  [S('[high 85]', 't-high'), S(' in fetchPriceFeed')],
  [S('    hang-no-timeout: the call has no timeout of its own and relies on runtime transport defaults', 't-dim')],
  [S('[high 80]', 't-high'), S(' in fetchSpotPrice')],
  [S('    abort-mishandled: the abort error escaped the code and failed the test', 't-dim')],
  [S('[high 75]', 't-high'), S(' in fetchPriceFeed')],
  [S('    error-status-ignored: the code consumed the body of the 500 response before checking res.ok or res.status', 't-dim')],
  [S('[high 75]', 't-high'), S(' in fetchSpotPrice')],
  [S('    error-status-ignored: the code consumed the body of the 500 response before checking res.ok or res.status', 't-dim')],
  [S('[medium 65]', 't-medium'), S(' in fetchStationMeta')],
  [S('    abort-mishandled', 't-dim')],
  [S('[medium 55]', 't-medium'), S(' survived ConditionalExpression mutant')],
  [S('  ...', 't-dim')],
  [],
  [S('Handled (10):', 't-title')],
  [S('  in fetchTariffSummary, blackhole: ', 't-dim'), S('handled-timeout', 't-good'), S(', threw at pricing.ts:29', 't-dim')],
  [S('  in fetchVatRate, blackhole: ', 't-dim'), S('handled-timeout', 't-good')],
  [S('  in fetchConnectorTypes, http-500: ', 't-dim'), S('status-checked', 't-good'), S(', threw at pricing.ts:128', 't-dim')],
  [S('  ...', 't-dim')],
  [],
  [S('Inconclusive:', 't-title')],
  [S('  in fetchPriceZones, faults (blackhole): the fault window (2000 ms) ended while the code was still working; not observed')],
  [S('  ...', 't-dim')],
  [],
  ...box,
];

function render(segments) {
  const line = document.createElement('span');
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
  line.append('\n');
  return line;
}

function header() {
  return [render([S('$ ', 't-dim'), S(PROMPT)]), render([S('bruise 0.1.0', 't-title'), S('  find the soft spots in your tests', 't-dim')]), render([])];
}

function status(done, tick) {
  const spin = S(SPINNER[tick % SPINNER.length], 't-brand');
  if (done === 0) return [spin, S(' starting Stryker and its dry run')];
  const filled = Math.round((done / MUTANTS_TOTAL) * BAR);
  return [spin, S(' ['), S('#'.repeat(filled), 't-brand'), S('-'.repeat(BAR - filled), 't-dim'), S(`] ${done}/${MUTANTS_TOTAL} mutants`)];
}

export function initTerminal(figure) {
  const body = figure.querySelector('#term');
  const caret = () => {
    const c = document.createElement('span');
    c.className = 'caret';
    return c;
  };
  let run = null;

  function finalState() {
    body.replaceChildren(...header(), ...REPORT.map(render), caret());
  }

  async function play(current) {
    body.replaceChildren();
    const typed = document.createElement('span');
    body.append(render([S('$ ', 't-dim')]));
    body.firstChild.lastChild.before(typed);
    const cursor = caret();
    body.append(cursor);
    for (let i = 1; i <= PROMPT.length; i++) {
      typed.textContent = PROMPT.slice(0, i);
      await wait(32, current);
    }
    cursor.remove();
    body.append(...header().slice(1));
    body.append(render([S('== Mutation phase, budget 210.0 s ==', 't-title')]));
    let line = render(status(0, 0));
    body.append(line);
    let tick = 0;
    for (; tick < 10; tick++) {
      await wait(100, current);
      const next = render(status(0, tick));
      line.replaceWith(next);
      line = next;
    }
    for (let done = 1; done <= MUTANTS_TOTAL; done += 3) {
      await wait(28, current);
      const next = render(status(Math.min(done, MUTANTS_TOTAL), tick++));
      line.replaceWith(next);
      line = next;
    }
    const full = render(status(MUTANTS_TOTAL, tick));
    line.replaceWith(full);
    await wait(300, current);
    full.replaceWith(render([]));
    for (const segments of REPORT) {
      body.append(render(segments));
      await wait(segments.length ? 55 : 20, current);
    }
    body.append(caret());
  }

  function start() {
    run = newRun(run);
    if (reduced()) {
      finalState();
      return;
    }
    play(run).catch(() => {});
  }

  finalState();
  figure.querySelector('#term-replay').addEventListener('click', start);
  onceVisible(figure, start, 0.3);
}
