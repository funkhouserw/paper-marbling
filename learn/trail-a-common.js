// Shared DOM and geometry helpers for Chapters 1-4 (pure DOM + Canvas 2D, no dependencies).

export const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...kids);
  return node;
};

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Polygons are flat arrays [x0, y0, x1, y1, ...].
export function shoelace(p) {
  const n = p.length / 2;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    s += p[2 * i] * p[2 * j + 1] - p[2 * j] * p[2 * i + 1];
  }
  return Math.abs(s) / 2;
}

export function perimeter(p) {
  const n = p.length / 2;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    s += Math.hypot(p[2 * j] - p[2 * i], p[2 * j + 1] - p[2 * i + 1]);
  }
  return s;
}

export function pointInPolygon(x, y, p) {
  const n = p.length / 2;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = p[2 * i];
    const yi = p[2 * i + 1];
    const xj = p[2 * j];
    const yj = p[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function centroidOfVertices(p) {
  const n = p.length / 2;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += p[2 * i];
    sy += p[2 * i + 1];
  }
  return [sx / n, sy / n];
}

export function circlePolygon(cx, cy, R, N) {
  const p = new Float64Array(2 * N);
  for (let i = 0; i < N; i++) {
    const a = (2 * Math.PI * i) / N;
    p[2 * i] = cx + R * Math.cos(a);
    p[2 * i + 1] = cy + R * Math.sin(a);
  }
  return p;
}

// Canvas with a fixed logical size, drawn crisply on high-density screens.
export function makeCanvas(w, h, { paper = false, className = '' } = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = el('canvas', { width: Math.round(w * dpr), height: Math.round(h * dpr), className });
  canvas.style.width = '100%';
  canvas.style.height = 'auto';
  canvas.style.aspectRatio = `${w} / ${h}`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const box = el('div', { className: `canvas-box${paper ? ' paper' : ''}` }, canvas);
  const toLocal = (ev) => {
    const r = canvas.getBoundingClientRect();
    return [((ev.clientX - r.left) / Math.max(1, r.width)) * w, ((ev.clientY - r.top) / Math.max(1, r.height)) * h];
  };
  return { box, canvas, ctx, w, h, dpr, toLocal };
}

export function button(text, onClick, { primary = false } = {}) {
  const b = el('button', { type: 'button', className: `btn btn-sm${primary ? ' btn-primary' : ''}`, textContent: text });
  b.addEventListener('click', onClick);
  return b;
}

export function slider(label, { min, max, step, value, format = (v) => String(v), onInput }) {
  const input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value) });
  const out = el('strong', { textContent: format(Number(value)) });
  const wrap = el('label', { className: 'control-item' }, `${label}: `, input, out);
  input.addEventListener('input', () => {
    const v = Number(input.value);
    out.textContent = format(v);
    onInput?.(v);
  });
  return {
    wrap,
    input,
    get value() { return Number(input.value); },
    set(v) {
      input.value = String(v);
      out.textContent = format(Number(input.value));
    },
    setRange(lo, hi) {
      input.min = String(lo);
      input.max = String(hi);
      out.textContent = format(Number(input.value));
    },
  };
}

export function checkbox(label, { checked = false, onChange }) {
  const input = el('input', { type: 'checkbox', checked });
  input.addEventListener('change', () => onChange?.(input.checked));
  return { wrap: el('label', { className: 'control-item' }, input, label), input };
}

// A segmented set of mutually exclusive buttons.
export function toggleGroup(options, initial, onChange) {
  const wrap = el('div', { style: 'display:inline-flex;gap:6px;flex-wrap:wrap' });
  let current = initial;
  const btns = options.map(([id, label]) => {
    const b = el('button', { type: 'button', className: `btn btn-sm${id === current ? ' active' : ''}`, textContent: label });
    b.addEventListener('click', () => {
      current = id;
      btns.forEach((x, i) => x.classList.toggle('active', options[i][0] === current));
      onChange(id);
    });
    return b;
  });
  wrap.append(...btns);
  return {
    wrap,
    get value() { return current; },
    set(id) {
      current = id;
      btns.forEach((x, i) => x.classList.toggle('active', options[i][0] === current));
    },
  };
}

export function readoutRow(labels) {
  const row = el('div', { className: 'demo-readouts' });
  const cells = {};
  for (const [key, label] of labels) {
    const strong = el('strong', { textContent: '' });
    const node = el('div', { className: 'readout' }, `${label}: `, strong);
    row.append(node);
    cells[key] = { node, set: (html) => { strong.innerHTML = html; }, hide: (h) => { node.hidden = h; } };
  }
  return { row, cells };
}

export function demoCard(title, hint) {
  const head = el('div', { className: 'demo-head' }, el('h3', { className: 'demo-title', textContent: title }), el('p', { className: 'demo-hint', textContent: hint }));
  return el('div', { className: 'demo-card' }, head);
}

export const prefersReducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

// Run a callback each frame while the element is on screen.
export function visibleLoop(target, step) {
  let visible = true;
  let raf = 0;
  let last = 0;
  const frame = (now) => {
    raf = 0;
    if (!visible) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
    last = now;
    const keep = step(dt);
    if (keep) raf = requestAnimationFrame(frame);
    else last = 0;
  };
  const kick = () => {
    if (visible && !raf) raf = requestAnimationFrame(frame);
  };
  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible) kick();
      else last = 0;
    }).observe(target);
  }
  return kick;
}
