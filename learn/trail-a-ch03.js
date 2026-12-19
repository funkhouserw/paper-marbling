// Chapter 3 demo: a smooth vortex winds a radial ink bar; probe drops show where shear lives.
import { el, clamp, shoelace, perimeter, makeCanvas, button, slider, toggleGroup, readoutRow, demoCard, visibleLoop, prefersReducedMotion } from './trail-a-common.js';
import { mountQuiz } from './widgets.js';

export const CX = 210;
export const CY = 210;
export const PROBE_A = 14; // probe radius a, px

export const omega0 = (G, rc) => G / (2 * Math.PI * rc * rc);

export function omega(r, { mode, G, rc }) {
  const O0 = omega0(G, rc);
  if (mode === 'rigid' || r <= 1e-4) return O0;
  return (G / (2 * Math.PI * r * r)) * (1 - Math.exp(-(r * r) / (rc * rc)));
}

export const speed = (r, p) => (p.mode === 'rigid' ? omega0(p.G, p.rc) * r : r <= 1e-4 ? 0 : (p.G / (2 * Math.PI * r)) * (1 - Math.exp(-(r * r) / (p.rc * p.rc))));

export const spin = (r, p) => (p.mode === 'rigid' ? omega0(p.G, p.rc) : omega0(p.G, p.rc) * Math.exp(-(r * r) / (p.rc * p.rc)));

// Tangential shear slip across a drop of radius a centred at radius r.
export function shearSlip(r, a, p) {
  return r * Math.abs(omega(Math.max(0, r - a), p) - omega(r + a, p));
}

// r |dOmega/dr| by central differences, used only for the graph.
export function shearRate(r, p) {
  const h = 0.25;
  return r * Math.abs((omega(r + h, p) - omega(Math.max(0, r - h), p)) / (r + h - Math.max(0, r - h)));
}

export const tMax = (p) => Math.min(8.0, (12 * Math.PI) / omega0(p.G, p.rc));

// Closed-form advection: each point keeps its radius and turns by Omega(r0) t.
export function advect(poly, t, p, out = new Float64Array(poly.length)) {
  for (let i = 0; i < poly.length / 2; i++) {
    const dx = poly[2 * i] - CX;
    const dy = poly[2 * i + 1] - CY;
    const r0 = Math.hypot(dx, dy);
    const th = Math.atan2(dy, dx) + omega(r0, p) * t;
    out[2 * i] = CX + r0 * Math.cos(th);
    out[2 * i + 1] = CY + r0 * Math.sin(th);
  }
  return out;
}

export function makeBar() {
  // 600 boundary vertices: 300 along the top edge out, 300 along the bottom edge back.
  const n = 300;
  const w = 3;
  const p = new Float64Array(1200);
  for (let i = 0; i < n; i++) {
    const r = (190 * i) / (n - 1);
    p[2 * i] = CX + r;
    p[2 * i + 1] = CY - w;
    p[2 * (2 * n - 1 - i)] = CX + r;
    p[2 * (2 * n - 1 - i) + 1] = CY + w;
  }
  return p;
}

export function makeProbe(r, ang, a = PROBE_A) {
  const px = CX + r * Math.cos(ang);
  const py = CY + r * Math.sin(ang);
  const poly = new Float64Array(128);
  for (let i = 0; i < 64; i++) {
    const t = (2 * Math.PI * i) / 64;
    poly[2 * i] = px + a * Math.cos(t);
    poly[2 * i + 1] = py + a * Math.sin(t);
  }
  // Crosshair: one arm tangent to the orbit, one pointing outward; each arm is a short polyline of material points.
  const arms = [];
  const tang = [-Math.sin(ang), Math.cos(ang)];
  const rad = [Math.cos(ang), Math.sin(ang)];
  for (const dir of [tang, rad]) {
    const pts = new Float64Array(2 * 17);
    for (let k = 0; k < 17; k++) {
      const s = ((k - 8) / 8) * a * 0.8;
      pts[2 * k] = px + dir[0] * s;
      pts[2 * k + 1] = py + dir[1] * s;
    }
    arms.push(pts);
  }
  return { poly, arms, r, ang, p0: { area: shoelace(poly), perim: perimeter(poly) } };
}

const f = (v, d = 2) => v.toFixed(d);

export function mountVortexDemo(host) {
  if (!host) return;
  const p = { mode: 'lamb', G: 36000, rc: 55 };
  let t = 0;
  let playing = false;
  const bar0 = makeBar();
  const probes = [
    { name: 'A', color: '#1f4e79', ...makeProbe(20, -Math.PI / 2) },
    { name: 'B', color: '#c9822b', ...makeProbe(85, -Math.PI / 2) },
  ];
  const reduced = prefersReducedMotion();

  const card = demoCard('Vortex tray', 'Drag Probe A or Probe B to a new radius. Dragging resets t to 0.');
  const left = makeCanvas(420, 420, { paper: true, className: 'touch-drag' });
  left.canvas.setAttribute('role', 'img');
  left.canvas.setAttribute('aria-label', 'A radial ink bar winding into a spiral around a vortex center, with two probe drops.');
  const right = makeCanvas(320, 260);
  right.canvas.setAttribute('role', 'img');
  right.canvas.setAttribute('aria-label', 'Graph of speed, angular speed and shear against radius.');
  const grid = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px;align-items:start' }, left.box, right.box);

  const tSlider = slider('Swirl time t', { min: 0, max: tMax(p), step: 0.05, value: 0, format: (v) => `${v.toFixed(2)} s`, onInput: (v) => { t = v; refresh(); } });
  const rcSlider = slider('Core radius r_c', { min: 25, max: 110, step: 5, value: 55, format: (v) => `${v} px`, onInput: (v) => { p.rc = v; paramsChanged(); } });
  const gSlider = slider('Vortex strength Γ', { min: 10000, max: 80000, step: 2000, value: 36000, format: (v) => `${v}`, onInput: (v) => { p.G = v; paramsChanged(); } });
  const modeGroup = toggleGroup([['lamb', 'Lamb–Oseen vortex'], ['rigid', 'Rigid merry-go-round']], 'lamb', (v) => { p.mode = v; refresh(); });
  const bPlay = button('Play', () => {
    playing = !playing;
    if (playing && t >= tMax(p) - 1e-9) t = 0;
    bPlay.textContent = playing ? 'Pause' : 'Play';
    if (playing) kick();
  }, { primary: true });
  const bReset = button('Reset (t = 0)', () => { t = 0; playing = false; bPlay.textContent = 'Play'; refresh(); });

  function paramsChanged() {
    const m = tMax(p);
    tSlider.setRange(0, m);
    if (t > m) t = m;
    refresh();
  }

  const kick = visibleLoop(left.canvas, (dt) => {
    if (!playing) return false;
    t = Math.min(tMax(p), t + dt);
    if (t >= tMax(p)) { playing = false; bPlay.textContent = 'Play'; }
    refresh();
    return playing;
  });

  const readTable = el('div', { className: 'table-wrap' });

  // Pointer dragging of probes
  let dragging = null;
  left.canvas.addEventListener('pointerdown', (ev) => {
    const [x, y] = left.toLocal(ev);
    // The probes are pulled from their start layout, so pick the nearest one at t = 0 positions of their current anchor.
    let best = null;
    let bd = 40;
    for (const pr of probes) {
      const c = advect(new Float64Array([CX + pr.r * Math.cos(pr.ang), CY + pr.r * Math.sin(pr.ang)]), t, p);
      const d = Math.hypot(c[0] - x, c[1] - y);
      if (d < bd) { bd = d; best = pr; }
    }
    if (best) {
      dragging = best;
      left.canvas.setPointerCapture?.(ev.pointerId);
      moveProbe(best, x, y);
    }
  });
  left.canvas.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const [x, y] = left.toLocal(ev);
    moveProbe(dragging, x, y);
  });
  const endDrag = () => { dragging = null; };
  left.canvas.addEventListener('pointerup', endDrag);
  left.canvas.addEventListener('pointercancel', endDrag);

  function moveProbe(pr, x, y) {
    const dx = x - CX;
    const dy = y - CY;
    const r = clamp(Math.hypot(dx, dy), 0, 185);
    const ang = Math.atan2(dy, dx);
    Object.assign(pr, makeProbe(r, r < 1e-6 ? pr.ang : ang));
    t = 0;
    refresh();
  }

  function drawGraph() {
    const { ctx } = right;
    const W = 320;
    const H = 260;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, W, H);
    const x0 = 34;
    const x1 = W - 10;
    const y0 = H - 34;
    const y1 = 16;
    const N = 190;
    const curves = { v: [], om: [], sh: [] };
    for (let i = 0; i <= N; i++) {
      const r = i;
      curves.v.push(speed(r, p));
      curves.om.push(omega(r, p));
      curves.sh.push(i === 0 ? 0 : shearRate(r, p));
    }
    const norm = (arr) => {
      const mx = Math.max(...arr);
      return arr.map((v) => (mx > 1e-9 ? v / mx : 0));
    };
    const X = (r) => x0 + (r / 190) * (x1 - x0);
    const Y = (v) => y0 - v * (y0 - y1);
    ctx.strokeStyle = '#2d3137';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0, y1, x1 - x0, y0 - y1);
    const line = (arr, color, dash) => {
      ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      norm(arr).forEach((v, i) => (i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v))));
      ctx.stroke();
      ctx.setLineDash([]);
    };
    line(curves.v, '#6aa6e8', []);
    line(curves.om, '#f59e0b', [7, 4]);
    line(curves.sh, '#4db6ac', [2, 3]);
    const vline = (r, color, label) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(X(r), y1);
      ctx.lineTo(X(r), y0);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = '600 10.5px system-ui, sans-serif';
      ctx.fillText(label, X(r) + 3, y1 + 11);
    };
    vline(p.rc, '#9aa0a8', 'r_c');
    vline(probes[0].r, '#6aa6e8', 'A');
    vline(probes[1].r, '#e0a040', 'B');
    ctx.fillStyle = '#878e99';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('0', x0 - 4, y0 + 14);
    ctx.fillText('190 px', x1 - 34, y0 + 14);
    ctx.fillText('radius r', (x0 + x1) / 2 - 20, y0 + 14);
    const lg = [['v(r)', '#6aa6e8'], ['Ω(r)', '#f59e0b'], ['r|dΩ/dr|', '#4db6ac']];
    lg.forEach(([txt, c], i) => {
      ctx.fillStyle = c;
      ctx.fillText(txt, x0 + 8 + i * 70, H - 8);
    });
    // Peak of the shear-rate curve, found from the plotted values.
    const sh = curves.sh;
    let pk = 0;
    for (let i = 1; i < sh.length; i++) if (sh[i] > sh[pk]) pk = i;
    return pk;
  }

  const peakNote = el('div', { className: 'readout', style: 'margin-top:8px' });

  function drawBath() {
    const { ctx } = left;
    ctx.clearRect(0, 0, 420, 420);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, 420, 420);
    ctx.strokeStyle = '#8a8579';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.arc(CX, CY, p.rc, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    const bar = advect(bar0, t, p);
    ctx.beginPath();
    ctx.moveTo(bar[0], bar[1]);
    for (let i = 1; i < bar.length / 2; i++) ctx.lineTo(bar[2 * i], bar[2 * i + 1]);
    ctx.closePath();
    ctx.fillStyle = 'rgba(160,60,40,0.85)';
    ctx.fill();
    for (const pr of probes) {
      const poly = advect(pr.poly, t, p);
      ctx.beginPath();
      ctx.moveTo(poly[0], poly[1]);
      for (let i = 1; i < 64; i++) ctx.lineTo(poly[2 * i], poly[2 * i + 1]);
      ctx.closePath();
      ctx.fillStyle = pr.color;
      ctx.globalAlpha = 0.88;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#111317';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.8;
      for (const arm of pr.arms) {
        const a = advect(arm, t, p);
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        for (let i = 1; i < a.length / 2; i++) ctx.lineTo(a[2 * i], a[2 * i + 1]);
        ctx.stroke();
      }
      const lab = advect(new Float64Array([CX + pr.r * Math.cos(pr.ang), CY + pr.r * Math.sin(pr.ang)]), t, p);
      ctx.fillStyle = '#111317';
      ctx.font = '700 12px system-ui, sans-serif';
      ctx.fillText(pr.name, lab[0] + PROBE_A + 3, lab[1] - PROBE_A - 2);
    }
    ctx.fillStyle = '#111317';
    ctx.beginPath();
    ctx.arc(CX, CY, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }

  function refresh() {
    tSlider.set(t);
    drawBath();
    const pk = drawGraph();
    peakNote.innerHTML = p.mode === 'rigid'
      ? 'Shear rate r|dΩ/dr|: <strong>0 everywhere</strong>, since Ω is constant'
      : `Shear rate r|dΩ/dr| peaks at <strong>r = ${pk} px</strong> (${f(pk / p.rc)} r_c)`;
    const rows = [
      ['Radius r', (pr) => `${f(pr.r, 1)} px (${f(pr.r / p.rc)} r_c)`],
      ['Linear speed v(r)', (pr) => `${f(speed(pr.r, p), 1)} px/s`],
      ['Angular speed Ω(r)', (pr) => `${f(omega(pr.r, p))} rad/s`],
      ['Shear slip S = r·|Ω(r−a) − Ω(r+a)|', (pr) => `${f(shearSlip(pr.r, PROBE_A, p), 1)} px/s`],
      ['Crosshair spin', (pr) => `${f(spin(pr.r, p))} rad/s`],
      ['Perimeter stretch', (pr) => `${f(perimeter(advect(pr.poly, t, p)) / pr.p0.perim)}×`],
      ['Probe area change', (pr) => `${(() => { const v = (100 * (shoelace(advect(pr.poly, t, p)) - pr.p0.area)) / pr.p0.area; const s = Math.abs(v).toFixed(2); return Number(s) === 0 ? s : `${v > 0 ? '+' : '−'}${s}`; })()}%`],
    ];
    const tbl = el('table');
    tbl.append(el('thead', {}, el('tr', {}, el('th', { textContent: 'At this time' }), el('th', { textContent: 'Probe A' }), el('th', { textContent: 'Probe B' }))));
    const tb = el('tbody');
    for (const [label, fn] of rows) tb.append(el('tr', {}, el('td', { textContent: label }), el('td', { textContent: fn(probes[0]) }), el('td', { textContent: fn(probes[1]) })));
    tbl.append(tb);
    readTable.replaceChildren(tbl);
  }

  const controls = el('div', { className: 'demo-controls' }, bPlay, bReset, tSlider.wrap, modeGroup.wrap);
  const controls2 = el('div', { className: 'demo-controls' }, rcSlider.wrap, gSlider.wrap);
  card.append(grid, peakNote, controls, controls2, readTable);
  host.replaceChildren(card);
  refresh();
  void reduced;
}

export function mountVortexPrediction(host) {
  if (!host) return;
  const a = el('div');
  const b = el('div');
  const c = el('div');
  host.replaceChildren(a, b, c);
  mountQuiz(a, {
    kicker: 'Prediction 1 of 3',
    prompt: 'Lamb–Oseen mode, r_c = 55, Γ = 36000, Probe A at 20 px and Probe B at 85 px. At t = 4.0 s, which probe has turned through the larger angle?',
    options: ['Probe A, inside the core', 'Probe B, outside the core'],
    answerIndex: 0,
    explanation: 'Ω(20) is about 1.77 rad/s and Ω(85) is about 0.72 rad/s. Inner rings turn faster, so Probe A has swept the bigger angle.',
  });
  mountQuiz(b, {
    kicker: 'Prediction 2 of 3',
    prompt: 'Which probe shows the larger tangential shear slip S, and which one gets stretched into a crescent?',
    options: ['Probe A', 'Probe B'],
    answerIndex: 1,
    explanation: 'The angular-speed gaps are close, about 0.31 rad/s for A and 0.36 rad/s for B, but S multiplies by the radius. S is about 6.2 px/s for A and about 30.6 px/s for B, nearly five times larger. Check the table at t = 4.0 s.',
  });
  mountQuiz(c, {
    kicker: 'Prediction 3 of 3',
    prompt: 'Switch to the rigid merry-go-round and scrub to t = 4.0 s. What happens to Probe B’s shear slip and perimeter stretch?',
    options: ['Both stay near their vortex values', 'S falls to 0 and the stretch stays at 1.00×'],
    answerIndex: 1,
    explanation: 'With one angular speed everywhere, neighbouring rings never slide past each other. S = 0 px/s and the probe keeps its round shape, even though it is still going around.',
  });
}
