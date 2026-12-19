// Entry bundle for the five Background Primer pages (P1–P5).
// Dispatches on document.body.dataset.page after the shared page chrome is mounted.
// Every readout below is computed from the live state of its demo. Nothing is canned.
import { initPageChrome } from './chrome.js';

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...kids);
  return node;
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const MINUS = '\u2212';
const TWO_PI = Math.PI * 2;
const reduceMotion = typeof window !== 'undefined'
  && !!window.matchMedia
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Fixed-decimal number with a typographic minus and no "-0.00".
function num(v, d = 2, { sign = false } = {}) {
  let s = Number(v).toFixed(d);
  if (/^-0(\.0*)?$/.test(s)) s = s.slice(1);
  if (sign && Number(s) !== 0 && !s.startsWith('-')) s = `+${s}`;
  return s.replace('-', MINUS);
}

function whenVisible(node, cb) {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true);
    return;
  }
  new IntersectionObserver((entries) => cb(entries.some((e) => e.isIntersecting))).observe(node);
}

// Canvas at a fixed logical size, drawn at device resolution, scaled to its column by CSS.
function makeCanvas(W, H, { paper = false, className = '' } = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = el('canvas', { width: Math.round(W * dpr), height: Math.round(H * dpr), className });
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const box = el('div', { className: `canvas-box${paper ? ' paper' : ''}` }, canvas);
  return { canvas, ctx, box, W, H };
}

function pointerPos(canvas, ev, W, H) {
  const r = canvas.getBoundingClientRect();
  return { x: ((ev.clientX - r.left) / r.width) * W, y: ((ev.clientY - r.top) / r.height) * H };
}

function readout(label) {
  const strong = el('strong', { textContent: '–' });
  const node = el('span', { className: 'readout' }, `${label}: `, strong);
  return {
    node,
    set(text, color) {
      strong.textContent = text;
      strong.style.color = color || '';
    },
  };
}

function slider({ label, min, max, step, value, digits = 2, unit = '', onInput }) {
  const input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value) });
  const out = el('strong', {});
  const labelNode = el('span', { textContent: label });
  const show = () => { out.textContent = `${num(Number(input.value), digits)}${unit}`; };
  input.addEventListener('input', () => { show(); onInput(Number(input.value)); });
  show();
  const wrap = el('label', { className: 'control-item' }, labelNode, input, out);
  return {
    wrap,
    input,
    get value() { return Number(input.value); },
    set(v) { input.value = String(v); show(); },
    setLabel(t) { labelNode.textContent = t; },
  };
}

function checkbox(label, checked, onChange) {
  const input = el('input', { type: 'checkbox', checked });
  input.addEventListener('change', () => onChange(input.checked));
  return { wrap: el('label', { className: 'control-item' }, input, label), input };
}

function button(label, onClick, { primary = false } = {}) {
  const b = el('button', { type: 'button', className: `btn btn-sm${primary ? ' btn-primary' : ''}`, textContent: label });
  b.addEventListener('click', onClick);
  return b;
}

function toggleGroup(items, current, onPick) {
  const btns = items.map(([id, label]) => {
    const b = el('button', { type: 'button', className: `btn btn-sm${id === current ? ' active' : ''}`, textContent: label });
    b.addEventListener('click', () => onPick(id));
    return b;
  });
  return {
    btns,
    mark(id) { btns.forEach((b, k) => b.classList.toggle('active', items[k][0] === id)); },
  };
}

function drawArrowCanvas(ctx, x, y, dx, dy, { color = '#4db6ac', lw = 1.6, head = 5 } = {}) {
  const len = Math.hypot(dx, dy);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  if (len < 0.8) {
    ctx.beginPath();
    ctx.arc(x, y, 1.6, 0, TWO_PI);
    ctx.fill();
    return;
  }
  const ux = dx / len;
  const uy = dy / len;
  const hx = x + dx;
  const hy = y + dy;
  const h = Math.min(head, len * 0.6);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(hx - ux * h * 0.6, hy - uy * h * 0.6);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(hx, hy);
  ctx.lineTo(hx - ux * h - uy * h * 0.55, hy - uy * h + ux * h * 0.55);
  ctx.lineTo(hx - ux * h + uy * h * 0.55, hy - uy * h - ux * h * 0.55);
  ctx.closePath();
  ctx.fill();
}

// Prediction exercise card: predict (quick checks) → run it (buttons that set up the demo) → see why (live numbers).
function mountPredict(host, { intro, questions, runText, actions = [], why }) {
  if (!host) return;
  const card = el('div', { className: 'exercise-card' });
  card.append(el('div', { className: 'exercise-kicker', textContent: 'Prediction exercise' }));
  card.append(el('p', { innerHTML: `<b>1. Predict.</b> ${intro}` }));

  for (const q of questions) {
    const box = el('div', { style: 'margin:10px 0 14px' });
    box.append(el('p', { style: 'margin:0 0 4px', innerHTML: q.prompt }));
    const row = el('div', { className: 'quiz-options' });
    const fb = el('div', { className: 'quiz-feedback', hidden: true });
    const btns = q.options.map((label, k) => {
      const b = el('button', { type: 'button', className: 'quiz-opt', innerHTML: label });
      b.addEventListener('click', () => {
        const ans = typeof q.answer === 'function' ? q.answer() : q.answer;
        btns.forEach((x, j) => {
          x.classList.remove('correct', 'wrong');
          if (j === ans) x.classList.add('correct');
          else if (j === k) x.classList.add('wrong');
        });
        const exp = typeof q.explain === 'function' ? q.explain() : q.explain;
        fb.hidden = false;
        fb.innerHTML = k === ans
          ? `<strong style="color:var(--ok)">Yes.</strong> ${exp}`
          : `<strong style="color:var(--amber)">Not quite.</strong> ${exp}`;
      });
      return b;
    });
    row.append(...btns);
    box.append(row, fb);
    card.append(box);
  }

  card.append(el('p', { innerHTML: `<b>2. Run it.</b> ${runText}` }));
  const actionRow = el('div', { className: 'quiz-options' });
  for (const a of actions) actionRow.append(button(a.label, a.run));
  card.append(actionRow);

  card.append(el('p', { innerHTML: '<b>3. See why.</b>' }));
  const answer = el('div', { className: 'predict-answer', hidden: true });
  const showBtn = button('Show the numbers', () => {
    answer.hidden = !answer.hidden;
    if (!answer.hidden) answer.innerHTML = why();
    showBtn.textContent = answer.hidden ? 'Show the numbers' : 'Hide the numbers';
  });
  card.append(showBtn, answer);
  host.replaceChildren(card);
}

/* ------------------------------------------------------------------ */
/* P1 · Graphs, slopes and rates of change                             */
/* ------------------------------------------------------------------ */

const SLOPE_CURVES = {
  power: {
    label: 'Power-Law Growth',
    spatial: false,
    f: (t, s) => 4 * Math.pow(t / 6, s.a),
    df: (t, s) => (4 * s.a / 6) * Math.pow(t / 6, s.a - 1),
    ymin: 0,
    ymax: 4.6,
  },
  speed: {
    label: 'Speeding Up',
    spatial: false,
    f: (t) => 0.11 * t * t,
    df: (t) => 0.22 * t,
    ymin: 0,
    ymax: 4.6,
  },
  hill: {
    label: 'Rise and Fall',
    spatial: false,
    f: (t) => 3.5 * Math.sin((Math.PI * t) / 6) + 0.5,
    df: (t) => ((3.5 * Math.PI) / 6) * Math.cos((Math.PI * t) / 6),
    ymin: 0,
    ymax: 4.6,
  },
  soap: {
    label: 'Soap Concentration vs. Distance',
    spatial: true,
    f: (x) => 3.6 * Math.exp(-(x * x) / 8) + 0.2,
    df: (x) => -0.9 * x * Math.exp(-(x * x) / 8),
    ymin: 0,
    ymax: 4.2,
  },
};

function slopeWindow(st) {
  if (!st.centered) return [st.t0, Math.min(6, st.t0 + st.dt)];
  const h = Math.min(st.dt / 2, st.t0, 6 - st.t0);
  return [st.t0 - h, st.t0 + h];
}

function slopeNumbers(st) {
  const cur = SLOPE_CURVES[st.curve];
  const f = (u) => cur.f(u, st);
  const [uL, uR] = slopeWindow(st);
  const run = uR - uL;
  const rise = f(uR) - f(uL);
  const avg = run > 1e-12 ? rise / run : NaN;
  const exact = cur.df(st.t0, st);
  return { uL, uR, run, rise, avg, exact, fL: f(uL), fR: f(uR) };
}

function mountSlopes() {
  const host = document.getElementById('demo-slopes');
  if (!host) return null;

  const st = { curve: 'hill', a: 1 / 3, t0: 1.5, dt: 1.5, centered: false, tangent: false };
  const W = 640;
  const H = 440;
  const L = 58;
  const R = W - 16;
  const topY0 = 18;
  const topY1 = 238;
  const botY0 = 282;
  const botY1 = 402;
  const px = (u) => L + (u / 6) * (R - L);

  const cv = makeCanvas(W, H);
  const { ctx } = cv;

  const readouts = {
    run: readout('Run'),
    rise: readout('Rise'),
    avg: readout('Average slope (rise ÷ run)'),
    dir: readout('Downhill push direction'),
    exact: readout('Exact slope'),
    gap: readout('Gap |average − exact|'),
  };

  function slopeRange() {
    const cur = SLOPE_CURVES[st.curve];
    let lo = 0;
    let hi = 0;
    for (let t = 0.2; t <= 6.0001; t += 0.05) {
      const s = cur.df(t, st);
      lo = Math.min(lo, s);
      hi = Math.max(hi, s);
    }
    const pad = (hi - lo) * 0.1 || 0.1;
    return [lo - pad, hi + pad];
  }

  function draw() {
    const cur = SLOPE_CURVES[st.curve];
    const f = (u) => cur.f(u, st);
    const n = slopeNumbers(st);
    const [smin, smax] = slopeRange();
    const py = (v) => topY1 - ((v - cur.ymin) / (cur.ymax - cur.ymin)) * (topY1 - topY0);
    const sy = (v) => botY1 - ((v - smin) / (smax - smin)) * (botY1 - botY0);
    const xName = cur.spatial ? 'x' : 't';

    ctx.clearRect(0, 0, W, H);
    ctx.font = '11px system-ui, sans-serif';

    // Plot frames and grid
    ctx.strokeStyle = '#2d3137';
    ctx.lineWidth = 1;
    for (let k = 0; k <= 6; k++) {
      ctx.beginPath();
      ctx.moveTo(px(k), topY0);
      ctx.lineTo(px(k), topY1);
      ctx.moveTo(px(k), botY0);
      ctx.lineTo(px(k), botY1);
      ctx.stroke();
    }
    ctx.strokeStyle = '#3b4048';
    ctx.strokeRect(L, topY0, R - L, topY1 - topY0);
    ctx.strokeRect(L, botY0, R - L, botY1 - botY0);

    ctx.fillStyle = '#878e99';
    ctx.textAlign = 'center';
    for (let k = 0; k <= 6; k++) ctx.fillText(String(k), px(k), botY1 + 14);
    ctx.fillText(cur.spatial ? 'distance x (cm)' : 'time t (s)', (L + R) / 2, botY1 + 30);
    ctx.textAlign = 'right';
    for (let v = 0; v <= cur.ymax; v += 1) ctx.fillText(String(v), L - 6, py(v) + 4);
    ctx.save();
    ctx.translate(14, (topY0 + topY1) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText(cur.spatial ? 'soap C (units)' : 'distance y (m)', 0, 0);
    ctx.restore();
    ctx.save();
    ctx.translate(14, (botY0 + botY1) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText(cur.spatial ? 'slope (units/cm)' : 'slope (m/s)', 0, 0);
    ctx.restore();
    ctx.textAlign = 'right';
    ctx.fillText(num(smax, 2), L - 6, botY0 + 8);
    ctx.fillText(num(smin, 2), L - 6, botY1);
    ctx.fillStyle = '#b2b7c0';
    ctx.fillText('0', L - 6, sy(0) + 4);

    // Top curve
    ctx.strokeStyle = '#e9cf7a';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    for (let i = 0; i <= 240; i++) {
      const u = (6 * i) / 240;
      const X = px(u);
      const Y = py(f(u));
      if (i === 0) ctx.moveTo(X, Y);
      else ctx.lineTo(X, Y);
    }
    ctx.stroke();

    // Secant line, triangle, tangent (clipped to the top plot)
    ctx.save();
    ctx.beginPath();
    ctx.rect(L, topY0, R - L, topY1 - topY0);
    ctx.clip();
    if (Number.isFinite(n.avg)) {
      ctx.strokeStyle = '#4db6ac';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(px(0), py(n.fL + n.avg * (0 - n.uL)));
      ctx.lineTo(px(6), py(n.fL + n.avg * (6 - n.uL)));
      ctx.stroke();
    }
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px(n.uL), py(n.fL));
    ctx.lineTo(px(n.uR), py(n.fL));
    ctx.lineTo(px(n.uR), py(n.fR));
    ctx.stroke();
    if (st.tangent) {
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = '#a78bfa';
      ctx.lineWidth = 1.8;
      const f0 = f(st.t0);
      ctx.beginPath();
      ctx.moveTo(px(0), py(f0 + n.exact * (0 - st.t0)));
      ctx.lineTo(px(6), py(f0 + n.exact * (6 - st.t0)));
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Window end markers and probe
    ctx.fillStyle = '#f59e0b';
    for (const [u, v] of [[n.uL, n.fL], [n.uR, n.fR]]) {
      ctx.beginPath();
      ctx.arc(px(u), py(v), 4, 0, TWO_PI);
      ctx.fill();
    }
    ctx.fillStyle = '#878e99';
    ctx.textAlign = 'left';
    ctx.fillText(`run ${num(n.run, 2)}`, px((n.uL + n.uR) / 2) - 16, Math.min(topY1 - 4, py(n.fL) + 14));
    ctx.fillText(`rise ${num(n.rise, 2)}`, px(n.uR) + 6, py((n.fL + n.fR) / 2) + 4);
    ctx.strokeStyle = '#e6e8eb';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(px(st.t0), py(f(st.t0)), 7, 0, TWO_PI);
    ctx.stroke();
    ctx.fillStyle = '#e6e8eb';
    ctx.textAlign = 'center';
    ctx.fillText(`${xName}₀`, px(st.t0), topY0 - 5 < 10 ? 12 : topY0 + 12);

    // Bottom slope graph
    ctx.strokeStyle = '#4b5563';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(L, sy(0));
    ctx.lineTo(R, sy(0));
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(L, botY0, R - L, botY1 - botY0);
    ctx.clip();
    if (st.tangent) {
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = '#a78bfa';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= 240; i++) {
        const u = (6 * i) / 240;
        if (u < 0.2) continue;
        const X = px(u);
        const Y = sy(cur.df(u, st));
        if (!started) { ctx.moveTo(X, Y); started = true; } else ctx.lineTo(X, Y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = '#4db6ac';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i <= 240; i++) {
      const u = (6 * i) / 240;
      let a;
      let b;
      if (st.centered) {
        const h = Math.min(st.dt / 2, u, 6 - u);
        a = u - h;
        b = u + h;
      } else {
        a = u;
        b = u + st.dt;
      }
      if (b > 6 + 1e-9 || b - a < 1e-9) { pen = false; continue; }
      const m = (f(b) - f(a)) / (b - a);
      const X = px(u);
      const Y = sy(m);
      if (!pen) { ctx.moveTo(X, Y); pen = true; } else ctx.lineTo(X, Y);
    }
    ctx.stroke();
    ctx.restore();

    if (Number.isFinite(n.avg)) {
      ctx.fillStyle = '#4db6ac';
      ctx.beginPath();
      ctx.arc(px(st.t0), sy(n.avg), 5, 0, TWO_PI);
      ctx.fill();
    }
    if (st.tangent) {
      ctx.strokeStyle = '#a78bfa';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px(st.t0), sy(n.exact), 8, 0, TWO_PI);
      ctx.stroke();
    }
    ctx.fillStyle = '#878e99';
    ctx.textAlign = 'left';
    ctx.fillText(st.tangent ? 'teal: average slope in your window · dashed: exact slope' : 'teal: average slope in your window, at every position', L + 6, botY0 - 6);
  }

  function update() {
    const cur = SLOPE_CURVES[st.curve];
    const n = slopeNumbers(st);
    const sp = cur.spatial;
    const dist = sp ? ' cm' : ' s';
    const yu = sp ? ' soap units' : ' m';
    const su = sp ? ' units/cm' : ' m/s';
    readouts.run.node.firstChild.textContent = sp ? 'Run (Δx): ' : 'Run (Δt): ';
    readouts.rise.node.firstChild.textContent = sp ? 'Change (ΔC): ' : 'Rise (Δy): ';
    readouts.run.set(num(n.run, 2) + dist);
    readouts.rise.set(num(n.rise, 3) + yu);
    readouts.avg.set(num(n.avg, 3) + su);
    if (sp) {
      const m = n.avg;
      readouts.dir.set(m < -0.001 ? '→ right' : m > 0.001 ? '← left' : '— (flat)');
    }
    readouts.dir.node.hidden = !sp;
    readouts.exact.node.hidden = !st.tangent;
    readouts.gap.node.hidden = !st.tangent;
    if (st.tangent) {
      readouts.exact.set(num(n.exact, 3) + su);
      readouts.gap.set(num(Math.abs(n.avg - n.exact), 4) + su);
    }
    t0Slider.setLabel(sp ? 'Probe position x₀: ' : 'Probe time t₀: ');
    dtSlider.setLabel(sp ? 'Window width Δx: ' : 'Window width Δt: ');
    t0Slider.wrap.querySelector('strong').textContent = num(st.t0, 2) + dist;
    dtSlider.wrap.querySelector('strong').textContent = num(st.dt, 2) + dist;
    expRow.hidden = st.curve !== 'power';
    draw();
  }

  const t0Slider = slider({ label: 'Probe time t₀: ', min: 0.2, max: 3.5, step: 0.05, value: st.t0, unit: ' s', onInput: (v) => { st.t0 = v; update(); } });
  const dtSlider = slider({ label: 'Window width Δt: ', min: 0.02, max: 2.5, step: 0.02, value: st.dt, unit: ' s', onInput: (v) => { st.dt = v; update(); } });
  const centered = checkbox('Centered window', st.centered, (c) => { st.centered = c; update(); });
  const tangent = checkbox('Show tangent line and exact slope', st.tangent, (c) => { st.tangent = c; update(); });

  const curveGroup = toggleGroup(
    Object.entries(SLOPE_CURVES).map(([id, c]) => [id, c.label]),
    st.curve,
    (id) => { st.curve = id; curveGroup.mark(id); update(); },
  );
  const expItems = [[0.25, 'a = 1/4'], [1 / 3, 'a = 1/3'], [0.5, 'a = 1/2'], [1, 'a = 1']];
  const expGroup = toggleGroup(expItems, 1 / 3, (id) => { st.a = id; expGroup.mark(id); update(); });
  const expRow = el('div', { className: 'demo-controls' }, el('span', { className: 'control-item', textContent: 'Exponent:' }), ...expGroup.btns);

  const curveRow = el('div', { className: 'demo-controls' }, ...curveGroup.btns);
  const sliderRow = el('div', { className: 'demo-controls' }, t0Slider.wrap, dtSlider.wrap, centered.wrap, tangent.wrap);
  const readRow = el('div', { className: 'demo-readouts' }, ...Object.values(readouts).map((r) => r.node));

  host.replaceChildren(cv.box, curveRow, expRow, sliderRow, readRow);
  update();

  return {
    state: st,
    numbers: (override = {}) => slopeNumbers({ ...st, ...override }),
    apply(next) {
      Object.assign(st, next);
      curveGroup.mark(st.curve);
      expGroup.mark(st.a);
      t0Slider.set(st.t0);
      dtSlider.set(st.dt);
      centered.input.checked = st.centered;
      tangent.input.checked = st.tangent;
      update();
    },
  };
}

function setupSlopesPrediction(demo) {
  const host = document.getElementById('predict-slopes');
  if (!host || !demo) return;
  const base = { curve: 'hill', t0: 3, centered: false };
  const big = () => demo.numbers({ ...base, dt: 1.5 });
  const small = () => demo.numbers({ ...base, dt: 0.02 });
  const ctr = () => demo.numbers({ ...base, dt: 1.5, centered: true });
  mountPredict(host, {
    intro: 'Choose <i>Rise and Fall</i>, leave <i>Centered window</i> off, and put the probe at t₀ = 3.00 s, the top of the hill. The window is Δt = 1.50 s.',
    questions: [
      {
        prompt: 'Will the average slope over that 1.50 s window be positive, zero, or negative?',
        options: ['Positive', 'Zero', 'Negative'],
        answer: () => { const m = big().avg; return m > 0.0005 ? 0 : m < -0.0005 ? 2 : 1; },
        explain: () => `The window starts at the crest and ends on the way down, so the average slope is ${num(big().avg, 3)} m/s.`,
      },
      {
        prompt: 'Now shrink Δt to 0.02 s. Does the average slope reach 0.000 exactly, or stay slightly negative?',
        options: ['Reaches 0.000', 'Stays slightly negative'],
        answer: () => (Math.abs(small().avg) < 0.0005 ? 0 : 1),
        explain: () => `At Δt = 0.02 s it reads ${num(small().avg, 3)} m/s. The forward window still steps a little past the crest.`,
      },
      {
        prompt: 'Switch on <i>Centered window</i> at t₀ = 3.00 s with Δt = 1.50 s. What does the average slope read?',
        options: ['About −0.68 m/s', 'Exactly 0.000 m/s', 'About +0.68 m/s'],
        answer: () => { const m = ctr().avg; return Math.abs(m) < 0.0005 ? 1 : m < 0 ? 0 : 2; },
        explain: () => `The hill is symmetric about t = 3, so a window centred there has equal height at both ends: slope ${num(ctr().avg, 3)} m/s.`,
      },
    ],
    runText: 'Set up the probe, drag Δt down to 0.02, then switch on the tangent line and finally the centered window.',
    actions: [
      { label: 'Set up: hill, t₀ = 3.00, Δt = 1.50', run: () => demo.apply({ curve: 'hill', t0: 3, dt: 1.5, centered: false, tangent: false }) },
      { label: 'Shrink Δt to 0.02', run: () => demo.apply({ dt: 0.02 }) },
      { label: 'Show tangent and exact slope', run: () => demo.apply({ tangent: true }) },
      { label: 'Centered window, Δt = 1.50', run: () => demo.apply({ centered: true, dt: 1.5 }) },
    ],
    why: () => {
      const a = big();
      const b = small();
      const c = ctr();
      return `At t₀ = 3.00 s the curve sits at its peak, <b>${num(a.fL, 3)} m</b>. A forward window of 1.50 s reaches <b>${num(a.fR, 3)} m</b> at t = 4.50 s, so the average slope is (${num(a.fR, 3)} ${MINUS} ${num(a.fL, 3)}) ÷ 1.50 = <b>${num(a.avg, 3)} m/s</b>. `
        + `Shrinking the forward window to 0.02 s gives <b>${num(b.avg, 3)} m/s</b>, much closer to the exact slope of <b>${num(b.exact, 3)} m/s</b> but still a little negative. `
        + `The centered window reads <b>${num(c.avg, 3)} m/s</b> straight away because the two sides of the hill cancel.`;
    },
  });
}

/* ------------------------------------------------------------------ */
/* P2 · Vectors and flow fields                                        */
/* ------------------------------------------------------------------ */

const SWIRL_R0 = 0.65;

function flowVelocity(preset, A, B, x, y) {
  if (preset === 0) return [A, B];
  if (preset === 1) {
    const Lw = 0.35 + 0.45 * clamp((B + 1.5) / 3, 0, 1);
    return [A * Math.exp(-(y * y) / (2 * Lw * Lw)), 0];
  }
  const d = x * x + y * y + SWIRL_R0 * SWIRL_R0;
  return [(-A * y) / d + B, (A * x) / d];
}

// Calm points of the swirl preset sit on x = 0 where B·y² − A·y + B·r0² = 0.
function swirlCalmPoints(A, B) {
  if (Math.abs(A) < 1e-9) return [];
  if (Math.abs(B) < 1e-9) return [{ y: 0, kind: 'eye' }];
  const disc = A * A - 4 * B * B * SWIRL_R0 * SWIRL_R0;
  if (disc < 0) return [];
  const root = Math.sqrt(disc);
  const ys = disc === 0 ? [A / (2 * B)] : [(A - root) / (2 * B), (A + root) / (2 * B)];
  return ys.map((y) => ({ y, kind: y * y < SWIRL_R0 * SWIRL_R0 ? 'eye' : 'saddle' }));
}

function mountField() {
  const host = document.getElementById('demo-field');
  if (!host) return null;

  const W = 440;
  const H = 440;
  const st = { preset: 2, A: 1.4, B: 0, paused: reduceMotion, probe: { x: 0, y: 1 }, specks: [], calm: false };
  const toPx = (x) => ((x + 2) / 4) * W;
  const toPy = (y) => ((2 - y) / 4) * H;
  const fromPx = (p) => ({ x: (p.x / W) * 4 - 2, y: 2 - (p.y / H) * 4 });
  const vel = (x, y) => flowVelocity(st.preset, st.A, st.B, x, y);

  const cv = makeCanvas(W, H, { className: 'touch-tap' });
  const { ctx, canvas } = cv;

  const ro = {
    pos: readout('Position (x, y)'),
    comp: readout('Components (vx, vy)'),
    speed: readout('Speed |v| = √(vx² + vy²)'),
    head: readout('Heading angle'),
  };

  function dropSpeck(x, y) {
    st.specks.push({ x, y, trail: [{ x, y, brk: true }] });
    if (st.specks.length > 80) st.specks.shift();
  }

  function advect(dtReal) {
    const dt = Math.min(dtReal, 0.03);
    const sub = dt / 5;
    for (const s of st.specks) {
      let wrapped = false;
      for (let k = 0; k < 5; k++) {
        const [v1x, v1y] = vel(s.x, s.y);
        const mx = s.x + 0.5 * v1x * sub;
        const my = s.y + 0.5 * v1y * sub;
        const [v2x, v2y] = vel(mx, my);
        s.x += v2x * sub;
        s.y += v2y * sub;
        if (s.x > 2) { s.x -= 4; wrapped = true; }
        if (s.x < -2) { s.x += 4; wrapped = true; }
        if (s.y > 2) { s.y -= 4; wrapped = true; }
        if (s.y < -2) { s.y += 4; wrapped = true; }
      }
      s.trail.push({ x: s.x, y: s.y, brk: wrapped });
      if (s.trail.length > 60) s.trail.shift();
    }
  }

  function updateReadouts() {
    const { x, y } = st.probe;
    const [vx, vy] = vel(x, y);
    const sp = Math.hypot(vx, vy);
    ro.pos.set(`(${num(x, 2)}, ${num(y, 2)})`);
    ro.comp.set(`(${num(vx, 2)}, ${num(vy, 2)})`);
    ro.speed.set(num(sp, 2));
    ro.head.set(sp < 1e-4 ? '— (calm)' : `${num((Math.atan2(vy, vx) * 180) / Math.PI, 0)}°`);
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, W, H);

    // Axes
    ctx.strokeStyle = '#1f242b';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(toPx(0), 0);
    ctx.lineTo(toPx(0), H);
    ctx.moveTo(0, toPy(0));
    ctx.lineTo(W, toPy(0));
    ctx.stroke();
    ctx.fillStyle = '#5b626d';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('+y', toPx(0) + 5, 12);
    ctx.textAlign = 'right';
    ctx.fillText('+x', W - 5, toPy(0) - 5);

    // 11 × 11 arrow grid
    const cap = (0.32 / 4) * W;
    for (let j = 0; j < 11; j++) {
      for (let i = 0; i < 11; i++) {
        const gx = -1.8 + 0.36 * i;
        const gy = -1.8 + 0.36 * j;
        const [vx, vy] = vel(gx, gy);
        const sp = Math.hypot(vx, vy);
        const len = Math.min(sp / 2.5, 1) * cap;
        const color = sp > 2.5 ? '#f59e0b' : '#4db6ac';
        if (sp < 1e-9) drawArrowCanvas(ctx, toPx(gx), toPy(gy), 0, 0, { color: '#3b4048' });
        else drawArrowCanvas(ctx, toPx(gx), toPy(gy), (vx / sp) * len, (-vy / sp) * len, { color, lw: 1.5, head: 5 });
      }
    }

    // Calm points
    if (st.calm && st.preset === 2) {
      ctx.font = '600 11px system-ui, sans-serif';
      for (const c of swirlCalmPoints(st.A, st.B)) {
        const X = toPx(0);
        const Y = toPy(c.y);
        ctx.strokeStyle = c.kind === 'eye' ? '#34d399' : '#f87171';
        ctx.lineWidth = 2;
        ctx.beginPath();
        if (c.kind === 'eye') ctx.arc(X, Y, 8, 0, TWO_PI);
        else { ctx.moveTo(X - 7, Y - 7); ctx.lineTo(X + 7, Y + 7); ctx.moveTo(X + 7, Y - 7); ctx.lineTo(X - 7, Y + 7); }
        ctx.stroke();
        ctx.fillStyle = ctx.strokeStyle;
        ctx.textAlign = 'left';
        ctx.fillText(`${c.kind} (y = ${num(c.y, 2)})`, X + 12, Y + 4);
      }
    }

    // Specks with trails
    for (const s of st.specks) {
      ctx.lineWidth = 1.6;
      let open = false;
      ctx.strokeStyle = 'rgba(233,207,122,0.55)';
      ctx.beginPath();
      for (const p of s.trail) {
        if (p.brk || !open) { ctx.moveTo(toPx(p.x), toPy(p.y)); open = true; } else ctx.lineTo(toPx(p.x), toPy(p.y));
      }
      ctx.stroke();
      ctx.fillStyle = '#e9cf7a';
      ctx.beginPath();
      ctx.arc(toPx(s.x), toPy(s.y), 3.6, 0, TWO_PI);
      ctx.fill();
    }

    // Probe: arrow with its horizontal and vertical legs
    const { x: qx, y: qy } = st.probe;
    const [pvx, pvy] = vel(qx, qy);
    const sc = ((0.32 / 4) * W * 2.2) / 2.5;
    const dx = clamp(pvx, -2.5, 2.5) * sc;
    const dy = -clamp(pvy, -2.5, 2.5) * sc;
    const X0 = toPx(qx);
    const Y0 = toPy(qy);
    ctx.setLineDash([4, 3]);
    drawArrowCanvas(ctx, X0, Y0, dx, 0, { color: '#f87171', lw: 1.6, head: 6 });
    drawArrowCanvas(ctx, X0 + dx, Y0, 0, dy, { color: '#60a5fa', lw: 1.6, head: 6 });
    ctx.setLineDash([]);
    drawArrowCanvas(ctx, X0, Y0, dx, dy, { color: '#e6e8eb', lw: 2.6, head: 9 });
    ctx.fillStyle = '#e6e8eb';
    ctx.beginPath();
    ctx.arc(X0, Y0, 3, 0, TWO_PI);
    ctx.fill();
    ctx.strokeStyle = 'rgba(230,232,235,0.5)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(X0, Y0, 9, 0, TWO_PI);
    ctx.stroke();
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f87171';
    ctx.fillText('vx', X0 + dx / 2 - 6, Y0 - 5);
    ctx.fillStyle = '#60a5fa';
    ctx.fillText('vy', X0 + dx + 5, Y0 + dy / 2 + 4);

    updateReadouts();
  }

  let visible = false;
  let raf = 0;
  let last = 0;
  function frame(ts) {
    raf = 0;
    if (!visible) { last = 0; return; }
    const dtReal = last ? Math.min((ts - last) / 1000, 0.03) : 0.016;
    last = ts;
    if (!st.paused) advect(dtReal);
    draw();
    raf = requestAnimationFrame(frame);
  }
  whenVisible(canvas, (v) => { visible = v; if (v && !raf) raf = requestAnimationFrame(frame); });

  canvas.addEventListener('pointermove', (ev) => {
    st.probe = fromPx(pointerPos(canvas, ev, W, H));
    if (!raf) draw();
  });
  canvas.addEventListener('click', (ev) => {
    const p = fromPx(pointerPos(canvas, ev, W, H));
    st.probe = p;
    dropSpeck(p.x, p.y);
    if (!raf) draw();
  });

  const presetItems = [[0, 'Uniform + Crosswind'], [1, 'Drag Strip (Shear)'], [2, 'Swirl (Vortex)']];
  const presetGroup = toggleGroup(presetItems, st.preset, (id) => setPreset(id));
  const aSlider = slider({ label: 'Strength A: ', min: -2, max: 2, step: 0.1, value: st.A, digits: 1, onInput: (v) => { st.A = v; draw(); } });
  const bSlider = slider({ label: 'Cross-flow B: ', min: -1.5, max: 1.5, step: 0.1, value: st.B, digits: 1, onInput: (v) => { st.B = v; relabel(); draw(); } });
  const calmBox = checkbox('Mark calm points', st.calm, (c) => { st.calm = c; draw(); });

  function relabel() {
    if (st.preset === 0) bSlider.setLabel('Crosswind B (vertical): ');
    else if (st.preset === 1) {
      const Lw = 0.35 + 0.45 * clamp((st.B + 1.5) / 3, 0, 1);
      bSlider.setLabel(`Strip width control B (half-width L = ${num(Lw, 2)}): `);
    } else bSlider.setLabel('Cross-flow B (rightward): ');
    calmBox.wrap.hidden = st.preset !== 2;
  }

  function setPreset(id) {
    st.preset = id;
    presetGroup.mark(id);
    relabel();
    draw();
  }

  const pauseBtn = button(st.paused ? 'Play' : 'Pause', () => {
    st.paused = !st.paused;
    pauseBtn.textContent = st.paused ? 'Play' : 'Pause';
  });
  const dropBtn = button('Drop speck (or click canvas)', () => {
    dropSpeck(-1.6 + Math.random() * 3.2, -1.6 + Math.random() * 3.2);
    draw();
  }, { primary: true });
  const clearBtn = button('Clear specks', () => { st.specks.length = 0; draw(); });

  const presetRow = el('div', { className: 'demo-controls' }, ...presetGroup.btns);
  const sliderRow = el('div', { className: 'demo-controls' }, aSlider.wrap, bSlider.wrap, calmBox.wrap);
  const btnRow = el('div', { className: 'demo-controls' }, dropBtn, clearBtn, pauseBtn);
  const readRow = el('div', { className: 'demo-readouts' }, ...Object.values(ro).map((r) => r.node));

  host.replaceChildren(cv.box, presetRow, sliderRow, btnRow, readRow);
  for (const [x, y] of [[-1.5, -1.0], [-0.8, 0.5], [1.0, 1.3]]) dropSpeck(x, y);
  relabel();
  draw();

  return {
    state: st,
    velocity: (preset, A, B, x, y) => flowVelocity(preset, A, B, x, y),
    setProbe(x, y) { st.probe = { x, y }; draw(); },
    apply({ preset, A, B }) {
      if (preset !== undefined) { st.preset = preset; presetGroup.mark(preset); }
      if (A !== undefined) { st.A = A; aSlider.set(A); }
      if (B !== undefined) { st.B = B; bSlider.set(B); }
      relabel();
      draw();
    },
    drop(x, y) { dropSpeck(x, y); draw(); },
    clear() { st.specks.length = 0; draw(); },
  };
}

function setupFieldPrediction(demo) {
  const host = document.getElementById('predict-field');
  if (!host || !demo) return;
  const v = (B, x, y) => demo.velocity(2, 1.4, B, x, y);
  const calm = () => swirlCalmPoints(1.4, 1.0).sort((p, q) => p.y - q.y);
  mountPredict(host, {
    intro: 'Switch to <i>Swirl (Vortex)</i> with A = 1.4 and B = 0.0, then put the probe at (0, 1), directly above the centre.',
    questions: [
      {
        prompt: 'At (0, 1) the arrow points…',
        options: ['Left', 'Right', 'Up', 'Down'],
        answer: () => { const [vx, vy] = v(0, 0, 1); return Math.abs(vx) > Math.abs(vy) ? (vx < 0 ? 0 : 1) : (vy > 0 ? 2 : 3); },
        explain: () => `The velocity there is (${num(v(0, 0, 1)[0], 2)}, ${num(v(0, 0, 1)[1], 2)}). Above the centre of a counter-clockwise swirl the water runs left.`,
      },
      {
        prompt: 'At (0, −1), directly below the centre, the arrow points…',
        options: ['Left', 'Right', 'Up', 'Down'],
        answer: () => { const [vx, vy] = v(0, 0, -1); return Math.abs(vx) > Math.abs(vy) ? (vx < 0 ? 0 : 1) : (vy > 0 ? 2 : 3); },
        explain: () => `The velocity there is (${num(v(0, 0, -1)[0], 2)}, ${num(v(0, 0, -1)[1], 2)}): the same speed, opposite direction.`,
      },
      {
        prompt: 'Now set cross-flow B = 1.0, a steady rightward breeze. The calm eye of the swirl moves…',
        options: ['Up', 'Down', 'It stays at the origin'],
        answer: () => (calm()[0].y > 0.01 ? 0 : calm()[0].y < -0.01 ? 1 : 2),
        explain: () => `The breeze cancels the leftward flow above the centre, so the eye shifts to y ≈ ${num(calm()[0].y, 2)}.`,
      },
      {
        prompt: 'A speck dropped just above the upper calm point (near y = 1.0) will…',
        options: ['Circle the eye in a closed loop', 'Peel away and drift off to the right', 'Sit still'],
        answer: 1,
        explain: () => `That upper point (y ≈ ${num(calm()[1].y, 2)}) is a saddle. Water slows to zero there, but a speck just above it is carried away by the breeze.`,
      },
    ],
    runText: 'Use the buttons to move the probe, add the breeze, and drop specks next to each calm point. Tick <i>Mark calm points</i> afterwards to check yourself.',
    actions: [
      { label: 'Swirl, A = 1.4, B = 0, probe (0, 1)', run: () => { demo.apply({ preset: 2, A: 1.4, B: 0 }); demo.clear(); demo.setProbe(0, 1); } },
      { label: 'Probe (0, −1)', run: () => demo.setProbe(0, -1) },
      { label: 'Add breeze B = 1.0 and drop two specks', run: () => { demo.apply({ preset: 2, A: 1.4, B: 1.0 }); demo.clear(); demo.drop(0.12, 0.44); demo.drop(0.0, 1.02); } },
    ],
    why: () => {
      const [a] = v(0, 0, 1);
      const [b] = v(0, 0, -1);
      const [lo, hi] = calm();
      const d = (y) => y * y + SWIRL_R0 * SWIRL_R0;
      return `At (0, 1) with B = 0, vx = ${MINUS}1.4 × 1 ÷ (1 + 0.65²) = <b>${num(a, 2)}</b> (left). At (0, ${MINUS}1), vx = <b>${num(b, 2)}</b> (right). `
        + `With B = 1.0 the swirl and the breeze cancel where 1.4 y ÷ (y² + 0.65²) = 1, which has two solutions on the vertical axis. `
        + `The inner one, y ≈ <b>${num(lo.y, 2)}</b> (check: 1.4 × ${num(lo.y, 2)} ÷ ${num(d(lo.y), 3)} = ${num((1.4 * lo.y) / d(lo.y), 2)}), is the shifted eye: nearby specks loop around it. `
        + `The outer one, y ≈ <b>${num(hi.y, 2)}</b>, is a saddle: nearby specks peel apart and the ones above it drift off to the right.`;
    },
  });
}

/* ------------------------------------------------------------------ */
/* P3 · Grids, neighbours and averages                                 */
/* ------------------------------------------------------------------ */

const GN = 15;
const gidx = (i, j) => j * GN + i;

function gridPreset(kind) {
  const g = new Float64Array(GN * GN);
  if (kind === 'hot') g[gidx(7, 7)] = 100;
  else if (kind === 'half') {
    for (let j = 0; j < GN; j++) {
      for (let i = 0; i < GN; i++) g[gidx(i, j)] = i < 7 ? 100 : i === 7 ? 50 : 0;
    }
  } else if (kind === 'checker') {
    for (let j = 5; j <= 9; j++) {
      for (let i = 5; i <= 9; i++) g[gidx(i, j)] = (i + j) % 2 === 0 ? 100 : 0;
    }
  } else if (kind === 'pinned') {
    for (let j = 0; j < GN; j++) g[gidx(0, j)] = 100;
  }
  return g;
}

function gridNeighbours(g, i, j) {
  return {
    L: g[gidx(Math.max(0, i - 1), j)],
    R: g[gidx(Math.min(GN - 1, i + 1), j)],
    U: g[gidx(i, Math.max(0, j - 1))],
    D: g[gidx(i, Math.min(GN - 1, j + 1))],
  };
}

function gridAvg4(g, i, j) {
  const n = gridNeighbours(g, i, j);
  return (n.L + n.R + n.U + n.D) / 4;
}

// Read the current grid, write a new one, hand it back.
function stepGrid(g, alpha, pinned) {
  const next = new Float64Array(g.length);
  for (let j = 0; j < GN; j++) {
    for (let i = 0; i < GN; i++) {
      const me = g[gidx(i, j)];
      next[gidx(i, j)] = (1 - alpha) * me + alpha * gridAvg4(g, i, j);
    }
  }
  if (pinned) {
    for (let j = 0; j < GN; j++) {
      next[gidx(0, j)] = 100;
      next[gidx(GN - 1, j)] = 0;
    }
  }
  return next;
}

function heatColor(u) {
  const stops = [[0, [38, 46, 60]], [50, [245, 158, 11]], [100, [255, 228, 176]]];
  const v = clamp(u, 0, 100);
  const k = v <= 50 ? 0 : 1;
  const [v0, c0] = stops[k];
  const [v1, c1] = stops[k + 1];
  const f = (v - v0) / (v1 - v0);
  return `rgb(${c0.map((c, m) => Math.round(c + (c1[m] - c) * f)).join(',')})`;
}

function mountGridLab() {
  const host = document.getElementById('demo-grid');
  if (!host) return null;

  const CELL = 36;
  const S = GN * CELL;
  const st = {
    kind: 'hot',
    grid: gridPreset('hot'),
    pinned: false,
    alpha: 0.4,
    steps: 0,
    mode: 'inspect',
    brush: 'hot',
    numbers: 'near',
    sel: { i: 7, j: 7 },
    hover: null,
    running: false,
    timer: 0,
    rate: 6,
  };

  const cv = makeCanvas(S, S, { className: 'touch-tap' });
  const { ctx, canvas } = cv;

  const ro = {
    step: readout('Step count'),
    me: readout('Selected cell (me)'),
    avg: readout('4-neighbour average (avg₄)'),
    diff: readout('Neighbour difference (avg₄ − me)'),
    next: readout('Next value'),
    peak: readout('Peak cell value'),
    total: readout('Total grid sum'),
    worst: readout('Largest |avg₄ − me| inside'),
  };
  const arith = el('div', { className: 'math-block', style: 'text-align:left;font-size:14px;line-height:1.7;min-height:7.5em' });

  const inspected = () => st.hover || st.sel;

  function cellOf(ev) {
    const p = pointerPos(canvas, ev, S, S);
    const i = Math.floor(p.x / CELL);
    const j = Math.floor(p.y / CELL);
    return i >= 0 && j >= 0 && i < GN && j < GN ? { i, j } : null;
  }

  function neighbourCells(i, j) {
    return [
      ['L', Math.max(0, i - 1), j, i - 1 < 0],
      ['R', Math.min(GN - 1, i + 1), j, i + 1 > GN - 1],
      ['U', i, Math.max(0, j - 1), j - 1 < 0],
      ['D', i, Math.min(GN - 1, j + 1), j + 1 > GN - 1],
    ];
  }

  function draw() {
    const g = st.grid;
    ctx.clearRect(0, 0, S, S);
    const { i: ci, j: cj } = inspected();
    const near = new Set(neighbourCells(ci, cj).map(([, a, b]) => gidx(a, b)));
    ctx.font = '600 11px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let j = 0; j < GN; j++) {
      for (let i = 0; i < GN; i++) {
        const u = g[gidx(i, j)];
        ctx.fillStyle = heatColor(u);
        ctx.fillRect(i * CELL + 1, j * CELL + 1, CELL - 2, CELL - 2);
        const isCentre = i === ci && j === cj;
        const isNear = near.has(gidx(i, j)) && !isCentre;
        const showNum = st.numbers === 'all' || (st.numbers === 'near' && (isCentre || isNear));
        if (showNum) {
          ctx.fillStyle = u > 55 ? '#14171c' : '#e6e8eb';
          ctx.fillText(String(Math.round(u)), i * CELL + CELL / 2, j * CELL + CELL / 2 + 1);
        }
      }
    }
    // Board walls
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#6b7280';
    ctx.strokeRect(1.5, 1.5, S - 3, S - 3);
    if (st.pinned) {
      ctx.strokeStyle = '#f59e0b';
      ctx.beginPath();
      ctx.moveTo(1.5, 0);
      ctx.lineTo(1.5, S);
      ctx.stroke();
      ctx.strokeStyle = '#60a5fa';
      ctx.beginPath();
      ctx.moveTo(S - 1.5, 0);
      ctx.lineTo(S - 1.5, S);
      ctx.stroke();
    }
    // Inspector outlines
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#4db6ac';
    for (const [, a, b] of neighbourCells(ci, cj)) ctx.strokeRect(a * CELL + 2, b * CELL + 2, CELL - 4, CELL - 4);
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#d4af37';
    ctx.strokeRect(ci * CELL + 2, cj * CELL + 2, CELL - 4, CELL - 4);
    ctx.textBaseline = 'alphabetic';
  }

  function update() {
    const g = st.grid;
    const { i, j } = inspected();
    const me = g[gidx(i, j)];
    const n = gridNeighbours(g, i, j);
    const avg = (n.L + n.R + n.U + n.D) / 4;
    const diff = avg - me;
    const held = st.pinned && (i === 0 || i === GN - 1);
    const next = held ? me : (1 - st.alpha) * me + st.alpha * avg;
    let peak = -Infinity;
    let total = 0;
    let worst = 0;
    for (let b = 0; b < GN; b++) {
      for (let a = 0; a < GN; a++) {
        const u = g[gidx(a, b)];
        peak = Math.max(peak, u);
        total += u;
        if (!(st.pinned && (a === 0 || a === GN - 1))) worst = Math.max(worst, Math.abs(gridAvg4(g, a, b) - u));
      }
    }
    ro.step.set(String(st.steps));
    ro.me.set(`${num(me, 2)} at (${i}, ${j})`);
    ro.avg.set(num(avg, 2));
    ro.diff.set(`${num(diff, 2, { sign: true })} (${Math.abs(diff) < 0.005 ? 'flush' : diff < 0 ? 'above neighbours' : 'below neighbours'})`);
    ro.next.set(held ? `${num(next, 2)} (held)` : num(next, 2));
    ro.peak.set(num(peak, 2));
    ro.total.set(`${num(total, 1)} ${st.pinned ? '(open edges)' : '(conserved)'}`);
    ro.worst.set(num(worst, 3));

    const tag = (name, v, wall) => `${name} = ${num(v, 2)}${wall ? ' (wall: mirrors me)' : ''}`;
    const cells = neighbourCells(i, j);
    const wallOf = (k) => cells.find(([nm]) => nm === k)[3];
    arith.innerHTML = [
      `<b>Cell (${i}, ${j})</b>: me = ${num(me, 2)}`,
      `${tag('Left', n.L, wallOf('L'))} · ${tag('Right', n.R, wallOf('R'))} · ${tag('Up', n.U, wallOf('U'))} · ${tag('Down', n.D, wallOf('D'))}`,
      `avg₄ = (${num(n.L, 2)} + ${num(n.R, 2)} + ${num(n.U, 2)} + ${num(n.D, 2)}) ÷ 4 = <b>${num(avg, 2)}</b>`,
      `avg₄ − me = ${num(avg, 2)} − ${num(me, 2)} = <b>${num(diff, 2)}</b>`,
      held
        ? `This cell is pinned, so it stays at <b>${num(me, 2)}</b>.`
        : `Next = (1 − α)·me + α·avg₄ = ${num(1 - st.alpha, 2)} × ${num(me, 2)} + ${num(st.alpha, 2)} × ${num(avg, 2)} = <b>${num(next, 2)}</b>`,
    ].join('<br>');
    draw();
  }

  function loadPreset(kind) {
    stopRun();
    st.kind = kind;
    st.grid = gridPreset(kind);
    st.pinned = kind === 'pinned';
    st.steps = 0;
    presetGroup.mark(kind);
    update();
  }

  function doStep(count = 1) {
    for (let k = 0; k < count; k++) {
      st.grid = stepGrid(st.grid, st.alpha, st.pinned);
      st.steps += 1;
    }
    update();
  }

  function stopRun() {
    st.running = false;
    if (st.timer) clearInterval(st.timer);
    st.timer = 0;
    if (runBtn) runBtn.textContent = 'Run';
  }

  function paint(cell, cold) {
    if (!cell) return;
    if (st.pinned && (cell.i === 0 || cell.i === GN - 1)) return;
    st.grid[gidx(cell.i, cell.j)] = cold ? 0 : 100;
    st.sel = cell;
  }

  let painting = false;
  let coldStroke = false;
  canvas.addEventListener('pointerdown', (ev) => {
    const cell = cellOf(ev);
    if (!cell) return;
    if (st.mode === 'paint') {
      painting = true;
      coldStroke = ev.shiftKey || ev.button === 2 || st.brush === 'cold';
      canvas.setPointerCapture?.(ev.pointerId);
      paint(cell, coldStroke);
    } else {
      st.sel = cell;
    }
    update();
  });
  canvas.addEventListener('pointermove', (ev) => {
    const cell = cellOf(ev);
    st.hover = ev.pointerType === 'mouse' ? cell : null;
    if (painting && cell) paint(cell, coldStroke);
    update();
  });
  canvas.addEventListener('pointerup', () => { painting = false; });
  canvas.addEventListener('pointerleave', () => { st.hover = null; update(); });
  canvas.addEventListener('contextmenu', (ev) => { if (st.mode === 'paint') ev.preventDefault(); });

  const presetGroup = toggleGroup(
    [['hot', 'Single Hot Tile'], ['half', 'Hot vs. Cold Half'], ['checker', 'Checkerboard Spike'], ['pinned', 'Pinned Edges']],
    st.kind,
    loadPreset,
  );
  const modeGroup = toggleGroup([['inspect', 'Inspect cell'], ['paint', 'Paint heat']], st.mode, (id) => {
    st.mode = id;
    modeGroup.mark(id);
    canvas.classList.toggle('touch-drag', id === 'paint');
    canvas.classList.toggle('touch-tap', id !== 'paint');
    brushSel.hidden = id !== 'paint';
  });
  const brushSel = el('select', { className: 'btn btn-sm', hidden: true, title: 'Brush value for touch screens. On desktop, Shift-click or right-click paints 0.' },
    el('option', { value: 'hot', textContent: 'Brush: 100' }), el('option', { value: 'cold', textContent: 'Brush: 0' }));
  brushSel.addEventListener('change', () => { st.brush = brushSel.value; });
  const numSel = el('select', { className: 'btn btn-sm' },
    el('option', { value: 'near', textContent: 'Numbers: selected + neighbours' }),
    el('option', { value: 'all', textContent: 'Numbers: all cells' }),
    el('option', { value: 'none', textContent: 'Numbers: off' }));
  numSel.addEventListener('change', () => { st.numbers = numSel.value; update(); });

  const alpha = slider({ label: 'Blend weight α: ', min: 0.05, max: 0.5, step: 0.05, value: st.alpha, onInput: (v) => { st.alpha = v; update(); } });

  let runBtn = null;
  runBtn = button('Run', () => {
    if (st.running) { stopRun(); return; }
    st.running = true;
    runBtn.textContent = 'Pause';
    st.timer = setInterval(() => doStep(1), 1000 / st.rate);
  });
  const rateSel = el('select', { className: 'btn btn-sm', title: 'Steps per second while running' },
    el('option', { value: '6', textContent: 'Run speed: 6 steps/s' }),
    el('option', { value: '30', textContent: 'Run speed: 30 steps/s' }),
    el('option', { value: '120', textContent: 'Run speed: 120 steps/s' }));
  rateSel.addEventListener('change', () => {
    st.rate = Number(rateSel.value);
    if (st.running) { clearInterval(st.timer); st.timer = setInterval(() => doStep(1), 1000 / st.rate); }
  });
  const stepBtn = button('Step once (+1)', () => doStep(1), { primary: true });
  const step50 = button('Step ×50', () => doStep(50));
  const resetBtn = button('Reset', () => loadPreset(st.kind));

  const row1 = el('div', { className: 'demo-controls' }, ...presetGroup.btns);
  const row2 = el('div', { className: 'demo-controls' }, ...modeGroup.btns, brushSel, numSel, alpha.wrap);
  const row3 = el('div', { className: 'demo-controls' }, stepBtn, runBtn, rateSel, step50, resetBtn);
  const readRow = el('div', { className: 'demo-readouts' }, ...Object.values(ro).map((r) => r.node));
  const left = el('div', {}, cv.box);
  const right = el('div', {}, arith,
    el('p', { className: 'muted', style: 'font-size:13px;margin:8px 0 0', textContent: 'Hover a cell (or tap one in Inspect mode) to see its arithmetic. In Paint mode, click or drag to set cells to 100; Shift-click or right-click sets them to 0.' }));
  const grid2 = el('div', { className: 'demo-grid-2', style: 'grid-template-columns:minmax(0,1.25fr) minmax(0,1fr)' }, left, right);

  host.replaceChildren(row1, grid2, row2, row3, readRow);
  update();

  return {
    state: st,
    loadPreset,
    setAlpha(v) { st.alpha = v; alpha.set(v); update(); },
    select(i, j) { st.sel = { i, j }; update(); },
    doStep,
  };
}

function setupGridPrediction(demo) {
  const host = document.getElementById('predict-grid');
  if (!host || !demo) return;
  const first = () => {
    const g0 = gridPreset('hot');
    const g1 = stepGrid(g0, 0.4, false);
    return { avg: gridAvg4(g0, 7, 7), centre: g1[gidx(7, 7)], side: g1[gidx(8, 7)] };
  };
  const after10 = () => {
    let g = gridPreset('hot');
    for (let k = 0; k < 10; k++) g = stepGrid(g, 0.4, false);
    let total = 0;
    for (const u of g) total += u;
    return total;
  };
  mountPredict(host, {
    intro: 'Load <i>Single Hot Tile</i> (100 at the centre, 0 everywhere else) and check that α = 0.40, which means each step sets a tile to 0.60 × itself + 0.40 × avg₄. Work these out before you click Step.',
    questions: [
      {
        prompt: 'What is avg₄ for the centre tile?',
        options: ['0', '25', '100'],
        answer: () => [0, 25, 100].indexOf(Math.round(first().avg)),
        explain: () => `All four neighbours are 0, so avg₄ = ${num(first().avg, 2)} and avg₄ − me = ${num(first().avg - 100, 2)}.`,
      },
      {
        prompt: 'After one step, what does the centre tile read?',
        options: ['40', '60', '100'],
        answer: () => [40, 60, 100].indexOf(Math.round(first().centre)),
        explain: () => `0.60 × 100 + 0.40 × 0 = ${num(first().centre, 2)}.`,
      },
      {
        prompt: 'After one step, what does each of the four direct neighbours read?',
        options: ['10', '25', '0'],
        answer: () => [10, 25, 0].indexOf(Math.round(first().side)),
        explain: () => `Each neighbour sees avg₄ = 100 ÷ 4 = 25 and moves 40% of the way toward it from 0: ${num(first().side, 2)}.`,
      },
      {
        prompt: 'After 10 steps, what does Total Grid Sum read?',
        options: ['100.0', 'About 60', 'Close to 0'],
        answer: () => (Math.abs(after10() - 100) < 0.05 ? 0 : after10() < 20 ? 2 : 1),
        explain: () => `The edges are insulated, so nothing leaves the board: ${num(after10(), 1)}.`,
      },
    ],
    runText: 'Load the preset, click the centre tile to inspect it, step once, then nine more times. Afterwards load <i>Pinned Edges</i>, use Step ×50 a few times, and watch the last readout fall.',
    actions: [
      { label: 'Load Single Hot Tile, α = 0.40', run: () => { demo.loadPreset('hot'); demo.setAlpha(0.4); demo.select(7, 7); } },
      { label: 'Step once', run: () => demo.doStep(1) },
      { label: 'Step 9 more times', run: () => demo.doStep(9) },
      { label: 'Load Pinned Edges', run: () => demo.loadPreset('pinned') },
    ],
    why: () => {
      const f = first();
      return `All four neighbours start at 0, so avg₄ = <b>${num(f.avg, 0)}</b> and avg₄ − me = <b>${num(f.avg - 100, 0)}</b>. After one step the centre is 0.60 × 100 + 0.40 × 0 = <b>${num(f.centre, 2)}</b>, and each of the four neighbours receives 0.40 × (100 ÷ 4) = <b>${num(f.side, 2)}</b>. `
        + `Those add up: ${num(f.centre, 2)} + 4 × ${num(f.side, 2)} = ${num(f.centre + 4 * f.side, 1)}. After ten steps the total is still <b>${num(after10(), 1)}</b>, because nothing can leave through an insulated wall.`;
    },
  });
}

/* ------------------------------------------------------------------ */
/* P4 · Waves, ripples and frequencies                                 */
/* ------------------------------------------------------------------ */

const WAVE_C = 0.25;
const WAVE_M = 300;

function waveSurface(chs, phi2Deg, x, t) {
  let h = 0;
  for (let j = 0; j < 4; j++) {
    const ch = chs[j];
    if (!ch.A) continue;
    const phi = j === 1 ? (phi2Deg * Math.PI) / 180 : 0;
    const lambda = 1 / ch.n;
    const f = WAVE_C / lambda;
    h += ch.A * Math.cos(TWO_PI * ch.n * (x - 0.5) - phi - TWO_PI * f * t);
  }
  return h;
}

// Statistics over the 300 periodic samples i = 0..299 (the duplicate end point is left out).
function waveStats(chs, phi2Deg, t) {
  let peak = -Infinity;
  let trough = Infinity;
  let sq = 0;
  for (let i = 0; i < WAVE_M; i++) {
    const h = waveSurface(chs, phi2Deg, i / WAVE_M, t);
    peak = Math.max(peak, h);
    trough = Math.min(trough, h);
    sq += h * h;
  }
  const ms = sq / WAVE_M;
  return { center: waveSurface(chs, phi2Deg, 0.5, t), peak, trough, ms, rms: Math.sqrt(ms) };
}

function mountRipples() {
  const host = document.getElementById('demo-ripples');
  if (!host) return null;

  const W = 640;
  const H = 470;
  const st = {
    chs: [{ n: 1, A: 0.8 }, { n: 2, A: 0 }, { n: 3, A: 0 }, { n: 4, A: 0 }],
    phi: 0,
    animate: false,
    t: 0,
    history: [],
  };
  const colors = ['#b45309', '#0f766e', '#7c3aed', '#be123c'];
  const cv = makeCanvas(W, H, { paper: true });
  const { ctx } = cv;
  const Lm = 44;
  const Rm = W - 12;
  const gx = (x) => Lm + x * (Rm - Lm);

  const ro = {
    center: readout('Center height h(0.5)'),
    peak: readout('Peak crest height'),
    trough: readout('Deepest trough'),
    rms: readout('RMS wave height'),
    ms: readout('Mean-square energy (RMS²)'),
    sum: readout('½ΣA² check'),
    lambda: readout('Wavelength λ = 1/n'),
    freq: readout('Frequency f = c/λ'),
    period: readout('Period T = 1/f'),
    speed: readout('Crest speed c = λ·f'),
  };

  const stripTop = 8;
  const stripRow = 24;
  const mainTop = stripTop + 4 * stripRow + 14;
  const mainBot = mainTop + 190;
  const histTop = mainBot + 28;
  const histBot = H - 22;

  function primaryMode() {
    let best = -1;
    let amp = 1e-9;
    st.chs.forEach((c, k) => { if (Math.abs(c.A) > amp + 1e-12) { amp = Math.abs(c.A); best = k; } });
    return best < 0 ? null : st.chs[best].n;
  }

  function draw() {
    const tEff = st.animate ? st.t : 0;
    ctx.clearRect(0, 0, W, H);
    ctx.font = '11px system-ui, sans-serif';

    // Individual waves
    for (let j = 0; j < 4; j++) {
      const top = stripTop + j * stripRow;
      const mid = top + stripRow / 2;
      ctx.strokeStyle = '#e4e0d4';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Lm, mid);
      ctx.lineTo(Rm, mid);
      ctx.stroke();
      ctx.fillStyle = colors[j];
      ctx.textAlign = 'left';
      const ch = st.chs[j];
      ctx.fillText(ch.A ? `n = ${ch.n}` : 'off', 4, mid + 4);
      if (!ch.A) continue;
      ctx.strokeStyle = colors[j];
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let i = 0; i <= 300; i++) {
        const x = i / 300;
        const h = ch.A * Math.cos(TWO_PI * ch.n * (x - 0.5) - (j === 1 ? (st.phi * Math.PI) / 180 : 0) - TWO_PI * (WAVE_C * ch.n) * tEff);
        const Y = mid - (h / 1) * (stripRow / 2 - 2);
        if (i === 0) ctx.moveTo(gx(x), Y);
        else ctx.lineTo(gx(x), Y);
      }
      ctx.stroke();
    }

    // Main surface
    const sumA = Math.max(1, st.chs.reduce((s, c) => s + Math.abs(c.A), 0));
    const mid = (mainTop + mainBot) / 2;
    const k = ((mainBot - mainTop) / 2 - 8) / (sumA * 1.05);
    ctx.strokeStyle = '#d8d3c4';
    ctx.lineWidth = 1;
    ctx.strokeRect(Lm, mainTop, Rm - Lm, mainBot - mainTop);
    ctx.beginPath();
    ctx.moveTo(Lm, mid);
    ctx.lineTo(Rm, mid);
    ctx.stroke();
    ctx.fillStyle = '#6b7280';
    ctx.textAlign = 'right';
    ctx.fillText(num(sumA * 1.05, 1), Lm - 4, mainTop + 10);
    ctx.fillText('0', Lm - 4, mid + 4);
    ctx.fillText(num(-sumA * 1.05, 1), Lm - 4, mainBot - 2);

    ctx.beginPath();
    ctx.moveTo(gx(0), mainBot);
    for (let i = 0; i <= 300; i++) {
      const x = i / 300;
      ctx.lineTo(gx(x), mid - waveSurface(st.chs, st.phi, x, tEff) * k);
    }
    ctx.lineTo(gx(1), mainBot);
    ctx.closePath();
    ctx.fillStyle = 'rgba(31,78,121,0.16)';
    ctx.fill();
    ctx.strokeStyle = '#1f4e79';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    for (let i = 0; i <= 300; i++) {
      const x = i / 300;
      const Y = mid - waveSurface(st.chs, st.phi, x, tEff) * k;
      if (i === 0) ctx.moveTo(gx(x), Y);
      else ctx.lineTo(gx(x), Y);
    }
    ctx.stroke();

    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = '#9ca3af';
    ctx.beginPath();
    ctx.moveTo(gx(0.5), mainTop);
    ctx.lineTo(gx(0.5), mainBot);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#6b7280';
    ctx.textAlign = 'center';
    ctx.fillText('x = 0', gx(0), mainBot + 13);
    ctx.fillText('x = 0.5', gx(0.5), mainBot + 13);
    ctx.fillText('x = 1', gx(1), mainBot + 13);

    if (st.animate) {
      const hc = waveSurface(st.chs, st.phi, 0.5, st.t);
      ctx.fillStyle = '#dc2626';
      ctx.beginPath();
      ctx.arc(gx(0.5), mid - hc * k, 6, 0, TWO_PI);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Cork history
    ctx.strokeStyle = '#d8d3c4';
    ctx.lineWidth = 1;
    ctx.strokeRect(Lm, histTop, Rm - Lm, histBot - histTop);
    ctx.fillStyle = '#6b7280';
    ctx.textAlign = 'left';
    if (!st.animate) {
      ctx.fillText('Switch on Animate travel to record the cork height at x = 0.5 here (last 6 s).', Lm + 8, (histTop + histBot) / 2 + 4);
    } else {
      const hm = (histTop + histBot) / 2;
      const hk = ((histBot - histTop) / 2 - 4) / sumA;
      ctx.beginPath();
      ctx.moveTo(Lm, hm);
      ctx.lineTo(Rm, hm);
      ctx.strokeStyle = '#e4e0d4';
      ctx.stroke();
      ctx.strokeStyle = '#dc2626';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      let first = true;
      for (const p of st.history) {
        const X = Lm + ((p.t - (st.t - 6)) / 6) * (Rm - Lm);
        if (X < Lm) continue;
        const Y = hm - p.h * hk;
        if (first) { ctx.moveTo(X, Y); first = false; } else ctx.lineTo(X, Y);
      }
      ctx.stroke();
      ctx.fillStyle = '#6b7280';
      ctx.fillText('cork height at x = 0.5 · last 6 s (newest on the right)', Lm + 6, histTop + 12);
    }
  }

  function update() {
    const tEff = st.animate ? st.t : 0;
    const s = waveStats(st.chs, st.phi, tEff);
    ro.center.set(num(s.center, 2));
    ro.peak.set(num(s.peak, 2));
    ro.trough.set(num(s.trough, 2));
    ro.rms.set(num(s.rms, 3));
    ro.ms.set(num(s.ms, 3));
    const half = 0.5 * st.chs.reduce((a, c) => a + c.A * c.A, 0);
    const active = st.chs.filter((c) => c.A).map((c) => c.n);
    const distinct = new Set(active).size === active.length;
    ro.sum.set(`${num(half, 3)} ${distinct ? '(matches: all active n differ)' : '(differs: two channels share an n)'}`);
    const n = primaryMode();
    for (const k of ['lambda', 'freq', 'period', 'speed']) ro[k].node.hidden = !(st.animate && n);
    if (st.animate && n) {
      const lambda = 1 / n;
      const f = WAVE_C / lambda;
      ro.lambda.set(`${num(lambda, 3)} (n = ${n})`);
      ro.freq.set(`${num(f, 2)} Hz`);
      ro.period.set(`${num(1 / f, 2)} s`);
      ro.speed.set(`${num(lambda * f, 2)} tank-widths/s`);
    }
    draw();
  }

  let visible = false;
  let raf = 0;
  let last = 0;
  function frame(ts) {
    raf = 0;
    if (!visible || !st.animate) { last = 0; return; }
    const dt = last ? Math.min((ts - last) / 1000, 0.05) : 0.016;
    last = ts;
    st.t += dt;
    st.history.push({ t: st.t, h: waveSurface(st.chs, st.phi, 0.5, st.t) });
    while (st.history.length && st.history[0].t < st.t - 6.2) st.history.shift();
    update();
    raf = requestAnimationFrame(frame);
  }
  const kick = () => { if (visible && st.animate && !raf) raf = requestAnimationFrame(frame); };
  whenVisible(cv.canvas, (v) => { visible = v; kick(); });

  // Controls
  const rows = st.chs.map((ch, j) => {
    const sel = el('select', { className: 'btn btn-sm', 'aria-label': `Wave ${j + 1} mode number` });
    for (let n = 1; n <= 16; n++) sel.append(el('option', { value: String(n), textContent: `n = ${n}`, selected: n === ch.n }));
    sel.addEventListener('change', () => { ch.n = Number(sel.value); st.history.length = 0; update(); });
    const amp = slider({ label: `Wave ${j + 1} amplitude A: `, min: -1, max: 1, step: 0.05, value: ch.A, onInput: (v) => { ch.A = v; update(); } });
    amp.wrap.querySelector('span').style.color = colors[j];
    amp.wrap.querySelector('span').style.minWidth = '9.5em';
    return { sel, amp };
  });
  const phiSlider = slider({
    label: 'Wave 2 phase shift φ₂: ', min: 0, max: 360, step: 15, value: 0, digits: 0, unit: '°',
    onInput: (v) => { st.phi = v; st.history.length = 0; update(); },
  });
  const anim = checkbox('Animate travel (all waves move right at c = 0.25 tank-widths/s)', false, (c) => {
    st.animate = c;
    st.t = 0;
    st.history.length = 0;
    update();
    kick();
  });

  const presets = {
    single: { n: [1, 2, 3, 4], A: [1, 0, 0, 0] },
    beats: { n: [12, 13, 3, 4], A: [0.6, 0.6, 0, 0] },
    crest: { n: [1, 2, 3, 4], A: [0.6, 0.6, 0.6, 0.6] },
  };
  function loadPreset(id) {
    const p = presets[id];
    st.chs.forEach((c, j) => {
      c.n = p.n[j];
      c.A = p.A[j];
      rows[j].sel.value = String(c.n);
      rows[j].amp.set(c.A);
    });
    st.phi = 0;
    phiSlider.set(0);
    st.history.length = 0;
    update();
  }

  const presetRow = el('div', { className: 'demo-controls' },
    button('Single Pure Wave', () => loadPreset('single')),
    button('Two-Wave Beats', () => loadPreset('beats')),
    button('Sharp Localized Crest', () => loadPreset('crest')));
  const chanRows = rows.map((r) => el('div', { className: 'demo-controls', style: 'margin-top:6px;padding-top:6px' }, r.sel, r.amp.wrap));
  const phiRow = el('div', { className: 'demo-controls' }, phiSlider.wrap, anim.wrap);
  const readRow = el('div', { className: 'demo-readouts' }, ...Object.values(ro).map((r) => r.node));
  host.replaceChildren(cv.box, presetRow, ...chanRows, phiRow, readRow);
  update();

  return {
    state: st,
    loadPreset,
    stats: (phi, t = 0) => waveStats(st.chs, phi, t),
    setPhi(v) { st.phi = v; phiSlider.set(v); st.history.length = 0; update(); },
    setAnimate(on) { anim.input.checked = on; st.animate = on; st.t = 0; st.history.length = 0; update(); kick(); },
  };
}

function setupRipplePrediction(demo) {
  const host = document.getElementById('predict-ripples');
  if (!host || !demo) return;
  const crest = [{ n: 1, A: 0.6 }, { n: 2, A: 0.6 }, { n: 3, A: 0.6 }, { n: 4, A: 0.6 }];
  const at = (phi, t = 0) => waveStats(crest, phi, t);
  mountPredict(host, {
    intro: 'Click <i>Sharp Localized Crest</i>: modes 1, 2, 3 and 4, each at amplitude 0.60, with φ₂ = 0°. Every cosine has a crest at x = 0.5.',
    questions: [
      {
        prompt: 'What must Center height h(0.5) read?',
        options: ['0.60', '1.20', '2.40'],
        answer: () => [0.6, 1.2, 2.4].findIndex((v) => Math.abs(v - at(0).center) < 0.005),
        explain: () => `0.60 + 0.60 + 0.60 + 0.60 = ${num(at(0).center, 2)}.`,
      },
      {
        prompt: 'Slide φ₂ to 180°. What does Center height become?',
        options: ['0.00', '1.20', '2.40'],
        answer: () => [0, 1.2, 2.4].findIndex((v) => Math.abs(v - at(180).center) < 0.005),
        explain: () => `Wave 2 flips upside down at the centre, so it contributes −0.60: the total is ${num(at(180).center, 2)}.`,
      },
      {
        prompt: 'After that phase shift, the RMS wave height and the mean-square energy…',
        options: ['Both drop', 'Both stay the same', 'Both rise'],
        answer: () => (Math.abs(at(0).ms - at(180).ms) < 1e-6 ? 1 : at(180).ms < at(0).ms ? 0 : 2),
        explain: () => `They read ${num(at(0).rms, 3)} and ${num(at(0).ms, 3)} before the shift and ${num(at(180).rms, 3)} and ${num(at(180).ms, 3)} after it.`,
      },
    ],
    runText: 'Load the crest, note the three readouts, drag φ₂ to 180°, then turn on Animate travel and watch both energy readouts as the shape glides past the cork.',
    actions: [
      { label: 'Load Sharp Localized Crest', run: () => { demo.loadPreset('crest'); } },
      { label: 'Set φ₂ = 180°', run: () => demo.setPhi(180) },
      { label: 'Animate travel on', run: () => demo.setAnimate(true) },
    ],
    why: () => {
      const a = at(0);
      const b = at(180);
      const later = at(0, 0.7);
      return `At φ₂ = 0° all four crests add at x = 0.5: 0.60 × 4 = <b>${num(a.center, 2)}</b>, with troughs down to <b>${num(a.trough, 2)}</b> beside the crest. `
        + `Shifting wave 2 by 180° flips its centre value to −0.60, so Center height drops to <b>${num(b.center, 2)}</b>. `
        + `Mean-square energy stays at <b>${num(a.ms, 3)}</b> (= ½ × 4 × 0.60²) and RMS at <b>${num(a.rms, 3)}</b> in every case, including after the shape has travelled for 0.7 s (${num(later.ms, 3)}). `
        + 'A phase shift moves height around the tank without adding or removing any.';
    },
  });
}

/* ------------------------------------------------------------------ */
/* P5 · Why water doesn't squish                                       */
/* ------------------------------------------------------------------ */

// Closed-form 3×3 solution. Arrays are indexed [j][i] with j = 0 at the bottom.
function boxPressure(F) {
  return [
    [-F / 4, 0, F / 4],
    [-F / 2, 0, F / 2],
    [-F / 4, 0, F / 4],
  ];
}

function boxFaces(F, beta) {
  const p = boxPressure(F);
  const u = [[0, 0, 0, 0], [0, F, F, 0], [0, 0, 0, 0]]; // u[j][i], i = 0..3 (left wall of column i)
  const v = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]]; // v[j][i], j = 0..3 (floor of row j)
  for (let j = 0; j < 3; j++) {
    for (let i = 1; i <= 2; i++) u[j][i] -= beta * (p[j][i] - p[j][i - 1]);
  }
  for (let j = 1; j <= 2; j++) {
    for (let i = 0; i < 3; i++) v[j][i] -= beta * (p[j][i] - p[j - 1][i]);
  }
  return { u, v, p };
}

function boxOutflow(faces, i, j) {
  const { u, v } = faces;
  return (u[j][i + 1] - u[j][i]) + (v[j + 1][i] - v[j][i]);
}

function mountBoxes() {
  const host = document.getElementById('demo-boxes');
  if (!host) return null;

  const st = { F: 2.4, beta: 0, bg: 'imbalance', sel: { i: 2, j: 1 } };
  const S = 132;
  const M = 36;
  const SIZE = M * 2 + S * 3;
  const bx = (i) => M + i * S;
  const by = (j) => M + (2 - j) * S; // top edge of box row j
  const K = 12; // px per unit of face velocity

  const svgHost = el('div', { className: 'canvas-box', style: 'background:#0c0e12' });
  const detail = el('div', { className: 'math-block', style: 'text-align:left;font-size:14px;line-height:1.7' });
  const ro = {
    maxd: readout('Max box imbalance (max |divergence|)'),
    front: readout('Front box (2, 1) pressure p'),
    back: readout('Back box (0, 1) pressure p'),
    applied: readout('Fraction applied'),
    sel: readout('Selected box net outflow'),
  };

  const arrow = (x, y, dx, dy, color, w = 2.4) => {
    const len = Math.hypot(dx, dy);
    if (len < 0.6) return `<circle cx="${x}" cy="${y}" r="2.2" fill="${color}"/>`;
    const ux = dx / len;
    const uy = dy / len;
    const x0 = x - dx / 2;
    const y0 = y - dy / 2;
    const x1 = x + dx / 2;
    const y1 = y + dy / 2;
    const h = Math.min(8, len * 0.5);
    const a = `${x1},${y1}`;
    const b = `${x1 - ux * h - uy * h * 0.5},${y1 - uy * h + ux * h * 0.5}`;
    const c = `${x1 - ux * h + uy * h * 0.5},${y1 - uy * h - ux * h * 0.5}`;
    return `<line x1="${x0}" y1="${y0}" x2="${x1 - ux * h * 0.5}" y2="${y1 - uy * h * 0.5}" stroke="${color}" stroke-width="${w}" stroke-linecap="round"/><polygon points="${a} ${b} ${c}" fill="${color}"/>`;
  };

  function draw() {
    const faces = boxFaces(st.F, st.beta);
    const { u, v, p } = faces;
    const maxF = Math.max(st.F, 0.0001);
    let s = `<svg viewBox="0 0 ${SIZE} ${SIZE}" width="100%" role="img" aria-label="3 by 3 grid of water boxes with flow arrows on each wall" style="display:block;max-width:${SIZE + 120}px;margin:0 auto">`;

    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 3; i++) {
        const d = boxOutflow(faces, i, j);
        let fill = '#14171c';
        let label = '';
        if (st.bg === 'imbalance') {
          const a = clamp(Math.abs(d) / maxF, 0, 1) * 0.75;
          if (d < -1e-9) fill = `rgba(248,113,113,${a.toFixed(2)})`;
          else if (d > 1e-9) fill = `rgba(96,165,250,${a.toFixed(2)})`;
          label = `net ${num(d, 2, { sign: true })}`;
        } else if (st.bg === 'pressure') {
          const pv = p[j][i];
          const a = clamp(Math.abs(pv) / (maxF / 2), 0, 1) * 0.75;
          if (pv > 1e-9) fill = `rgba(245,158,11,${a.toFixed(2)})`;
          else if (pv < -1e-9) fill = `rgba(167,139,250,${a.toFixed(2)})`;
          label = `p ${num(pv, 2, { sign: true })}`;
        }
        const isSel = st.sel.i === i && st.sel.j === j;
        s += `<rect class="box" data-i="${i}" data-j="${j}" x="${bx(i)}" y="${by(j)}" width="${S}" height="${S}" fill="${fill}" stroke="${isSel ? '#d4af37' : '#3b4048'}" stroke-width="${isSel ? 3 : 1}" style="cursor:pointer"/>`;
        if (label) s += `<text x="${bx(i) + S - 6}" y="${by(j) + 15}" text-anchor="end" font-size="11" fill="#b2b7c0" pointer-events="none">${label}</text>`;
        s += `<text x="${bx(i) + 6}" y="${by(j) + 14}" font-size="10" fill="#5b626d" pointer-events="none">(${i}, ${j})</text>`;
      }
    }

    // Outer tank walls
    s += `<rect x="${bx(0)}" y="${by(2)}" width="${S * 3}" height="${S * 3}" fill="none" stroke="#878e99" stroke-width="4" pointer-events="none"/>`;

    const selFace = (kind, i, j) => {
      const { i: si, j: sj } = st.sel;
      if (kind === 'u') return sj === j && (si === i || si + 1 === i);
      return si === i && (sj === j || sj + 1 === j);
    };

    // Vertical walls carry u (arrows point left or right)
    for (let j = 0; j < 3; j++) {
      for (let i = 1; i <= 2; i++) {
        const val = u[j][i];
        const x = bx(i);
        const y = by(j) + S / 2;
        const col = selFace('u', i, j) ? '#e9cf7a' : '#4db6ac';
        s += arrow(x, y, val * K, 0, col, selFace('u', i, j) ? 3.2 : 2.4);
        s += `<text x="${x}" y="${y - 12}" text-anchor="middle" font-size="11" fill="#e6e8eb" pointer-events="none">${num(val, 2)}</text>`;
      }
    }
    // Horizontal walls carry v (arrows point up or down)
    for (let j = 1; j <= 2; j++) {
      for (let i = 0; i < 3; i++) {
        const val = v[j][i];
        const x = bx(i) + S / 2;
        const y = M + (3 - j) * S;
        const col = selFace('v', i, j) ? '#e9cf7a' : '#4db6ac';
        s += arrow(x, y, 0, -val * K, col, selFace('v', i, j) ? 3.2 : 2.4);
        s += `<text x="${x + 10}" y="${y - 4}" font-size="11" fill="#e6e8eb" pointer-events="none">${num(val, 2)}</text>`;
      }
    }
    // Box summary arrows (average of opposite walls)
    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 3; i++) {
        const cx = (u[j][i] + u[j][i + 1]) / 2;
        const cy = (v[j][i] + v[j + 1][i]) / 2;
        s += arrow(bx(i) + S / 2, by(j) + S / 2 + 4, cx * K * 0.9, -cy * K * 0.9, 'rgba(212,175,55,0.85)', 2);
      }
    }
    s += '</svg>';
    svgHost.innerHTML = s;
  }

  function update() {
    const faces = boxFaces(st.F, st.beta);
    let maxd = 0;
    for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) maxd = Math.max(maxd, Math.abs(boxOutflow(faces, i, j)));
    ro.maxd.set(num(maxd, 3));
    ro.front.set(num(faces.p[1][2], 2, { sign: true }));
    ro.back.set(num(faces.p[1][0], 2, { sign: true }));
    ro.applied.set(`${Math.round(st.beta * 100)}%`);

    const { i, j } = st.sel;
    const { u, v } = faces;
    const d = boxOutflow(faces, i, j);
    ro.sel.set(`${num(d, 3, { sign: true })} at (${i}, ${j})`);
    const state = Math.abs(d) < 5e-4 ? 'balanced' : d < 0 ? 'pile-up: more water enters than leaves' : 'deficit: more water leaves than enters';
    detail.innerHTML = `<b>Box (${i}, ${j})</b> walls: u<sub>L</sub> = ${num(u[j][i], 2)}, u<sub>R</sub> = ${num(u[j][i + 1], 2)}, v<sub>B</sub> = ${num(v[j][i], 2)}, v<sub>T</sub> = ${num(v[j + 1][i], 2)}<br>`
      + `net outflow = (u<sub>R</sub> − u<sub>L</sub>) + (v<sub>T</sub> − v<sub>B</sub>) = (${num(u[j][i + 1], 2)} − ${num(u[j][i], 2)}) + (${num(v[j + 1][i], 2)} − ${num(v[j][i], 2)}) = <b>${num(d, 3)}</b> (${state})`;
    draw();
  }

  svgHost.addEventListener('click', (ev) => {
    const r = ev.target.closest?.('.box');
    if (!r) return;
    st.sel = { i: Number(r.dataset.i), j: Number(r.dataset.j) };
    update();
  });

  const fSlider = slider({ label: 'Push strength F: ', min: 0, max: 4, step: 0.4, value: st.F, onInput: (v) => { st.F = v; update(); } });
  const bSlider = slider({
    label: 'Teaching blend β (morphs from broken naive push to balanced water): ', min: 0, max: 100, step: 5, value: 0, digits: 0, unit: '%',
    onInput: (v) => { st.beta = v / 100; update(); },
  });
  const bgGroup = toggleGroup([['imbalance', 'Imbalance'], ['pressure', 'Pressure'], ['off', 'Off']], st.bg, (id) => { st.bg = id; bgGroup.mark(id); update(); });
  const setBeta = (pct) => { st.beta = pct / 100; bSlider.set(pct); update(); };

  const row1 = el('div', { className: 'demo-controls' }, fSlider.wrap, bSlider.wrap);
  const row2 = el('div', { className: 'demo-controls' },
    el('span', { className: 'control-item', textContent: 'Background:' }), ...bgGroup.btns,
    button('Naive Push (β = 0%)', () => setBeta(0)),
    button('Balanced Water (β = 100%)', () => setBeta(100)));
  const readRow = el('div', { className: 'demo-readouts' }, ...Object.values(ro).map((r) => r.node));
  host.replaceChildren(svgHost, detail, row1, row2, readRow);
  update();

  return {
    state: st,
    faces: (F, beta) => boxFaces(F, beta),
    setBeta,
    setF(v) { st.F = v; fSlider.set(v); update(); },
    setBg(id) { st.bg = id; bgGroup.mark(id); update(); },
    select(i, j) { st.sel = { i, j }; update(); },
  };
}

function setupBoxPrediction(demo) {
  const host = document.getElementById('predict-boxes');
  if (!host || !demo) return;
  const F = 2.4;
  const f1 = () => boxFaces(F, 1);
  mountPredict(host, {
    intro: 'Start at <i>Naive Push</i> with F = 2.4. Box (2, 1), the front box, has water coming in through its left wall (+2.40) and nothing leaving, with 0.00 on its top and bottom walls.',
    questions: [
      {
        prompt: 'Will the front box (2, 1) build high (positive) pressure or low (negative) pressure?',
        options: ['High (positive)', 'Low (negative)'],
        answer: () => (f1().p[1][2] > 0 ? 0 : 1),
        explain: () => `Water piling into the box raises its pressure: p = ${num(f1().p[1][2], 2, { sign: true })}.`,
      },
      {
        prompt: 'At β = 100%, what happens to the shove through the middle walls (2.40 at the start)?',
        options: ['Stays at 2.40', 'Drops to 1.20', 'Drops to 0.00'],
        answer: () => [2.4, 1.2, 0].findIndex((x) => Math.abs(x - f1().u[1][1]) < 0.005),
        explain: () => `The pressure difference pushes back against the shove and cuts it to ${num(f1().u[1][1], 2)}.`,
      },
      {
        prompt: 'In the top row and bottom row, which way do the horizontal arrows point at β = 100%?',
        options: ['Rightward, with the push', 'Leftward, back toward the rear'],
        answer: () => (f1().u[2][1] < 0 ? 1 : 0),
        explain: () => `They read ${num(f1().u[2][1], 2)} and ${num(f1().u[0][2], 2)}: negative means leftward, carrying water back to refill the rear box.`,
      },
    ],
    runText: 'Load the naive push, click box (2, 1) to read its walls, look at the Pressure background, then drag β from 0% to 100%.',
    actions: [
      { label: 'Naive push, F = 2.4, box (2, 1)', run: () => { demo.setF(F); demo.setBeta(0); demo.setBg('imbalance'); demo.select(2, 1); } },
      { label: 'Show Pressure background', run: () => demo.setBg('pressure') },
      { label: 'Apply pressure (β = 100%)', run: () => demo.setBeta(100) },
    ],
    why: () => {
      const f = f1();
      return `Water piling into box (2, 1) raises its pressure to <b>${num(f.p[1][2], 2, { sign: true })}</b>, and the starved rear box (0, 1) drops to <b>${num(f.p[1][0], 2, { sign: true })}</b>. `
        + `That difference pushes back against the shove and cuts the middle walls from 2.40 to <b>${num(f.u[1][1], 2)}</b>. The rest goes up and down (<b>${num(f.v[2][2], 2, { sign: true })}</b> into (2, 2), <b>${num(f.v[1][2], 2, { sign: true })}</b> into (2, 0)) and leftward (<b>${num(f.u[2][1], 2)}</b>) along the top and bottom rows to refill (0, 1). `
        + `Every box now reads net outflow <b>${num(Math.max(...[0, 1, 2].flatMap((j) => [0, 1, 2].map((i) => Math.abs(boxOutflow(f, i, j))))), 3)}</b>.`;
    },
  });
}

/* ------------------------------------------------------------------ */
/* Dispatch                                                            */
/* ------------------------------------------------------------------ */

const PAGE_MOUNTS = {
  'primer-graphs-and-slopes.html': () => setupSlopesPrediction(mountSlopes()),
  'primer-vectors-and-fields.html': () => setupFieldPrediction(mountField()),
  'primer-grids-and-averages.html': () => setupGridPrediction(mountGridLab()),
  'primer-waves-and-frequencies.html': () => setupRipplePrediction(mountRipples()),
  'primer-pressure-and-incompressibility.html': () => setupBoxPrediction(mountBoxes()),
};

const pageSlug = document.body.dataset.page;
initPageChrome(pageSlug);
PAGE_MOUNTS[pageSlug]?.();
