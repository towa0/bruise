import { animate, newRun, onceVisible, reduced, wait } from './motion.js';

const CODE = {
  bare: ['const res = await fetch(url);', 'const body = await res.json();', 'return body.price;'],
  abort: ['const res = await fetch(url, {', '  signal: AbortSignal.timeout(1000),', '});', 'const body = await res.json();', 'return body.price;'],
  guard: [
    'try {',
    '  const res = await fetch(url, {',
    '    signal: AbortSignal.timeout(1000),',
    '  });',
    "  if (!res.ok) throw new Error('bad status');",
    '  return (await res.json()).price;',
    '} catch (cause) {',
    "  throw new Error('no price', { cause });",
    '}',
  ],
};
CODE.long = CODE.guard.map((line) => line.replace('1000', '5000'));

const finding = (name, base, sample) => ({ outcome: 'finding', name, base, sample });
const handled = (name) => ({ outcome: 'handled', name });

const REASONS = {
  'hang-no-timeout': "The call has no timeout of its own; it waits as long as the runtime's transport defaults allow.",
  'abort-mishandled': "The call's own timeout fired at 1000 ms, and the abort error escaped: it is what failed the test.",
  'handled-timeout': "The call's own timeout fired at 1000 ms and the abort error did not escape: the code raised its own error.",
  inconclusive: "The code's own timeout (5000 ms) is longer than the fault window (2000 ms); not observed.",
  'error-status-ignored': 'The code read the body of the 500 response before it checked the status, so it treated the error as a success.',
  'status-checked': 'The code checked the status, and nothing from the 500 response escaped: it raised its own error.',
  'rate-limit-ignored': 'The code read the body of the 429 response before it checked the status, so it treated the error as a success.',
  'malformed-json-mishandled': 'The code parsed the body and the parse error escaped: it is what failed the test.',
  'parse-handled': 'The code parsed the body and the parse error did not escape: it raised its own error after catching it.',
  'refusal-mishandled': "The refused connection's error escaped: fetch's TypeError, caused by ECONNREFUSED, is what failed the test.",
  'refusal-handled': 'The error reached the caller and did not escape: the code raised its own error.',
};

const VERDICTS = {
  blackhole: {
    bare: finding('hang-no-timeout', 70, 'high 85'),
    abort: finding('abort-mishandled', 65, 'high 80'),
    guard: handled('handled-timeout'),
    long: { outcome: 'inconclusive', name: 'inconclusive' },
  },
  'http-500': {
    bare: finding('error-status-ignored', 60, 'high 75'),
    abort: finding('error-status-ignored', 60, 'high 75'),
    guard: handled('status-checked'),
    long: handled('status-checked'),
  },
  'malformed-json': {
    bare: finding('malformed-json-mishandled', 50),
    abort: finding('malformed-json-mishandled', 50),
    guard: handled('parse-handled'),
    long: handled('parse-handled'),
  },
  'connection-refused': {
    bare: finding('refusal-mishandled', 60),
    abort: finding('refusal-mishandled', 60),
    guard: handled('refusal-handled'),
    long: handled('refusal-handled'),
  },
  'http-429': {
    bare: finding('rate-limit-ignored', 60),
    abort: finding('rate-limit-ignored', 60),
    guard: handled('status-checked'),
    long: handled('status-checked'),
  },
};

const STATUS_LINES = { 'http-500': '500 Internal Server Error', 'http-429': '429 Too Many Requests' };

const WINDOW_MS = 2000;

function level(score) {
  return score >= 70 ? 'high' : score >= 50 ? 'medium' : 'low';
}

function escape(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function highlight(line) {
  return escape(line)
    .replace(/AbortSignal\.timeout\(\d+\)/, '<span class="hl">$&</span>')
    .replace(/^(\s*)(try|\} catch)/, '$1<span class="hl">$2</span>')
    .replace(/if \(!res\.ok\)/, '<span class="hl">$&</span>');
}

export function initFaults(section) {
  const pipe = section.querySelector('#pipe');
  const wire = pipe.querySelector('.wire');
  const packet = section.querySelector('#packet');
  const label = section.querySelector('#wire-label');
  const nodeCode = pipe.querySelector('.node-code');
  const nodeSvc = pipe.querySelector('.node-svc');
  const windowBox = section.querySelector('.window');
  const windowMs = section.querySelector('#window-ms');
  const stamp = section.querySelector('#stamp');
  const reason = section.querySelector('#stamp-reason');
  const codeBox = section.querySelector('#fault-code');
  let run = null;

  const selected = (name) => section.querySelector(`input[name="${name}"]:checked`).value;

  function showCode(style) {
    codeBox.innerHTML = CODE[style].map(highlight).join('\n');
  }

  function setPacket(text, kindClass) {
    packet.textContent = text;
    packet.className = `packet${text ? ' tag' : ''}${kindClass ? ` ${kindClass}` : ''}`;
  }

  function reset(kind) {
    pipe.dataset.kind = kind;
    pipe.classList.remove('cut');
    nodeSvc.classList.remove('dead');
    nodeCode.classList.remove('hit');
    setPacket('', '');
    packet.style.opacity = '0';
    label.textContent = '';
    stamp.className = 'stamp';
    stamp.textContent = '';
    reason.textContent = '';
    windowBox.classList.toggle('idle', kind !== 'blackhole');
    windowMs.textContent = kind === 'blackhole' ? String(WINDOW_MS) : '0';
    section.querySelector('.window-label').textContent = kind === 'blackhole' ? 'fault window' : 'answers at once';
  }

  function stampVerdict(verdict) {
    stamp.className = `stamp ${verdict.outcome} show`;
    stamp.textContent = verdict.name;
    const sub = document.createElement('span');
    sub.className = 'stamp-sev';
    if (verdict.outcome === 'finding') {
      sub.textContent = `finding, base ${verdict.base} (${level(verdict.base)})${verdict.sample ? `; sample run, a real repo: ${verdict.sample}` : ''}`;
    } else {
      sub.textContent = verdict.outcome === 'handled' ? 'handled, counted as checked' : 'listed with the reason';
    }
    stamp.append(sub);
    const text = REASONS[verdict.name];
    reason.textContent = pipe.dataset.kind === 'http-429' ? text.replace('500 response', '429 response') : text;
  }

  function span() {
    return Math.max(0, wire.clientWidth - packet.offsetWidth);
  }

  async function travel(current, from, to, duration) {
    packet.style.opacity = '1';
    const distance = span();
    await animate(current, packet, [{ transform: `translateX(${from * distance}px)` }, { transform: `translateX(${to * distance}px)` }], {
      duration,
      easing: 'cubic-bezier(.45,0,.25,1)',
    });
  }

  function countdown(current, until) {
    return new Promise((resolve, reject) => {
      const start = performance.now();
      const tick = (now) => {
        if (current.cancelled) return reject(current);
        const elapsed = Math.min(until, now - start);
        windowMs.textContent = String(Math.round(WINDOW_MS - elapsed));
        if (elapsed >= until) return resolve();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  async function blackhole(current, style) {
    label.textContent = 'request sent';
    await travel(current, 0, 1, 600);
    packet.classList.add('held');
    label.textContent = 'held, no answer';
    const fires = style === 'abort' || style === 'guard';
    await countdown(current, fires ? 1000 : WINDOW_MS);
    packet.classList.remove('held');
    if (fires) {
      setPacket('TimeoutError', 's500');
      label.textContent = 'own timeout fired';
      await travel(current, 1, 0, 500);
      nodeCode.classList.add('hit');
      label.textContent = style === 'guard' ? 'caught, own error raised' : 'abort error escaped';
    } else {
      label.textContent = style === 'long' ? 'window ended, own timeout not seen' : 'window ended, still waiting';
    }
  }

  async function serverError(current, kind, style) {
    label.textContent = 'request sent';
    await travel(current, 0, 1, 550);
    setPacket(STATUS_LINES[kind].slice(0, 3), 's500');
    label.textContent = STATUS_LINES[kind];
    await travel(current, 1, 0, 550);
    nodeCode.classList.add('hit');
    label.textContent = style === 'guard' || style === 'long' ? 'status checked first' : 'body read before status';
  }

  async function malformed(current, style) {
    label.textContent = 'request sent';
    await travel(current, 0, 1, 550);
    setPacket('{"bruise-malformed-json":', 'sjson');
    label.textContent = '200, application/json';
    await travel(current, 1, 0, 650);
    await animate(current, packet, [{ transform: 'translateX(0) scale(1)' }, { transform: 'translateX(0) scale(1.15, .7) rotate(-6deg)' }, { transform: 'translateX(0) scale(1)' }], { duration: 360 });
    setPacket('SyntaxError', 's500');
    nodeCode.classList.add('hit');
    label.textContent = style === 'guard' || style === 'long' ? 'parse error caught' : 'parse error escaped';
  }

  async function refused(current, style) {
    label.textContent = 'connecting';
    nodeSvc.classList.add('dead');
    await travel(current, 0, 0.82, 450);
    pipe.classList.add('cut');
    setPacket('ECONNREFUSED', 's500');
    await travel(current, 0.82, 0, 420);
    nodeCode.classList.add('hit');
    label.textContent = style === 'guard' || style === 'long' ? 'caught, own error raised' : 'fetch failed, escaped';
  }

  function finalState(kind, style) {
    const verdict = VERDICTS[kind][style];
    if (kind === 'blackhole') {
      windowMs.textContent = style === 'abort' || style === 'guard' ? '1000' : '0';
      label.textContent = style === 'abort' || style === 'guard' ? 'own timeout fired' : 'window ended';
    } else if (kind === 'connection-refused') {
      pipe.classList.add('cut');
      nodeSvc.classList.add('dead');
      label.textContent = 'connection refused';
    } else {
      label.textContent = STATUS_LINES[kind] ?? '200 with a malformed body';
    }
    stampVerdict(verdict);
  }

  async function play(current, kind, style) {
    const verdict = VERDICTS[kind][style];
    if (kind === 'blackhole') await blackhole(current, style);
    else if (kind in STATUS_LINES) await serverError(current, kind, style);
    else if (kind === 'malformed-json') await malformed(current, style);
    else await refused(current, style);
    await wait(250, current);
    stampVerdict(verdict);
    await animate(
      current,
      stamp,
      [
        { opacity: 0, transform: 'rotate(-14deg) scale(1.9)' },
        { opacity: 1, transform: 'rotate(-3deg) scale(.96)', offset: 0.75 },
        { opacity: 1, transform: 'rotate(-3deg) scale(1)' },
      ],
      { duration: 380, easing: 'cubic-bezier(.5,0,.75,0)' },
    );
  }

  function start() {
    run = newRun(run);
    const kind = selected('fk');
    const style = selected('fs');
    showCode(style);
    reset(kind);
    if (reduced()) {
      finalState(kind, style);
      return;
    }
    play(run, kind, style).catch(() => {});
  }

  section.addEventListener('change', (event) => {
    if (event.target.name === 'fk' || event.target.name === 'fs') start();
  });
  section.querySelector('#fault-replay').addEventListener('click', start);
  showCode(selected('fs'));
  reset(selected('fk'));
  onceVisible(pipe, start, 0.5);
}
