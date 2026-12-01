import { animate, countTo, newRun, onceVisible, reduced, wait } from './motion.js';

const ORIGINAL = 'orderTotal <span class="mut-op">&gt;</span> 120';

const MUTANTS = [
  { mutator: 'EqualityOperator', change: '<b>&gt;</b> to <b>&lt;</b>', cond: 'orderTotal <span class="mut-op">&lt;</span> 120', tests: ['fail'], status: 'killed' },
  { mutator: 'ConditionalExpression', change: 'if to <b>true</b>', cond: '<span class="mut-op">true</span>', tests: ['pass', 'fail'], status: 'killed' },
  { mutator: 'ConditionalExpression', change: 'if to <b>false</b>', cond: '<span class="mut-op">false</span>', tests: ['fail'], status: 'killed' },
  { mutator: 'BlockStatement', change: 'function body to <b>{}</b>', cond: null, tests: [], status: 'invalid', why: 'compile error: TS2355, the function must return a value' },
  { mutator: 'EqualityOperator', change: '<b>&gt;</b> to <b>&gt;=</b>', cond: 'orderTotal <span class="mut-op">&gt;=</span> 120', tests: ['pass', 'pass'], status: 'survived' },
];

const STATUS_TEXT = { killed: 'killed', survived: 'survived', invalid: 'excluded, listed' };

export function initMutation(section) {
  const list = section.querySelector('#mutants');
  const line = section.querySelector('#mut-line');
  const cond = section.querySelector('#mut-cond');
  const finding = section.querySelector('#mut-finding');
  const testDots = [...section.querySelectorAll('.test-list .t-dot')];
  const replay = section.querySelector('#mut-replay');
  let run = null;

  function row(mutant) {
    const li = document.createElement('li');
    li.className = 'mutant';
    li.innerHTML =
      `<span class="m-name">${mutant.mutator}</span>` +
      `<span class="m-dots">${'<span class="m-dot"></span>'.repeat(2)}</span>` +
      `<span class="m-change">${mutant.change}</span>` +
      `<span class="m-status">running</span>`;
    return li;
  }

  function settle(li, mutant) {
    li.classList.add(mutant.status);
    li.querySelector('.m-status').textContent = STATUS_TEXT[mutant.status];
    const dots = li.querySelectorAll('.m-dot');
    mutant.tests.forEach((result, i) => dots[i].classList.add(result));
    if (mutant.why) {
      const why = document.createElement('span');
      why.className = 'm-why';
      why.textContent = mutant.why;
      li.append(why);
    }
  }

  function reset() {
    list.replaceChildren();
    finding.hidden = true;
    line.classList.remove('bruised');
    cond.className = '';
    cond.innerHTML = ORIGINAL;
    testDots.forEach((dot) => (dot.className = 't-dot'));
  }

  function finalState() {
    reset();
    for (const mutant of MUTANTS) {
      const li = row(mutant);
      settle(li, mutant);
      list.append(li);
    }
    const survivor = MUTANTS[MUTANTS.length - 1];
    cond.innerHTML = survivor.cond;
    cond.className = 'live';
    line.classList.add('bruised');
    finding.hidden = false;
  }

  async function play(current) {
    reset();
    for (const mutant of MUTANTS) {
      const li = row(mutant);
      list.append(li);
      await animate(current, li, [{ opacity: 0, transform: 'translateY(-10px)' }, { opacity: 1, transform: 'none' }], { duration: 300, easing: 'ease-out' });
      if (mutant.cond === null) {
        cond.className = 'broken';
        await wait(650, current);
        settle(li, mutant);
        await animate(current, li, [{ opacity: 1, filter: 'grayscale(0)' }, { opacity: 0.6, filter: 'grayscale(1)' }], { duration: 600 });
        cond.className = '';
        await wait(350, current);
        continue;
      }
      cond.innerHTML = mutant.cond;
      cond.className = 'live';
      const dots = li.querySelectorAll('.m-dot');
      testDots.forEach((dot) => (dot.className = 't-dot'));
      for (let i = 0; i < mutant.tests.length; i++) {
        await wait(380, current);
        dots[i].classList.add(mutant.tests[i]);
        testDots[i].className = `t-dot ${mutant.tests[i]}`;
      }
      await wait(320, current);
      if (mutant.status === 'killed') {
        cond.className = 'dead';
        settle(li, mutant);
        await animate(
          current,
          li,
          [
            { transform: 'none' },
            { transform: 'scale(.96, .72) skewX(-8deg) rotate(-1deg)', offset: 0.35 },
            { transform: 'scale(1.01, 1.03)', offset: 0.7 },
            { transform: 'none' },
          ],
          { duration: 520, easing: 'ease-out' },
        );
        await wait(250, current);
        cond.innerHTML = ORIGINAL;
        cond.className = '';
      } else {
        settle(li, mutant);
        const op = cond.querySelector('.mut-op');
        const lineBox = line.getBoundingClientRect();
        const opBox = op.getBoundingClientRect();
        line.style.setProperty('--bx', `${((opBox.left + opBox.width / 2 - lineBox.left) / lineBox.width) * 100}%`);
        line.classList.add('bruised');
        await wait(700, current);
        finding.hidden = false;
        await animate(current, finding, [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 450, easing: 'ease-out' });
      }
    }
  }

  function start() {
    run = newRun(run);
    if (reduced()) {
      finalState();
      return;
    }
    play(run).catch(() => {});
  }

  replay.addEventListener('click', start);
  onceVisible(list, start, 0.2);

  const tally = section.querySelector('#tally');
  const counts = tally.querySelectorAll('dd.num');
  counts.forEach((dd) => (dd.textContent = '0'));
  onceVisible(tally, () => counts.forEach((dd) => countTo(dd, Number(dd.dataset.to), 1400)), 0.4);
}
