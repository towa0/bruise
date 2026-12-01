const query = matchMedia('(prefers-reduced-motion: reduce)');

export function reduced() {
  return query.matches;
}

export function onReducedChange(listener) {
  query.addEventListener('change', listener);
}

export function token(name) {
  const hex = getComputedStyle(document.documentElement).getPropertyValue(name).trim().replace('#', '');
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  const value = Number.parseInt(full, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function rgba(c, alpha) {
  return `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${alpha})`;
}

export function easeOut(t) {
  return 1 - Math.pow(1 - t, 3);
}

export function wait(ms, run) {
  return new Promise((resolve, reject) => {
    const id = setTimeout(() => (run.cancelled ? reject(run) : resolve()), ms);
    run.timers.push(id);
  });
}

export function newRun(previous) {
  if (previous) {
    previous.cancelled = true;
    previous.timers.forEach(clearTimeout);
    previous.animations.forEach((animation) => animation.cancel());
  }
  return { cancelled: false, timers: [], animations: [] };
}

export function animate(run, element, keyframes, options) {
  const animation = element.animate(keyframes, { fill: 'forwards', ...options });
  run.animations.push(animation);
  return animation.finished.then(
    () => {
      if (run.cancelled) throw run;
    },
    () => {
      throw run;
    },
  );
}

const counting = new WeakMap();

export function countTo(element, to, duration = 700) {
  const from = Number(element.textContent) || 0;
  cancelAnimationFrame(counting.get(element));
  if (reduced() || from === to) {
    element.textContent = String(to);
    return;
  }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    element.textContent = String(Math.round(from + (to - from) * easeOut(t)));
    if (t < 1) counting.set(element, requestAnimationFrame(step));
  };
  counting.set(element, requestAnimationFrame(step));
}

export function onceVisible(element, callback, threshold = 0.3) {
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        callback();
      }
    },
    { threshold },
  );
  observer.observe(element);
}
