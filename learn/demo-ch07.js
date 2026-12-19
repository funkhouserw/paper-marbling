// Chapter 07 sandbox: shove a walled 24 x 24 tank, solve for pressure, split the shove into swirl + push.
// The solver functions at the top are pure (no DOM) so they can be tested under Node.
// Every number the page shows is computed from these arrays.

export const N = 24; // cells per side, cell width = 1
export const SHOVE = 2.0; // preset strength S
export const WIDTH = 2.5; // Gaussian width w_g, in cells
export const OMEGA = 1.72; // over-relaxation factor
export const CONVERGE_SWEEPS = 180;
export const TRACER_COUNT = 120;

const uIdx = (i, j) => j * (N + 1) + i; // u: (N+1) x N, left wall of cell (i, j), located at (i, j + 0.5)
const vIdx = (i, j) => j * N + i; // v: N x (N+1), bottom wall of cell (i, j), located at (i + 0.5, j)
const cIdx = (i, j) => j * N + i;

export function createField() {
  return {
    u: new Float64Array((N + 1) * N),
    v: new Float64Array(N * (N + 1)),
    p: new Float64Array(N * N),
    scratch: new Float64Array(N * N),
    sweeps: 0,
    // derived (filled by refreshField)
    uf: new Float64Array((N + 1) * N),
    vf: new Float64Array(N * (N + 1)),
    d0: new Float64Array(N * N),
    d1: new Float64Array(N * N),
    stats: null,
  };
}

export function clearVelocity(f) {
  f.u.fill(0);
  f.v.fill(0);
}

export function resetPressure(f) {
  f.p.fill(0);
  f.sweeps = 0;
}

// Adds a Gaussian shove (Sx, Sy) centred at (xc, yc) to interior faces only.
export function paintShove(f, xc, yc, Sx, Sy, w = WIDTH) {
  const k = 1 / (2 * w * w);
  for (let j = 0; j < N; j++) {
    for (let i = 1; i < N; i++) {
      const r2 = (i - xc) ** 2 + (j + 0.5 - yc) ** 2;
      f.u[uIdx(i, j)] += Sx * Math.exp(-r2 * k);
    }
  }
  for (let j = 1; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const r2 = (i + 0.5 - xc) ** 2 + (j - yc) ** 2;
      f.v[vIdx(i, j)] += Sy * Math.exp(-r2 * k);
    }
  }
}

export function paintRadial(f, xc, yc, S = SHOVE, w = WIDTH) {
  const k = 1 / (2 * w * w);
  for (let j = 0; j < N; j++) {
    for (let i = 1; i < N; i++) {
      const x = i, y = j + 0.5;
      f.u[uIdx(i, j)] += S * ((x - xc) / w) * Math.exp(-((x - xc) ** 2 + (y - yc) ** 2) * k);
    }
  }
  for (let j = 1; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = i + 0.5, y = j;
      f.v[vIdx(i, j)] += S * ((y - yc) / w) * Math.exp(-((x - xc) ** 2 + (y - yc) ** 2) * k);
    }
  }
}

export const PRESETS = {
  horizontal: (f) => paintShove(f, 12, 12, SHOVE, 0),
  radial: (f) => paintRadial(f, 12, 12),
  opposing: (f) => {
    paintShove(f, 12, 16, SHOVE, 0);
    paintShove(f, 12, 8, -SHOVE, 0);
  },
  clear: () => {},
};

export function applyPreset(f, name) {
  clearVelocity(f);
  resetPressure(f);
  PRESETS[name](f);
  refreshField(f);
}

export function divergence(u, v, out) {
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      out[cIdx(i, j)] = u[uIdx(i + 1, j)] - u[uIdx(i, j)] + v[vIdx(i, j + 1)] - v[vIdx(i, j)];
    }
  }
}

function subtractMean(p) {
  let m = 0;
  for (let k = 0; k < p.length; k++) m += p[k];
  m /= p.length;
  for (let k = 0; k < p.length; k++) p[k] -= m;
}

// One Jacobi sweep: every cell reads the old snapshot, writes a new one.
export function jacobiSweep(f) {
  const { p, d0, scratch: q } = f;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      let s = 0, n = 0;
      if (i > 0) { s += p[cIdx(i - 1, j)]; n++; }
      if (i < N - 1) { s += p[cIdx(i + 1, j)]; n++; }
      if (j > 0) { s += p[cIdx(i, j - 1)]; n++; }
      if (j < N - 1) { s += p[cIdx(i, j + 1)]; n++; }
      q[cIdx(i, j)] = (s - d0[cIdx(i, j)]) / n;
    }
  }
  p.set(q);
  subtractMean(p);
  f.sweeps += 1;
}

// One Red-Black over-relaxed sweep: even (i + j) cells first, then odd.
export function redBlackSweep(f, omega = OMEGA) {
  const { p, d0 } = f;
  for (let colour = 0; colour < 2; colour++) {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        if (((i + j) & 1) !== colour) continue;
        let s = 0, n = 0;
        if (i > 0) { s += p[cIdx(i - 1, j)]; n++; }
        if (i < N - 1) { s += p[cIdx(i + 1, j)]; n++; }
        if (j > 0) { s += p[cIdx(i, j - 1)]; n++; }
        if (j < N - 1) { s += p[cIdx(i, j + 1)]; n++; }
        const k = cIdx(i, j);
        p[k] = (1 - omega) * p[k] + omega * ((s - d0[k]) / n);
      }
    }
  }
  subtractMean(p);
  f.sweeps += 1;
}

// Recomputes net outflow of the shove, the projected velocity, the leftover outflow and the energy split.
export function refreshField(f) {
  const { u, v, p, uf, vf } = f;
  uf.set(u);
  vf.set(v);
  for (let j = 0; j < N; j++) {
    for (let i = 1; i < N; i++) uf[uIdx(i, j)] = u[uIdx(i, j)] - (p[cIdx(i, j)] - p[cIdx(i - 1, j)]);
  }
  for (let j = 1; j < N; j++) {
    for (let i = 0; i < N; i++) vf[vIdx(i, j)] = v[vIdx(i, j)] - (p[cIdx(i, j)] - p[cIdx(i, j - 1)]);
  }
  divergence(u, v, f.d0);
  divergence(uf, vf, f.d1);
  let maxD0 = 0, maxD1 = 0, sumD0 = 0, maxP = 0;
  for (let k = 0; k < N * N; k++) {
    maxD0 = Math.max(maxD0, Math.abs(f.d0[k]));
    maxD1 = Math.max(maxD1, Math.abs(f.d1[k]));
    sumD0 += f.d0[k];
    maxP = Math.max(maxP, Math.abs(p[k]));
  }
  let eTotal = 0, eSwirl = 0, ePush = 0;
  for (let k = 0; k < u.length; k++) {
    eTotal += u[k] * u[k];
    eSwirl += uf[k] * uf[k];
    ePush += (u[k] - uf[k]) ** 2;
  }
  for (let k = 0; k < v.length; k++) {
    eTotal += v[k] * v[k];
    eSwirl += vf[k] * vf[k];
    ePush += (v[k] - vf[k]) ** 2;
  }
  f.stats = {
    sweeps: f.sweeps,
    maxD0,
    maxD1,
    sumD0,
    maxP,
    eTotal,
    eSwirl,
    ePush,
    swirlPct: eTotal > 0 ? (100 * eSwirl) / eTotal : null,
    pushPct: eTotal > 0 ? (100 * ePush) / eTotal : null,
    sumPct: eTotal > 0 ? (100 * (eSwirl + ePush)) / eTotal : null,
  };
  return f.stats;
}

// Runs a preset headlessly: returns stats at 0, `checkpoints` Jacobi sweeps, and after the fast solve.
export function runScenario(preset, checkpoints = [1, 5, 10]) {
  const f = createField();
  applyPreset(f, preset);
  const out = { start: { ...f.stats }, jacobi: {} };
  const last = Math.max(...checkpoints);
  for (let k = 1; k <= last; k++) {
    jacobiSweep(f);
    if (checkpoints.includes(k)) out.jacobi[k] = { ...refreshField(f) };
  }
  resetPressure(f);
  for (let k = 0; k < CONVERGE_SWEEPS; k++) redBlackSweep(f);
  out.converged = { ...refreshField(f) };
  return out;
}

// Bilinear sample of the staggered velocity field at (x, y), in cell units.
export function sampleVelocity(uf, vf, x, y, out) {
  const clamp = (a, lo, hi) => (a < lo ? lo : a > hi ? hi : a);
  // u lives at (i, j + 0.5)
  let gx = clamp(x, 0, N), gy = clamp(y - 0.5, 0, N - 1);
  let i0 = Math.min(Math.floor(gx), N - 1), j0 = Math.min(Math.floor(gy), N - 2);
  let fx = gx - i0, fy = gy - j0;
  out[0] = (1 - fy) * ((1 - fx) * uf[uIdx(i0, j0)] + fx * uf[uIdx(i0 + 1, j0)])
    + fy * ((1 - fx) * uf[uIdx(i0, j0 + 1)] + fx * uf[uIdx(i0 + 1, j0 + 1)]);
  // v lives at (i + 0.5, j)
  gx = clamp(x - 0.5, 0, N - 1);
  gy = clamp(y, 0, N);
  i0 = Math.min(Math.floor(gx), N - 2);
  j0 = Math.min(Math.floor(gy), N - 1);
  fx = gx - i0;
  fy = gy - j0;
  out[1] = (1 - fy) * ((1 - fx) * vf[vIdx(i0, j0)] + fx * vf[vIdx(i0 + 1, j0)])
    + fy * ((1 - fx) * vf[vIdx(i0, j0 + 1)] + fx * vf[vIdx(i0 + 1, j0 + 1)]);
  return out;
}

function midpointStep(uf, vf, pt, dt, tmp) {
  sampleVelocity(uf, vf, pt.x, pt.y, tmp);
  const mx = pt.x + 0.5 * dt * tmp[0];
  const my = pt.y + 0.5 * dt * tmp[1];
  sampleVelocity(uf, vf, mx, my, tmp);
  pt.x += dt * tmp[0];
  pt.y += dt * tmp[1];
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------
// Formatting helpers
const fmtPct = (x) => (x == null ? '—' : `${x.toFixed(1)}%`);
const fmtD = (x) => (x < 1e-4 ? '< 0.0001' : x.toFixed(3));
const fmtTiny = (x) => (x < 1e-10 ? 'below 10⁻¹⁰' : x < 1e-4 ? x.toExponential(1) : x.toFixed(3));

// ---------------------------------------------------------------------------------------------
// DOM
export function mountCh07() {
  const root = document.getElementById('ch07-demo');
  if (!root) return null;
  const $ = (id) => document.getElementById(id);
  const canvas = $('ch07-canvas');
  const box = $('ch07-canvas-box');
  if (!canvas || !box) return null;
  const ctx = canvas.getContext('2d');

  const field = createField();
  applyPreset(field, 'horizontal');

  const reducedMotion = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const state = {
    mode: 1,
    tracers: false,
    visible: true,
    raf: 0,
    hover: null, // {i, j}
    cursor: { i: 12, j: 12 },
    showCursor: false,
    lastMs: null,
    lastMsSweeps: 0,
  };

  // ---- tracers
  const rand = mulberry32(7);
  const tracers = Array.from({ length: TRACER_COUNT }, () => ({ x: 0.5 + rand() * 23, y: 0.5 + rand() * 23, age: Math.floor(rand() * 400) }));
  const tmpV = [0, 0];
  const respawn = (t) => {
    t.x = 0.5 + rand() * 23;
    t.y = 0.5 + rand() * 23;
    t.age = 0;
  };
  const stepTracers = () => {
    for (const t of tracers) {
      midpointStep(field.uf, field.vf, t, 0.35, tmpV);
      t.age++;
      if (t.x < 0.2 || t.x > N - 0.2 || t.y < 0.2 || t.y > N - 0.2 || t.age > 700 || !Number.isFinite(t.x + t.y)) respawn(t);
    }
  };

  // ---- sizing
  let cellPx = 20;
  const sizeCanvas = () => {
    const cssW = Math.max(160, box.clientWidth || 480);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.round(cssW * dpr);
    if (canvas.width !== px || canvas.height !== px) {
      canvas.width = px;
      canvas.height = px;
    }
    canvas.style.height = `${cssW}px`;
    cellPx = px / N;
  };

  // ---- drawing
  const NEUTRAL = [246, 244, 238];
  const RED = [208, 62, 58];
  const BLUE = [44, 108, 196];
  const AMBER = [226, 146, 28];
  const VIOLET = [104, 76, 186];
  const mix = (c, t) => {
    const a = Math.min(1, Math.abs(t)) ** 0.7;
    return `rgb(${Math.round(NEUTRAL[0] + (c[0] - NEUTRAL[0]) * a)},${Math.round(NEUTRAL[1] + (c[1] - NEUTRAL[1]) * a)},${Math.round(NEUTRAL[2] + (c[2] - NEUTRAL[2]) * a)})`;
  };

  const drawArrows = (u, v, alpha) => {
    const K = 1.1; // cells of arrow length per unit of speed
    ctx.strokeStyle = `rgba(27,36,48,${alpha})`;
    ctx.fillStyle = `rgba(27,36,48,${alpha})`;
    ctx.lineWidth = 1.3 / cellPx;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const ux = 0.5 * (u[uIdx(i, j)] + u[uIdx(i + 1, j)]);
        const vy = 0.5 * (v[vIdx(i, j)] + v[vIdx(i, j + 1)]);
        const mag = Math.hypot(ux, vy);
        if (mag < 0.015) continue;
        const cx = i + 0.5, cy = j + 0.5;
        const dx = ux * K, dy = vy * K;
        const x0 = cx - dx / 2, y0 = cy - dy / 2, x1 = cx + dx / 2, y1 = cy + dy / 2;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        const len = Math.hypot(dx, dy);
        const head = Math.min(0.26, len * 0.5);
        const ang = Math.atan2(dy, dx);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - head * Math.cos(ang - 0.45), y1 - head * Math.sin(ang - 0.45));
        ctx.lineTo(x1 - head * Math.cos(ang + 0.45), y1 - head * Math.sin(ang + 0.45));
        ctx.closePath();
        ctx.fill();
      }
    }
  };

  const heat = (arr, scale, posColour, negColour) => {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const val = arr[cIdx(i, j)];
        const t = scale > 0 ? val / scale : 0;
        ctx.fillStyle = mix(t >= 0 ? posColour : negColour, t);
        ctx.fillRect(i, j, 1.02, 1.02);
      }
    }
  };

  const colourScale = () => Math.max(field.stats.maxD0, 0.05);

  const draw = () => {
    const st = field.stats;
    ctx.setTransform(cellPx, 0, 0, cellPx, 0, 0);
    ctx.fillStyle = `rgb(${NEUTRAL.join(',')})`;
    ctx.fillRect(0, 0, N, N);

    if (state.mode === 1) {
      heat(field.d0, colourScale(), BLUE, RED); // d > 0 blue (deficit), d < 0 red (pileup)
    } else if (state.mode === 2) {
      const sc = Math.max(st.maxP, 1e-9);
      heat(field.p, sc, AMBER, VIOLET);
    } else {
      heat(field.d1, colourScale(), BLUE, RED);
    }

    // faint grid
    ctx.strokeStyle = 'rgba(27,36,48,0.08)';
    ctx.lineWidth = 1 / cellPx;
    ctx.beginPath();
    for (let k = 1; k < N; k++) {
      ctx.moveTo(k, 0); ctx.lineTo(k, N);
      ctx.moveTo(0, k); ctx.lineTo(N, k);
    }
    ctx.stroke();

    if (state.mode === 1) {
      drawArrows(field.u, field.v, 0.9);
    } else if (state.mode === 2) {
      // push = shove minus final, per face
      const pu = new Float64Array(field.u.length);
      const pv = new Float64Array(field.v.length);
      for (let k = 0; k < pu.length; k++) pu[k] = field.u[k] - field.uf[k];
      for (let k = 0; k < pv.length; k++) pv[k] = field.v[k] - field.vf[k];
      drawArrows(pu, pv, 0.9);
    } else {
      drawArrows(field.uf, field.vf, state.tracers ? 0.45 : 0.9);
      if (state.tracers) drawTracers();
    }

    // hover / keyboard cell
    const mark = state.showCursor ? state.cursor : state.hover;
    if (mark) {
      ctx.strokeStyle = 'rgba(27,36,48,0.9)';
      ctx.lineWidth = 2 / cellPx;
      ctx.strokeRect(mark.i + 0.04, mark.j + 0.04, 0.92, 0.92);
    }

    // solid outer walls
    ctx.strokeStyle = '#1b2430';
    ctx.lineWidth = 4 / cellPx;
    ctx.strokeRect(0, 0, N, N);
  };

  const drawTracers = () => {
    if (reducedMotion) {
      // static streak per tracer: follow the frozen field for a short distance
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 1.6 / cellPx;
      for (const t of tracers) {
        const pt = { x: t.x, y: t.y };
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        for (let s = 0; s < 40; s++) {
          midpointStep(field.uf, field.vf, pt, 0.35, tmpV);
          if (pt.x < 0.2 || pt.x > N - 0.2 || pt.y < 0.2 || pt.y > N - 0.2) break;
          ctx.lineTo(pt.x, pt.y);
        }
        ctx.stroke();
      }
      return;
    }
    ctx.fillStyle = '#d97706';
    for (const t of tracers) {
      ctx.beginPath();
      ctx.arc(t.x, t.y, 0.17, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  // ---- readouts
  const setText = (id, text) => {
    const n = $(id);
    if (n && n.textContent !== text) n.textContent = text;
  };

  const updateReadouts = () => {
    const st = field.stats;
    setText('ch07-r-sweeps', String(field.sweeps));
    setText('ch07-r-maxd', fmtD(st.maxD1));
    setText('ch07-r-swirl', fmtPct(st.swirlPct));
    setText('ch07-r-push', fmtPct(st.pushPct));
    setText('ch07-r-sum', fmtPct(st.sumPct));
    setText('ch07-r-sumd', Math.abs(st.sumD0) < 1e-9 ? '0 (to rounding)' : st.sumD0.toExponential(1));
    setText('ch07-r-maxd0', st.maxD0.toFixed(3));
    setText('ch07-r-time', state.lastMs == null ? 'not run yet' : `${state.lastMs.toFixed(2)} ms for ${state.lastMsSweeps} sweeps`);
    updateCellReadout();
    updateLegend();
  };

  const updateCellReadout = () => {
    const c = state.showCursor ? state.cursor : state.hover;
    if (!c) {
      setText('ch07-r-cell', 'hover or focus the tank');
      return;
    }
    const k = cIdx(c.i, c.j);
    setText('ch07-r-cell', `(${c.i}, ${c.j}): outflow ${field.d0[k].toFixed(3)} → ${field.d1[k].toFixed(3)}, pressure ${field.p[k].toFixed(3)}`);
  };

  const updateLegend = () => {
    const st = field.stats;
    let text;
    if (state.mode === 1) {
      text = `Colour: net outflow of the shove, full red = pileup (−${colourScale().toFixed(3)}), full blue = deficit (+${colourScale().toFixed(3)}). Arrows: the shove.`;
    } else if (state.mode === 2) {
      text = st.maxP < 1e-9
        ? 'Pressure is still zero everywhere (0 sweeps), so there is no push yet. Press +1 Sweep or Converge.'
        : `Colour: pressure, amber = high, violet = low (full colour at ±${st.maxP.toFixed(3)}). Arrows: the push that pressure subtracts from the shove.`;
    } else {
      text = `Colour: outflow left after the push, on the same scale as tab 1 (full colour = ±${colourScale().toFixed(3)}); it fades to white as the solve converges. Arrows: the projected swirl.`;
    }
    setText('ch07-legend', text);
    const cap = $('ch07-caption');
    if (cap) cap.hidden = !(state.mode === 3 && state.tracers);
  };

  // ---- loop control
  const needLoop = () => state.mode === 3 && state.tracers && !reducedMotion && state.visible && !document.hidden;
  const loop = () => {
    state.raf = 0;
    if (!needLoop()) return;
    stepTracers();
    draw();
    state.raf = requestAnimationFrame(loop);
  };
  const syncLoop = () => {
    if (needLoop() && !state.raf) state.raf = requestAnimationFrame(loop);
    else if (!needLoop() && state.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = 0;
    }
  };

  const update = () => {
    refreshField(field);
    updateReadouts();
    draw();
    syncLoop();
  };

  // ---- controls
  const modeBtns = [...root.querySelectorAll('[data-ch07-mode]')];
  const setMode = (m) => {
    state.mode = m;
    modeBtns.forEach((b) => {
      const on = Number(b.dataset.ch07Mode) === m;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    updateLegend();
    draw();
    syncLoop();
  };
  modeBtns.forEach((b) => b.addEventListener('click', () => setMode(Number(b.dataset.ch07Mode))));

  const loadPreset = (name) => {
    applyPreset(field, name);
    state.lastMs = null;
    update();
  };
  root.querySelectorAll('[data-ch07-preset]').forEach((b) => b.addEventListener('click', () => loadPreset(b.dataset.ch07Preset)));

  const sweepJacobi = (n) => {
    for (let k = 0; k < n; k++) jacobiSweep(field);
    update();
  };
  $('ch07-sweep-1')?.addEventListener('click', () => sweepJacobi(1));
  $('ch07-sweep-10')?.addEventListener('click', () => sweepJacobi(10));
  $('ch07-converge')?.addEventListener('click', () => {
    const t0 = performance.now();
    for (let k = 0; k < CONVERGE_SWEEPS; k++) redBlackSweep(field);
    state.lastMs = performance.now() - t0;
    state.lastMsSweeps = CONVERGE_SWEEPS;
    update();
  });
  $('ch07-reset-p')?.addEventListener('click', () => {
    resetPressure(field);
    update();
  });
  const tracerBox = $('ch07-tracers');
  tracerBox?.addEventListener('change', () => {
    state.tracers = tracerBox.checked;
    updateLegend();
    draw();
    syncLoop();
  });

  // ---- pointer + keyboard painting (a new shove restarts the pressure solve)
  const toCell = (ev) => {
    const r = canvas.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / r.width) * N, y: ((ev.clientY - r.top) / r.height) * N };
  };
  const clampCell = (a) => Math.max(0, Math.min(N - 1, Math.floor(a)));
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    canvas.setPointerCapture?.(ev.pointerId);
    const c = toCell(ev);
    drag = { x: c.x, y: c.y, started: false };
    state.showCursor = false;
  });
  canvas.addEventListener('pointermove', (ev) => {
    const c = toCell(ev);
    if (!drag) {
      const h = { i: clampCell(c.x), j: clampCell(c.y) };
      if (!state.hover || state.hover.i !== h.i || state.hover.j !== h.j) {
        state.hover = h;
        updateCellReadout();
        if (!state.raf) draw();
      }
      return;
    }
    const dx = c.x - drag.x, dy = c.y - drag.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.35) return;
    if (!drag.started) {
      resetPressure(field);
      drag.started = true;
    }
    const s = SHOVE * Math.min(1, dist / 3) * 0.6;
    paintShove(field, c.x, c.y, (dx / dist) * s, (dy / dist) * s);
    drag.x = c.x;
    drag.y = c.y;
    state.hover = { i: clampCell(c.x), j: clampCell(c.y) };
    update();
  });
  const endDrag = () => { drag = null; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('pointerleave', () => {
    if (drag) return;
    state.hover = null;
    updateCellReadout();
    if (!state.raf) draw();
  });
  canvas.addEventListener('focus', () => { state.showCursor = true; updateCellReadout(); if (!state.raf) draw(); });
  canvas.addEventListener('blur', () => { state.showCursor = false; updateCellReadout(); if (!state.raf) draw(); });
  canvas.addEventListener('keydown', (ev) => {
    const dirs = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const d = dirs[ev.key];
    if (!d) return;
    ev.preventDefault();
    state.showCursor = true;
    if (ev.shiftKey) {
      state.cursor.i = Math.max(0, Math.min(N - 1, state.cursor.i + d[0]));
      state.cursor.j = Math.max(0, Math.min(N - 1, state.cursor.j + d[1]));
      updateCellReadout();
      if (!state.raf) draw();
      return;
    }
    resetPressure(field);
    paintShove(field, state.cursor.i + 0.5, state.cursor.j + 0.5, d[0] * SHOVE * 0.5, d[1] * SHOVE * 0.5);
    update();
  });

  // ---- visibility
  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver((entries) => {
      state.visible = entries.some((e) => e.isIntersecting);
      syncLoop();
      if (state.visible) draw();
    }).observe(box);
  }
  document.addEventListener('visibilitychange', syncLoop);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => { sizeCanvas(); draw(); }).observe(box);
  } else {
    window.addEventListener('resize', () => { sizeCanvas(); draw(); });
  }

  sizeCanvas();
  setMode(1);
  update();

  // ---- live numbers quoted in the prose and in the prediction answers
  const scen = {
    horizontal: runScenario('horizontal'),
    radial: runScenario('radial'),
    opposing: runScenario('opposing'),
  };
  fillLive(scen);
  mountPredictions(scen, {
    load: (name, mode = 3) => { loadPreset(name); setMode(mode); $('ch07-demo')?.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' }); },
  });

  return { field, loadPreset, setMode, update };
}

// ---------------------------------------------------------------------------------------------
function fillLive(scen) {
  const h = scen.horizontal, r = scen.radial, t = scen.opposing;
  const vals = {
    cells: String(N * N),
    grid: `${N} × ${N}`,
    sweeps: String(CONVERGE_SWEEPS),
    omega: String(OMEGA),
    width: String(WIDTH),
    shove: SHOVE.toFixed(1),
    hSwirl: fmtPct(h.converged.swirlPct),
    hPush: fmtPct(h.converged.pushPct),
    tSwirl: fmtPct(t.converged.swirlPct),
    tPush: fmtPct(t.converged.pushPct),
    rSwirl: fmtPct(r.converged.swirlPct),
    rPush: fmtPct(r.converged.pushPct),
    hMax0: h.start.maxD0.toFixed(3),
    h5Max: h.jacobi[5].maxD1.toFixed(3),
    h5Sum: fmtPct(h.jacobi[5].sumPct),
    rMax0: r.start.maxD0.toFixed(3),
  };
  document.querySelectorAll('[data-ch07-live]').forEach((n) => {
    const key = n.dataset.ch07Live;
    if (key in vals) n.textContent = vals[key];
  });
}

function mountPredictions(scen, api) {
  const h = scen.horizontal, r = scen.radial, t = scen.opposing;
  const make = (hostId, { prompt, options, answer, setupLabel, setup, explain }) => {
    const host = document.getElementById(hostId);
    if (!host) return;
    const p = document.createElement('p');
    p.style.margin = '0 0 8px';
    p.textContent = prompt;
    const row = document.createElement('div');
    row.className = 'quiz-options';
    const fb = document.createElement('div');
    fb.className = 'quiz-feedback';
    fb.hidden = true;
    fb.setAttribute('aria-live', 'polite');
    const buttons = options.map((label, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'quiz-opt';
      b.textContent = label;
      b.addEventListener('click', () => {
        buttons.forEach((x, j) => {
          x.classList.remove('correct', 'wrong');
          if (j === answer) x.classList.add('correct');
          else if (j === idx) x.classList.add('wrong');
        });
        fb.hidden = false;
        const lead = idx === answer ? '<strong style="color:var(--ok)">Yes.</strong> ' : '<strong style="color:var(--amber)">Not quite.</strong> ';
        fb.innerHTML = lead + explain();
      });
      row.append(b);
      return b;
    });
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'btn btn-sm';
    run.style.marginTop = '10px';
    run.textContent = setupLabel;
    run.addEventListener('click', setup);
    host.replaceChildren(p, row, run, fb);
  };

  make('ch07-pred1', {
    prompt: 'You load the radial burst and press Converge. What do Swirl % and Pressure Push % read, and what do the arrows in tab 3 look like?',
    options: [
      'Mostly swirl: the arrows survive nearly unchanged.',
      'About half and half: the arrows shrink to half length.',
      'Swirl 0.0%, Push 100.0%: the arrows vanish.',
    ],
    answer: 2,
    setupLabel: 'Load the radial burst in the sandbox',
    setup: () => api.load('radial', 3),
    explain: () => `A burst with no spin only pushes water out of a closed box, and the box can't take it. The sandbox solve for this shove takes the largest cell outflow from ${r.start.maxD0.toFixed(3)} down to ${fmtTiny(r.converged.maxD1)}. Swirl reads ${fmtPct(r.converged.swirlPct)}, Push reads ${fmtPct(r.converged.pushPct)}, and the projected arrows are all gone.`,
  });

  make('ch07-pred2', {
    prompt: 'Load the horizontal shove, press Reset Pressure, then +1 Sweep five times. Is Swirl % + Push % already 100%?',
    options: [
      'Yes. The two pieces always add to 100%, whatever the sweep count.',
      'No. It dips below 100% until pressure has reached the whole tank.',
      'No. It climbs above 100% and comes back down.',
    ],
    answer: 1,
    setupLabel: 'Load the horizontal shove at 0 sweeps',
    setup: () => { api.load('horizontal', 1); },
    explain: () => {
      const j = h.jacobi;
      return `At 0 sweeps the pressure is zero, so nothing has been pushed yet and the sum is trivially ${fmtPct(h.start.sumPct)}. After one sweep it is ${fmtPct(j[1].sumPct)}, after five ${fmtPct(j[5].sumPct)}, after ten ${fmtPct(j[10].sumPct)}. The pieces only add to 100% once the pressure has settled. Five sweeps also leave the largest cell outflow at ${j[5].maxD1.toFixed(3)}, down from ${h.start.maxD0.toFixed(3)}. Each sweep moves pressure news one cell, so five is far from enough across ${N} cells.`;
    },
  });

  make('ch07-pred3', {
    prompt: 'Now press Converge on the horizontal shove, then load Two Opposing Shoves and converge again. Which has the larger Swirl %?',
    options: [
      'The single horizontal shove.',
      'Two Opposing Shoves.',
      'They are equal.',
    ],
    answer: 1,
    setupLabel: 'Load Two Opposing Shoves in the sandbox',
    setup: () => api.load('opposing', 3),
    explain: () => `After ${CONVERGE_SWEEPS} fast sweeps the horizontal shove splits ${fmtPct(h.converged.swirlPct)} swirl / ${fmtPct(h.converged.pushPct)} push, and the opposing pair splits ${fmtPct(t.converged.swirlPct)} swirl / ${fmtPct(t.converged.pushPct)} push. The two streams run in opposite directions side by side, which is already close to a rotating shear pair, so less of the shove has to be thrown away.`,
  });
}
