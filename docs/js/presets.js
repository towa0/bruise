import { countTo, reduced } from './motion.js';

const PRESETS = [
  { budget: 2, share: 70, mutators: 6, sites: 3, tests: 1, scope: 'changed lines' },
  { budget: 5, share: 70, mutators: 11, sites: 8, tests: 2, scope: 'changed lines and their enclosing functions' },
  { budget: 10, share: 65, mutators: 17, sites: 20, tests: 3, scope: 'changed lines and their enclosing functions' },
];

export function initPresets(root, diff) {
  const numbers = root.querySelectorAll('.readout .num');
  const scope = root.querySelector('[data-k="scope"]');
  const kinds = root.querySelectorAll('.kind');

  function apply(index) {
    const preset = PRESETS[index];
    diff.dataset.preset = String(index);
    numbers.forEach((element) => countTo(element, preset[element.dataset.k], 650));
    scope.textContent = preset.scope;
    kinds.forEach((kind) => {
      const on = index >= Number(kind.dataset.min);
      if (on && !kind.classList.contains('on') && !reduced()) {
        kind.classList.remove('pop');
        void kind.offsetWidth;
        kind.classList.add('pop');
      }
      kind.classList.toggle('on', on);
    });
  }

  root.addEventListener('change', (event) => {
    if (event.target.name === 'preset') apply(Number(event.target.value));
  });
  const checked = root.querySelector('input[name="preset"]:checked');
  apply(Number(checked ? checked.value : 0));
}
