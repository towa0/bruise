import { easeOut, mix, reduced, rgba, token } from './motion.js';

const POINTS = 72;
const STIFFNESS = 140;
const DAMPING = 11;
const BRUISE_LIFE = 5.6;
const MAX_BRUISES = 8;

export function initBlob(canvas, pokeButton) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const c = {
    ink: token('--ink'),
    violet: token('--violet'),
    plum: token('--plum'),
    blue: token('--blue'),
    green: token('--green'),
    yellow: token('--yellow'),
  };
  const healing = [
    [0, c.violet],
    [1.3, c.plum],
    [2.2, c.blue],
    [3.3, c.green],
    [4.3, c.yellow],
  ];

  const offset = new Float32Array(POINTS);
  const velocity = new Float32Array(POINTS);
  const xs = new Float32Array(POINTS);
  const ys = new Float32Array(POINTS);
  const bruises = [];
  let width = 0;
  let height = 0;
  let cx = 0;
  let cy = 0;
  let radius = 0;
  let pointer = null;
  let visible = true;
  let frame = 0;
  let last = 0;
  let clock = 0;

  function resize() {
    const box = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    width = box.width;
    height = box.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const wide = width > 700;
    cx = width * (wide ? 0.56 : 0.5);
    cy = height * (wide ? 0.46 : 0.42);
    radius = Math.min(width, height) * (wide ? 0.34 : 0.36);
    draw();
  }

  function colorAt(age) {
    for (let i = healing.length - 1; i >= 0; i--) {
      const [start, color] = healing[i];
      if (age >= start) {
        const next = healing[i + 1];
        if (!next) return color;
        return mix(color, next[1], (age - start) / (next[0] - start));
      }
    }
    return c.violet;
  }

  function shape(t) {
    const still = reduced();
    for (let i = 0; i < POINTS; i++) {
      const a = (i / POINTS) * Math.PI * 2;
      const wobble = still
        ? 0.03 * Math.sin(2 * a + 0.6) + 0.025 * Math.sin(3 * a + 1.1)
        : 0.045 * Math.sin(2 * a + t * 0.5) + 0.03 * Math.sin(3 * a - t * 0.7 + 1) + 0.018 * Math.sin(5 * a + t * 0.9);
      const r = radius * (1 + wobble) + offset[i];
      xs[i] = cx + Math.cos(a) * r;
      ys[i] = cy + Math.sin(a) * r;
    }
  }

  function trace() {
    ctx.beginPath();
    const mx = (xs[POINTS - 1] + xs[0]) / 2;
    const my = (ys[POINTS - 1] + ys[0]) / 2;
    ctx.moveTo(mx, my);
    for (let i = 0; i < POINTS; i++) {
      const j = (i + 1) % POINTS;
      ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[j]) / 2, (ys[i] + ys[j]) / 2);
    }
    ctx.closePath();
  }

  function draw() {
    if (!width) return;
    ctx.clearRect(0, 0, width, height);
    shape(clock);

    const halo = ctx.createRadialGradient(cx, cy, radius * 0.6, cx, cy, radius * 1.7);
    halo.addColorStop(0, rgba(c.plum, 0.28));
    halo.addColorStop(1, rgba(c.plum, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, width, height);

    trace();
    const body = ctx.createRadialGradient(cx - radius * 0.35, cy - radius * 0.4, radius * 0.05, cx, cy, radius * 1.15);
    body.addColorStop(0, rgba(mix(c.plum, c.ink, 0.25), 1));
    body.addColorStop(0.55, rgba(mix(c.plum, c.ink, 0.62), 1));
    body.addColorStop(1, rgba(mix(c.violet, c.ink, 0.55), 1));
    ctx.fillStyle = body;
    ctx.fill();

    if (bruises.length) {
      ctx.save();
      ctx.clip();
      for (const bruise of bruises) {
        const age = bruise.age;
        const grow = easeOut(Math.min(1, age / 1.1));
        const r = bruise.size * (0.25 + 0.75 * grow) * (1 + age * 0.04);
        const fadeIn = Math.min(1, age / 0.2);
        const fadeOut = age > 4 ? Math.max(0, 1 - (age - 4) / (BRUISE_LIFE - 4)) : 1;
        const alpha = 0.92 * fadeIn * fadeOut;
        const col = colorAt(age);
        const g = ctx.createRadialGradient(bruise.x, bruise.y, 0, bruise.x, bruise.y, r);
        g.addColorStop(0, rgba(mix(col, c.ink, 0.15), alpha));
        g.addColorStop(0.4, rgba(col, alpha * 0.7));
        g.addColorStop(0.75, rgba(mix(col, c.plum, 0.5), alpha * 0.25));
        g.addColorStop(1, rgba(col, 0));
        ctx.fillStyle = g;
        ctx.fillRect(bruise.x - r, bruise.y - r, r * 2, r * 2);
      }
      ctx.restore();
    }

    trace();
    const rim = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
    rim.addColorStop(0, rgba(c.violet, 0.75));
    rim.addColorStop(1, rgba(c.blue, 0.35));
    ctx.strokeStyle = rim;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function step(now) {
    frame = 0;
    const dt = Math.min(1 / 30, (now - last) / 1000 || 0);
    last = now;
    clock += dt;

    const sigma = radius * 0.32;
    for (let i = 0; i < POINTS; i++) {
      let target = 0;
      if (pointer) {
        const dx = pointer.x - xs[i];
        const dy = pointer.y - ys[i];
        const near = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
        target = -radius * 0.24 * near;
      }
      velocity[i] += (STIFFNESS * (target - offset[i]) - DAMPING * velocity[i]) * dt;
      offset[i] += velocity[i] * dt;
    }

    for (let i = bruises.length - 1; i >= 0; i--) {
      bruises[i].age += dt;
      if (bruises[i].age > BRUISE_LIFE) bruises.splice(i, 1);
    }

    draw();
    schedule();
  }

  function schedule() {
    if (frame || !visible || reduced() || document.hidden) return;
    frame = requestAnimationFrame(step);
  }

  function poke(x, y) {
    const angle = Math.atan2(y - cy, x - cx);
    for (let i = 0; i < POINTS; i++) {
      const a = (i / POINTS) * Math.PI * 2;
      const d = Math.atan2(Math.sin(a - angle), Math.cos(a - angle));
      velocity[i] -= radius * 5 * Math.exp(-(d * d) / 0.18);
    }
    const dx = x - cx;
    const dy = y - cy;
    const dist = Math.hypot(dx, dy);
    const inside = Math.min(1, (radius * 0.85) / (dist || 1));
    bruises.push({ x: cx + dx * inside, y: cy + dy * inside, size: radius * (0.5 + Math.random() * 0.25), age: reduced() ? 0.6 : 0 });
    if (bruises.length > MAX_BRUISES) bruises.shift();
    if (reduced()) draw();
    else schedule();
  }

  function local(event) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  canvas.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'mouse') pointer = local(event);
  });
  canvas.addEventListener('pointerleave', () => {
    pointer = null;
  });
  canvas.addEventListener('pointerdown', (event) => {
    const p = local(event);
    poke(p.x, p.y);
  });
  pokeButton.addEventListener('click', () => {
    const a = Math.random() * Math.PI * 2;
    const r = radius * (0.2 + Math.random() * 0.45);
    poke(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  });

  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver((entries) => {
    visible = entries[0].isIntersecting;
    schedule();
  }).observe(canvas);
  document.addEventListener('visibilitychange', schedule);
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
    draw();
    schedule();
  });

  resize();
  schedule();
}
