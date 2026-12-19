// Chapter 4 demo: two soapy drops (or one drop on bare water) relax until their surface pressures match.
import { el, clamp, makeCanvas, button, slider, checkbox, toggleGroup, readoutRow, demoCard, visibleLoop, prefersReducedMotion } from './trail-a-common.js';
import { mountQuiz } from './widgets.js';

export const QMAX = 4.0;
export const PI0 = 4 / 3;
export const KAPPA = 1.5;
export const SUBSTEPS = 20;
export const DT_SUB = 1 / (60 * SUBSTEPS);

export const piSoft = (Q) => 2.5 * Math.max(0, Math.sqrt(Math.max(Q, 0)) - 1);
export function piVolmer(Q) {
  const phi = Math.min(Q / QMAX, 0.95);
  return Math.max(0, Q / (1 - phi) - PI0);
}
export const piFor = (law) => (law === 'soft' ? piSoft : piVolmer);

export class SoapTank {
  constructor() {
    this.law = 'soft';
    this.tankMode = 'confined'; // 'confined' | 'open'
    this.gA = 3.0;
    this.gB = 1.0;
    this.tankArea = 2.0;
    this.time = 0;
    this.resetDrops();
  }

  get Atank() { return this.tankMode === 'open' ? 10.0 : this.tankArea; }

  resetDrops() {
    this.time = 0;
    if (this.tankMode === 'open') {
      this.AA = 0.5;
      this.AB = 0;
    } else {
      this.AA = this.tankArea / 2;
      this.AB = this.tankArea / 2;
    }
  }

  get Pi() { return piFor(this.law); }
  get QA() { return this.gA / this.AA; }
  get QB() { return this.gB / this.AB; }
  get PiA() { return this.Pi(this.QA); }
  get PiB() { return this.tankMode === 'open' ? 0 : this.Pi(this.QB); }
  get dPi() { return this.PiA - this.PiB; }
  get crowding() { return (this.tankMode === 'open' ? this.gA : this.gA + this.gB) / this.Atank; }

  // Pressure difference as a function of Drop A's area, with Drop B taking whatever room is left.
  dPiAt(a) {
    const Pi = this.Pi;
    return Pi(this.gA / a) - Pi(this.gB / (this.Atank - a));
  }

  // One stability-clamped substep.
  substep() {
    const Pi = this.Pi;
    if (this.tankMode === 'open') {
      const eps = 1e-4 * this.AA;
      const s = Math.abs(Pi(this.gA / (this.AA + eps)) - Pi(this.gA / this.AA)) / eps;
      const dt = s > 1e-9 ? Math.min(DT_SUB, 0.4 / (KAPPA * s)) : DT_SUB;
      const dA = Math.min(KAPPA * Pi(this.QA) * dt, 0.02 * this.AA);
      this.AA = Math.min(10.0, this.AA + dA);
      this.time += dt;
      return;
    }
    const lo = 0.05 * this.Atank;
    const hi = 0.95 * this.Atank;
    const m = Math.min(this.AA, this.AB);
    const eps = 1e-4 * m;
    const d0 = this.dPiAt(this.AA);
    const s = Math.abs((this.dPiAt(Math.min(this.AA + eps, hi)) - d0) / eps);
    const dt = s > 1e-9 ? Math.min(DT_SUB, 0.4 / (KAPPA * s)) : DT_SUB;
    const dA = clamp(KAPPA * d0 * dt, -0.02 * m, 0.02 * m);
    this.AA = clamp(this.AA + dA, lo, hi);
    this.AB = this.Atank - this.AA;
    this.time += dt;
  }

  // 60 fps frame: 20 substeps. The clock advances by the substep sizes actually used.
  frame() {
    for (let i = 0; i < SUBSTEPS; i++) this.substep();
  }

  slope(Q) {
    const Pi = this.Pi;
    return (Pi(Q + 0.01) - Pi(Q - 0.01)) / 0.02;
  }

  settled() {
    if (this.tankMode === 'open') return Math.abs(KAPPA * this.PiA) < 2e-3;
    return Math.abs(this.dPi) < 1e-3;
  }
}

const f = (v, d = 2) => v.toFixed(d);
const COBALT = '#6aa6e8';
const OCHRE = '#e0a040';

export function mountSoapDemo(host) {
  if (!host) return;
  const S = new SoapTank();
  let running = false;
  let overlay = false;
  let acc = 0;
  const reduced = prefersReducedMotion();

  const card = demoCard('Soap tug-of-war', 'Release the drops and watch the border move until the two pressures match.');
  const left = makeCanvas(420, 240);
  left.canvas.setAttribute('role', 'img');
  left.canvas.setAttribute('aria-label', 'Side view of a tray with two soapy drops pushing on each other.');
  const right = makeCanvas(340, 240);
  right.canvas.setAttribute('role', 'img');
  right.canvas.setAttribute('aria-label', 'Graph of surface pressure against effective soap concentration.');
  const grid = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px;align-items:start' }, left.box, right.box);

  const law = toggleGroup([['soft', 'Soft (q = 1/2)'], ['volmer', 'Volmer crowding']], 'soft', (v) => { S.law = v; refresh(); });
  const overlayCb = checkbox('Overlay both', { onChange: (v) => { overlay = v; refresh(); } });
  const tankMode = toggleGroup([['confined', 'Confined tank (A vs. B)'], ['open', 'Open bare bath (lone drop A)']], 'confined', (v) => {
    S.tankMode = v;
    S.resetDrops();
    running = false;
    bGo.textContent = 'Release / Relax';
    syncControls();
    refresh();
  });
  const gA = slider('Drop A gall strength g_A', { min: 0.5, max: 5, step: 0.1, value: 3, format: (v) => v.toFixed(1), onInput: (v) => { S.gA = v; refresh(); } });
  const gB = slider('Drop B gall strength g_B', { min: 0.5, max: 5, step: 0.1, value: 1, format: (v) => v.toFixed(1), onInput: (v) => { S.gB = v; refresh(); } });
  const tank = slider('Tank area A_tank', {
    min: 1.2, max: 6, step: 0.1, value: 2, format: (v) => v.toFixed(1),
    onInput: (v) => {
      // Keep each drop's share of the tank when the tank grows or shrinks.
      const share = S.AA / S.Atank;
      S.tankArea = v;
      S.AA = share * v;
      S.AB = v - S.AA;
      refresh();
    },
  });
  const bGo = button('Release / Relax', () => {
    running = !running;
    bGo.textContent = running ? 'Pause' : 'Release / Relax';
    if (running) kick();
  }, { primary: true });
  const bReset = button('Reset drops', () => {
    running = false;
    bGo.textContent = 'Release / Relax';
    S.resetDrops();
    refresh();
  });

  function syncControls() {
    const open = S.tankMode === 'open';
    gB.wrap.hidden = open;
    tank.wrap.hidden = open;
    ro.cells.dB.hide(open);
  }

  const ro = readoutRow([
    ['dA', 'Drop A (area · Q · Π)'],
    ['dB', 'Drop B (area · Q · Π)'],
    ['imb', 'Pressure imbalance ΔΠ'],
    ['ratio', 'Area ratio A_A / A_B, or rest area (live vs. predicted)'],
    ['stiff', 'Local stiffness dΠ/dQ at Q_A'],
    ['time', 'Time'],
  ]);

  const kick = visibleLoop(left.canvas, (dt) => {
    if (!running) return false;
    // Fixed 60 fps physics frames, independent of display refresh rate.
    acc += dt;
    let n = 0;
    while (acc >= 1 / 60 && n < 4) {
      S.frame();
      acc -= 1 / 60;
      n++;
    }
    if (S.settled()) { running = false; bGo.textContent = 'Release / Relax'; }
    refresh();
    return running;
  });

  function drawTank() {
    const { ctx } = left;
    const W = 420;
    const H = 240;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, W, H);
    const x0 = 20;
    const x1 = W - 20;
    const top = 60;
    const bot = 190;
    const wTank = x1 - x0;
    ctx.strokeStyle = '#3b4048';
    ctx.lineWidth = 2;
    ctx.strokeRect(x0, top, wTank, bot - top);
    const open = S.tankMode === 'open';
    const wA = (S.AA / S.Atank) * wTank;
    const shade = (Q) => clamp(0.25 + 0.2 * Q, 0.25, 0.95);
    // Drop A
    ctx.fillStyle = `rgba(106,166,232,${shade(S.QA)})`;
    ctx.fillRect(x0, top, wA, bot - top);
    if (!open) {
      ctx.fillStyle = `rgba(224,160,64,${shade(S.QB)})`;
      ctx.fillRect(x0 + wA, top, wTank - wA, bot - top);
    } else {
      ctx.fillStyle = 'rgba(77,182,172,0.12)';
      ctx.fillRect(x0 + wA, top, wTank - wA, bot - top);
      ctx.fillStyle = '#878e99';
      ctx.font = '600 12px system-ui, sans-serif';
      ctx.fillText('Bare bath, Π = 0', x0 + wA + 10, top + 22);
    }
    ctx.fillStyle = '#e6e8eb';
    ctx.font = '600 12px system-ui, sans-serif';
    if (wA > 40) ctx.fillText(`A  ${f(S.AA)}`, x0 + 8, bot - 8);
    if (!open && wTank - wA > 40) ctx.fillText(`B  ${f(S.AB)}`, x0 + wA + 8, bot - 8);
    // Tension arrows at the border: each drop pushes into the other, length proportional to its Pi.
    const bx = x0 + wA;
    const ay = (top + bot) / 2;
    const scale = 70 / Math.max(1.5, S.PiA, S.PiB);
    const arrow = (len, dir, color) => {
      if (len < 1) return;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 3;
      const tip = bx + dir * len;
      ctx.beginPath();
      ctx.moveTo(bx, ay);
      ctx.lineTo(tip, ay);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tip, ay);
      ctx.lineTo(tip - dir * 8, ay - 5);
      ctx.lineTo(tip - dir * 8, ay + 5);
      ctx.closePath();
      ctx.fill();
    };
    // Drop A pushes right (toward B or bare bath); Drop B pushes left.
    arrow(S.PiA * scale, +1, COBALT);
    if (!open) arrow(S.PiB * scale, -1, OCHRE);
    ctx.strokeStyle = '#e6e8eb';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(bx, top - 8);
    ctx.lineTo(bx, bot + 8);
    ctx.stroke();
    ctx.fillStyle = '#878e99';
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText(open ? 'Open bare bath (A_tank = 10.0)' : `Confined tank, A_tank = ${f(S.Atank, 1)}`, x0, 22);
    ctx.fillText('Arrow length ∝ Π. Darker fill = higher Q.', x0, 42);
    ctx.fillText(running ? 'Relaxing...' : (S.settled() ? 'At rest' : 'Paused'), x0, H - 20);
  }

  function drawCurve() {
    const { ctx } = right;
    const W = 340;
    const H = 240;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, W, H);
    const qMaxAxis = Math.max(3.8, 1.1 * Math.max(S.QA, S.tankMode === 'open' ? 0 : S.QB));
    const dots = [[S.QA, S.PiA, COBALT, 'A']];
    if (S.tankMode !== 'open') dots.push([S.QB, S.PiB, OCHRE, 'B']);
    const curveTop = (fn) => Math.max(...Array.from({ length: 61 }, (_, i) => fn((i / 60) * qMaxAxis)));
    let yMax = Math.max(1, 1.15 * Math.max(...dots.map((d) => d[1])));
    if (S.law === 'soft' || overlay) yMax = Math.max(yMax, Math.min(curveTop(piSoft), 6));
    if (S.law === 'volmer' || overlay) yMax = Math.max(yMax, Math.min(curveTop(piVolmer), 12));
    const x0 = 40;
    const x1 = W - 12;
    const y0 = H - 34;
    const y1 = 16;
    const X = (q) => x0 + (q / qMaxAxis) * (x1 - x0);
    const Y = (v) => y0 - (clamp(v, 0, yMax * 1.02) / yMax) * (y0 - y1);
    ctx.strokeStyle = '#2d3137';
    ctx.strokeRect(x0, y1, x1 - x0, y0 - y1);
    // Q = 1 stop threshold
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = '#3b4048';
    ctx.beginPath();
    ctx.moveTo(X(1), y1);
    ctx.lineTo(X(1), y0);
    ctx.stroke();
    ctx.setLineDash([]);
    const curve = (fn, color, dash, w) => {
      ctx.strokeStyle = color;
      ctx.setLineDash(dash);
      ctx.lineWidth = w;
      ctx.beginPath();
      for (let i = 0; i <= 160; i++) {
        const q = (i / 160) * qMaxAxis;
        const y = Y(fn(q));
        if (i) ctx.lineTo(X(q), y);
        else ctx.moveTo(X(q), y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    };
    const other = S.law === 'soft' ? piVolmer : piSoft;
    if (overlay) curve(other, 'rgba(167,139,250,0.7)', [5, 4], 1.6);
    curve(S.Pi, '#e9cf7a', [], 2.4);
    for (const [q, p, c, name] of dots) {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(X(q), Y(p), 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#e6e8eb';
      ctx.font = '700 11px system-ui, sans-serif';
      ctx.fillText(name, X(q) + 8, Y(p) - 7);
    }
    ctx.fillStyle = '#878e99';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('Q', x1 - 8, y0 + 15);
    ctx.fillText('0', x0 - 4, y0 + 15);
    ctx.fillText(f(qMaxAxis, 1), x1 - 24, y0 + 28 > H ? H : y0 + 28);
    ctx.fillText('Π', 12, y1 + 8);
    ctx.fillText(f(yMax, 1), 6, y1 + 22);
    ctx.fillText(S.law === 'soft' ? 'Soft: 2.5·max(0, √Q − 1)' : 'Volmer: Q/(1 − φ) − 4/3', x0 + 8, H - 6);
    if (S.law === 'volmer' && (S.QA >= 3.8 || (S.tankMode !== 'open' && S.QB >= 3.8))) {
      ctx.fillStyle = 'rgba(248,113,113,0.2)';
      ctx.fillRect(x0 + 8, y1 + 8, 190, 22);
      ctx.fillStyle = '#fca5a5';
      ctx.font = '600 11.5px system-ui, sans-serif';
      ctx.fillText('Over-packed (near Q_max = 4)', x0 + 14, y1 + 23);
    }
  }

  function refresh() {
    drawTank();
    drawCurve();
    const { cells } = ro;
    cells.dA.set(`${f(S.AA)} · ${f(S.QA)} · ${f(S.PiA)}`);
    if (S.tankMode !== 'open') cells.dB.set(`${f(S.AB)} · ${f(S.QB)} · ${f(S.PiB)}`);
    cells.imb.set(f(S.dPi, 3));
    if (S.tankMode === 'open') {
      const text = S.gA <= 1 + 1e-9 ? `Q_A ≤ 1: no pressure, so the drop stays at A = ${f(S.gA)}` : `A_A = ${f(S.AA)}; predicted rest area = M_A = ${f(S.gA)}`;
      cells.ratio.set(text);
    } else if (S.crowding >= 1) {
      cells.ratio.set(`${f(S.AA / S.AB)} : 1 vs. ${f(S.gA / S.gB)} : 1`);
    } else {
      cells.ratio.set('Uncrowded: both settle to Π = 0 before equal Q');
    }
    cells.stiff.set(f(S.slope(S.QA)));
    cells.time.set(`${f(S.time, 2)} s${S.settled() ? ' (at rest)' : ''}`);
  }

  syncControls();
  const row1 = el('div', { className: 'demo-controls' }, law.wrap, overlayCb.wrap, tankMode.wrap);
  const row2 = el('div', { className: 'demo-controls' }, gA.wrap, gB.wrap, tank.wrap);
  const row3 = el('div', { className: 'demo-controls' }, bGo, bReset);
  card.append(grid, row1, row2, row3, ro.row);
  host.replaceChildren(card);
  refresh();
  void reduced;
}

export function mountSoapPrediction(host) {
  if (!host) return;
  const a = el('div');
  const b = el('div');
  const c = el('div');
  host.replaceChildren(a, b, c);
  mountQuiz(a, {
    kicker: 'Prediction 1 of 3',
    prompt: 'Confined tank, g_A = 3.0, g_B = 1.0, A_tank = 2.0, soft law. Click Reset drops, then Release / Relax. Where do the two areas settle?',
    options: ['A_A = 1.00, A_B = 1.00', 'A_A = 1.50, A_B = 0.50', 'A_A = 1.80, A_B = 0.20'],
    answerIndex: 1,
    explanation: 'The tank is crowded: (3.0 + 1.0) / 2.0 = 2.0, which is at least 1. At rest both drops share Q = 2.0, so each area is proportional to its gall strength. Drop A gets 3/4 of 2.0 and Drop B gets 1/4.',
  });
  mountQuiz(b, {
    kicker: 'Prediction 2 of 3',
    prompt: 'Switch to Volmer crowding, reset, and release again. What changes?',
    options: ['The resting ratio changes', 'The ratio stays 3 : 1, and the pressures and speed change'],
    answerIndex: 1,
    explanation: 'Both drops still stop when Q_A = Q_B = 2.0, so the ratio is 3 : 1 under either law. At Q = 2 the soft law has slope about 0.88 and Volmer has slope 4.00, so the Volmer drops relax faster.',
  });
  mountQuiz(c, {
    kicker: 'Prediction 3 of 3',
    prompt: 'Switch to Open bare bath with g_A = 3.0. Drop A starts at A = 0.5. Where does it stop on its own?',
    options: ['A = 1.0', 'A = 3.0', 'A = 6.0'],
    answerIndex: 1,
    explanation: 'The drop spreads until Q = 3.0 / A falls to 1, which happens at A = M_A = 3.0. Both pressure laws give the same resting area, and the drop slows as it gets close.',
  });
}
