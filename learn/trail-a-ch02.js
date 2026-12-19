// Chapter 2 demo: parallel-lane shear from comb teeth, with live area, stretch and return-error readouts.
import { el, shoelace, perimeter, circlePolygon, makeCanvas, button, slider, checkbox, toggleGroup, readoutRow, demoCard, prefersReducedMotion } from './trail-a-common.js';
import { PALETTE } from './trail-a-ch01.js';
import { mountQuiz } from './widgets.js';

export const TRAY_W = 640;
export const TRAY_H = 400;
const SEEDS = [[120, 100], [120, 200], [120, 300], [210, 100], [210, 200], [210, 300]];

export const teethFor = (m) => Array.from({ length: m }, (_, i) => (TRAY_H * (i + 1)) / (m + 1));

// Sideways shift of the lane at height y. sign = +1 forward, -1 reverse.
export function shearShift(y, { mode, A, L, teeth, sign = 1 }) {
  if (mode === 'stylus') {
    let s = 0;
    for (const t of teeth) s += A * Math.exp(-Math.abs(y - t) / L);
    return sign * s;
  }
  let dmin = Infinity;
  for (const t of teeth) dmin = Math.min(dmin, Math.abs(y - t));
  return sign * ((A * L) / (dmin + L));
}

// A 30 px square that sits between two teeth (never cut by one).
export function probeFor(m) {
  const teeth = teethFor(m);
  const k = Math.ceil(m / 2) - 1;
  const spacing = TRAY_H / (m + 1);
  const margin = Math.min(15, (spacing - 30) / 2);
  const top = teeth[k] + margin;
  return new Float64Array([120, top, 150, top, 150, top + 30, 120, top + 30]);
}

export class CombTray {
  constructor() {
    this.reset(3);
  }

  reset(m) {
    this.drops = SEEDS.map(([x, y]) => circlePolygon(x, y, 32, 128));
    this.initial = this.drops.map((p) => Float64Array.from(p));
    this.probe0 = probeFor(m);
    this.probe = Float64Array.from(this.probe0);
    this.A0 = this.totalArea();
    this.P0 = this.totalPerimeter();
  }

  totalArea() { return this.drops.reduce((s, p) => s + shoelace(p), 0); }
  totalPerimeter() { return this.drops.reduce((s, p) => s + perimeter(p), 0); }

  maxReturnError() {
    let e = 0;
    this.drops.forEach((p, j) => {
      const q = this.initial[j];
      for (let i = 0; i < p.length / 2; i++) e = Math.max(e, Math.hypot(p[2 * i] - q[2 * i], p[2 * i + 1] - q[2 * i + 1]));
    });
    return e;
  }

  maxX() {
    let mx = -Infinity;
    for (const p of this.drops) for (let i = 0; i < p.length / 2; i++) mx = Math.max(mx, p[2 * i]);
    return mx;
  }

  shapes() { return [...this.drops, this.probe]; }

  // Instant full pass.
  applyPass(pass) {
    for (const p of this.shapes()) {
      for (let i = 0; i < p.length / 2; i++) p[2 * i] += shearShift(p[2 * i + 1], pass);
    }
  }
}

const f = (v, d = 2) => v.toFixed(d);
const sgn = (v, d = 2) => {
  const t = Math.abs(v).toFixed(d);
  return Number(t) === 0 ? t : `${v > 0 ? '+' : '−'}${t}`;
};

export function mountCombDemo(host) {
  if (!host) return;
  const tray = new CombTray();
  let mode = 'stylus';
  let lanes = false;
  let anim = null; // { starts, shifts, t0, dur, queue }
  const reduced = prefersReducedMotion();

  const card = demoCard('Comb tray', 'Six round drops, one comb. Strokes run left to right along the lanes.');
  const cv = makeCanvas(TRAY_W, TRAY_H, { paper: true });
  cv.canvas.setAttribute('role', 'img');
  cv.canvas.setAttribute('aria-label', 'Six ink drops that a comb pulls into plumes, plus a small square probe.');

  const A = slider('Stroke amplitude A', { min: 20, max: 200, step: 5, value: 110, format: (v) => `${v} px` });
  const L = slider('Reach L', { min: 10, max: 100, step: 2, value: 32, format: (v) => `${v} px` });
  const M = slider('Comb teeth m', { min: 1, max: 8, step: 1, value: 3, format: (v) => String(v), onInput: () => { stop(); tray.reset(M.value); refresh(); } });
  const law = toggleGroup([['stylus', 'Stylus: A·e^(−d/L)'], ['comb', 'Comb arch: A·L/(d_min + L)']], 'stylus', (v) => { mode = v; draw(); });
  const lanesCb = checkbox('Show deck-of-cards lanes', { onChange: (v) => { lanes = v; draw(); } });

  const params = (sign, teeth = teethFor(M.value)) => ({ mode, A: A.value, L: L.value, teeth, sign });

  // Start one pass. Positions are written every frame as start + tau * shift.
  function beginPass(pass, queue = []) {
    const shapes = tray.shapes();
    const starts = shapes.map((p) => Float64Array.from(p));
    const shifts = shapes.map((p) => {
      const s = new Float64Array(p.length / 2);
      for (let i = 0; i < s.length; i++) s[i] = shearShift(p[2 * i + 1], pass);
      return s;
    });
    anim = { starts, shifts, t0: performance.now(), dur: 600, queue };
  }

  function writeTau(tau) {
    const shapes = tray.shapes();
    shapes.forEach((p, k) => {
      const st = anim.starts[k];
      const sh = anim.shifts[k];
      for (let i = 0; i < sh.length; i++) {
        p[2 * i] = st[2 * i] + tau * sh[i];
        p[2 * i + 1] = st[2 * i + 1];
      }
    });
  }

  // Finish whatever is running (and everything queued) at once.
  function stop() {
    while (anim) {
      writeTau(1);
      const queue = anim.queue;
      anim = null;
      const next = queue.shift();
      if (next) beginPass(next, queue);
    }
  }

  function tick() {
    if (!anim) return;
    const tau = Math.min(1, (performance.now() - anim.t0) / anim.dur);
    writeTau(tau);
    refresh();
    if (tau >= 1) {
      const queue = anim.queue;
      anim = null;
      const next = queue.shift();
      if (next) beginPass(next, queue);
    }
    if (anim) requestAnimationFrame(tick);
    else refresh();
  }

  function run(passes) {
    stop();
    if (reduced) {
      for (const p of passes) tray.applyPass(p);
      refresh();
      return;
    }
    const [first, ...rest] = passes;
    beginPass(first, rest);
    requestAnimationFrame(tick);
  }

  const bFwd = button('Forward pass (+A)', () => run([params(+1)]), { primary: true });
  const bRev = button('Reverse pass (−A)', () => run([params(-1)]));
  const bAlt = button('Alternating comb (right, then left, shifted)', () => {
    const m = M.value;
    const half = TRAY_H / (m + 1) / 2;
    run([params(+1), params(-1, teethFor(m).map((t) => t + half))]);
  });
  const bReset = button('Reset drops', () => { stop(); tray.reset(M.value); refresh(); });

  const ro = readoutRow([
    ['area', 'Total ink area'],
    ['dArea', 'Area change'],
    ['perim', 'Perimeter stretch'],
    ['err', 'Max return error'],
    ['probe', 'Probe area'],
    ['edges', 'Probe edge shifts (top / bottom)'],
  ]);
  const note = el('p', { className: 'muted', style: 'font-size:13px;margin:8px 0 0' }, 'Coordinates are never wrapped or clipped. Ink pushed past the right edge keeps counting in every readout. Changing m resets the drops so the probe stays between teeth.');

  function draw() {
    const { ctx } = cv;
    const W = TRAY_W;
    const H = TRAY_H;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, W, H);
    const teeth = teethFor(M.value);
    if (lanes) {
      ctx.strokeStyle = 'rgba(17,19,23,0.12)';
      ctx.lineWidth = 1;
      for (let y = 10; y < H; y += 10) {
        ctx.beginPath();
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(W, y + 0.5);
        ctx.stroke();
      }
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = 'rgba(192,57,43,0.7)';
      for (const t of teeth) {
        ctx.beginPath();
        ctx.moveTo(0, t);
        ctx.lineTo(W, t);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    for (const t of teeth) {
      ctx.fillStyle = '#c0392b';
      ctx.beginPath();
      ctx.moveTo(0, t - 6);
      ctx.lineTo(12, t);
      ctx.lineTo(0, t + 6);
      ctx.closePath();
      ctx.fill();
    }
    tray.drops.forEach((p, j) => {
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      for (let i = 1; i < p.length / 2; i++) ctx.lineTo(p[2 * i], p[2 * i + 1]);
      ctx.closePath();
      ctx.fillStyle = PALETTE[j % PALETTE.length];
      ctx.globalAlpha = 0.92;
      ctx.fill();
      ctx.globalAlpha = 1;
    });
    // Probe square: original outline dashed, current shape solid.
    const q0 = tray.probe0;
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = '#111317';
    ctx.lineWidth = 1;
    ctx.strokeRect(q0[0], q0[1], 30, 30);
    ctx.setLineDash([]);
    const q = tray.probe;
    ctx.beginPath();
    ctx.moveTo(q[0], q[1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(q[2 * i], q[2 * i + 1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.fill();
    ctx.strokeStyle = '#111317';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  function refresh() {
    draw();
    const area = tray.totalArea();
    const { cells } = ro;
    cells.area.set(`${f(area, 1)} px²`);
    cells.dArea.set(`${sgn((100 * (area - tray.A0)) / tray.A0)}%`);
    cells.perim.set(`${f(tray.totalPerimeter() / tray.P0)}×`);
    cells.err.set(`${f(tray.maxReturnError())} px`);
    cells.probe.set(`${f(shoelace(tray.probe), 1)} px²`);
    const q = tray.probe;
    const q0 = tray.probe0;
    cells.edges.set(`${f(q[0] - q0[0], 1)} / ${f(q[4] - q0[4], 1)} px`);
  }

  const controls = el('div', { className: 'demo-controls' }, bFwd, bRev, bAlt, bReset);
  const sliders = el('div', { className: 'demo-controls' }, A.wrap, L.wrap, M.wrap);
  const toggles = el('div', { className: 'demo-controls' }, law.wrap, lanesCb.wrap);
  card.append(cv.box, controls, sliders, toggles, ro.row, note);
  host.replaceChildren(card);
  refresh();
}

export function mountCombPrediction(host) {
  if (!host) return;
  const a = el('div');
  const b = el('div');
  host.replaceChildren(a, b);
  mountQuiz(a, {
    kicker: 'Prediction A',
    prompt: 'Stylus law, m = 3, A = 140, L = 24. Click Forward pass twice, then Reverse pass twice with the same sliders. What do Max return error and Perimeter stretch show at the end?',
    options: ['About half the error is left', '0.00 px and 1.00×', 'The plumes stay as long as before'],
    answerIndex: 1,
    explanation: 'Each reverse pass subtracts the same shift from every lane that the forward pass added, so every vertex returns to its start. Area change stays at 0.00% the whole way, because each lane only slides.',
  });
  mountQuiz(b, {
    kicker: 'Prediction B',
    prompt: 'Reset, run two forward passes again, then change Reach L from 24 to 40 and run two reverse passes. Do the drops un-stir into circles?',
    options: ['Yes, the stroke direction is what matters', 'No, a permanent residue is left'],
    answerIndex: 1,
    explanation: 'The reverse stroke now has a different shift profile, so each lane returns by the wrong amount and the plumes stay. Max return error ends near 95.9 px. Un-stirring only works if you retrace the same profile.',
  });
}
