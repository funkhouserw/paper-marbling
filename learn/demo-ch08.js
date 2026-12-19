// Chapter 08 lab: three ways to track ink (forward outline, direct grid painting, backward flow map).
// The top half of this file is pure math with no DOM access, so it can be run headless in node.
// mountCh08() at the bottom wires the page.

/* ------------------------------------------------------------------ */
/* Pure math                                                           */
/* ------------------------------------------------------------------ */

export const M = 160; // grid is M x M on the unit square
export const DX = 1 / M; // grid spacing
export const DT = 0.04; // fixed time step
export const XC = 0.64; // drop centre (off-centre on purpose)
export const YC = 0.5;
export const R = 0.18; // drop radius
export const P0 = 2 * Math.PI * R * M; // starting perimeter in pixels (about 181.0)
export const LMAX = 0.025; // polygon auto-refine: split edges longer than this
export const VCAP = 8000; // polygon vertex cap
export const N0 = 48; // starting polygon vertices
export const FOLD_LEN = 30; // frames per direction in Alternating Fold
export const PRESETS = ['vortex', 'comb', 'fold'];
export const PRESET_LABELS = { vortex: 'Vortex Swirl', comb: 'Comb Sweep', fold: 'Alternating Fold' };

const TAU = Math.PI * 2;
const mod = (a, n) => ((a % n) + n) % n;

/** Starting picture I0: cobalt disc, anti-aliased over 1 px at the rim. */
export function startImage(x, y) {
  const d = Math.hypot(x - XC, y - YC) - R;
  if (d <= -0.5 * DX) return 1;
  if (d >= 0.5 * DX) return 0;
  return 0.5 - d / DX;
}

/** Spin rate of the vortex at distance r from (0.5, 0.5). */
export function omega(r) {
  const w0 = 1.5;
  let chi;
  if (r <= 0.38) chi = 1;
  else if (r >= 0.48) chi = 0;
  else {
    const t = (r - 0.38) / 0.1;
    chi = 1 - t * t * (3 - 2 * t);
  }
  return w0 * Math.exp(-((r / 0.3) ** 2)) * chi;
}

export const isWrap = (preset) => preset !== 'vortex';

/** One 4-corner blend: bottom pair, top pair, then bottom with top. */
export function blend4(v00, v10, v01, v11, fx, fy) {
  const b = (1 - fx) * v00 + fx * v10;
  const t = (1 - fx) * v01 + fx * v11;
  return (1 - fy) * b + fy * t;
}

/**
 * BilinearSample(I_ref, X, Y): read an M x M grid (row-major, pixel centres at (i + 0.5)/m)
 * at the point (X, Y) in unit-square coordinates by blending the four surrounding pixels.
 * wrap = true repeats the grid on every side; wrap = false clamps to the edge pixels.
 */
export function bilinearSample(grid, X, Y, wrap = false, m = M) {
  const gx = X * m - 0.5;
  const gy = Y * m - 0.5;
  let i0 = Math.floor(gx);
  let j0 = Math.floor(gy);
  const fx = gx - i0;
  const fy = gy - j0;
  let i1 = i0 + 1;
  let j1 = j0 + 1;
  if (wrap) {
    i0 = mod(i0, m); i1 = mod(i1, m); j0 = mod(j0, m); j1 = mod(j1, m);
  } else {
    i0 = Math.min(m - 1, Math.max(0, i0)); i1 = Math.min(m - 1, Math.max(0, i1));
    j0 = Math.min(m - 1, Math.max(0, j0)); j1 = Math.min(m - 1, Math.max(0, j1));
  }
  return blend4(grid[j0 * m + i0], grid[j0 * m + i1], grid[j1 * m + i0], grid[j1 * m + i1], fx, fy);
}

// Which comb applies on this frame (only matters for Alternating Fold).
const foldPhase = (frame) => Math.floor(frame / FOLD_LEN) % 2;

/** Where the water at (x, y) came from one step earlier (sgn = +1 forward in time, -1 reversed). */
export function backTrace(preset, x, y, phaseFrame, sgn) {
  if (preset === 'vortex') {
    const dx = x - 0.5;
    const dy = y - 0.5;
    const th = -sgn * omega(Math.hypot(dx, dy)) * DT;
    const c = Math.cos(th);
    const s = Math.sin(th);
    return [0.5 + c * dx - s * dy, 0.5 + s * dx + c * dy];
  }
  if (preset === 'comb') return [x - sgn * 0.35 * Math.sin(TAU * 2 * y) * DT, y];
  if (foldPhase(phaseFrame) === 0) return [x - sgn * 0.35 * Math.sin(4 * Math.PI * y) * DT, y];
  return [x, y - sgn * 0.35 * Math.sin(4 * Math.PI * x) * DT];
}

/** Move a polygon vertex one step along the flow (sgn = +1 forward, -1 reversed). */
export function advancePoint(preset, x, y, phaseFrame, sgn) {
  if (preset === 'vortex') {
    const dx = x - 0.5;
    const dy = y - 0.5;
    const th = sgn * omega(Math.hypot(dx, dy)) * DT;
    const c = Math.cos(th);
    const s = Math.sin(th);
    return [0.5 + c * dx - s * dy, 0.5 + s * dx + c * dy];
  }
  if (preset === 'comb') return [x + sgn * 0.35 * Math.sin(TAU * 2 * y) * DT, y];
  if (foldPhase(phaseFrame) === 0) return [x + sgn * 0.35 * Math.sin(4 * Math.PI * y) * DT, y];
  return [x, y + sgn * 0.35 * Math.sin(4 * Math.PI * x) * DT];
}

/** Shoelace area of a closed polygon. */
export function polygonArea(px, py) {
  let s = 0;
  const n = px.length;
  for (let k = 0; k < n; k++) {
    const k2 = (k + 1) % n;
    s += px[k] * py[k2] - px[k2] * py[k];
  }
  return Math.abs(s) / 2;
}

function startPolygon() {
  const px = [];
  const py = [];
  for (let k = 0; k < N0; k++) {
    const a = (TAU * k) / N0;
    px.push(XC + R * Math.cos(a));
    py.push(YC + R * Math.sin(a));
  }
  return { px, py };
}

/** Fresh state for one preset: all three methods start from the same picture. */
export function createLab(preset = 'vortex') {
  const C = new Float64Array(M * M);
  for (let j = 0; j < M; j++) {
    for (let i = 0; i < M; i++) C[j * M + i] = startImage((i + 0.5) / M, (j + 0.5) / M);
  }
  const { px, py } = startPolygon();
  return {
    preset,
    frame: 0, // frames of flow applied (net, so reversing walks it back toward 0)
    C, // direct-grid ink
    // Backward flow map: stored as the offset of each pixel's home address from the pixel centre.
    // Blending offsets and adding the (linear) pixel position back gives the same numbers as blending
    // X and Y directly, and it keeps the map continuous across the wrap-around seam.
    OX: new Float64Array(M * M),
    OY: new Float64Array(M * M),
    iref: null, // baked reference image after a re-anchor
    reanchors: 0,
    px, py,
    polyA0: polygonArea(px, py),
    capHit: false,
  };
}

/** Image the flow map would draw right now (written into out). */
export function renderFlowMap(lab, out = new Float64Array(M * M)) {
  const wrap = isWrap(lab.preset);
  for (let j = 0; j < M; j++) {
    for (let i = 0; i < M; i++) {
      const k = j * M + i;
      const X = (i + 0.5) / M + lab.OX[k];
      const Y = (j + 0.5) / M + lab.OY[k];
      out[k] = lab.iref ? bilinearSample(lab.iref, X, Y, wrap) : startImage(X, Y);
    }
  }
  return out;
}

function refinePolygon(lab) {
  let px = lab.px;
  let py = lab.py;
  for (let pass = 0; pass < 12; pass++) {
    const nx = [];
    const ny = [];
    let split = false;
    const n = px.length;
    let count = n;
    for (let k = 0; k < n; k++) {
      const k2 = (k + 1) % n;
      nx.push(px[k]); ny.push(py[k]);
      if (Math.hypot(px[k2] - px[k], py[k2] - py[k]) > LMAX) {
        if (count < VCAP) {
          nx.push((px[k] + px[k2]) / 2); ny.push((py[k] + py[k2]) / 2);
          count++;
          split = true;
        } else lab.capHit = true;
      }
    }
    px = nx; py = ny;
    if (!split) break;
  }
  lab.px = px;
  lab.py = py;
}

/** Advance all three methods by one frame in lockstep. Returns false if there was nothing to do. */
export function stepLab(lab, sgn, refine = true) {
  if (sgn < 0 && lab.frame <= 0) return false;
  const phaseFrame = sgn > 0 ? lab.frame : lab.frame - 1;
  const preset = lab.preset;
  const wrap = isWrap(preset);

  // 1. forward polygon
  const n = lab.px.length;
  for (let k = 0; k < n; k++) {
    const [x, y] = advancePoint(preset, lab.px[k], lab.py[k], phaseFrame, sgn);
    lab.px[k] = x; lab.py[k] = y;
  }
  if (refine) refinePolygon(lab);

  // 2 and 3. grid methods trace each pixel one step back and blend from the previous frame
  const nextC = new Float64Array(M * M);
  const nextOX = new Float64Array(M * M);
  const nextOY = new Float64Array(M * M);
  const C = lab.C;
  const OX = lab.OX;
  const OY = lab.OY;
  const hi = M - 1;
  for (let j = 0; j < M; j++) {
    const y = (j + 0.5) / M;
    for (let i = 0; i < M; i++) {
      const x = (i + 0.5) / M;
      const k = j * M + i;
      const [xp, yp] = backTrace(preset, x, y, phaseFrame, sgn);
      // Same blend as bilinearSample, with the corner lookup shared by the three fields.
      const gx = xp * M - 0.5;
      const gy = yp * M - 0.5;
      let i0 = Math.floor(gx);
      let j0 = Math.floor(gy);
      const fx = gx - i0;
      const fy = gy - j0;
      let i1 = i0 + 1;
      let j1 = j0 + 1;
      if (wrap) {
        i0 = mod(i0, M); i1 = mod(i1, M); j0 = mod(j0, M); j1 = mod(j1, M);
      } else {
        i0 = i0 < 0 ? 0 : i0 > hi ? hi : i0; i1 = i1 < 0 ? 0 : i1 > hi ? hi : i1;
        j0 = j0 < 0 ? 0 : j0 > hi ? hi : j0; j1 = j1 < 0 ? 0 : j1 > hi ? hi : j1;
      }
      const a = j0 * M + i0;
      const b = j0 * M + i1;
      const c = j1 * M + i0;
      const d = j1 * M + i1;
      nextC[k] = blend4(C[a], C[b], C[c], C[d], fx, fy);
      nextOX[k] = xp - x + blend4(OX[a], OX[b], OX[c], OX[d], fx, fy);
      nextOY[k] = yp - y + blend4(OY[a], OY[b], OY[c], OY[d], fx, fy);
    }
  }
  lab.C = nextC;
  lab.OX = nextOX;
  lab.OY = nextOY;
  lab.frame += sgn;
  return true;
}

/** Bake the flow map's current picture into a fresh reference grid and reset home addresses. */
export function reanchor(lab) {
  lab.iref = renderFlowMap(lab);
  lab.OX.fill(0);
  lab.OY.fill(0);
  lab.reanchors++;
}

/* ---- readouts ---- */

/** Effective Edge Width in pixels: count of pixels with 0.15 <= C <= 0.85, divided by the starting perimeter. */
export function edgeWidth(img) {
  let c = 0;
  for (let k = 0; k < img.length; k++) if (img[k] >= 0.15 && img[k] <= 0.85) c++;
  return c / P0;
}

/** Peak Ink Contrast: max minus min over the grid. */
export function peakContrast(img) {
  let lo = Infinity;
  let hi = -Infinity;
  for (let k = 0; k < img.length; k++) {
    if (img[k] < lo) lo = img[k];
    if (img[k] > hi) hi = img[k];
  }
  return hi - lo;
}

/** Largest local stretch s over interior pixels, from the home addresses of the four neighbours. */
export function maxStretch(lab) {
  let best = 0;
  const h2 = 2 * DX;
  for (let j = 1; j < M - 1; j++) {
    for (let i = 1; i < M - 1; i++) {
      const k = j * M + i;
      // X = x + OX, so a neighbour difference is the pixel spacing plus the offset difference.
      const xr = h2 + lab.OX[k + 1] - lab.OX[k - 1];
      const yr = lab.OY[k + 1] - lab.OY[k - 1];
      const xt = lab.OX[k + M] - lab.OX[k - M];
      const yt = h2 + lab.OY[k + M] - lab.OY[k - M];
      const s = Math.sqrt((xr / h2) ** 2 + (yr / h2) ** 2 + (xt / h2) ** 2 + (yt / h2) ** 2);
      if (s > best) best = s;
    }
  }
  return best;
}

/** Mean distance (in pixels) between each stored home address and the exact one. Vortex only. */
export function homeError(lab) {
  if (lab.preset !== 'vortex' || lab.reanchors > 0) return null;
  const t = lab.frame * DT;
  let sum = 0;
  for (let j = 0; j < M; j++) {
    const y = (j + 0.5) / M;
    for (let i = 0; i < M; i++) {
      const x = (i + 0.5) / M;
      const k = j * M + i;
      const dx = x - 0.5;
      const dy = y - 0.5;
      const th = -omega(Math.hypot(dx, dy)) * t;
      const ex = 0.5 + Math.cos(th) * dx - Math.sin(th) * dy;
      const ey = 0.5 + Math.sin(th) * dx + Math.cos(th) * dy;
      sum += Math.hypot(x + lab.OX[k] - ex, y + lab.OY[k] - ey) / DX;
    }
  }
  return sum / (M * M);
}

export function polyStats(lab) {
  const n = lab.px.length;
  let longest = 0;
  for (let k = 0; k < n; k++) {
    const k2 = (k + 1) % n;
    const d = Math.hypot(lab.px[k2] - lab.px[k], lab.py[k2] - lab.py[k]);
    if (d > longest) longest = d;
  }
  const area = polygonArea(lab.px, lab.py);
  return { count: n, longestPx: longest * M, areaErrPct: ((area - lab.polyA0) / lab.polyA0) * 100 };
}

/** All readouts for the current state. */
export function measure(lab) {
  const flow = renderFlowMap(lab);
  return {
    poly: polyStats(lab),
    direct: { edge: edgeWidth(lab.C), contrast: peakContrast(lab.C) },
    flow: {
      edge: edgeWidth(flow),
      contrast: peakContrast(flow),
      sMax: maxStretch(lab),
      homeErr: homeError(lab),
      reanchors: lab.reanchors,
    },
    flowImage: flow,
  };
}

/** Run n frames (sgn = +1 or -1). */
export function run(lab, n, sgn = 1, refine = true) {
  for (let k = 0; k < n; k++) if (!stepLab(lab, sgn, refine)) break;
}

/** The numbers quoted in the prediction exercises, computed by running the same code headless. */
export function exerciseNumbers() {
  // Challenge 1: swirl 120 frames, then reverse 120 frames
  const a = createLab('vortex');
  const start = measure(a);
  run(a, 120, 1);
  const mid = measure(a);
  run(a, 120, -1);
  const end = measure(a);
  // Challenge 1, re-anchor partway
  const a2 = createLab('vortex');
  run(a2, 60, 1);
  reanchor(a2);
  run(a2, 60, 1);
  run(a2, 120, -1);
  const a2end = measure(a2);
  // Challenge 2: 60 frames, re-anchor, 10 more frames
  const b = createLab('vortex');
  run(b, 60, 1);
  const b60 = measure(b);
  reanchor(b);
  const bAfter = measure(b);
  run(b, 10, 1);
  const b70 = measure(b);
  // Fold: how fast the vertex count grows
  const c = createLab('fold');
  let capFrame = null;
  for (let f = 1; f <= 150; f++) {
    stepLab(c, 1, true);
    if (capFrame === null && c.px.length >= VCAP) capFrame = f;
  }
  return { start, mid, end, a2end, b60, bAfter, b70, fold: { count: c.px.length, capFrame } };
}

/* ------------------------------------------------------------------ */
/* Page wiring (browser only)                                          */
/* ------------------------------------------------------------------ */

const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '–');
const signed = (v, d = 2) => (v >= 0 ? '+' : '\u2212') + Math.abs(v).toFixed(d);

// .readout sets its own display value, which beats the hidden attribute, so toggle both.
function setShown(node, shown) {
  node.hidden = !shown;
  node.style.display = shown ? '' : 'none';
}

function whenVisible(target, onChange) {
  if (typeof IntersectionObserver === 'undefined') { onChange(true); return; }
  new IntersectionObserver((entries) => onChange(entries.some((e) => e.isIntersecting)), { threshold: 0.05 }).observe(target);
}

function mountLab() {
  const $ = (id) => document.getElementById(id);
  const cvPoly = $('ch08-poly');
  const cvDirect = $('ch08-direct');
  const cvFlow = $('ch08-flow');
  if (!cvPoly || !cvDirect || !cvFlow) return;

  const el = {
    preset: $('ch08-preset'),
    play: $('ch08-play'),
    step: $('ch08-step'),
    reverse: $('ch08-reverse'),
    reset: $('ch08-reset'),
    refine: $('ch08-refine'),
    anchor: $('ch08-anchor'),
    status: $('ch08-status'),
    badge: $('ch08-cap'),
    note: $('ch08-note'),
  };
  const out = {
    pCount: $('ch08-p-count'), pLong: $('ch08-p-long'), pArea: $('ch08-p-area'),
    dEdge: $('ch08-d-edge'), dCon: $('ch08-d-contrast'),
    fEdge: $('ch08-f-edge'), fCon: $('ch08-f-contrast'), fS: $('ch08-f-smax'),
    fErr: $('ch08-f-err'), fErrBox: $('ch08-f-err-box'), fAnchor: $('ch08-f-anchors'),
  };

  let lab = createLab('vortex');
  let dir = 1;
  let playing = false;
  let visible = true;
  let raf = 0;
  let last = 0;
  let acc = 0;
  const FPS = 24; // simulation frames per second of wall time while playing

  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  void reduced; // playback is always user-started, so it is allowed under reduced motion

  const off = document.createElement('canvas');
  off.width = M; off.height = M;
  const offCtx = off.getContext('2d');
  const imgData = offCtx.createImageData(M, M);

  const INK = [0, 71, 171]; // cobalt
  const PAPER = [251, 250, 246];

  const sizeCanvas = (cv) => {
    const rect = cv.getBoundingClientRect();
    const css = Math.max(120, Math.round(rect.width || cv.parentElement?.clientWidth || 240));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.round(css * dpr);
    if (cv.width !== px || cv.height !== px) { cv.width = px; cv.height = px; }
    cv.style.height = `${css}px`;
    return px;
  };

  const drawCross = (ctx, S) => {
    if (lab.preset !== 'vortex') return;
    const cx = 0.5 * S;
    const cy = 0.5 * S;
    const a = Math.max(3, S * 0.02);
    ctx.save();
    ctx.strokeStyle = 'rgba(200,60,60,0.8)';
    ctx.lineWidth = Math.max(1, S / 200);
    ctx.beginPath();
    ctx.moveTo(cx - a, cy); ctx.lineTo(cx + a, cy);
    ctx.moveTo(cx, cy - a); ctx.lineTo(cx, cy + a);
    ctx.stroke();
    ctx.restore();
  };

  const drawGrid = (cv, img) => {
    const S = sizeCanvas(cv);
    const ctx = cv.getContext('2d');
    const d = imgData.data;
    for (let j = 0; j < M; j++) {
      const row = (M - 1 - j) * M; // y points up on screen
      for (let i = 0; i < M; i++) {
        const v = Math.min(1, Math.max(0, img[j * M + i]));
        const p = (row + i) * 4;
        d[p] = PAPER[0] + (INK[0] - PAPER[0]) * v;
        d[p + 1] = PAPER[1] + (INK[1] - PAPER[1]) * v;
        d[p + 2] = PAPER[2] + (INK[2] - PAPER[2]) * v;
        d[p + 3] = 255;
      }
    }
    offCtx.putImageData(imgData, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, S, S);
    drawCross(ctx, S);
  };

  const drawPolygon = (cv) => {
    const S = sizeCanvas(cv);
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = `rgb(${PAPER.join(',')})`;
    ctx.fillRect(0, 0, S, S);
    const n = lab.px.length;
    const wrap = isWrap(lab.preset);
    const offsets = wrap ? [-1, 0, 1] : [0];
    ctx.fillStyle = `rgb(${INK.join(',')})`;
    ctx.strokeStyle = `rgb(${INK.join(',')})`;
    ctx.lineWidth = 1;
    ctx.lineJoin = 'round';
    for (const ox of offsets) {
      for (const oy of offsets) {
        ctx.beginPath();
        for (let k = 0; k < n; k++) {
          const x = (lab.px[k] + ox) * S;
          const y = (1 - (lab.py[k] + oy)) * S;
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill('nonzero');
        ctx.stroke();
      }
    }
    if (n <= 240) {
      ctx.fillStyle = '#e9cf7a';
      const r = Math.max(1.5, S / 150);
      for (let k = 0; k < n; k++) {
        ctx.beginPath();
        ctx.arc(lab.px[k] * S, (1 - lab.py[k]) * S, r, 0, TAU);
        ctx.fill();
      }
    }
    drawCross(ctx, S);
  };

  const describe = (m) => {
    const dir_ = dir > 0 ? 'forward' : 'reversed';
    return `${PRESET_LABELS[lab.preset]}, frame ${lab.frame}, flow ${dir_}. Polygon ${m.poly.count} vertices. `
      + `Direct grid edge width ${fmt(m.direct.edge)} pixels. Flow map edge width ${fmt(m.flow.edge)} pixels.`;
  };

  let lastMeasure = null;
  const refresh = () => {
    lastMeasure = measure(lab);
    const m = lastMeasure;
    drawPolygon(cvPoly);
    drawGrid(cvDirect, lab.C);
    drawGrid(cvFlow, m.flowImage);
    out.pCount.textContent = String(m.poly.count);
    out.pLong.textContent = fmt(m.poly.longestPx, 2);
    out.pArea.textContent = `${signed(m.poly.areaErrPct, 2)}%`;
    out.dEdge.textContent = fmt(m.direct.edge, 2);
    out.dCon.textContent = fmt(m.direct.contrast, 3);
    out.fEdge.textContent = fmt(m.flow.edge, 2);
    out.fCon.textContent = fmt(m.flow.contrast, 3);
    out.fS.textContent = fmt(m.flow.sMax, 2);
    out.fAnchor.textContent = String(m.flow.reanchors);
    if (m.flow.homeErr === null) {
      setShown(out.fErrBox, false);
    } else {
      setShown(out.fErrBox, true);
      out.fErr.textContent = fmt(m.flow.homeErr, 2);
    }
    setShown(el.badge, m.poly.count >= VCAP);
    el.status.textContent = `Frame ${lab.frame} \u00b7 t = ${(lab.frame * DT).toFixed(2)} \u00b7 flow ${dir > 0 ? 'forward' : 'reversed'}`;
    el.step.textContent = dir > 0 ? 'Step Forward (+10 frames)' : 'Step Back (\u221210 frames)';
    el.reverse.setAttribute('aria-pressed', dir < 0 ? 'true' : 'false');
    el.reverse.classList.toggle('active', dir < 0);
    el.play.textContent = playing ? 'Pause' : 'Play';
    el.play.setAttribute('aria-pressed', playing ? 'true' : 'false');
    const msg = describe(m);
    cvPoly.setAttribute('aria-label', `Forward polygon outline. ${msg}`);
    cvDirect.setAttribute('aria-label', `Direct grid painting. ${msg}`);
    cvFlow.setAttribute('aria-label', `Backward flow map. ${msg}`);
  };

  const setNote = (text) => { el.note.textContent = text || ''; };

  const advance = (n) => {
    let did = 0;
    for (let k = 0; k < n; k++) {
      if (!stepLab(lab, dir, el.refine.checked)) break;
      did++;
    }
    if (dir < 0 && lab.frame <= 0) {
      if (playing) setPlaying(false);
      setNote('Back at t = 0. Nothing earlier to unwind, so the reversed flow stops here.');
    } else setNote('');
    return did;
  };

  const loop = (now) => {
    raf = 0;
    if (!playing || !visible || document.hidden) { last = 0; return; }
    if (!last) last = now;
    acc += Math.min(0.1, (now - last) / 1000);
    last = now;
    const per = 1 / FPS;
    let n = 0;
    while (acc >= per && n < 3) { acc -= per; n++; }
    if (n > 0) { advance(n); refresh(); }
    if (playing) raf = requestAnimationFrame(loop);
  };

  function setPlaying(v) {
    playing = v;
    last = 0;
    acc = 0;
    if (playing && visible && !raf) raf = requestAnimationFrame(loop);
    if (!playing && raf) { cancelAnimationFrame(raf); raf = 0; }
    el.play.textContent = playing ? 'Pause' : 'Play';
    el.play.setAttribute('aria-pressed', playing ? 'true' : 'false');
  }

  const resetAll = (preset = lab.preset) => {
    setPlaying(false);
    lab = createLab(preset);
    dir = 1;
    setNote('');
    refresh();
  };

  el.play.addEventListener('click', () => {
    if (!playing && dir < 0 && lab.frame <= 0) setNote('At t = 0 the reversed flow has nothing to unwind. Run forward first.');
    setPlaying(!playing);
    refresh();
  });
  el.step.addEventListener('click', () => {
    setPlaying(false);
    if (dir < 0 && lab.frame <= 0) setNote('At t = 0 the reversed flow has nothing to unwind. Run forward first.');
    else advance(10);
    refresh();
  });
  el.reverse.addEventListener('click', () => {
    dir = -dir;
    setNote(dir < 0 ? 'Flow reversed. Every method now steps backward along the same velocity field.' : '');
    refresh();
  });
  el.reset.addEventListener('click', () => resetAll());
  el.preset.addEventListener('change', () => resetAll(el.preset.value));
  el.refine.addEventListener('change', () => {
    setNote(el.refine.checked ? 'Auto-refine on: new vertices are added from the next frame on.' : 'Auto-refine off: the polygon keeps whatever vertices it has now.');
  });
  el.anchor.addEventListener('click', () => {
    reanchor(lab);
    setNote('Flow map re-anchored: the current picture is now the reference and every home address points to itself.');
    refresh();
  });

  let resizeTimer = 0;
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (visible) refresh(); }, 80);
    }).observe(cvPoly.parentElement);
  }
  whenVisible(cvPoly.closest('.demo-card') || cvPoly, (v) => {
    visible = v;
    if (v) { refresh(); if (playing && !raf) raf = requestAnimationFrame(loop); } else if (raf) { cancelAnimationFrame(raf); raf = 0; }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && playing && visible && !raf) { last = 0; raf = requestAnimationFrame(loop); }
  });

  refresh();
}

function mountBlendCalc() {
  const ids = ['v00', 'v10', 'v01', 'v11', 'fx', 'fy'];
  const inp = {};
  for (const id of ids) inp[id] = document.getElementById(`ch08-b-${id}`);
  if (ids.some((id) => !inp[id])) return;
  const val = {};
  for (const id of ids) val[id] = document.getElementById(`ch08-b-${id}-val`);
  const out = {
    b: document.getElementById('ch08-b-bottom'),
    t: document.getElementById('ch08-b-top'),
    v: document.getElementById('ch08-b-result'),
    sample: document.getElementById('ch08-b-sample'),
  };
  const cv = document.getElementById('ch08-b-canvas');

  const draw = (v00, v10, v01, v11, fx, fy) => {
    if (!cv) return;
    const rect = cv.getBoundingClientRect();
    const css = Math.max(120, Math.round(rect.width || 200));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.round(css * dpr);
    if (cv.width !== px || cv.height !== px) { cv.width = px; cv.height = px; }
    cv.style.height = `${css}px`;
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const S = px;
    const pad = S * 0.14;
    const W = S - 2 * pad;
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, S, S);
    // blended surface, 24 x 24 tiles
    const T = 24;
    for (let a = 0; a < T; a++) {
      for (let b = 0; b < T; b++) {
        const v = blend4(v00, v10, v01, v11, (a + 0.5) / T, (b + 0.5) / T);
        const g = Math.round(40 + 190 * v);
        ctx.fillStyle = `rgb(${Math.round(g * 0.45)},${Math.round(g * 0.75)},${g})`;
        ctx.fillRect(pad + (a / T) * W, pad + (1 - (b + 1) / T) * W, W / T + 1, W / T + 1);
      }
    }
    const corners = [[0, 0, v00], [1, 0, v10], [0, 1, v01], [1, 1, v11]];
    ctx.font = `${Math.round(S * 0.055)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    for (const [cx, cy, v] of corners) {
      const x = pad + cx * W;
      const y = pad + (1 - cy) * W;
      ctx.fillStyle = '#d4af37';
      ctx.beginPath(); ctx.arc(x, y, S * 0.022, 0, TAU); ctx.fill();
      ctx.fillStyle = '#e6e8eb';
      ctx.fillText(v.toFixed(2), x, cy === 0 ? y + S * 0.085 : y - S * 0.04);
    }
    const sx = pad + fx * W;
    const sy = pad + (1 - fy) * W;
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = Math.max(1.5, S / 150);
    ctx.beginPath(); ctx.arc(sx, sy, S * 0.03, 0, TAU); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(sx - S * 0.05, sy); ctx.lineTo(sx + S * 0.05, sy); ctx.moveTo(sx, sy - S * 0.05); ctx.lineTo(sx, sy + S * 0.05); ctx.stroke();
  };

  const update = () => {
    const [v00, v10, v01, v11, fx, fy] = ids.map((id) => Number(inp[id].value));
    ids.forEach((id) => { val[id].textContent = Number(inp[id].value).toFixed(2); });
    const b = (1 - fx) * v00 + fx * v10;
    const t = (1 - fx) * v01 + fx * v11;
    out.b.textContent = b.toFixed(3);
    out.t.textContent = t.toFixed(3);
    // Same answer via the grid sampler: build a 2 x 2 grid and sample at the matching point.
    const g = new Float64Array([v00, v10, v01, v11]);
    const viaSampler = bilinearSample(g, (0.5 + fx) / 2, (0.5 + fy) / 2, false, 2);
    out.v.textContent = blend4(v00, v10, v01, v11, fx, fy).toFixed(3);
    out.sample.textContent = viaSampler.toFixed(3);
    draw(v00, v10, v01, v11, fx, fy);
  };
  for (const id of ids) inp[id].addEventListener('input', update);
  if (typeof ResizeObserver !== 'undefined' && cv) new ResizeObserver(update).observe(cv.parentElement);
  update();
}

function mountExercises() {
  let cache = null;
  const nums = () => {
    if (!cache) cache = exerciseNumbers();
    return cache;
  };
  const f = (v, d = 2) => v.toFixed(d);

  const quizzes = [
    {
      id: 'ch08-q1a',
      prompt: 'After 120 frames forward and 120 back (zero re-anchors), which canvases show a crisp circle again?',
      options: ['Only the polygon', 'Polygon and flow map', 'All three', 'None of them'],
      answer: 1,
      explain: () => {
        const n = nums();
        return `The polygon only moved points and moved them back (area error ${signed(n.end.poly.areaErrPct, 2)}%), and the flow map's edge width is ${f(n.end.flow.edge)} px. `
          + `The direct grid ends at ${f(n.end.direct.edge)} px. The flow map also keeps a small average home-address drift of ${f(n.end.flow.homeErr)} px, because each step blends coordinates with four neighbours.`;
      },
    },
    {
      id: 'ch08-q1b',
      prompt: 'Does the direct grid\u2019s Effective Edge Width shrink when you reverse the flow?',
      options: ['Yes, back to about 0.7 px', 'It stops growing but stays put', 'No, it keeps growing'],
      answer: 2,
      explain: () => {
        const n = nums();
        return `Reversing is another 120 rounds of four-pixel averaging. The width goes from ${f(n.mid.direct.edge, 1)} px at frame 120 to ${f(n.end.direct.edge, 1)} px at the end. Averaging cannot be undone by running the flow backward.`;
      },
    },
    {
      id: 'ch08-q1c',
      prompt: 'What happens to the polygon\u2019s Vertex Count during the reversal?',
      options: ['Falls back to 48', 'Stays where it was', 'Keeps growing'],
      answer: 1,
      explain: () => {
        const n = nums();
        return `It grows from ${n.start.poly.count} to ${n.mid.poly.count} on the way out and stays at ${n.end.poly.count} after the reversal. Nothing in this lab merges vertices. `
          + `If you click Re-Anchor at frame 60, run on to frame 120 and then reverse all 120 frames, the flow map still returns to a circle, but a softer one: edge width ${f(n.a2end.flow.edge)} px instead of ${f(n.end.flow.edge)} px. The softness from the baked step is permanent, and the home-address readout is hidden because the addresses were reset.`;
      },
    },
    {
      id: 'ch08-q2a',
      prompt: 'At the moment you click Re-Anchor (frame 60, Vortex Swirl), what does the flow map\u2019s Effective Edge Width do?',
      options: ['Jumps up a little', 'Stays the same', 'Drops back to the starting value'],
      answer: 1,
      explain: () => {
        const n = nums();
        return `Max Local Stretch drops from ${f(n.b60.flow.sMax)} to ${f(n.bAfter.flow.sMax)} (the square root of 2) at once. Edge width stays at ${f(n.b60.flow.edge)} px (${f(n.bAfter.flow.edge)} px after the click) because every home address now sits exactly on a pixel centre, so the bilinear lookup reads pixels untouched.`;
      },
    },
    {
      id: 'ch08-q2b',
      prompt: 'Then you step forward 10 frames. What happens to the flow map\u2019s Effective Edge Width?',
      options: ['It stays the same', 'One small step up, then it grows no faster than before', 'It jumps to the Direct Grid\u2019s width'],
      answer: 1,
      explain: () => {
        const n = nums();
        return `Home addresses leave the pixel centres, so the lookup blends reference pixels for the first time: the width moves from ${f(n.bAfter.flow.edge)} px to ${f(n.b70.flow.edge)} px. `
          + `The direct grid is at ${f(n.b60.direct.edge, 1)} px at frame 60 and ${f(n.b70.direct.edge, 1)} px at frame 70.`;
      },
    },
  ];

  for (const q of quizzes) {
    const host = document.getElementById(q.id);
    if (!host) continue;
    const row = document.createElement('div');
    row.className = 'quiz-options';
    const fb = document.createElement('div');
    fb.className = 'quiz-feedback';
    fb.hidden = true;
    fb.setAttribute('role', 'status');
    const p = document.createElement('p');
    p.style.margin = '0 0 6px';
    p.textContent = q.prompt;
    const btns = q.options.map((label, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'quiz-opt';
      b.textContent = label;
      b.addEventListener('click', () => {
        btns.forEach((x, j) => {
          x.classList.remove('correct', 'wrong');
          if (j === q.answer) x.classList.add('correct');
          else if (j === idx) x.classList.add('wrong');
        });
        fb.hidden = false;
        const first = !cache;
        fb.textContent = first ? 'Running the three methods in the background\u2026' : '';
        const show = () => {
          const lead = document.createElement('strong');
          lead.textContent = idx === q.answer ? 'Yes. ' : 'Not quite. ';
          lead.style.color = idx === q.answer ? 'var(--ok)' : 'var(--amber)';
          fb.replaceChildren(lead, document.createTextNode(q.explain()));
        };
        if (first) setTimeout(show, 30); else show();
      });
      row.append(b);
      return b;
    });
    host.replaceChildren(p, row, fb);
  }

  // Fold numbers shown inside the challenge 1 text
  const foldBtn = document.getElementById('ch08-fold-check');
  const foldOut = document.getElementById('ch08-fold-out');
  if (foldBtn && foldOut) {
    foldBtn.addEventListener('click', () => {
      foldOut.hidden = false;
      foldOut.textContent = 'Running\u2026';
      setTimeout(showFold, 30);
    });
    const showFold = () => {
      const n = nums();
      foldOut.textContent = n.fold.capFrame
        ? `Run in the background: with Auto-Refine on, Alternating Fold reaches the ${VCAP}-vertex cap at frame ${n.fold.capFrame}, and the polygon has ${n.fold.count} vertices at frame 150.`
        : `Run in the background: after 150 frames of Alternating Fold the polygon has ${n.fold.count} vertices (cap ${VCAP} not reached).`;
    };
  }
}

export function mountCh08() {
  mountLab();
  mountBlendCalc();
  mountExercises();
}
