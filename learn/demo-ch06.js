// Chapter 6 demos: dispersion curve explorer and linear ray-interference wake sketch.
import { mountQuiz } from './widgets.js';

export const G = 9.81;
export const RHO = 1000;

// ---------- Pure physics (no DOM) ----------

export function tanhSech2(x) {
  if (x > 20) return { th: 1, sech2: 0 };
  const th = Math.tanh(x);
  return { th, sech2: 1 - th * th };
}

// Phase speed (m/s) for wavenumber k (1/m), depth H (m), surface tension sigma (N/m)
export function cPhase(k, H, sigma) {
  const { th } = tanhSech2(k * H);
  return Math.sqrt((G / k + (sigma / RHO) * k) * th);
}

// Group speed (m/s)
export function cGroup(k, H, sigma) {
  const { th, sech2 } = tanhSech2(k * H);
  const cp = Math.sqrt((G / k + (sigma / RHO) * k) * th);
  const s = sigma / RHO;
  return (1 / (2 * cp)) * ((G / k + 3 * s * k) * th + (G + s * k * k) * H * sech2);
}

// Minimum phase speed: log-grid scan then golden-section refinement on [kBest/2, 2 kBest]
export function findMinSpeed(H, sigma) {
  let bestK = 1;
  let bestC = Infinity;
  for (let i = 0; i <= 600; i++) {
    const k = Math.exp(Math.log(10) + (Math.log(1e5) - Math.log(10)) * (i / 600));
    const c = cPhase(k, H, sigma);
    if (c < bestC) { bestC = c; bestK = k; }
  }
  let a = bestK / 2;
  let b = bestK * 2;
  const gr = (Math.sqrt(5) - 1) / 2;
  let c1 = b - gr * (b - a);
  let c2 = a + gr * (b - a);
  let f1 = cPhase(c1, H, sigma);
  let f2 = cPhase(c2, H, sigma);
  for (let i = 0; i < 60; i++) {
    if (f1 < f2) { b = c2; c2 = c1; f2 = f1; c1 = b - gr * (b - a); f1 = cPhase(c1, H, sigma); }
    else { a = c1; c1 = c2; f1 = f2; c2 = a + gr * (b - a); f2 = cPhase(c2, H, sigma); }
  }
  const kMin = (a + b) / 2;
  return { kMin, cMin: cPhase(kMin, H, sigma), lambdaMin: (2 * Math.PI) / kMin };
}

// Capillary-branch root k > kMin with c_p(k) = U (needs U > cMin)
export function capillaryRoot(U, kMin, H, sigma) {
  let lo = kMin;
  let hi = kMin * 2;
  let guard = 0;
  while (cPhase(hi, H, sigma) < U && guard++ < 60) hi *= 2;
  for (let i = 0; i < 70; i++) {
    const mid = 0.5 * (lo + hi);
    if (cPhase(mid, H, sigma) < U) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
}

// Gravity-branch root k < kMin with c_p(k) = U. Returns null when U >= sqrt(gH).
export function gravityRoot(U, kMin, H, sigma) {
  if (U >= Math.sqrt(G * H)) return null;
  let lo = 1e-4;
  let hi = kMin;
  // c_p decreases with k on this branch: c_p(lo) > U > c_p(hi)
  if (cPhase(lo, H, sigma) <= U) return null;
  for (let i = 0; i < 70; i++) {
    const mid = 0.5 * (lo + hi);
    if (cPhase(mid, H, sigma) > U) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
}

// Summary of everything the readouts need (SI units in, SI units out)
export function summarize(U, H, sigma) {
  const { kMin, cMin, lambdaMin } = findMinSpeed(H, sigma);
  const ceiling = Math.sqrt(G * H);
  const froude = U / ceiling;
  const out = { kMin, cMin, lambdaMin, ceiling, froude, kCap: null, kGrav: null, gravBlocked: false, status: 'smooth' };
  if (U <= cMin) return out;
  out.kCap = capillaryRoot(U, kMin, H, sigma);
  out.lambdaCap = (2 * Math.PI) / out.kCap;
  out.ratioCap = cGroup(out.kCap, H, sigma) / cPhase(out.kCap, H, sigma);
  if (U >= ceiling) {
    out.gravBlocked = true;
    out.status = 'supercritical';
  } else {
    out.kGrav = gravityRoot(U, kMin, H, sigma);
    if (out.kGrav) {
      out.lambdaGrav = (2 * Math.PI) / out.kGrav;
      out.ratioGrav = cGroup(out.kGrav, H, sigma) / cPhase(out.kGrav, H, sigma);
    }
    out.status = 'active';
  }
  return out;
}

// Two-wave beat group speed from the chapter text: (w1 - w2) / (k1 - k2)
export function beatGroupSpeed(lambda1, lambda2, H, sigma) {
  const k1 = (2 * Math.PI) / lambda1;
  const k2 = (2 * Math.PI) / lambda2;
  const w = (k) => k * cPhase(k, H, sigma);
  const cpAvg = 0.5 * (cPhase(k1, H, sigma) + cPhase(k2, H, sigma));
  return { cp: cpAvg, cg: (w(k1) - w(k2)) / (k1 - k2) };
}

// Linear ray-interference sketch. Grid nx*ny with spacing dx (m). Stylus at (x0, y0) metres from the top-left.
export function computeWake({ U, H, sigma, nx = 160, ny = 120, dx = 0.0015, x0 = 0.15, y0 = 0.09, M = 72 }) {
  const field = new Float32Array(nx * ny);
  const { kMin, cMin } = findMinSpeed(H, sigma);
  const ceiling = Math.sqrt(G * H);
  const kNyq = Math.PI / dx;
  const kLimit = 0.85 * kNyq;
  const a0 = 0.0005;
  const beta = 6.0;
  const w0 = 0.004;
  const s = sigma / RHO;
  let active = 0;

  // Precompute per-pixel offsets (metres) from stylus
  const dxs = new Float32Array(nx);
  const dys = new Float32Array(ny);
  for (let i = 0; i < nx; i++) dxs[i] = i * dx - x0;
  for (let j = 0; j < ny; j++) dys[j] = j * dx - y0;

  const addMode = (k, theta) => {
    const cp = cPhase(k, H, sigma);
    const cg = cGroup(k, H, sigma);
    const vx = cg * Math.cos(theta) - U;
    const vy = cg * Math.sin(theta);
    const vm = Math.hypot(vx, vy);
    if (vm < 1e-9) return;
    const rx = vx / vm;
    const ry = vy / vm;
    const amp = Math.exp(-0.5 * (k * a0) * (k * a0));
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    for (let j = 0; j < ny; j++) {
      const dy = dys[j];
      const row = j * nx;
      for (let i = 0; i < nx; i++) {
        const ddx = dxs[i];
        const along = ddx * rx + dy * ry;
        const env = 0.5 * (1 + Math.tanh(along / w0)) * Math.exp(-beta * (along > 0 ? along : 0));
        if (env < 1e-4) continue;
        field[row + i] += amp * env * Math.cos(k * (ddx * ct + dy * st));
      }
    }
    active++;
    void cp;
    void s;
  };

  for (let m = 0; m < M; m++) {
    const theta = -Math.PI / 2 + ((m + 0.5) * Math.PI) / M;
    const Ut = U * Math.cos(theta);
    if (Ut <= cMin) continue;
    const kCap = capillaryRoot(Ut, kMin, H, sigma);
    if (kCap <= kLimit) addMode(kCap, theta);
    if (Ut < ceiling) {
      const kGrav = gravityRoot(Ut, kMin, H, sigma);
      if (kGrav && kGrav <= kLimit) addMode(kGrav, theta);
    }
  }
  return { field, nx, ny, active };
}

// ---------- DOM helpers ----------

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...kids);
  return node;
};

function fitCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.round(rect.width || 600));
  const h = Math.max(160, Math.round(rect.height || 300));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

const fmt = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '–');

// ---------- Mounting ----------

export function mountCh06() {
  const root = document.getElementById('ch06-lab');
  if (!root) return;

  const state = { U: 0.32, H: 0.10, sigma: 0.0728, cone: true };
  const $ = (id) => document.getElementById(id);

  const curveCanvas = $('ch06-curve');
  const wakeCanvas = $('ch06-wake');
  const wakeInner = document.createElement('canvas');
  wakeInner.width = 160;
  wakeInner.height = 120;
  const wakeCtx2 = wakeInner.getContext('2d');

  const sliders = {
    U: { input: $('ch06-U'), out: $('ch06-U-val'), scale: 0.01, fmt: (v) => `${v.toFixed(0)} cm/s` },
    H: { input: $('ch06-H'), out: $('ch06-H-val'), scale: 0.001, fmt: (v) => `${(v / 10).toFixed(1)} cm` },
    sigma: { input: $('ch06-sigma'), out: $('ch06-sigma-val'), scale: 0.0001, fmt: (v) => `${(v / 10000).toFixed(4)} N/m` },
  };

  const readEls = {
    cmin: $('ro-cmin'), lmin: $('ro-lmin'), fr: $('ro-fr'), ceil: $('ro-ceil'),
    lcap: $('ro-lcap'), rcap: $('ro-rcap'), lgrav: $('ro-lgrav'), rgrav: $('ro-rgrav'), status: $('ro-status'),
  };
  const froudeNote = $('ch06-fr-note');

  let summary = summarize(state.U, state.H, state.sigma);
  let wakeDirty = true;
  let curveDirty = true;
  let raf = 0;
  let visible = true;

  const syncFromState = () => {
    sliders.U.input.value = String(Math.round(state.U / sliders.U.scale));
    sliders.H.input.value = String(Math.round(state.H / sliders.H.scale));
    sliders.sigma.input.value = String(Math.round(state.sigma / sliders.sigma.scale));
    sliders.U.out.textContent = `${(state.U * 100).toFixed(0)} cm/s`;
    sliders.H.out.textContent = `${(state.H * 100).toFixed(1)} cm`;
    sliders.sigma.out.textContent = `${state.sigma.toFixed(4)} N/m`;
  };

  const updateReadouts = () => {
    const s = summary;
    readEls.cmin.textContent = `${fmt(s.cMin * 100, 1)} cm/s`;
    readEls.lmin.textContent = `${fmt(s.lambdaMin * 100, 2)} cm`;
    readEls.fr.textContent = fmt(s.froude, 2);
    readEls.ceil.textContent = `${fmt(s.ceiling * 100, 1)} cm/s`;
    if (s.kCap) {
      readEls.lcap.textContent = `${fmt(s.lambdaCap * 100, 2)} cm`;
      readEls.rcap.textContent = fmt(s.ratioCap, 2);
    } else {
      readEls.lcap.textContent = 'None (below threshold)';
      readEls.rcap.textContent = '–';
    }
    if (s.gravBlocked) {
      readEls.lgrav.textContent = 'Faster than shallow-water ceiling √(gH)';
      readEls.rgrav.textContent = '–';
    } else if (s.kGrav) {
      readEls.lgrav.textContent = `${fmt(s.lambdaGrav * 100, 2)} cm`;
      readEls.rgrav.textContent = fmt(s.ratioGrav, 2);
    } else {
      readEls.lgrav.textContent = 'None (below threshold)';
      readEls.rgrav.textContent = '–';
    }
    readEls.status.textContent = s.status === 'smooth'
      ? 'Smooth (U < c_min)'
      : s.status === 'supercritical' ? 'Supercritical shallow wake (Fr_H ≥ 1)' : 'Active Wake (bow + V-cone)';
    readEls.status.style.color = s.status === 'active' ? 'var(--ok)' : s.status === 'supercritical' ? 'var(--bad)' : 'var(--ink-300)';
    readEls.fr.style.color = s.froude >= 1 ? 'var(--bad)' : 'var(--gilt-soft)';
    froudeNote.hidden = !(state.cone && s.froude > 0.5);
  };

  const drawCurve = () => {
    const { ctx, w, h } = fitCanvas(curveCanvas);
    ctx.clearRect(0, 0, w, h);
    const padL = 46; const padR = 12; const padT = 14; const padB = 36;
    const pw = w - padL - padR;
    const ph = h - padT - padB;
    const lamMin = 0.002; const lamMax = 0.30;
    const speedMax = 0.9; // m/s
    const X = (lam) => padL + (Math.log(lam / lamMin) / Math.log(lamMax / lamMin)) * pw;
    const Y = (c) => padT + ph - Math.min(1, c / speedMax) * ph;

    ctx.fillStyle = '#101216';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#2d3137';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#878e99';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    for (let c = 0; c <= speedMax + 1e-9; c += 0.1) {
      ctx.beginPath(); ctx.moveTo(padL, Y(c)); ctx.lineTo(w - padR, Y(c)); ctx.stroke();
      ctx.fillText(`${Math.round(c * 100)}`, padL - 6, Y(c) + 4);
    }
    ctx.textAlign = 'center';
    for (const lam of [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.3]) {
      ctx.beginPath(); ctx.moveTo(X(lam), padT); ctx.lineTo(X(lam), padT + ph); ctx.stroke();
      ctx.fillText(`${(lam * 100).toFixed(lam < 0.01 ? 1 : 0)}`, X(lam), h - padB + 15);
    }
    ctx.fillStyle = '#b2b7c0';
    ctx.fillText('wavelength λ (cm, log scale)', padL + pw / 2, h - 6);
    ctx.save();
    ctx.translate(12, padT + ph / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('speed (cm/s)', 0, 0);
    ctx.restore();

    const { H, sigma, U } = state;
    const s = summary;

    // shallow ceiling guide
    if (s.ceiling < speedMax) {
      ctx.setLineDash([2, 4]);
      ctx.strokeStyle = 'rgba(167,139,250,0.8)';
      ctx.beginPath(); ctx.moveTo(padL, Y(s.ceiling)); ctx.lineTo(w - padR, Y(s.ceiling)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#a78bfa';
      ctx.textAlign = 'left';
      ctx.fillText('shallow ceiling √(gH)', padL + 6, Y(s.ceiling) - 4);
    }

    // curves
    const drawLine = (fn, color, dash) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      ctx.setLineDash(dash || []);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= 260; i++) {
        const lam = lamMin * Math.pow(lamMax / lamMin, i / 260);
        const k = (2 * Math.PI) / lam;
        const c = fn(k);
        const x = X(lam);
        const y = Y(c);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    };
    drawLine((k) => cPhase(k, H, sigma), '#60a5fa');
    drawLine((k) => cGroup(k, H, sigma), '#f59e0b', [6, 4]);

    // min marker
    ctx.fillStyle = '#4db6ac';
    ctx.beginPath(); ctx.arc(X(s.lambdaMin), Y(s.cMin), 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.textAlign = 'left';
    ctx.fillStyle = '#4db6ac';
    ctx.fillText(`c_min ${fmt(s.cMin * 100, 1)}`, Math.min(w - 90, X(s.lambdaMin) + 8), Y(s.cMin) + 16);

    // stylus line
    ctx.strokeStyle = '#e9cf7a';
    ctx.setLineDash([7, 4]);
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(padL, Y(U)); ctx.lineTo(w - padR, Y(U)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#e9cf7a';
    ctx.textAlign = 'right';
    ctx.fillText(`stylus U = ${(U * 100).toFixed(0)}`, w - padR - 4, Y(U) - 5);

    // intersections
    const mark = (lam, label, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(X(lam), Y(U)); ctx.lineTo(X(lam), padT + ph); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(X(lam), Y(U), 4, 0, Math.PI * 2); ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillText(label, X(lam), padT + ph - 6);
    };
    if (s.kCap) mark(Math.max(lamMin, Math.min(lamMax, s.lambdaCap)), `λ_cap ${fmt(s.lambdaCap * 100, 2)}`, '#4db6ac');
    if (s.kGrav) mark(Math.max(lamMin, Math.min(lamMax, s.lambdaGrav)), `λ_grav ${fmt(s.lambdaGrav * 100, 2)}`, '#f87171');

    // legend
    ctx.textAlign = 'left';
    ctx.fillStyle = '#60a5fa'; ctx.fillText('— phase speed c_p', padL + 8, padT + 12);
    ctx.fillStyle = '#f59e0b'; ctx.fillText('- - group speed c_g', padL + 8, padT + 26);
  };

  const drawWake = () => {
    const { field, nx, ny } = computeWake({ U: state.U, H: state.H, sigma: state.sigma });
    // Normalize by a robust scale (95th percentile of |h|) so brightness stays comparable between settings.
    const mags = Float32Array.from(field, Math.abs).sort();
    const scale = Math.max(1e-6, mags[Math.floor(mags.length * 0.985)]);
    const img = wakeCtx2.createImageData(nx, ny);
    for (let i = 0; i < field.length; i++) {
      const v = Math.max(-1, Math.min(1, field[i] / scale));
      // shaded water tones: dark blue troughs to pale crests
      const t = 0.5 + 0.5 * v;
      img.data[4 * i] = 28 + 150 * t * t;
      img.data[4 * i + 1] = 70 + 150 * t;
      img.data[4 * i + 2] = 110 + 120 * t;
      img.data[4 * i + 3] = 255;
    }
    wakeCtx2.putImageData(img, 0, 0);

    const { ctx, w, h } = fitCanvas(wakeCanvas);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(wakeInner, 0, 0, w, h);
    const sx = w / 0.24; // px per metre
    const px = 0.15 * sx;
    const py = 0.09 * (h / 0.18);
    if (state.cone) {
      const a = Math.asin(1 / 3);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 5]);
      for (const sgn of [-1, 1]) {
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(px - Math.cos(a) * w, py + sgn * Math.sin(a) * w);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    // stylus
    ctx.fillStyle = '#111317';
    ctx.strokeStyle = '#e9cf7a';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    // arrow of motion
    ctx.strokeStyle = '#e9cf7a';
    ctx.beginPath(); ctx.moveTo(px + 8, py); ctx.lineTo(px + 30, py); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(px + 30, py); ctx.lineTo(px + 24, py - 4); ctx.lineTo(px + 24, py + 4); ctx.closePath(); ctx.fillStyle = '#e9cf7a'; ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('24 × 18 cm window · drag sideways to change U', 8, h - 8);
  };

  const refresh = () => {
    summary = summarize(state.U, state.H, state.sigma);
    updateReadouts();
    curveDirty = true;
    wakeDirty = true;
    schedule();
  };

  const frame = () => {
    raf = 0;
    if (!visible) return;
    if (curveDirty) { drawCurve(); curveDirty = false; }
    if (wakeDirty) { drawWake(); wakeDirty = false; }
  };
  function schedule() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  for (const key of ['U', 'H', 'sigma']) {
    const s = sliders[key];
    s.input.addEventListener('input', () => {
      state[key] = Number(s.input.value) * s.scale;
      syncFromState();
      refresh();
    });
  }
  $('ch06-cone').addEventListener('change', (e) => {
    state.cone = e.target.checked;
    updateReadouts();
    wakeDirty = true;
    schedule();
  });

  // drag on wake canvas adjusts U (clamped to 10..60 cm/s)
  let dragging = null;
  wakeCanvas.addEventListener('pointerdown', (e) => {
    dragging = { x: e.clientX, U: state.U };
    wakeCanvas.setPointerCapture?.(e.pointerId);
  });
  wakeCanvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const rect = wakeCanvas.getBoundingClientRect();
    const dxCm = ((e.clientX - dragging.x) / rect.width) * 24; // window cm
    state.U = Math.max(0.1, Math.min(0.6, dragging.U + dxCm * 0.01 * 2.5));
    syncFromState();
    refresh();
  });
  const endDrag = () => { dragging = null; };
  wakeCanvas.addEventListener('pointerup', endDrag);
  wakeCanvas.addEventListener('pointercancel', endDrag);

  // Preset buttons used by the prediction exercises
  const setLab = (U, H, sigma) => {
    state.U = U; state.H = H; state.sigma = sigma;
    syncFromState();
    refresh();
    root.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  for (const b of document.querySelectorAll('[data-ch06-preset]')) {
    b.addEventListener('click', () => {
      const [U, H, sg] = b.dataset.ch06Preset.split(',').map(Number);
      setLab(U / 100, H / 100, sg);
    });
  }

  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible) { curveDirty = true; wakeDirty = true; schedule(); }
    }).observe(root);
  }
  window.addEventListener('resize', () => { curveDirty = true; wakeDirty = true; schedule(); });

  // Beat examples: live two-wave table
  const beatBody = $('ch06-beat-body');
  if (beatBody) {
    const rows = [
      ['Long gravity pair', 0.10, 0.12, 'trails behind the tool'],
      ['Short capillary pair', 0.004, 0.005, 'runs ahead of the tool'],
    ];
    for (const [label, l1, l2, note] of rows) {
      const { cp, cg } = beatGroupSpeed(l1, l2, 0.10, 0.0728);
      beatBody.append(el('tr', {},
        el('td', { textContent: label }),
        el('td', { textContent: `${(l1 * 100).toFixed(1)} and ${(l2 * 100).toFixed(1)} cm` }),
        el('td', { textContent: `${(cp * 100).toFixed(1)} cm/s` }),
        el('td', { textContent: `${(cg * 100).toFixed(1)} cm/s` }),
        el('td', { textContent: (cg / cp).toFixed(2) }),
        el('td', { textContent: note }),
      ));
    }
  }

  // Prediction exercises
  mountQuiz($('ch06-quiz-1a'), {
    kicker: 'Predict first · Challenge 1',
    prompt: 'H = 10 cm, σ = 0.0728 N/m, U = 18 cm/s. What does the wake sketch show?',
    options: ['A V-wake with bow ripples', 'Smooth water, no steady wake', 'Only bow ripples, no V'],
    answerIndex: 1,
    explanation: 'The U line sits below the whole c_p curve (minimum 23.1 cm/s), so no wavelength can keep pace with the tip. λ_cap and λ_grav both read “None (below threshold)”.',
  });
  mountQuiz($('ch06-quiz-1b'), {
    kicker: 'Predict first · Challenge 1',
    prompt: 'Raise U to 35 cm/s. Which ripples appear ahead of the stylus?',
    options: ['The long ones (λ ≈ 7.5 cm)', 'The short ones (λ ≈ 0.4 cm)', 'Both'],
    answerIndex: 1,
    explanation: 'At U = 35 cm/s the line cuts the curve twice. The λ ≈ 0.39 cm ripple has c_g/c_p ≈ 1.45, so its energy runs ahead. The λ ≈ 7.45 cm wave has c_g/c_p ≈ 0.55 and trails behind inside the 19.47° cone.',
  });
  mountQuiz($('ch06-quiz-2a'), {
    kicker: 'Predict first · Challenge 2',
    prompt: 'H = 10 cm, U = 20 cm/s, and you drop σ from 0.0728 to 0.030 N/m. Does a wake appear?',
    options: ['No, U never changed', 'Yes, c_min falls to about 18.5 cm/s', 'Yes, but only on the gravity branch'],
    answerIndex: 1,
    explanation: 'c_min scales like σ^(1/4). Cutting σ by 2.43 lowers c_min by 2.43^(1/4) ≈ 1.25, from 23.1 to about 18.5 cm/s. Since 20 cm/s is now above the floor, ripples appear even though the stylus did not speed up.',
  });
  mountQuiz($('ch06-quiz-2b'), {
    kicker: 'Predict first · Challenge 2',
    prompt: 'Reset σ to 0.0728, set H = 1.5 cm and U = 45 cm/s. What happens to Fr_H and the gravity wake?',
    options: ['Fr_H ≈ 0.4, long waves still trail', 'Fr_H ≈ 1.17, gravity root disappears', 'Fr_H ≈ 1.17, the wake gets wider'],
    answerIndex: 1,
    explanation: 'Fr_H = 45 / 38.4 ≈ 1.17 > 1. The tool outruns every long gravity wave, so λ_grav reports “Faster than shallow-water ceiling √(gH)” while short capillary ripples (λ_cap ≈ 0.23 cm) still survive.',
  });

  syncFromState();
  refresh();
}
