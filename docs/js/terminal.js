import { newRun, onceVisible, reduced, wait } from './motion.js';

const PROMPT = 'npx bruise run --level prod';
const MUTANTS_TOTAL = 108;
const BAR = 20;
const SPINNER = ['|', '/', '-', '\\'];

const S = (text, role = '') => [text, role];

const PHASE = [S('== Mutation phase, budget 210.0 s ==', 't-title')];

const SUMMARY = [
  [S('Summary', 't-title')],
  [S('Mutants  '), S('killed 41', 't-good'), S(', '), S('survived 28', 't-brand'), S(', '), S('invalid 39 (excluded)', 't-warn')],
  [S('Faults   blackhole: '), S('handled 4', 't-good'), S(', '), S('findings 3', 't-brand'), S(', '), S('inconclusive 1', 't-warn')],
  [S('         http-500: '), S('handled 6', 't-good'), S(', '), S('findings 2', 't-brand'), S(', inconclusive 0')],
  [S('Time     251.3 s of 300.0 s')],
];

const width = (segments) => segments.reduce((n, [text]) => n + text.length, 0);

function summary(columns) {
  const inner = Math.max(...SUMMARY.map(width));
  if (inner + 4 > columns) return SUMMARY;
  const rule = [S(`+${'-'.repeat(inner + 2)}+`, 't-dim')];
  return [rule, ...SUMMARY.map((row) => [S('| ', 't-dim'), ...row, S(`${' '.repeat(inner - width(row))} |`, 't-dim')]), rule];
}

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
];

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
    return [...REPORT, ...summary(columns())];
  }

  function finalState() {
    body.replaceChildren(...header(), render(PHASE), render([]), ...report().map(render), caret());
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
      await wait(32, current);
    }
    cursor.remove();
    body.append(...header().slice(1));
    body.append(render(PHASE));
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
    for (const segments of report()) {
      body.append(render(segments));
      await wait(segments.length ? 55 : 20, current);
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
