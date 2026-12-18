import { initBlob } from './blob.js';
import { initFaults } from './faults.js';
import { initMutation } from './mutation.js';
import { initPresets } from './presets.js';
import { initSuggest } from './suggest.js';
import { initTerminal } from './terminal.js';

const root = document.documentElement;
root.classList.add('js');

const DAY_OF_STAGE = ['0', '3', '3', '7', '10', '10'];

function watchStages() {
  const stages = document.querySelectorAll('[data-stage]');
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const stage = entry.target.dataset.stage;
        root.dataset.stage = stage;
        root.dataset.day = DAY_OF_STAGE[Number(stage)];
      }
    },
    { rootMargin: '-50% 0px -50% 0px' },
  );
  stages.forEach((element) => observer.observe(element));

  if (!CSS.supports('animation-timeline: scroll()')) {
    const fill = document.querySelector('.days-fill');
    let queued = false;
    const update = () => {
      queued = false;
      const max = root.scrollHeight - innerHeight;
      fill.style.setProperty('--fill', String(max > 0 ? Math.min(1, scrollY / max) : 0));
    };
    addEventListener(
      'scroll',
      () => {
        if (!queued) {
          queued = true;
          requestAnimationFrame(update);
        }
      },
      { passive: true },
    );
    update();
  }
}

function watchReveals() {
  if (CSS.supports('animation-timeline: view()')) return;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('in');
          observer.unobserve(entry.target);
        }
      }
    },
    { rootMargin: '0px 0px -10% 0px' },
  );
  document.querySelectorAll('.reveal').forEach((element) => observer.observe(element));
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

function initCopy() {
  for (const button of document.querySelectorAll('.copy')) {
    const label = button.querySelector('.copy-label');
    let timer = 0;
    button.setAttribute('aria-label', `Copy ${document.getElementById(button.dataset.copy).textContent}`);
    button.addEventListener('click', async () => {
      const ok = await copyText(document.getElementById(button.dataset.copy).textContent);
      clearTimeout(timer);
      label.textContent = ok ? 'Copied' : 'Press Ctrl+C';
      document.getElementById('announce').textContent = ok ? 'Copied to the clipboard' : 'Copy failed; select the text and press Ctrl+C';
      button.classList.toggle('copied', ok);
      timer = setTimeout(() => {
        label.textContent = 'Copy';
        button.classList.remove('copied');
      }, 1800);
    });
  }
}

function initCards() {
  for (const card of document.querySelectorAll('.card')) {
    card.addEventListener('pointermove', (event) => {
      const box = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${event.clientX - box.left}px`);
      card.style.setProperty('--my', `${event.clientY - box.top}px`);
    });
  }
}

watchStages();
watchReveals();
initCopy();
initCards();
initBlob(document.getElementById('blob'), document.getElementById('blob-poke'));
initPresets(document.getElementById('scope'), document.getElementById('diff'));
initMutation(document.getElementById('mutation'));
initSuggest(document.getElementById('suggest'));
initFaults(document.getElementById('faults'));
initTerminal(document.querySelector('.term'));
