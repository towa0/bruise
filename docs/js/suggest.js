import { animate, newRun, onceVisible, reduced, wait } from './motion.js';

export function initSuggest(section) {
  const line = section.querySelector('#sug-line');
  const op = section.querySelector('#sug-op');
  const lines = [...section.querySelectorAll('.sug-ln')];
  const probes = [...section.querySelectorAll('.probe-in')];
  const probeNote = section.querySelector('#sug-probe-note');
  const checks = [...section.querySelectorAll('#sug-checks .t-dot')];
  const mutant = section.querySelector('#sug-mutant');
  const stamp = section.querySelector('#sug-stamp');
  const replay = section.querySelector('#sug-replay');
  let run = null;

  function setOp(mutated) {
    op.innerHTML = mutated ? '&gt;' : '&gt;=';
    op.classList.toggle('live', mutated);
    line.classList.toggle('bruised', mutated);
  }

  function reset() {
    setOp(false);
    lines.forEach((el) => el.classList.add('off'));
    probes.forEach((el) => el.classList.remove('on', 'tells'));
    probeNote.classList.add('off');
    checks.forEach((el) => el.classList.remove('ok'));
    mutant.classList.remove('killed');
    mutant.classList.add('pending');
    stamp.classList.remove('show');
  }

  function finalState() {
    setOp(true);
    lines.forEach((el) => el.classList.remove('off'));
    probes.forEach((el) => el.classList.add('on'));
    probes.find((el) => el.dataset.tells !== undefined)?.classList.add('tells');
    probeNote.classList.remove('off');
    checks.forEach((el) => el.classList.add('ok'));
    mutant.classList.remove('pending');
    mutant.classList.add('killed');
    stamp.classList.add('show');
  }

  async function play(current) {
    reset();
    await wait(400, current);
    const lineBox = line.getBoundingClientRect();
    const opBox = op.getBoundingClientRect();
    line.style.setProperty('--bx', `${((opBox.left + opBox.width / 2 - lineBox.left) / lineBox.width) * 100}%`);
    setOp(true);
    await wait(900, current);

    for (const probe of probes) {
      probe.classList.add('on');
      await wait(380, current);
    }
    probes.find((el) => el.dataset.tells !== undefined)?.classList.add('tells');
    probeNote.classList.remove('off');
    await wait(900, current);

    for (const el of lines) {
      el.classList.remove('off');
      await wait(el.textContent.trim() === '' ? 80 : 190, current);
    }
    await wait(500, current);

    for (const dot of checks.slice(0, 2)) {
      dot.classList.add('ok');
      await wait(650, current);
    }
    checks[2].classList.add('ok');
    mutant.classList.remove('pending');
    mutant.classList.add('killed');
    await animate(
      current,
      mutant,
      [
        { transform: 'none' },
        { transform: 'scale(.96, .72) skewX(-8deg) rotate(-1deg)', offset: 0.35 },
        { transform: 'scale(1.01, 1.03)', offset: 0.7 },
        { transform: 'none' },
      ],
      { duration: 520, easing: 'ease-out' },
    );
    await wait(250, current);
    stamp.classList.add('show');
    await animate(current, stamp, [{ transform: 'rotate(-3deg) scale(1.5)', opacity: 0 }, { transform: 'rotate(-3deg) scale(1)', opacity: 1 }], { duration: 380, easing: 'cubic-bezier(.34, 1.56, .64, 1)' });
  }

  function start() {
    run = newRun(run);
    if (reduced()) {
      finalState();
      return;
    }
    play(run).catch(() => {});
  }

  if (reduced()) finalState();
  else reset();
  replay.addEventListener('click', start);
  onceVisible(section.querySelector('.sug-grid'), start, 0.25);
}
