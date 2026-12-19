// Chapter 5 demo: single-drop growth and bath-depth lab (live ODE, RK4, log-log exponent readout).
import { mountQuiz } from './widgets.js';

// ---------- Pure model (no DOM) ----------

export const R0 = 0.5; // mm
export const R_REF = 50; // mm
export const R_MAX = 120; // mm
export const T_REF = 0.05; // s
export const PI_SCALE = 10.0; // mm/s
export const CLOCK = 5; // simulated seconds per real second
export const V_STOP = 1e-4; // mm/s

export function concentration(r, M) {
  return M / (Math.PI * (r / R_REF) * (r / R_REF));
}

export function surfacePressure(C, law) {
  return law === 'soft' ? 2.5 * Math.max(0, Math.sqrt(C) - 1) : 2.5 * C;
}

// Rim speed in mm/s: finite-depth blend of the deep and shallow limits
export function rimSpeed(r, { law, H, eta, M }) {
  const C = concentration(r, M);
  return ((PI_SCALE * surfacePressure(C, law)) / eta) * (H / (4 * r + 2 * H));
}

// Exponent predicted by the doubling argument for a pressure rule Pi ~ C^q
export function predictedExponents(law) {
  const q = law === 'soft' ? 0.5 : 1;
  return { q, deep: 1 / (2 * q + 1), shallow: 1 / (2 * q + 2) };
}

export function equilibriumRadius(M) {
  return R_REF * Math.sqrt(M / Math.PI);
}

// One RK4 step of dr/dt = v(r)
export function rk4Step(r, dt, p) {
  const k1 = rimSpeed(r, p);
  const k2 = rimSpeed(r + 0.5 * dt * k1, p);
  const k3 = rimSpeed(r + 0.5 * dt * k2, p);
  const k4 = rimSpeed(r + dt * k3, p);
  return r + (dt / 6) * (k1 + 2 * k2 + 2 * k3 + k4);
}

// Advance the drop to simulated time tTarget. Mutates and returns state.
export function advance(state, tTarget, p, maxSteps = 6000) {
  let steps = 0;
  while (state.t < tTarget && steps++ < maxSteps) {
    const v = rimSpeed(state.r, p);
    if (state.r >= R_MAX || v <= V_STOP) break;
    const dt = Math.min(0.01, 0.02 * state.r / Math.max(v, 1e-9), tTarget - state.t);
    state.r = rk4Step(state.r, dt, p);
    state.t += dt;
  }
  return state;
}

export function statusOf(r, p) {
  if (r >= R_MAX) return 'wall';
  if (rimSpeed(r, p) <= V_STOP) return 'equilibrium';
  return 'spreading';
}

// Live exponent from history: compare with the latest sample at least 10% earlier in time.
export function liveExponent(hist, t, r) {
  if (hist.length < 2 || t <= T_REF) return null;
  const target = t / 1.1;
  let lo = 0;
  let hi = hist.length - 1;
  if (hist[0].t > target) {
    lo = 0;
  } else {
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (hist[mid].t <= target) lo = mid; else hi = mid - 1;
    }
  }
  const ref = hist[lo];
  if (!(t > ref.t * 1.0001) || !(r > ref.r)) return null;
  return Math.log(r / ref.r) / Math.log(t / ref.t);
}

// ---------- DOM ----------

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...kids);
  return node;
};

function fitCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(200, Math.round(rect.width || 400));
  const h = Math.max(100, Math.round(rect.height || 300));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

const STATUS_TEXT = {
  spreading: 'Spreading',
  equilibrium: 'Stopped at equilibrium (C = 1)',
  wall: 'Reached tank wall (120 mm)',
};

export function mountCh05() {
  const lab = document.getElementById('ch05-lab');
  if (!lab) return;
  const $ = (id) => document.getElementById(id);

  const p = { law: 'linear', H: 20, eta: 10, M: 1.5 };
  const state = { r: R0, t: 0 };
  let hist = [];
  let playing = false;
  let lastStamp = 0;
  let raf = 0;
  let visible = true;
  let dirty = true;
  let status = 'spreading';

  const tank = $('ch05-tank');
  const gauge = $('ch05-gauge');
  const graph = $('ch05-graph');
  const playBtn = $('ch05-play');

  const ro = {
    r: $('ro5-r'), ratio: $('ro5-ratio'), v: $('ro5-v'), C: $('ro5-C'),
    alpha: $('ro5-alpha'), status: $('ro5-status'), t: $('ro5-t'), refs: $('ro5-refs'),
  };

  const sliders = {
    H: { input: $('ch05-H'), out: $('ch05-H-val'), fmt: (v) => `${v} mm` },
    eta: { input: $('ch05-eta'), out: $('ch05-eta-val'), fmt: (v) => `${v}` },
    M: { input: $('ch05-M'), out: $('ch05-M-val'), fmt: (v) => Number(v).toFixed(1) },
  };
  const lawBtns = [...lab.querySelectorAll('[data-law]')];

  const syncControls = () => {
    for (const [key, s] of Object.entries(sliders)) {
      s.input.value = String(p[key]);
      s.out.textContent = s.fmt(p[key]);
    }
    for (const b of lawBtns) {
      const on = b.dataset.law === p.law;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    playBtn.textContent = playing ? 'Pause' : 'Play';
  };

  const record = () => {
    if (state.t >= T_REF) hist.push({ t: state.t, r: state.r });
  };

  const reset = () => {
    state.r = R0;
    state.t = 0;
    hist = [];
    playing = false;
    status = statusOf(state.r, p);
    syncControls();
    dirty = true;
    schedule();
  };

  const setPlaying = (on) => {
    if (on) {
      status = statusOf(state.r, p);
      if (status !== 'spreading') on = false;
    }
    playing = on;
    lastStamp = 0;
    syncControls();
    schedule();
  };

  const tick = (stamp) => {
    raf = 0;
    if (!visible && !dirty) return;
    if (playing) {
      const dtReal = lastStamp ? Math.min(0.05, (stamp - lastStamp) / 1000) : 1 / 60;
      lastStamp = stamp;
      advance(state, state.t + CLOCK * dtReal, p);
      record();
      status = statusOf(state.r, p);
      if (status !== 'spreading') {
        playing = false;
        syncControls();
      }
      dirty = true;
    }
    if (dirty) { draw(); dirty = false; }
    if (playing && visible) raf = requestAnimationFrame(tick);
  };
  function schedule() {
    if (!raf) raf = requestAnimationFrame(tick);
  }

  // ----- drawing -----
  const drawTank = () => {
    const { ctx, w, h } = fitCanvas(tank);
    const cx = w / 2;
    const cy = h / 2;
    const R = Math.min(w, h) / 2 - 8;
    const s = R / R_MAX;
    ctx.fillStyle = '#fbfaf6';
    ctx.fillRect(0, 0, w, h);
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = '#eef3f2'; ctx.fill();
    ctx.strokeStyle = '#6b7280'; ctx.lineWidth = 3; ctx.stroke();
    // scale rings every 20 mm
    ctx.strokeStyle = 'rgba(100,116,139,0.25)';
    ctx.lineWidth = 1;
    for (let rr = 20; rr < R_MAX; rr += 20) { ctx.beginPath(); ctx.arc(cx, cy, rr * s, 0, Math.PI * 2); ctx.stroke(); }
    // equilibrium ring (soft law only)
    if (p.law === 'soft') {
      const req = equilibriumRadius(p.M);
      if (req < R_MAX) {
        ctx.setLineDash([6, 5]);
        ctx.strokeStyle = '#b45309';
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(cx, cy, req * s, 0, Math.PI * 2); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#b45309';
        ctx.font = '600 11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(`r_eq ≈ ${req.toFixed(1)} mm`, cx + 6, cy - req * s - 5);
      }
    }
    // drop
    const rd = Math.max(1.5, state.r * s);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rd);
    g.addColorStop(0, '#1f4e79');
    g.addColorStop(1, '#2b6aa3');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, rd, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#102a44'; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.fillStyle = '#475569';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('rings every 20 mm', 10, h - 10);
  };

  const drawGauge = () => {
    const { ctx, w, h } = fitCanvas(gauge);
    ctx.fillStyle = '#101318';
    ctx.fillRect(0, 0, w, h);
    const top = 30;
    const bottom = h - 26;
    const s = (bottom - top) / 200; // px per mm, 200 mm full scale
    const cx = w / 2;
    const half = Math.min(R_MAX * s, w / 2 - 12);
    const floorY = top + p.H * s;
    // water
    const grad = ctx.createLinearGradient(0, top, 0, floorY);
    grad.addColorStop(0, 'rgba(77,182,172,0.28)');
    grad.addColorStop(1, 'rgba(21,23,26,0.85)');
    ctx.fillStyle = grad;
    ctx.fillRect(cx - half, top, 2 * half, Math.min(floorY, bottom) - top);
    // sheared cushion
    const cushion = Math.min(p.H, state.r);
    ctx.fillStyle = 'rgba(245,158,11,0.18)';
    ctx.fillRect(cx - half, top, 2 * half, cushion * s);
    ctx.strokeStyle = 'rgba(245,158,11,0.7)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(cx - half, top + cushion * s); ctx.lineTo(cx + half, top + cushion * s); ctx.stroke();
    ctx.setLineDash([]);
    // floor
    ctx.fillStyle = '#3b4048';
    ctx.fillRect(cx - half, floorY, 2 * half, 6);
    // drop film
    const dropHalf = Math.min(half, state.r * s);
    ctx.fillStyle = '#d4af37';
    ctx.fillRect(cx - dropHalf, top - 4, 2 * dropHalf, 4);
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#e9cf7a';
    ctx.fillText(`drop radius r = ${state.r.toFixed(1)} mm`, 8, 14);
    ctx.fillStyle = '#b2b7c0';
    ctx.fillText(`bath depth H = ${p.H} mm`, 8, h - 8);
    ctx.fillStyle = '#f59e0b';
    ctx.textAlign = 'right';
    ctx.fillText(`dragged layer ≈ min(H, r) = ${cushion.toFixed(1)} mm`, w - 8, 14);
    // depth ruler
    ctx.strokeStyle = '#878e99';
    ctx.beginPath(); ctx.moveTo(10, top); ctx.lineTo(10, Math.min(floorY, bottom)); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(6, Math.min(floorY, bottom)); ctx.lineTo(14, Math.min(floorY, bottom)); ctx.stroke();
  };

  const drawGraph = () => {
    const { ctx, w, h } = fitCanvas(graph);
    ctx.fillStyle = '#101216';
    ctx.fillRect(0, 0, w, h);
    const padL = 48; const padR = 14; const padT = 16; const padB = 44;
    const pw = w - padL - padR;
    const ph = h - padT - padB;
    const tNow = Math.max(state.t, T_REF);
    const xDec = Math.max(4, Math.ceil(Math.log10(tNow / T_REF)));
    const yMax = Math.log10(R_MAX / R0) + 0.1; // ≈ 2.48
    const X = (t) => padL + (Math.log10(Math.max(t, T_REF) / T_REF) / xDec) * pw;
    const Y = (r) => padT + ph - (Math.log10(r / R0) / yMax) * ph;

    ctx.lineWidth = 1;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = '#878e99';
    ctx.strokeStyle = '#2d3137';
    ctx.textAlign = 'right';
    for (const r of [0.5, 1, 2, 5, 10, 20, 50, 100]) {
      ctx.beginPath(); ctx.moveTo(padL, Y(r)); ctx.lineTo(w - padR, Y(r)); ctx.stroke();
      ctx.fillText(String(r), padL - 6, Y(r) + 4);
    }
    ctx.textAlign = 'center';
    for (let d = 0; d <= xDec; d++) {
      const t = T_REF * Math.pow(10, d);
      ctx.beginPath(); ctx.moveTo(X(t), padT); ctx.lineTo(X(t), padT + ph); ctx.stroke();
      ctx.fillText(t >= 1 ? String(Math.round(t)) : String(t), X(t), padT + ph + 15);
    }
    ctx.fillStyle = '#b2b7c0';
    ctx.fillText('simulated time t (s, log scale)', padL + pw / 2, h - 8);
    ctx.save();
    ctx.translate(13, padT + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('drop radius r (mm, log scale)', 0, 0);
    ctx.restore();

    // reference slopes through the current point (or through t = 1 s on the trajectory start)
    const anchor = hist.length ? { t: state.t, r: state.r } : null;
    const ex = predictedExponents(p.law);
    const refs = [
      { a: ex.deep, color: '#60a5fa', label: `deep slope ${fracText(ex.deep)}` },
      { a: ex.shallow, color: '#a78bfa', label: `shallow slope ${fracText(ex.shallow)}` },
    ];
    ctx.save();
    ctx.beginPath(); ctx.rect(padL, padT, pw, ph); ctx.clip();
    if (anchor) {
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.4;
      for (const ref of refs) {
        ctx.strokeStyle = ref.color;
        const x0 = T_REF;
        const x1 = T_REF * Math.pow(10, xDec);
        const yAt = (t) => anchor.r * Math.pow(t / anchor.t, ref.a);
        ctx.beginPath();
        ctx.moveTo(X(x0), Y(yAt(x0)));
        ctx.lineTo(X(x1), Y(yAt(x1)));
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    // trajectory
    if (hist.length > 1) {
      ctx.strokeStyle = '#e9cf7a';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      const stride = Math.max(1, Math.floor(hist.length / 900));
      hist.forEach((pt, i) => {
        if (i % stride && i !== hist.length - 1) return;
        const x = X(pt.t);
        const y = Y(pt.r);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.fillStyle = '#e9cf7a';
      ctx.beginPath(); ctx.arc(X(state.t), Y(state.r), 4, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();

    // legend
    ctx.textAlign = 'left';
    ctx.font = '11px system-ui, sans-serif';
    let ly = padT + 14;
    ctx.fillStyle = '#e9cf7a'; ctx.fillText('— live trajectory', padL + 8, ly); ly += 14;
    for (const ref of refs) { ctx.fillStyle = ref.color; ctx.fillText(`- - ${ref.label}`, padL + 8, ly); ly += 14; }
  };

  function fracText(a) {
    if (Math.abs(a - 1 / 2) < 1e-9) return '1/2';
    if (Math.abs(a - 1 / 3) < 1e-9) return '1/3';
    if (Math.abs(a - 1 / 4) < 1e-9) return '1/4';
    return a.toFixed(2);
  }

  const updateReadouts = () => {
    const v = rimSpeed(state.r, p);
    const C = concentration(state.r, p.M);
    ro.r.textContent = `${state.r.toFixed(2)} mm`;
    ro.ratio.textContent = (state.r / p.H).toFixed(2);
    ro.v.textContent = `${v < 0.01 ? v.toExponential(1) : v.toFixed(2)} mm/s`;
    ro.C.textContent = C >= 100 ? C.toFixed(0) : C.toFixed(2);
    const a = liveExponent(hist, state.t, state.r);
    ro.alpha.textContent = a === null ? '–' : a.toFixed(3);
    ro.status.textContent = STATUS_TEXT[status];
    ro.status.style.color = status === 'spreading' ? 'var(--ok)' : 'var(--amber)';
    ro.t.textContent = `${state.t.toFixed(2)} s sim · ${(state.t / CLOCK).toFixed(1)} s real`;
    const ex = predictedExponents(p.law);
    ro.refs.textContent = `deep ${ex.deep.toFixed(2)} · shallow ${ex.shallow.toFixed(2)}`;
  };

  function draw() {
    drawTank();
    drawGauge();
    drawGraph();
    updateReadouts();
  }

  // ----- controls -----
  for (const key of ['H', 'eta', 'M']) {
    const s = sliders[key];
    s.input.addEventListener('input', () => {
      p[key] = Number(s.input.value);
      s.out.textContent = s.fmt(p[key]);
      if (!playing) status = statusOf(state.r, p);
      dirty = true;
      schedule();
    });
  }
  for (const b of lawBtns) {
    b.addEventListener('click', () => {
      p.law = b.dataset.law;
      syncControls();
      if (!playing) status = statusOf(state.r, p);
      dirty = true;
      schedule();
    });
  }
  playBtn.addEventListener('click', () => setPlaying(!playing));
  $('ch05-reset').addEventListener('click', reset);

  const preset = (cfg) => {
    Object.assign(p, cfg);
    reset();
    lab.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  for (const b of document.querySelectorAll('[data-ch05-preset]')) {
    b.addEventListener('click', () => {
      const [law, H, eta, M] = b.dataset.ch05Preset.split(',');
      preset({ law, H: Number(H), eta: Number(eta), M: Number(M) });
    });
  }

  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible) { lastStamp = 0; dirty = true; schedule(); }
    }).observe(lab);
  }
  document.addEventListener('visibilitychange', () => { lastStamp = 0; });
  window.addEventListener('resize', () => { dirty = true; schedule(); });

  // ----- predictions -----
  mountQuiz($('ch05-quiz-1a'), {
    kicker: 'Predict first · Challenge 1.1',
    prompt: 'Linear law, η = 10, M = 1.5, H = 4 mm. Once the drop passes r = 25 mm (about 8 s of real time, r/H above 6), what will α_live read?',
    options: ['About 0.33', 'About 0.25', 'About 0.50'],
    answerIndex: 1,
    explanation: 'Floor drag dominates, so v ∝ 1/r³ and the shallow law gives 1/4. The lab settles near 0.256.',
  });
  mountQuiz($('ch05-quiz-1b'), {
    kicker: 'Predict first · Challenge 1.2',
    prompt: 'Now H = 200 mm, same law. While r runs from 12 mm to 45 mm (r ≪ H), where does α_live sit?',
    options: ['About 0.25', 'About 0.33', 'About 0.50'],
    answerIndex: 1,
    explanation: 'The floor is far away, so v ∝ 1/r² and the deep law gives 1/3. The reading starts near 0.324 around r = 13 mm and drifts to about 0.31 by r = 45 mm.',
  });
  mountQuiz($('ch05-quiz-1c'), {
    kicker: 'Predict first · Challenge 1.3',
    prompt: 'A typical marbling tray, H = 20 mm, over r = 20 to 38 mm. Does α_live sit on 0.33, on 0.25, or in between?',
    options: ['On 0.33', 'On 0.25', 'In between'],
    answerIndex: 2,
    explanation: 'It drifts through about 0.28 to 0.27. These drops are neither much smaller nor much larger than the bath depth, so they sit in the crossover.',
  });
  mountQuiz($('ch05-quiz-2a'), {
    kicker: 'Predict first · Challenge 2.1',
    prompt: 'Soft law (q = 1/2), H = 200 mm, η = 10, M = 1.5. Will the early exponent start higher or lower than 0.33?',
    options: ['Lower than 0.33', 'Higher than 0.33'],
    answerIndex: 1,
    explanation: 'With q = 1/2 the deep formula 1/(2q + 1) gives 1/2. Early on (r ≈ 6 to 12 mm) α_live reads about 0.46 down to 0.41, above 0.33.',
  });
  mountQuiz($('ch05-quiz-2b'), {
    kicker: 'Predict first · Challenge 2.2',
    prompt: 'What radius does that soft-law drop approach and stop at?',
    options: ['About 20 mm', 'About 34.6 mm', 'About 50 mm'],
    answerIndex: 1,
    explanation: 'Π = 0 at C = 1, so the drop cannot pass r_eq = 50·√(1.5/π) ≈ 34.6 mm. As r nears it, the curve bends down on the log–log plot and α_live falls toward 0.',
  });

  syncControls();
  status = statusOf(state.r, p);
  draw();
}
