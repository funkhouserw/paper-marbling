// Chapter 1 demo: drops pushing older ink outward, with live area bookkeeping.
import { el, clamp, shoelace, pointInPolygon, centroidOfVertices, circlePolygon, makeCanvas, button, slider, checkbox, readoutRow, demoCard } from './trail-a-common.js';
import { mountQuiz } from './widgets.js';

export const PALETTE = ['#1f4e79', '#c9822b', '#a23b3b', '#3f7d58', '#6b4c8a', '#2e8aa0'];

// Push every point away from (cx, cy) so the area enclosed by any loop around the drop grows by pi R^2.
export function pushPoint(x, y, cx, cy, R) {
  const dx = x - cx;
  const dy = y - cy;
  const r = Math.hypot(dx, dy);
  if (r <= 1e-6) return [cx + R, cy];
  const s = Math.sqrt(r * r + R * R) / r;
  return [cx + dx * s, cy + dy * s];
}

export class DropTray {
  constructor() {
    this.drops = [];
    this.lastCheck = null;
    this.last = null;
  }

  clear() {
    this.drops = [];
    this.lastCheck = null;
    this.last = null;
  }

  addDrop(cx, cy, R, N, color) {
    // Record Drop 1's nearest vertex before the push, so the formula check compares like with like.
    let check = null;
    if (this.drops.length) {
      const p = this.drops[0].poly;
      let best = Infinity;
      let bi = 0;
      for (let i = 0; i < p.length / 2; i++) {
        const d = Math.hypot(p[2 * i] - cx, p[2 * i + 1] - cy);
        if (d < best) { best = d; bi = i; }
      }
      check = { vertex: bi, r: best, before: [p[2 * bi], p[2 * bi + 1]] };
    }
    for (const d of this.drops) {
      const p = d.poly;
      for (let i = 0; i < p.length / 2; i++) {
        const q = pushPoint(p[2 * i], p[2 * i + 1], cx, cy, R);
        p[2 * i] = q[0];
        p[2 * i + 1] = q[1];
      }
    }
    if (check) {
      const p = this.drops[0].poly;
      check.after = [p[2 * check.vertex], p[2 * check.vertex + 1]];
      check.rAfterMeasured = Math.hypot(check.after[0] - cx, check.after[1] - cy);
      check.rAfterFormula = Math.sqrt(check.r * check.r + R * R);
      check.c = [cx, cy];
      check.R = R;
    }
    const poly = circlePolygon(cx, cy, R, N);
    const drop = { poly, color, N, cx, cy, R, A0: shoelace(poly) };
    this.drops.push(drop);
    this.lastCheck = check;
    this.last = { cx, cy, R };
    return drop;
  }

  // Indices (>= 1) of the biggest drops sitting inside Drop 1, with no enclosed drop inside another.
  maximalEnclosed() {
    const out = [];
    if (this.drops.length < 2) return out;
    const first = this.drops[0].poly;
    const enclosed = [];
    for (let m = 1; m < this.drops.length; m++) {
      const [mx, my] = centroidOfVertices(this.drops[m].poly);
      if (pointInPolygon(mx, my, first)) enclosed.push(m);
    }
    for (const m of enclosed) {
      const [mx, my] = centroidOfVertices(this.drops[m].poly);
      let nested = false;
      for (const j of enclosed) {
        if (j >= m) break;
        if (pointInPolygon(mx, my, this.drops[j].poly)) { nested = true; break; }
      }
      if (!nested) out.push(m);
    }
    return out;
  }

  firstDropInkArea() {
    if (!this.drops.length) return 0;
    let a = shoelace(this.drops[0].poly);
    for (const m of this.maximalEnclosed()) a -= shoelace(this.drops[m].poly);
    return a;
  }

  avgRadius(k, cx, cy) {
    const p = this.drops[k].poly;
    let s = 0;
    for (let i = 0; i < p.length / 2; i++) s += Math.hypot(p[2 * i] - cx, p[2 * i + 1] - cy);
    return s / (p.length / 2);
  }

  // Shared centre of all drops (within 1 px) or null.
  sharedCentre() {
    if (this.drops.length < 2) return null;
    const [x0, y0] = centroidOfVertices(this.drops[0].poly);
    for (const d of this.drops) {
      const [x, y] = centroidOfVertices(d.poly);
      if (Math.hypot(x - x0, y - y0) > 1) return null;
    }
    return [x0, y0];
  }
}

const fmt = (v, d = 2) => v.toFixed(d);
const sgn = (v, d = 2) => {
  const t = Math.abs(v).toFixed(d);
  if (Number(t) === 0) return t;
  return `${v > 0 ? '+' : '−'}${t}`;
};

export function mountDropDemo(host) {
  if (!host) return;
  const W = 520;
  const H = 520;
  const tray = new DropTray();
  let colorIdx = 0;
  let showArrows = false;
  let showRing = false;

  const card = demoCard('Drop tray', 'Click the tray to drop ink. Every older outline gets pushed outward.');
  const cv = makeCanvas(W, H, { paper: true, className: 'touch-tap' });
  cv.canvas.setAttribute('role', 'img');
  cv.canvas.setAttribute('aria-label', 'Tray of floating ink drops. Click to add a drop.');

  const R = slider('New drop radius R', { min: 15, max: 80, step: 1, value: 50, format: (v) => `${v} px` });
  const Nsl = slider('Outline vertices N', { min: 12, max: 256, step: 4, value: 128, format: (v) => String(v) });
  const arrowsCb = checkbox('Show push arrows', { onChange: (v) => { showArrows = v; draw(); } });
  const ringCb = checkbox('Highlight Drop 1 ring', { onChange: (v) => { showRing = v; draw(); } });

  const nextColor = () => PALETTE[colorIdx++ % PALETTE.length];
  const place = (x, y, r = R.value) => {
    tray.addDrop(x, y, r, Nsl.value, nextColor());
    refresh();
  };
  const clearAll = () => {
    tray.clear();
    colorIdx = 0;
    refresh();
  };

  const bCenter = button('Drop at exact center', () => place(260, 260), { primary: true });
  const bBull = button('Bullseye (4 concentric drops)', () => {
    clearAll();
    R.set(50);
    for (let i = 0; i < 4; i++) place(260, 260, 50);
  });
  const bCres = button('Off-center crescent', () => {
    clearAll();
    R.set(55);
    place(230, 260, 55);
    place(300, 260, 55);
  });
  const bClear = button('Clear tray', clearAll);

  const ro = readoutRow([
    ['a0', 'Drop 1 initial area'],
    ['an', 'Drop 1 current ink area'],
    ['drift', 'Measured area drift'],
    ['ring', 'Bullseye ring thickness'],
    ['check', 'Last drop formula check'],
  ]);

  cv.canvas.addEventListener('pointerdown', (ev) => {
    const [x, y] = cv.toLocal(ev);
    place(clamp(x, 0, W), clamp(y, 0, H));
  });

  function draw() {
    const { ctx } = cv;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, W, H);
    for (const d of tray.drops) {
      const p = d.poly;
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      for (let i = 1; i < p.length / 2; i++) ctx.lineTo(p[2 * i], p[2 * i + 1]);
      ctx.closePath();
      ctx.fillStyle = d.color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (!tray.drops.length) {
      ctx.fillStyle = '#8a8579';
      ctx.font = '600 15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Click to drop ink', W / 2, H / 2);
      ctx.textAlign = 'start';
    }
    if (showArrows && tray.last) {
      const { cx, cy, R: rr } = tray.last;
      ctx.strokeStyle = '#111317';
      ctx.fillStyle = '#111317';
      ctx.lineWidth = 1.3;
      for (let gy = 0; gy < 12; gy++) {
        for (let gx = 0; gx < 12; gx++) {
          const x = ((gx + 0.5) * W) / 12;
          const y = ((gy + 0.5) * H) / 12;
          const r = Math.hypot(x - cx, y - cy);
          if (r < 1e-6) continue;
          // Each arrow shows where ink sitting at this grid point moves when the last drop landed.
          const [x2, y2] = pushPoint(x, y, cx, cy, rr);
          const ang = Math.atan2(y2 - y, x2 - x);
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - 6 * Math.cos(ang - 0.4), y2 - 6 * Math.sin(ang - 0.4));
          ctx.lineTo(x2 - 6 * Math.cos(ang + 0.4), y2 - 6 * Math.sin(ang + 0.4));
          ctx.closePath();
          ctx.fill();
        }
      }
    }
    if (showRing && tray.drops.length) {
      const p = tray.drops[0].poly;
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#111317';
      ctx.lineWidth = 1;
      for (let i = 0; i < p.length / 2; i++) {
        ctx.beginPath();
        ctx.arc(p[2 * i], p[2 * i + 1], 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      const c = tray.lastCheck;
      if (c) {
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = '#111317';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(c.c[0], c.c[1]);
        ctx.lineTo(c.after[0], c.after[1]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#c0392b';
        ctx.beginPath();
        ctx.arc(c.before[0], c.before[1], 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#111317';
        ctx.font = '600 12px system-ui, sans-serif';
        ctx.fillText(`r = ${fmt(c.r, 1)}`, c.before[0] + 7, c.before[1] - 6);
        ctx.fillText(`r′ = ${fmt(c.rAfterMeasured, 1)}`, c.after[0] + 7, c.after[1] + 14);
      }
    }
  }

  function refresh() {
    draw();
    const { cells } = ro;
    if (!tray.drops.length) {
      for (const k of Object.keys(cells)) cells[k].set('–');
      cells.ring.hide(true);
      return;
    }
    const d1 = tray.drops[0];
    const now = tray.firstDropInkArea();
    const drift = (100 * (now - d1.A0)) / d1.A0;
    cells.a0.set(`${fmt(d1.A0, 1)} px² <span class="muted">(π R₁² = ${fmt(Math.PI * d1.R * d1.R, 1)})</span>`);
    cells.an.set(`${fmt(now, 1)} px²`);
    cells.drift.set(`${sgn(drift)}%`);
    const c = tray.sharedCentre();
    cells.ring.hide(!c);
    if (c) {
      const o = tray.avgRadius(0, c[0], c[1]);
      const inner = tray.avgRadius(1, c[0], c[1]);
      cells.ring.set(`${fmt(o - inner)} px <span class="muted">(outer radius ${fmt(o)} px)</span>`);
    }
    const chk = tray.lastCheck;
    cells.check.set(chk
      ? `r = ${fmt(chk.r, 1)} → √(r² + R²) = ${fmt(chk.rAfterFormula, 2)} px; measured ${fmt(chk.rAfterMeasured, 2)} px`
      : (tray.drops.length > 1 ? '–' : 'place a second drop'));
  }

  const controls = el('div', { className: 'demo-controls' }, bCenter, bBull, bCres, bClear);
  const sliders = el('div', { className: 'demo-controls' }, R.wrap, Nsl.wrap, arrowsCb.wrap, ringCb.wrap);
  card.append(cv.box, controls, sliders, ro.row);
  host.replaceChildren(card);
  refresh();
}

export function mountDropPrediction(host) {
  if (!host) return;
  const a = el('div');
  const b = el('div');
  host.replaceChildren(a, b);
  mountQuiz(a, {
    kicker: 'Prediction 1 of 2',
    prompt: 'Clear the tray, set R = 50 and N = 128, and place one drop at the exact center. Then three more of the same size at the same spot. Before you do, what will Drop 1’s outer radius be?',
    options: ['200 px', '100 px', '150 px'],
    answerIndex: 1,
    explanation: 'Four drops cover 4 × π × 50² = π × 100², so the outer edge is at √(4 × 50²) = 100 px. Radii do not add; areas do.',
  });
  mountQuiz(b, {
    kicker: 'Prediction 2 of 2',
    prompt: 'The ring between Drop 2’s edge and Drop 1’s edge holds all of Drop 1’s ink. Is that ring thicker or thinner than 15 px?',
    options: ['Thicker than 15 px', 'Thinner than 15 px'],
    answerIndex: 1,
    explanation: 'Drop 2’s edge encloses three drops, so it sits at 50√3 ≈ 86.60 px. The ring is 100.00 − 86.60 = 13.40 px thick, and its area is still π × 50² ≈ 7,854 px². Click “Bullseye” and read the ring thickness to check.',
  });
}
