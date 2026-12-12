// Mapped Flow: area-preserving backward characteristic-map marbling engine (CPU reference).
//
// Maintains the backward flow map X = Phi^{-1}_t(x) as chained bounded-deformation epochs:
// - Smooth velocity flows (tines, stir, vortex, jiggle, wriggle, air, screened/torus far-fields)
//   are integrated backward via the 2-stage implicit midpoint method (exact symplectic/area-preserving
//   for 2D divergence-free fields) on a monotone clamped cubic-Hermite displacement grid with
//   even dimensions and exact coupled tileCell wrapping across straight, brick, and half-drop lattices.
// - Analytic birth/drop operators (single radial drops sqrt(r^2 - s), drain erasures, Lu 2012
//   comb shears, rigid shifts/turns) are evaluated analytically in the epoch chain without
//   differentiating the r = sqrt(s) drop-birth singularity on a C^1 grid.
// - Material-space primitives (drops, cells, hearts, ribbons, prints, clear/Stormont holes) live
//   in birth coordinates for zero color resampling blur, infinite-resolution export, and exact
//   directional-stretch seam widths ||(D Phi^{-1})^T n_X||^{-1}.

import { Marble } from './engine.js';
import { fft2 } from './dst.js';
import { wrapX, wrapY, doubled, latticeShifts, tileCell, texturePeriod } from './tile.js';
import { heartOutline } from './heartshape.js';
import { tintOf, squeezedColour } from './tint.js';
import { SEAM, SEAM_SHARE as BARE_SHARE } from './seam.js';
import { PRINT_DEFAULTS } from './print.js';
import { spanishMap, spanishWave } from './paper.js';

const DEG = Math.PI / 180;
const CELL = 3; // mm default flow displacement grid spacing
const REANCHOR_NORM = 3.5; // Frobenius ||D Phi^{-1}||_F threshold for sealing an epoch
const WATER_REACH = 12; // mm screening length on bare water for drop pressure
const TINE_SLIP = 0.8;
const HOLES_CLOSE = 0.6;
const ROUND_ENOUGH = 0.95;
const SUB_ACCEL_CELL = 6; // mm coarse spatial bucket cell for primitives
const EMPTY_F64 = new Float64Array(0);
export const FILM_ALPHA = 0.2;
export const SMALL_PUSH = 0.02;

export function parseColor(css) {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(css ?? '')?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
    const v = (i) => parseInt(full.slice(i, i + 2), 16) / 255;
    return [v(0), v(2), v(4), full.length >= 8 ? v(6) : 1];
  }
  const rgba = /^rgba?\(([^)]+)\)$/i.exec(css ?? '');
  if (rgba) {
    const [r, g, b, a = 1] = rgba[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    return [r / 255, g / 255, b / 255, a];
  }
  if (typeof document !== 'undefined') {
    const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
  }
  return [0, 0, 0, 1];
}

function seeded(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// C^1-continuous Catmull-Rom / clamped cubic-Hermite along [f0, f1, f2, f3] at t in [0, 1].
// m0 at f1 uses (f2 - f0) / 2, matching m1 at f2 of the left neighbor cell so derivatives never jump across grid knots.
export function hermite1D(f0, f1, f2, f3, t) {
  const d0 = f1 - f0;
  const d1 = f2 - f1;
  const d2 = f3 - f2;
  let m0 = 0.5 * (f2 - f0);
  let m1 = 0.5 * (f3 - f1);
  if (d0 === 0 || d1 === 0) m0 = 0;
  else {
    const cap = 3 * Math.max(Math.abs(d0), Math.abs(d1));
    if (Math.abs(m0) > cap) m0 = Math.sign(m0) * cap;
  }
  if (d1 === 0 || d2 === 0) m1 = 0;
  else {
    const cap = 3 * Math.max(Math.abs(d1), Math.abs(d2));
    if (Math.abs(m1) > cap) m1 = Math.sign(m1) * cap;
  }
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * f1 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * f2 + (t3 - t2) * m1;
}

const clampIdx = (i, n) => (i < 0 ? 0 : i >= n ? n - 1 : i);
const mod = (i, n) => ((i % n) + n) % n;

// Exact 1D periodic cubic B-spline prefilter (Unser 1991) along indexed ring of length n.
const BSPLINE_Z1 = -2 + Math.sqrt(3);
function prefilterBSplinePeriodic(src, dst, n, idxFn, cpBuf) {
  const passes = Math.max(2, Math.ceil(40 / Math.max(1, n)));
  let v = 0;
  for (let p = 0; p < passes; p++) {
    for (let k = 0; k < n; k++) {
      v = 6 * src[idxFn(k)] + BSPLINE_Z1 * v;
      cpBuf[k] = v;
    }
  }
  v = (-BSPLINE_Z1 / (1 - BSPLINE_Z1 * BSPLINE_Z1)) * (cpBuf[n - 1] + BSPLINE_Z1 * cpBuf[0]);
  for (let p = 0; p < passes; p++) {
    for (let k = n - 1; k >= 0; k--) {
      v = BSPLINE_Z1 * (v - cpBuf[k]);
      dst[idxFn(k)] = v;
    }
  }
}

// Open-tank 1D cubic B-spline prefilter with linear ghost boundary (c[-1] = 2*c[0] - c[1] => c[0] = f[0]).
function prefilterBSplineOpen(src, dst, n, idxFn, gBuf, dBuf) {
  if (n <= 2) {
    for (let k = 0; k < n; k++) dst[idxFn(k)] = src[idxFn(k)];
    return;
  }
  gBuf[0] = 0;
  dBuf[0] = src[idxFn(0)];
  for (let k = 1; k < n - 1; k++) {
    const m = 4 - gBuf[k - 1];
    gBuf[k] = 1 / m;
    dBuf[k] = (6 * src[idxFn(k)] - dBuf[k - 1]) / m;
  }
  dst[idxFn(n - 1)] = src[idxFn(n - 1)];
  for (let k = n - 2; k >= 0; k--) {
    dst[idxFn(k)] = dBuf[k] - gBuf[k] * dst[idxFn(k + 1)];
  }
}

export function buildBSpline2D(arr, nx, ny, tiled, offset) {
  const tmp = new Float64Array(nx * ny);
  const out = new Float64Array(nx * ny);
  const maxDim = Math.max(nx, ny) * 2;
  const b1 = new Float64Array(maxDim);
  const b2 = new Float64Array(maxDim);
  if (!tiled) {
    for (let j = 0; j < ny; j++) prefilterBSplineOpen(arr, tmp, nx, (i) => j * nx + i, b1, b2);
    for (let i = 0; i < nx; i++) prefilterBSplineOpen(tmp, out, ny, (j) => j * nx + i, b1, b2);
  } else if (!offset) {
    for (let j = 0; j < ny; j++) prefilterBSplinePeriodic(arr, tmp, nx, (i) => j * nx + i, b1);
    for (let i = 0; i < nx; i++) prefilterBSplinePeriodic(tmp, out, ny, (j) => j * nx + i, b1);
  } else if (offset === 'brick') {
    for (let j = 0; j < ny; j++) prefilterBSplinePeriodic(arr, tmp, nx, (i) => j * nx + i, b1);
    const half = nx >> 1;
    for (let i = 0; i < half; i++) {
      prefilterBSplinePeriodic(tmp, out, 2 * ny, (k) => (k < ny ? k * nx + i : (k - ny) * nx + i + half), b1);
    }
  } else {
    // halfDrop
    const half = ny >> 1;
    for (let j = 0; j < half; j++) {
      prefilterBSplinePeriodic(arr, tmp, 2 * nx, (k) => (k < nx ? j * nx + k : (j + half) * nx + (k - nx)), b1);
    }
    for (let i = 0; i < nx; i++) prefilterBSplinePeriodic(tmp, out, ny, (j) => j * nx + i, b1);
  }
  return out;
}

function evalOpenBSRow(c, nx, rowJ, i) {
  const row = rowJ * nx;
  if (i < 0) return (1 - i) * c[row] + i * c[row + 1];
  if (i >= nx) return (1 + i - (nx - 1)) * c[row + nx - 1] - (i - (nx - 1)) * c[row + nx - 2];
  return c[row + i];
}

function evalOpenBS(c, nx, ny, j, i) {
  if (j < 0) return (1 - j) * evalOpenBSRow(c, nx, 0, i) + j * evalOpenBSRow(c, nx, 1, i);
  if (j >= ny) return (1 + j - (ny - 1)) * evalOpenBSRow(c, nx, ny - 1, i) - (j - (ny - 1)) * evalOpenBSRow(c, nx, ny - 2, i);
  return evalOpenBSRow(c, nx, j, i);
}

function sampleBSpline2D(bx, by, nx, ny, hx, hy, width, height, tiled, offset, x, y, out) {
  const fx = (x + width / 2) / hx - 0.5;
  const fy = (y + height / 2) / hy - 0.5;
  const i0 = Math.floor(fx);
  const j0 = Math.floor(fy);
  const tx = fx - i0;
  const ty = fy - j0;
  const omx = 1 - tx, omy = 1 - ty;
  const wx0 = (omx * omx * omx) / 6;
  const wx1 = (3 * tx * tx * tx - 6 * tx * tx + 4) / 6;
  const wx2 = (-3 * tx * tx * tx + 3 * tx * tx + 3 * tx + 1) / 6;
  const wx3 = (tx * tx * tx) / 6;
  const wy0 = (omy * omy * omy) / 6;
  const wy1 = (3 * ty * ty * ty - 6 * ty * ty + 4) / 6;
  const wy2 = (-3 * ty * ty * ty + 3 * ty * ty + 3 * ty + 1) / 6;
  const wy3 = (ty * ty * ty) / 6;
  let sx = 0, sy = 0;
  if (tiled) {
    for (let b = 0; b < 4; b++) {
      const wy = b === 0 ? wy0 : b === 1 ? wy1 : b === 2 ? wy2 : wy3;
      const jj = j0 + b - 1;
      const c0 = tileCell(jj, i0 - 1, nx, ny, offset);
      const c1 = tileCell(jj, i0, nx, ny, offset);
      const c2 = tileCell(jj, i0 + 1, nx, ny, offset);
      const c3 = tileCell(jj, i0 + 2, nx, ny, offset);
      sx += wy * (wx0 * bx[c0] + wx1 * bx[c1] + wx2 * bx[c2] + wx3 * bx[c3]);
      sy += wy * (wx0 * by[c0] + wx1 * by[c1] + wx2 * by[c2] + wx3 * by[c3]);
    }
  } else {
    for (let b = 0; b < 4; b++) {
      const wy = b === 0 ? wy0 : b === 1 ? wy1 : b === 2 ? wy2 : wy3;
      const jj = j0 + b - 1;
      const rx = wx0 * evalOpenBS(bx, nx, ny, jj, i0 - 1)
        + wx1 * evalOpenBS(bx, nx, ny, jj, i0)
        + wx2 * evalOpenBS(bx, nx, ny, jj, i0 + 1)
        + wx3 * evalOpenBS(bx, nx, ny, jj, i0 + 2);
      const ry = wx0 * evalOpenBS(by, nx, ny, jj, i0 - 1)
        + wx1 * evalOpenBS(by, nx, ny, jj, i0)
        + wx2 * evalOpenBS(by, nx, ny, jj, i0 + 1)
        + wx3 * evalOpenBS(by, nx, ny, jj, i0 + 2);
      sx += wy * rx;
      sy += wy * ry;
    }
  }
  out[0] = sx;
  out[1] = sy;
  return out;
}

function polyBounds(xy, n) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[i * 2], y = xy[i * 2 + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
}

function polyAreaCentroid(xy, n) {
  let twice = 0, cx = 0, cy = 0, perim = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const x0 = xy[k * 2], y0 = xy[k * 2 + 1];
    const x1 = xy[i * 2], y1 = xy[i * 2 + 1];
    const cross = x0 * y1 - x1 * y0;
    twice += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
    perim += Math.hypot(x1 - x0, y1 - y0);
  }
  const area = Math.abs(twice) / 2;
  return {
    area,
    cx: Math.abs(twice) > 1e-12 ? cx / (3 * twice) : 0,
    cy: Math.abs(twice) > 1e-12 ? cy / (3 * twice) : 0,
    perim,
  };
}

function polySDF(xy, n, px, py, outNormal = null) {
  let inside = false;
  let minD2 = Infinity;
  let nxBest = 0, nyBest = 1;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ax = xy[k * 2], ay = xy[k * 2 + 1];
    const bx = xy[i * 2], by = xy[i * 2 + 1];
    if ((ay > py) !== (by > py) && px < ax + ((py - ay) * (bx - ax)) / (by - ay)) inside = !inside;
    const ex = bx - ax, ey = by - ay;
    const l2 = ex * ex + ey * ey;
    const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / l2)) : 0;
    const cx = ax + ex * t, cy = ay + ey * t;
    const dx = px - cx, dy = py - cy;
    const d2 = dx * dx + dy * dy;
    if (d2 < minD2) {
      minD2 = d2;
      if (outNormal) {
        if (d2 > 1e-16) {
          const inv = 1 / Math.sqrt(d2);
          nxBest = dx * inv;
          nyBest = dy * inv;
        } else {
          const len = Math.sqrt(l2) || 1;
          nxBest = ey / len;
          nyBest = -ex / len;
        }
      }
    }
  }
  const dist = Math.sqrt(minD2);
  if (outNormal) {
    outNormal[0] = inside ? -nxBest : nxBest;
    outNormal[1] = inside ? -nyBest : nyBest;
  }
  return inside ? -dist : dist;
}

function buildLoopsAccel(loops) {
  let totalSegs = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const loopBoxes = [];
  for (const l of loops) {
    totalSegs += l.n;
    const [a, b, c, d] = polyBounds(l.xy, l.n);
    loopBoxes.push([a, b, c, d]);
    if (a < x0) x0 = a; if (b < y0) y0 = b;
    if (c > x1) x1 = c; if (d > y1) y1 = d;
  }
  if (totalSegs <= 24) return { fast: false, totalSegs, loopBoxes, x0, y0, x1, y1 };

  const segCount = totalSegs;
  const segAx = new Float64Array(segCount);
  const segAy = new Float64Array(segCount);
  const segBx = new Float64Array(segCount);
  const segBy = new Float64Array(segCount);
  const segEx = new Float64Array(segCount);
  const segEy = new Float64Array(segCount);
  const segInvL2 = new Float64Array(segCount);

  const nyBins = 64;
  const gCols = 32, gRows = 32;
  const yBins = Array.from({ length: nyBins }, () => []);
  const cells = Array.from({ length: gCols * gRows }, () => []);
  const spanX = Math.max(1e-9, x1 - x0);
  const spanY = Math.max(1e-9, y1 - y0);
  const cellW = spanX / gCols, cellH = spanY / gRows;
  const stripH = spanY / nyBins;

  let si = 0;
  for (const { xy, n } of loops) {
    for (let i = 0, k = n - 1; i < n; k = i++) {
      const ax = xy[k * 2], ay = xy[k * 2 + 1];
      const bx = xy[i * 2], by = xy[i * 2 + 1];
      const ex = bx - ax, ey = by - ay;
      const l2 = ex * ex + ey * ey;
      segAx[si] = ax; segAy[si] = ay;
      segBx[si] = bx; segBy[si] = by;
      segEx[si] = ex; segEy[si] = ey;
      segInvL2[si] = l2 > 1e-18 ? 1 / l2 : 0;

      if (ay !== by) {
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        const b0 = Math.max(0, Math.min(nyBins - 1, Math.floor((minY - y0) / stripH)));
        const b1 = Math.max(0, Math.min(nyBins - 1, Math.floor((maxY - y0) / stripH)));
        for (let b = b0; b <= b1; b++) yBins[b].push(si);
      }
      const sMinX = ax < bx ? ax : bx, sMaxX = ax > bx ? ax : bx;
      const sMinY = ay < by ? ay : by, sMaxY = ay > by ? ay : by;
      const c0 = Math.max(0, Math.min(gCols - 1, Math.floor((sMinX - x0) / cellW)));
      const c1 = Math.max(0, Math.min(gCols - 1, Math.floor((sMaxX - x0) / cellW)));
      const r0 = Math.max(0, Math.min(gRows - 1, Math.floor((sMinY - y0) / cellH)));
      const r1 = Math.max(0, Math.min(gRows - 1, Math.floor((sMaxY - y0) / cellH)));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) cells[r * gCols + c].push(si);
      }
      si++;
    }
  }
  return {
    fast: true, totalSegs, x0, y0, x1, y1,
    segAx, segAy, segBx, segBy, segEx, segEy, segInvL2,
    nyBins, stripH, yBins,
    gCols, gRows, cellW, cellH, cells,
    visited: new Uint32Array(segCount),
    stamp: 0,
  };
}

function loopsSDF(loops, px, py, outNormal = null) {
  const acc = loops._sdfAccel ?? (loops._sdfAccel = buildLoopsAccel(loops));
  if (!acc.fast) {
    let inside = false;
    let minD2 = Infinity;
    let nxBest = 0, nyBest = 1;
    const boxes = acc.loopBoxes;
    for (let li = 0; li < loops.length; li++) {
      const { xy, n } = loops[li];
      const [bx0, by0, bx1, by1] = boxes[li];
      const checkInside = py >= by0 && py <= by1 && px <= bx1;
      const dxBox = px < bx0 ? bx0 - px : px > bx1 ? px - bx1 : 0;
      const dyBox = py < by0 ? by0 - py : py > by1 ? py - by1 : 0;
      const boxD2 = dxBox * dxBox + dyBox * dyBox;
      if (!checkInside && boxD2 >= minD2) continue;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const ax = xy[k * 2], ay = xy[k * 2 + 1];
        const bx = xy[i * 2], by = xy[i * 2 + 1];
        if (checkInside && (ay > py) !== (by > py) && px < ax + ((py - ay) * (bx - ax)) / (by - ay)) inside = !inside;
        if (boxD2 >= minD2) continue;
        const ex = bx - ax, ey = by - ay;
        const l2 = ex * ex + ey * ey;
        const t = l2 > 1e-18 ? Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / l2)) : 0;
        const cx = ax + ex * t, cy = ay + ey * t;
        const dx = px - cx, dy = py - cy;
        const d2 = dx * dx + dy * dy;
        if (d2 < minD2) {
          minD2 = d2;
          if (outNormal && d2 > 1e-16) {
            const inv = 1 / Math.sqrt(d2);
            nxBest = dx * inv;
            nyBest = dy * inv;
          }
        }
      }
    }
    const dist = Math.sqrt(minD2);
    if (outNormal) {
      outNormal[0] = inside ? -nxBest : nxBest;
      outNormal[1] = inside ? -nyBest : nyBest;
    }
    return inside ? -dist : dist;
  }

  const {
    x0, y0, x1, y1,
    segAx, segAy, segBx, segBy, segEx, segEy, segInvL2,
    nyBins, stripH, yBins,
    gCols, gRows, cellW, cellH, cells,
    visited,
  } = acc;

  let inside = false;
  if (px >= x0 && px <= x1 && py >= y0 && py <= y1) {
    const b = Math.max(0, Math.min(nyBins - 1, Math.floor((py - y0) / stripH)));
    const bin = yBins[b];
    for (let i = 0; i < bin.length; i++) {
      const si = bin[i];
      const ay = segAy[si], by = segBy[si];
      if ((ay > py) !== (by > py)) {
        const ax = segAx[si], bx = segBx[si];
        if (px < ax + ((py - ay) * (bx - ax)) / (by - ay)) inside = !inside;
      }
    }
  }

  let stamp = ++acc.stamp;
  if (stamp === 0xffffffff) { visited.fill(0); stamp = acc.stamp = 1; }
  const cx0 = Math.max(0, Math.min(gCols - 1, Math.floor((px - x0) / cellW)));
  const cy0 = Math.max(0, Math.min(gRows - 1, Math.floor((py - y0) / cellH)));
  let minD2 = Infinity;
  let nxBest = 0, nyBest = 1;

  const testCell = (c, r) => {
    const bucket = cells[r * gCols + c];
    if (!bucket.length) return;
    const bx0 = x0 + c * cellW, bx1 = bx0 + cellW;
    const by0 = y0 + r * cellH, by1 = by0 + cellH;
    const dxB = px < bx0 ? bx0 - px : px > bx1 ? px - bx1 : 0;
    const dyB = py < by0 ? by0 - py : py > by1 ? py - by1 : 0;
    if (dxB * dxB + dyB * dyB >= minD2) return;
    for (let i = 0; i < bucket.length; i++) {
      const si = bucket[i];
      if (visited[si] === stamp) continue;
      visited[si] = stamp;
      const ax = segAx[si], ay = segAy[si];
      const ex = segEx[si], ey = segEy[si], invL2 = segInvL2[si];
      const t = invL2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) * invL2)) : 0;
      const dx = px - (ax + ex * t);
      const dy = py - (ay + ey * t);
      const d2 = dx * dx + dy * dy;
      if (d2 < minD2) {
        minD2 = d2;
        if (outNormal) {
          if (d2 > 1e-16) {
            const inv = 1 / Math.sqrt(d2);
            nxBest = dx * inv;
            nyBest = dy * inv;
          } else {
            const len = Math.hypot(ex, ey) || 1;
            nxBest = ey / len;
            nyBest = -ex / len;
          }
        }
      }
    }
  };

  testCell(cx0, cy0);
  const maxRing = Math.max(cx0, gCols - 1 - cx0, cy0, gRows - 1 - cy0);
  for (let ring = 1; ring <= maxRing; ring++) {
    // Lower bound on squared distance from (px, py) to any cell on this ring
    const minDx = ring > 1 ? Math.max(0, (ring - 1) * cellW - Math.max(0, px < x0 ? x0 - px : px > x1 ? px - x1 : 0)) : 0;
    const minDy = ring > 1 ? Math.max(0, (ring - 1) * cellH - Math.max(0, py < y0 ? y0 - py : py > y1 ? py - y1 : 0)) : 0;
    const cMin = cx0 - ring, cMax = cx0 + ring;
    const rMin = cy0 - ring, rMax = cy0 + ring;
    const dxL = cMin >= 0 ? Math.max(0, px - (x0 + (cMin + 1) * cellW)) : Infinity;
    const dxR = cMax < gCols ? Math.max(0, (x0 + cMax * cellW) - px) : Infinity;
    const dyB = rMin >= 0 ? Math.max(0, py - (y0 + (rMin + 1) * cellH)) : Infinity;
    const dyT = rMax < gRows ? Math.max(0, (y0 + rMax * cellH) - py) : Infinity;
    const ringMin = Math.min(dxL, dxR, dyB, dyT);
    void minDx; void minDy;
    if (ringMin * ringMin >= minD2) break;

    if (rMin >= 0) {
      const cA = Math.max(0, cMin), cB = Math.min(gCols - 1, cMax);
      for (let c = cA; c <= cB; c++) testCell(c, rMin);
    }
    if (rMax < gRows) {
      const cA = Math.max(0, cMin), cB = Math.min(gCols - 1, cMax);
      for (let c = cA; c <= cB; c++) testCell(c, rMax);
    }
    if (cMin >= 0) {
      const rA = Math.max(0, rMin + 1), rB = Math.min(gRows - 1, rMax - 1);
      for (let r = rA; r <= rB; r++) testCell(cMin, r);
    }
    if (cMax < gCols) {
      const rA = Math.max(0, rMin + 1), rB = Math.min(gRows - 1, rMax - 1);
      for (let r = rA; r <= rB; r++) testCell(cMax, r);
    }
  }

  const dist = Math.sqrt(minD2);
  if (outNormal) {
    outNormal[0] = inside ? -nxBest : nxBest;
    outNormal[1] = inside ? -nyBest : nyBest;
  }
  return inside ? -dist : dist;
}

// Smooth periodic value noise over [0..W, 0..H] respecting straight, brick, and halfDrop lattices.
function makePeriodicNoise(seed, W, H, tiled, offset) {
  const tableSize = 256;
  const table = new Float32Array(tableSize * tableSize);
  let s = (seed >>> 0) || 1;
  for (let i = 0; i < table.length; i++) {
    s = Math.imul(s ^ (s >>> 15), 2246822519) >>> 0;
    s = (s ^ (s >>> 13)) >>> 0;
    table[i] = s / 4294967296;
  }
  const octave = (periodMm) => {
    const p = tiled ? texturePeriod(periodMm, W, H, offset) : { x: periodMm, y: periodMm };
    const nx = tiled ? Math.max(2, Math.round(W / p.x)) : 0;
    const ny = tiled ? Math.max(2, Math.round(H / p.y)) : 0;
    const sx = p.x, sy = p.y;
    const val = (ix, iy) => {
      let cx = ix, cy = iy;
      if (tiled) {
        if (offset === 'brick') cx += Math.floor(cy / ny) * (nx >> 1);
        else if (offset === 'halfDrop') cy += Math.floor(cx / nx) * (ny >> 1);
        cx = ((cx % nx) + nx) % nx;
        cy = ((cy % ny) + ny) % ny;
      }
      return table[((cy & 255) << 8) | (cx & 255)];
    };
    return (x, y) => {
      const fx = x / sx;
      const fy = y / sy;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      const a = fx - ix;
      const b = fy - iy;
      const u = a * a * (3 - 2 * a);
      const v = b * b * (3 - 2 * b);
      return (val(ix, iy) * (1 - u) + val(ix + 1, iy) * u) * (1 - v)
        + (val(ix, iy + 1) * (1 - u) + val(ix + 1, iy + 1) * u) * v;
    };
  };
  const n1 = octave(90);
  const n2 = octave(31);
  const n3 = octave(11);
  return (x, y) => n1(x, y) * 0.5 + n2(x + 40, y) * 0.3 + n3(x, y + 90) * 0.2;
}

function periodicBlur(data, width, height, radius, tiled, offset) {
  const out = Float32Array.from(data);
  const rowPass = () => {
    const window = radius * 2 + 1;
    const buf = new Float32Array(width);
    for (let y = 0; y < height; y++) {
      for (let c = 0; c < 3; c++) {
        for (let x = 0; x < width; x++) buf[x] = out[(y * width + x) * 4 + c];
        if (!tiled) {
          let sum = buf[0] * (radius + 1);
          for (let i = 1; i <= radius; i++) sum += buf[Math.min(i, width - 1)];
          for (let x = 0; x < width; x++) {
            out[(y * width + x) * 4 + c] = sum / window;
            sum += buf[Math.min(x + radius + 1, width - 1)] - buf[Math.max(x - radius, 0)];
          }
        } else if (offset !== 'halfDrop') {
          let sum = 0;
          for (let k = -radius; k <= radius; k++) sum += buf[mod(k, width)];
          for (let x = 0; x < width; x++) {
            out[(y * width + x) * 4 + c] = sum / window;
            sum += buf[mod(x + radius + 1, width)] - buf[mod(x - radius, width)];
          }
        } else {
          const halfH = height >> 1;
          for (let x = 0; x < width; x++) {
            let sum = 0;
            for (let k = -radius; k <= radius; k++) {
              const xx = x + k;
              const colWrap = Math.floor(xx / width);
              const yy = mod(y + colWrap * halfH, height);
              sum += out[(yy * width + mod(xx, width)) * 4 + c];
            }
            buf[x] = sum / window;
          }
          for (let x = 0; x < width; x++) out[(y * width + x) * 4 + c] = buf[x];
        }
      }
    }
  };
  const colPass = () => {
    const window = radius * 2 + 1;
    const buf = new Float32Array(height);
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        for (let y = 0; y < height; y++) buf[y] = out[(y * width + x) * 4 + c];
        if (!tiled) {
          let sum = buf[0] * (radius + 1);
          for (let i = 1; i <= radius; i++) sum += buf[Math.min(i, height - 1)];
          for (let y = 0; y < height; y++) {
            out[(y * width + x) * 4 + c] = sum / window;
            sum += buf[Math.min(y + radius + 1, height - 1)] - buf[Math.max(y - radius, 0)];
          }
        } else if (offset !== 'brick') {
          let sum = 0;
          for (let k = -radius; k <= radius; k++) sum += buf[mod(k, height)];
          for (let y = 0; y < height; y++) {
            out[(y * width + x) * 4 + c] = sum / window;
            sum += buf[mod(y + radius + 1, height)] - buf[mod(y - radius, height)];
          }
        } else {
          const halfW = width >> 1;
          for (let y = 0; y < height; y++) {
            let sum = 0;
            for (let k = -radius; k <= radius; k++) {
              const yy = y + k;
              const rowWrap = Math.floor(yy / height);
              const xx = mod(x + rowWrap * halfW, width);
              sum += out[(mod(yy, height) * width + xx) * 4 + c];
            }
            buf[y] = sum / window;
          }
          for (let y = 0; y < height; y++) out[(y * width + x) * 4 + c] = buf[y];
        }
      }
    }
  };
  for (let round = 0; round < 3; round++) {
    rowPass();
    colPass();
  }
  return out;
}

export class Mapped extends Marble {
  constructor(options = {}) {
    super(options);
    this.gridCell = options.gridCell ?? CELL;
    this._resetMapped();
  }

  get tileSupported() { return true; }
  get tileOffsetSupported() { return true; }
  get seamSupported() { return true; }
  get seamsDrawn() { return this.separateOn && this.seamSupported; }
  get freezeSupported() { return true; }
  get eraseSupported() { return true; }
  get heartsSupported() { return true; }
  get calmSupported() { return false; }
  get flowSupported() { return false; }
  get combShearSupported() { return true; }
  get evenWalls() { return true; }

  get polys() { return this.primitives; }
  set polys(v) { void v; }

  get vertexCount() {
    let count = 0;
    for (const p of this.primitives) count += p._n ?? p.n ?? 16;
    return count;
  }

  reset() {
    super.reset();
    this._resetMapped();
  }

  _resetMapped() {
    this.primitives = [];
    this.epochs = [];
    this.nextPrimId = 1;
    this.nextEpochId = 1;
    this._gridDims = null;
    this._zSorted = null;
    this._pendingFlow = null;
  }

  saveState() {
    this._flushPendingFlow();
    const state = super.saveState();
    state.polys = [];
    return state;
  }

  loadState(state) {
    super.loadState(state);
    this._zSorted = null;
    for (const e of this.epochs) e._accel = null;
    return this;
  }

  tileShifts(polys) {
    if (!this.tileOn || !polys.some((p) => p.n > 0)) return [[0, 0]];
    return super.tileShifts(polys);
  }

  _dims() {
    const autoCell = Math.max(2, Math.min(8, Math.round(Math.max(this.width, this.height) / 100)));
    const cell = Math.max(0.5, Math.min(20, this.gridCell || autoCell));
    if (this._gridDims?.W === this.width && this._gridDims?.H === this.height && this._gridDims?.cell === cell) {
      return this._gridDims;
    }
    const nx = Math.max(8, 2 * Math.round(this.width / cell / 2));
    const ny = Math.max(8, 2 * Math.round(this.height / cell / 2));
    this._gridDims = { W: this.width, H: this.height, cell, nx, ny, hx: this.width / nx, hy: this.height / ny };
    return this._gridDims;
  }

  _newEpoch() {
    const { nx, ny, hx, hy } = this._dims();
    const epoch = {
      id: this.nextEpochId++,
      nx, ny, hx, hy,
      ux: null, uy: null,
      bx: null, by: null,
      hasGrid: false,
      birthUx: null, birthUy: null,
      birthBx: null, birthBy: null,
      hasBirthGrid: false,
      birthOps: [],
      postOps: [],
      maxFrob: Math.SQRT2,
    };
    this.epochs.push(epoch);
    return epoch;
  }

  _curEpoch(forBirth = false) {
    if (this._pendingFlow) this._flushPendingFlow();
    const e = this.epochs.at(-1);
    if (!e) return this._newEpoch();
    if (forBirth && (e.hasGrid || e.hasBirthGrid || e.postOps.length > 0)) return this._newEpoch();
    return e;
  }

  _ensureGrid(e, forBirth = false) {
    if (forBirth) {
      if (!e.birthUx) {
        const size = e.nx * e.ny;
        e.birthUx = new Float64Array(size);
        e.birthUy = new Float64Array(size);
      }
      return;
    }
    if (!e.ux) {
      const size = e.nx * e.ny;
      e.ux = new Float64Array(size);
      e.uy = new Float64Array(size);
    }
  }

  _wrapVec(dx, dy) {
    if (!this.tileOn) return [dx, dy];
    return [wrapX(dx, dy, this.width, this.height, this.tileOffset), wrapY(dx, dy, this.width, this.height, this.tileOffset)];
  }

  _sampleGrid(e, x, y, out, useBirth = false) {
    const has = useBirth ? e.hasBirthGrid : e.hasGrid;
    if (!has) { out[0] = 0; out[1] = 0; return out; }
    const { nx, ny, hx, hy } = e;
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    let bx = useBirth ? e.birthBx : e.bx;
    let by = useBirth ? e.birthBy : e.by;
    if (!bx || !by) {
      const ux = useBirth ? e.birthUx : e.ux;
      const uy = useBirth ? e.birthUy : e.uy;
      bx = buildBSpline2D(ux, nx, ny, tiled, offset);
      by = buildBSpline2D(uy, nx, ny, tiled, offset);
      if (useBirth) { e.birthBx = bx; e.birthBy = by; }
      else { e.bx = bx; e.by = by; }
    }
    return sampleBSpline2D(bx, by, nx, ny, hx, hy, this.width, this.height, tiled, offset, x, y, out);
  }

  _evalPostOpInverse(op, x, y, out) {
    switch (op.kind) {
      case 'shift': {
        out[0] = x - op.dx;
        out[1] = y - op.dy;
        return;
      }
      case 'turn': {
        const a = -op.angle;
        const c = Math.cos(a), s = Math.sin(a);
        const dx = x - op.cx, dy = y - op.cy;
        out[0] = op.cx + dx * c - dy * s;
        out[1] = op.cy + dx * s + dy * c;
        return;
      }
      case 'jiggle': {
        const w = Math.sin(op.k * (x * op.nx + y * op.ny + op.offset));
        out[0] = x + op.ny * op.amp * w;
        out[1] = y - op.nx * op.amp * w;
        return;
      }
      case 'stirOpen': {
        const dx = x - op.cx, dy = y - op.cy;
        const rho = Math.hypot(dx, dy);
        let a = 0;
        for (let i = 0; i < op.radii.length; i++) {
          const r = op.radii[i], R = Math.abs(r), dr = rho - R;
          a += Math.sign(r) * Math.exp((-(Math.sqrt(dr * dr + 4.0) - 2.0) * op.Linv) / R);
        }
        const ang = -a * op.theta;
        const c = Math.cos(ang), s = Math.sin(ang);
        out[0] = op.cx + dx * c - dy * s;
        out[1] = op.cy + dx * s + dy * c;
        return;
      }
      case 'comb': {
        const { sh, ax, ay, mx, my, nx, ny, whole, F1, w } = op;
        const rx = x - ax, ry = y - ay;
        const d = rx * nx + ry * ny;
        const shift = this._combShift(sh, d);
        if (whole) {
          out[0] = x - mx * shift * op.p;
          out[1] = y - my * shift * op.p;
          return;
        }
        const a = rx * mx + ry * my;
        const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
        const dg = (u) => (u <= 0 || u >= 1 ? 0 : 6 * u * (1 - u));
        let a0 = a - shift * g((F1 - a) / w + 0.5);
        for (let it = 0; it < 8; it++) {
          const u = (F1 - a0) / w + 0.5;
          const f = a0 + shift * g(u) - a;
          if (Math.abs(f) < 1e-10) break;
          a0 -= f / (1 - (shift * dg(u)) / w);
        }
        const move = a0 - a;
        out[0] = x + mx * move;
        out[1] = y + my * move;
        return;
      }
      case 'heartBendPush': {
        const { cx, cy, reach, push, p } = op;
        const dx = x - cx, dy = y - cy;
        const r2 = dx * dx + dy * dy;
        const N = reach.length;
        let t = Math.atan2(dy, dx);
        if (t < 0) t += 2 * Math.PI;
        const f = (t / (2 * Math.PI)) * N;
        const k = Math.floor(f) % N;
        const w = f - Math.floor(f);
        const r0 = reach[k] * (1 - w) + reach[(k + 1) % N] * w;
        const e = (push[k] * (1 - w) + push[(k + 1) % N] * w) * p;
        if (e <= 0 || r2 <= r0 * r0) { out[0] = x; out[1] = y; return; }
        const r2Prev = r2 - e;
        if (r2Prev <= 0) { out[0] = cx; out[1] = cy; return; }
        const scale = Math.sqrt(r2Prev / r2);
        out[0] = cx + dx * scale;
        out[1] = cy + dy * scale;
        return;
      }
      case 'drainPush': {
        if (!this.tileOn) {
          const r2 = (x - op.cx) ** 2 + (y - op.cy) ** 2;
          if (r2 < 1e-18) { out[0] = x + Math.sqrt(op.s); out[1] = y; return; }
          const scale = Math.sqrt(1 + op.s / r2);
          out[0] = x + (x - op.cx) * (scale - 1);
          out[1] = y + (y - op.cy) * (scale - 1);
          return;
        }
        const field = this._getTileField();
        const W = this.width, H = this.height, offset = this.tileOffset;
        const dx = wrapX(x - op.cx, y - op.cy, W, H, offset);
        const dy = wrapY(x - op.cx, y - op.cy, W, H, offset);
        const r = Math.hypot(dx, dy);
        if (r <= Math.min(W, H) * 0.28) {
          const c1 = [0, 0];
          field.correction(dx, dy, c1);
          let px = x + 0.5 * Math.PI * op.s * c1[0];
          let py = y + 0.5 * Math.PI * op.s * c1[1];
          const dx2 = wrapX(px - op.cx, py - op.cy, W, H, offset);
          const dy2 = wrapY(px - op.cx, py - op.cy, W, H, offset);
          const r2 = dx2 * dx2 + dy2 * dy2;
          if (r2 < 1e-18) { px += Math.sqrt(op.s); }
          else { const sc = Math.sqrt(1 + op.s / r2); px += dx2 * (sc - 1); py += dy2 * (sc - 1); }
          const dx3 = wrapX(px - op.cx, py - op.cy, W, H, offset);
          const dy3 = wrapY(px - op.cx, py - op.cy, W, H, offset);
          field.correction(dx3, dy3, c1);
          out[0] = px + 0.5 * Math.PI * op.s * c1[0];
          out[1] = py + 0.5 * Math.PI * op.s * c1[1];
          return;
        }
        const steps = 4, h = 1 / steps, cVec = [0, 0];
        let px = x, py = y;
        for (let st = 0; st < steps; st++) {
          let mx = px, my = py;
          for (let it = 0; it < 4; it++) {
            field.totalVel(mx - op.cx, my - op.cy, cVec);
            mx = px + 0.5 * h * Math.PI * op.s * cVec[0];
            my = py + 0.5 * h * Math.PI * op.s * cVec[1];
          }
          px = 2 * mx - px;
          py = 2 * my - py;
        }
        out[0] = px; out[1] = py;
        return;
      }
      default:
        out[0] = x;
        out[1] = y;
    }
  }

  _evalBirthOpInverse(op, x, y, out) {
    if (op.kind === 'dropPush') {
      if (!this.tileOn) {
        const dx = x - op.cx, dy = y - op.cy;
        const r2 = dx * dx + dy * dy;
        if (r2 <= op.s + 1e-12) { out[0] = op.cx; out[1] = op.cy; return; }
        const scale = Math.sqrt(1 - op.s / r2);
        out[0] = op.cx + dx * scale;
        out[1] = op.cy + dy * scale;
        return;
      }
      const field = this._getTileField();
      const W = this.width, H = this.height, offset = this.tileOffset;
      const dx = wrapX(x - op.cx, y - op.cy, W, H, offset);
      const dy = wrapY(x - op.cx, y - op.cy, W, H, offset);
      const r = Math.hypot(dx, dy);
      const minWH = Math.min(W, H);
      const r0 = Math.min(minWH * 0.34, Math.max(minWH * 0.24, Math.sqrt(Math.max(0, op.s)) * 1.12 + 4));
      const r1 = Math.min(minWH * 0.44, r0 + 10);
      const N = 4, h = 1 / N, cVec = [0, 0];
      const evalStrang = (sx, sy) => {
        const ds = op.s / N;
        let px = sx, py = sy;
        for (let st = 0; st < N; st++) {
          let mx = px, my = py;
          for (let it = 0; it < 2; it++) {
            field.correction(wrapX(mx - op.cx, my - op.cy, W, H, offset), wrapY(mx - op.cx, my - op.cy, W, H, offset), cVec);
            mx = px - 0.25 * h * Math.PI * op.s * cVec[0];
            my = py - 0.25 * h * Math.PI * op.s * cVec[1];
          }
          px = 2 * mx - px; py = 2 * my - py;
          const dx2 = wrapX(px - op.cx, py - op.cy, W, H, offset);
          const dy2 = wrapY(px - op.cx, py - op.cy, W, H, offset);
          const r2 = dx2 * dx2 + dy2 * dy2;
          if (r2 <= ds + 1e-12) return [op.cx, op.cy];
          const sc = Math.sqrt(1 - ds / r2);
          px += dx2 * (sc - 1);
          py += dy2 * (sc - 1);
          mx = px; my = py;
          for (let it = 0; it < 2; it++) {
            field.correction(wrapX(mx - op.cx, my - op.cy, W, H, offset), wrapY(mx - op.cx, my - op.cy, W, H, offset), cVec);
            mx = px - 0.25 * h * Math.PI * op.s * cVec[0];
            my = py - 0.25 * h * Math.PI * op.s * cVec[1];
          }
          px = 2 * mx - px; py = 2 * my - py;
        }
        return [px, py];
      };
      const evalTotal = (sx, sy) => {
        let px = sx, py = sy;
        for (let st = 0; st < N; st++) {
          let mx = px, my = py;
          for (let it = 0; it < 2; it++) {
            field.totalVel(mx - op.cx, my - op.cy, cVec);
            mx = px - 0.5 * h * Math.PI * op.s * cVec[0];
            my = py - 0.5 * h * Math.PI * op.s * cVec[1];
          }
          px = 2 * mx - px;
          py = 2 * my - py;
        }
        return [px, py];
      };
      if (r <= r0) {
        const res = evalStrang(x, y);
        out[0] = res[0]; out[1] = res[1];
        return;
      }
      if (r >= r1) {
        const res = evalTotal(x, y);
        out[0] = res[0]; out[1] = res[1];
        return;
      }
      const u = (r - r0) / (r1 - r0);
      const w = u * u * (3 - 2 * u);
      const a = evalStrang(x, y);
      const b = evalTotal(x, y);
      out[0] = a[0] + (b[0] - a[0]) * w;
      out[1] = a[1] + (b[1] - a[1]) * w;
      return;
    }
    if (op.kind === 'drainPush') {
      return this._evalPostOpInverse(op, x, y, out);
    }
    if (op.kind === 'multiDropPush') {
      const { sources, steps } = op;
      const h = 1 / steps;
      const tiled = this.tileOn;
      const field = tiled ? this._getTileField() : null;
      const W = this.width, H = this.height, offset = this.tileOffset;
      const rCoreThresh2 = (Math.min(W, H) * 0.28) ** 2;
      let cx = x, cy = y;
      const vTmp = [0, 0], cVec = [0, 0];
      const vel = (px, py, vOut) => {
        let vx = 0, vy = 0;
        for (let k = 0; k < sources.length; k++) {
          const src = sources[k];
          if (!field) {
            const dx = px - src.cx, dy = py - src.cy;
            const f = (0.5 * src.s) / Math.max(dx * dx + dy * dy, src.rCore2);
            vx += dx * f; vy += dy * f;
          } else {
            const dx = wrapX(px - src.cx, py - src.cy, W, H, offset);
            const dy = wrapY(px - src.cx, py - src.cy, W, H, offset);
            const r2 = dx * dx + dy * dy;
            if (r2 <= rCoreThresh2) {
              const f = (0.5 * src.s) / Math.max(r2, src.rCore2);
              field.correction(dx, dy, cVec);
              vx += dx * f + Math.PI * src.s * cVec[0];
              vy += dy * f + Math.PI * src.s * cVec[1];
            } else {
              field.totalVel(px - src.cx, py - src.cy, cVec);
              vx += Math.PI * src.s * cVec[0];
              vy += Math.PI * src.s * cVec[1];
            }
          }
        }
        vOut[0] = vx;
        vOut[1] = vy;
      };
      for (let st = 0; st < steps; st++) {
        let mx = cx, my = cy;
        for (let it = 0; it < 4; it++) {
          vel(mx, my, vTmp);
          mx = cx - 0.5 * h * vTmp[0];
          my = cy - 0.5 * h * vTmp[1];
        }
        cx = 2 * mx - cx;
        cy = 2 * my - cy;
      }
      out[0] = cx;
      out[1] = cy;
      return;
    }
    out[0] = x;
    out[1] = y;
  }

  _traceBack(x, y, fromEpochIdx = this.epochs.length - 1, toEpochIdx = 0, out = [0, 0], skipIntervals = null) {
    if (this._pendingFlow) {
      this._flushPendingFlow();
      fromEpochIdx = Math.min(fromEpochIdx, this.epochs.length - 1);
    }
    let px = x, py = y;
    const tmp = [0, 0];
    for (let idx = fromEpochIdx; idx >= toEpochIdx; idx--) {
      if (skipIntervals && skipIntervals.some(([a, b]) => idx >= a && idx <= b)) continue;
      const e = this.epochs[idx];
      for (let k = e.postOps.length - 1; k >= 0; k--) {
        this._evalPostOpInverse(e.postOps[k], px, py, tmp);
        px = tmp[0]; py = tmp[1];
      }
      if (e.hasGrid) {
        this._sampleGrid(e, px, py, tmp);
        px += tmp[0];
        py += tmp[1];
      }
      if (idx > toEpochIdx) {
        if (e.hasBirthGrid) {
          this._sampleGrid(e, px, py, tmp, true);
          px += tmp[0];
          py += tmp[1];
        }
        for (let k = e.birthOps.length - 1; k >= 0; k--) {
          this._evalBirthOpInverse(e.birthOps[k], px, py, tmp);
          px = tmp[0]; py = tmp[1];
        }
        if (e.hasBirthGrid) {
          this._sampleGrid(e, px, py, tmp, true);
          px += tmp[0];
          py += tmp[1];
        }
      }
    }
    out[0] = px;
    out[1] = py;
    return out;
  }

  evalFlowInverse(x, y, out = [0, 0]) {
    if (this._pendingFlow) this._flushPendingFlow();
    if (!this.epochs.length) { out[0] = x; out[1] = y; return out; }
    return this._traceBack(x, y, this.epochs.length - 1, 0, out);
  }

  flowJacobianDet(x, y, eps = 0.05) {
    const a = [0, 0], b = [0, 0], c = [0, 0], d = [0, 0];
    this.evalFlowInverse(x + eps, y, a);
    this.evalFlowInverse(x - eps, y, b);
    this.evalFlowInverse(x, y + eps, c);
    this.evalFlowInverse(x, y - eps, d);
    const inv2e = 1 / (2 * eps);
    const j11 = (a[0] - b[0]) * inv2e;
    const j21 = (a[1] - b[1]) * inv2e;
    const j12 = (c[0] - d[0]) * inv2e;
    const j22 = (c[1] - d[1]) * inv2e;
    return j11 * j22 - j12 * j21;
  }

  // ---- Grid Velocity Integration (2-stage Implicit Midpoint) ----

  _checkReanchor(e) {
    if (!e.hasGrid) return;
    const { nx, ny, hx, hy, ux, uy } = e;
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const inv2hx = 1 / (2 * hx);
    const inv2hy = 1 / (2 * hy);
    let maxFrob2 = 2;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const l = tiled ? tileCell(j, i - 1, nx, ny, offset) : j * nx + Math.max(0, i - 1);
        const r = tiled ? tileCell(j, i + 1, nx, ny, offset) : j * nx + Math.min(nx - 1, i + 1);
        const d = tiled ? tileCell(j - 1, i, nx, ny, offset) : Math.max(0, j - 1) * nx + i;
        const u = tiled ? tileCell(j + 1, i, nx, ny, offset) : Math.min(ny - 1, j + 1) * nx + i;
        const f11 = 1 + (ux[r] - ux[l]) * inv2hx;
        const f21 = (uy[r] - uy[l]) * inv2hx;
        const f12 = (ux[u] - ux[d]) * inv2hy;
        const f22 = 1 + (uy[u] - uy[d]) * inv2hy;
        const f2 = f11 * f11 + f21 * f21 + f12 * f12 + f22 * f22;
        if (f2 > maxFrob2) maxFrob2 = f2;
      }
    }
    e.maxFrob = Math.sqrt(maxFrob2);
    if (e.maxFrob > REANCHOR_NORM) {
      this._newEpoch();
    }
  }

  _advectGrid(vel, dt, maxSpeed = 0, bounds = null, toBirthGrid = false) {
    if (dt === 0) return;
    let e = this.epochs.at(-1);
    if (!e || (!toBirthGrid && e.postOps.length > 0)) e = this._newEpoch();
    this._ensureGrid(e, toBirthGrid);
    const { nx, ny, hx, hy } = e;
    const ux = toBirthGrid ? e.birthUx : e.ux;
    const uy = toBirthGrid ? e.birthUy : e.uy;
    const hadGrid = toBirthGrid ? e.hasBirthGrid : e.hasGrid;
    const tiled = this.tileOn;
    const walled = this.wallsOn;
    const hw = this.width / 2, hh = this.height / 2;
    const wallBand = Math.min(this.width, this.height) * 0.08;
    let steps = Math.max(1, Math.ceil((Math.abs(maxSpeed) * Math.abs(dt)) / (0.4 * Math.min(hx, hy))));
    const vOut = [0, 0];
    if (steps > 8 && !(bounds && !tiled)) {
      let maxV = 0;
      for (let j = 0; j < ny; j++) {
        const y = -hh + (j + 0.5) * hy;
        for (let i = 0; i < nx; i++) {
          const x = -hw + (i + 0.5) * hx;
          vel(x, y, vOut);
          const v = Math.hypot(vOut[0], vOut[1]);
          if (v > maxV) maxV = v;
        }
      }
      steps = Math.max(1, Math.min(64, Math.ceil((maxV * Math.abs(dt)) / (0.4 * Math.min(hx, hy)))));
    }
    const h = dt / steps;

    const wallVel = (px, py, out) => {
      vel(px, py, out);
      if (walled) {
        const roomX = hw - Math.abs(px);
        const roomY = hh - Math.abs(py);
        if (roomX < wallBand) out[0] *= Math.max(0, roomX / wallBand);
        if (roomY < wallBand) out[1] *= Math.max(0, roomY / wallBand);
      }
    };

    const scratch = this._gridScratch?.length === nx * ny * 2
      ? this._gridScratch
      : (this._gridScratch = new Float64Array(nx * ny * 2));
    const nux = scratch.subarray(0, nx * ny);
    const nuy = scratch.subarray(nx * ny);

    let activeMask = null;
    if (bounds && !tiled) {
      const [bx0, by0, bx1, by1] = bounds;
      activeMask = {
        iMin: Math.max(0, Math.floor((bx0 + hw) / hx - 1)),
        iMax: Math.min(nx - 1, Math.ceil((bx1 + hw) / hx + 1)),
        jMin: Math.max(0, Math.floor((by0 + hh) / hy - 1)),
        jMax: Math.min(ny - 1, Math.ceil((by1 + hh) / hy + 1)),
      };
    }

    const oldDisp = [0, 0];
    if (activeMask && hadGrid) { nux.set(ux); nuy.set(uy); }
    else if (activeMask) { nux.fill(0); nuy.fill(0); }

    const j0 = activeMask ? activeMask.jMin : 0;
    const j1 = activeMask ? activeMask.jMax : ny - 1;
    const i0 = activeMask ? activeMask.iMin : 0;
    const i1 = activeMask ? activeMask.iMax : nx - 1;

    for (let j = j0; j <= j1; j++) {
      const y = -hh + (j + 0.5) * hy;
      const row = j * nx;
      for (let i = i0; i <= i1; i++) {
        const x = -hw + (i + 0.5) * hx;
        const c = row + i;
        let px = x, py = y;
        for (let st = 0; st < steps; st++) {
          let mx = px, my = py;
          for (let it = 0; it < 4; it++) {
            wallVel(mx, my, vOut);
            mx = px - 0.5 * h * vOut[0];
            my = py - 0.5 * h * vOut[1];
          }
          px = 2 * mx - px;
          py = 2 * my - py;
        }
        if (hadGrid) {
          this._sampleGrid(e, px, py, oldDisp, toBirthGrid);
          nux[c] = (px - x) + oldDisp[0];
          nuy[c] = (py - y) + oldDisp[1];
        } else {
          nux[c] = px - x;
          nuy[c] = py - y;
        }
      }
    }
    ux.set(nux);
    uy.set(nuy);
    if (toBirthGrid) {
      e.birthBx = null;
      e.birthBy = null;
      e.hasBirthGrid = true;
    } else {
      e.bx = null;
      e.by = null;
      e.hasGrid = true;
      this._checkReanchor(e);
    }
  }

  // ---- Torus Field & Screened Water-Sink Helpers ----

  _getTileField() {
    const offset = this.tileOn ? this.tileOffset : null;
    if (this._tileField?.W === this.width && this._tileField?.H === this.height && this._tileField?.offset === offset) {
      return this._tileField;
    }
    const W = this.width, H = this.height;
    const CELLS = 128;
    const halves = offset ? 2 : 1;
    let nx = W >= H ? CELLS : Math.round((CELLS * W) / H);
    let ny = W >= H ? Math.round((CELLS * H) / W) : CELLS;
    if (offset) { nx = 2 * Math.round(nx / 2); ny = 2 * Math.round(ny / 2); }
    const [wide, tall] = doubled(offset);
    const fx = nx * wide, fy = ny * tall;
    const hx = W / nx, hy = H / ny;
    const sigma = 2 * Math.max(hx, hy);
    const A = W * H;
    const re = new Float64Array(fx * fy), im = new Float64Array(fx * fy);
    const parts = [];
    for (const axis of [0, 1]) {
      for (let l = 0; l < fy; l++) {
        const ky = l < fy / 2 ? l : l - fy;
        const ky2 = (2 * Math.PI * ky) / (H * tall);
        for (let k = 0; k < fx; k++) {
          const kx = k < fx / 2 ? k : k - fx;
          const kx2 = (2 * Math.PI * kx) / (W * wide);
          const k2 = kx2 * kx2 + ky2 * ky2;
          const i = l * fx + k;
          if (k2 === 0 || (halves === 2 && (kx + ky) % 2)) { re[i] = 0; im[i] = 0; continue; }
          const c = (-Math.exp((-sigma * sigma * k2) / 2) / (A * k2)) * ((kx + ky) % 2 ? -1 : 1);
          const kappa = axis === 0 ? kx2 : ky2;
          const phase = kx2 * 0.5 * hx + ky2 * 0.5 * hy;
          re[i] = -c * kappa * Math.sin(phase);
          im[i] = c * kappa * Math.cos(phase);
        }
      }
      fft2(re, im, fx, fy, true);
      parts.push(Float64Array.from(re));
    }
    const skipX = ((wide - 1) * nx) / 2;
    const skipY = ((tall - 1) * ny) / 2;
    const totX = new Float64Array(nx * ny), totY = new Float64Array(nx * ny);
    const corX = new Float64Array(nx * ny), corY = new Float64Array(nx * ny);
    for (let l = 0; l < ny; l++) {
      const y = -H / 2 + (l + 0.5) * hy;
      for (let k = 0; k < nx; k++) {
        const x = -W / 2 + (k + 0.5) * hx;
        const r2 = x * x + y * y;
        const plane = r2 > 0 ? (1 - Math.exp(-r2 / (2 * sigma * sigma))) / (2 * Math.PI * r2) : 0;
        const g = ((l + skipY) % fy) * fx + ((k + skipX) % fx);
        const idx = l * nx + k;
        totX[idx] = parts[0][g];
        totY[idx] = parts[1][g];
        corX[idx] = parts[0][g] - x * plane;
        corY[idx] = parts[1][g] - y * plane;
      }
    }
    const totBx = buildBSpline2D(totX, nx, ny, true, offset);
    const totBy = buildBSpline2D(totY, nx, ny, true, offset);
    const corBx = buildBSpline2D(corX, nx, ny, false, null);
    const corBy = buildBSpline2D(corY, nx, ny, false, null);
    const correction = (dx, dy, out) => sampleBSpline2D(corBx, corBy, nx, ny, hx, hy, W, H, false, null, dx, dy, out);
    const totalVel = (dx, dy, out) => sampleBSpline2D(totBx, totBy, nx, ny, hx, hy, W, H, true, offset, dx, dy, out);
    this._tileField = { W, H, offset, nx, ny, correction, totalVel };
    return this._tileField;
  }

  _getTileGreen() {
    const offset = this.tileOn ? this.tileOffset : null;
    if (this._tileGreen?.W === this.width && this._tileGreen?.H === this.height && this._tileGreen?.offset === offset) {
      return this._tileGreen;
    }
    const W = this.width, H = this.height;
    const CELLS = 128;
    const halves = offset ? 2 : 1;
    let nx = W >= H ? CELLS : Math.round((CELLS * W) / H);
    let ny = W >= H ? Math.round((CELLS * H) / W) : CELLS;
    if (offset) { nx = 2 * Math.round(nx / 2); ny = 2 * Math.round(ny / 2); }
    const [wide, tall] = doubled(offset);
    const fx = nx * wide, fy = ny * tall;
    const hx = W / nx, hy = H / ny;
    const sigma = 2 * Math.max(hx, hy);
    const A = W * H;
    const re = new Float64Array(fx * fy), im = new Float64Array(fx * fy);
    for (let l = 0; l < fy; l++) {
      const ky = l < fy / 2 ? l : l - fy;
      const ky2 = (2 * Math.PI * ky) / (H * tall);
      for (let k = 0; k < fx; k++) {
        const kx = k < fx / 2 ? k : k - fx;
        const kx2 = (2 * Math.PI * kx) / (W * wide);
        const k2 = kx2 * kx2 + ky2 * ky2;
        const i = l * fx + k;
        if (k2 === 0 || (halves === 2 && (kx + ky) % 2)) { re[i] = 0; im[i] = 0; continue; }
        re[i] = (-Math.exp((-sigma * sigma * k2) / 2) / (A * k2)) * ((kx + ky) % 2 ? -1 : 1);
      }
    }
    fft2(re, im, fx, fy, true);
    const skipX = ((wide - 1) * nx) / 2;
    const skipY = ((tall - 1) * ny) / 2;
    const gTab = new Float64Array((nx + 1) * (ny + 1));
    for (let l = 0; l <= ny; l++) {
      for (let k = 0; k <= nx; k++) {
        const g = ((l + skipY) % fy) * fx + ((k + skipX) % fx);
        gTab[l * (nx + 1) + k] = re[g];
      }
    }
    const sample = (dx, dy) => {
      const u = Math.max(0, Math.min(nx - 1e-9, (dx + W / 2) / hx));
      const v = Math.max(0, Math.min(ny - 1e-9, (dy + H / 2) / hy));
      const i = Math.floor(u), j = Math.floor(v);
      const a = u - i, b = v - j;
      const idx = j * (nx + 1) + i;
      return (gTab[idx] * (1 - a) + gTab[idx + 1] * a) * (1 - b) + (gTab[idx + nx + 1] * (1 - a) + gTab[idx + nx + 2] * a) * b;
    };
    this._tileGreen = { W, H, offset, sample };
    return this._tileGreen;
  }

  _solveScreenedWaterCorr(sources, skipIds = null) {
    const { nx, ny, hx, hy } = this._dims();
    const size = nx * ny;
    const offset = this.tileOn ? this.tileOffset : null;
    const A = this.width * this.height;
    const totalQ = sources.reduce((sum, [, , s]) => sum + Math.PI * s, 0);
    if (Math.abs(totalQ) < 1e-12) return null;

    const k2Arr = new Float64Array(size);
    const kWater2 = 1 / (WATER_REACH * WATER_REACH);
    let waterCount = 0;
    const hw = this.width / 2, hh = this.height / 2;
    if (!this.primitives.length) {
      k2Arr.fill(kWater2);
      waterCount = size;
    } else {
      const inkMask = new Uint8Array(size);
      for (let j = 0; j < ny; j++) {
        const y = -hh + (j + 0.5) * hy;
        for (let i = 0; i < nx; i++) {
          const x = -hw + (i + 0.5) * hx;
          if (this._sampleHit(x, y)) inkMask[j * nx + i] = 1;
        }
      }
      // Also mark pre-push ink positions so both pre- and post-push birthGrid evaluations see k2 = 0.
      const curEp = this.epochs.at(-1);
      if (curEp && (curEp.birthOps.length > 0 || curEp.hasBirthGrid) && this.epochs.length > 1) {
        const savedOps = curEp.birthOps;
        const savedBG = curEp.hasBirthGrid;
        curEp.birthOps = [];
        curEp.hasBirthGrid = false;
        for (let j = 0; j < ny; j++) {
          const y = -hh + (j + 0.5) * hy;
          for (let i = 0; i < nx; i++) {
            const c = j * nx + i;
            if (!inkMask[c]) {
              const x = -hw + (i + 0.5) * hx;
              if (this._sampleHit(x, y, { skipIds })) inkMask[c] = 1;
            }
          }
        }
        curEp.birthOps = savedOps;
        curEp.hasBirthGrid = savedBG;
      }
      // Keep a ~8 mm safety margin around ink at k2 = 0, then ramp k2 smoothly into bare water
      let safeInk = Uint8Array.from(inkMask);
      const dilateTmp = new Uint8Array(size);
      const marginPasses = Math.max(2, Math.min(5, Math.round(8 / Math.min(hx, hy))));
      for (let mPass = 0; mPass < marginPasses; mPass++) {
        dilateTmp.set(safeInk);
        let nextWater = 0;
        for (let j = 0; j < ny; j++) {
          for (let i = 0; i < nx; i++) {
            const c = j * nx + i;
            if (dilateTmp[c]) {
              safeInk[tileCell(j, i - 1, nx, ny, offset)] = 1;
              safeInk[tileCell(j, i + 1, nx, ny, offset)] = 1;
              safeInk[tileCell(j - 1, i, nx, ny, offset)] = 1;
              safeInk[tileCell(j + 1, i, nx, ny, offset)] = 1;
            }
          }
        }
        for (let i = 0; i < size; i++) if (!safeInk[i]) nextWater++;
        if (nextWater < Math.max(8, 0.04 * size)) {
          safeInk = Uint8Array.from(dilateTmp);
          break;
        }
      }
      for (let i = 0; i < size; i++) {
        if (!safeInk[i]) { k2Arr[i] = kWater2; waterCount++; }
      }
      if (waterCount >= Math.max(4, 0.01 * size)) {
        const tmp = new Float64Array(size);
        for (let pass = 0; pass < 3; pass++) {
          tmp.set(k2Arr);
          for (let j = 0; j < ny; j++) {
            for (let i = 0; i < nx; i++) {
              const c = j * nx + i;
              if (safeInk[c]) { k2Arr[c] = 0; continue; }
              const w = tileCell(j, i - 1, nx, ny, offset);
              const e2 = tileCell(j, i + 1, nx, ny, offset);
              const s = tileCell(j - 1, i, nx, ny, offset);
              const n = tileCell(j + 1, i, nx, ny, offset);
              k2Arr[c] = 0.5 * tmp[c] + 0.125 * (tmp[w] + tmp[e2] + tmp[s] + tmp[n]);
            }
          }
        }
      }
    }
    void skipIds;
    if (waterCount < Math.max(4, 0.01 * size)) return null;

    const green = this._getTileGreen();
    const rhs = new Float64Array(size);
    const qPerA = totalQ / A;
    for (let j = 0; j < ny; j++) {
      const y = -hh + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const c = j * nx + i;
        const k2 = k2Arr[c];
        if (k2 === 0) {
          rhs[c] = qPerA;
        } else {
          const x = -hw + (i + 0.5) * hx;
          let p0 = 0;
          for (const [sx, sy, s] of sources) {
            const dx = wrapX(x - sx, y - sy, this.width, this.height, offset);
            const dy = wrapY(x - sx, y - sy, this.width, this.height, offset);
            p0 += Math.PI * s * green.sample(dx, dy);
          }
          rhs[c] = qPerA + k2 * p0;
        }
      }
    }

    const cacheKey = `${nx}x${ny}x${offset ?? 'straight'}`;
    let levels = this._mgLevelsCache?.get(cacheKey);
    if (!levels) {
      this._mgLevelsCache ??= new Map();
      const buildLevel = (a, b, hax, hay) => {
        const sz = a * b;
        const west = new Int32Array(sz), east = new Int32Array(sz), south = new Int32Array(sz), north = new Int32Array(sz);
        for (let y = 0; y < b; y++) {
          for (let x = 0; x < a; x++) {
            const idx = y * a + x;
            west[idx] = tileCell(y, x - 1, a, b, offset);
            east[idx] = tileCell(y, x + 1, a, b, offset);
            south[idx] = tileCell(y - 1, x, a, b, offset);
            north[idx] = tileCell(y + 1, x, a, b, offset);
          }
        }
        return { nx: a, ny: b, ihx2: 1 / (hax * hax), ihy2: 1 / (hay * hay), west, east, south, north, p: new Float64Array(sz), f: new Float64Array(sz), k2: new Float64Array(sz), r: new Float64Array(sz) };
      };
      levels = [];
      for (let a = nx, b = ny, hax = hx, hay = hy; ; a >>= 1, b >>= 1, hax *= 2, hay *= 2) {
        levels.push(buildLevel(a, b, hax, hay));
        if (a % 2 || b % 2 || Math.min(a, b) < 8) break;
        if (offset === 'brick' && (a >> 1) % 2) break;
        if (offset === 'halfDrop' && (b >> 1) % 2) break;
      }
      this._mgLevelsCache.set(cacheKey, levels);
    }
    levels[0].p.fill(0);
    levels[0].f.set(rhs);
    levels[0].k2.set(k2Arr);
    for (let l = 1; l < levels.length; l++) {
      const fine = levels[l - 1], coarse = levels[l];
      for (let y = 0; y < coarse.ny; y++) {
        for (let x = 0; x < coarse.nx; x++) {
          const q = (2 * y) * fine.nx + (2 * x);
          coarse.k2[y * coarse.nx + x] = 0.25 * (fine.k2[q] + fine.k2[q + 1] + fine.k2[q + fine.nx] + fine.k2[q + fine.nx + 1]);
        }
      }
    }
    const smooth = (L, sweeps) => {
      const { nx: a, ny: b, ihx2, ihy2, west, east, south, north, p: lp, f, k2 } = L;
      const diag0 = 2 * (ihx2 + ihy2);
      for (let s = 0; s < sweeps; s++) {
        for (let color = 0; color < 2; color++) {
          for (let y = 0; y < b; y++) {
            for (let x = (y + color) & 1; x < a; x += 2) {
              const i = y * a + x;
              lp[i] = (f[i] + ihx2 * (lp[west[i]] + lp[east[i]]) + ihy2 * (lp[south[i]] + lp[north[i]])) / (diag0 + k2[i]);
            }
          }
        }
      }
    };
    const vcycle = (l) => {
      const L = levels[l];
      if (l === levels.length - 1) { smooth(L, 120); return; }
      smooth(L, 3);
      const { nx: a, ny: b, ihx2, ihy2, west, east, south, north, p: lp, f, k2, r } = L;
      const diag0 = 2 * (ihx2 + ihy2);
      for (let i = 0; i < a * b; i++) {
        r[i] = f[i] - ((diag0 + k2[i]) * lp[i] - ihx2 * (lp[west[i]] + lp[east[i]]) - ihy2 * (lp[south[i]] + lp[north[i]]));
      }
      const C = levels[l + 1];
      C.p.fill(0);
      for (let y = 0; y < C.ny; y++) {
        for (let x = 0; x < C.nx; x++) {
          const q = (2 * y) * a + (2 * x);
          C.f[y * C.nx + x] = 0.25 * (r[q] + r[q + 1] + r[q + a] + r[q + a + 1]);
        }
      }
      vcycle(l + 1);
      for (let y = 0; y < C.ny; y++) {
        for (let x = 0; x < C.nx; x++) {
          const v = C.p[y * C.nx + x];
          const q = (2 * y) * a + (2 * x);
          lp[q] += v; lp[q + 1] += v; lp[q + a] += v; lp[q + a + 1] += v;
        }
      }
      smooth(L, 3);
    };
    for (let cyc = 0; cyc < 20; cyc++) vcycle(0);
    const L0 = levels[0];
    const p = L0.p;
    const vx = new Float64Array(size), vy = new Float64Array(size);
    for (let i = 0; i < size; i++) {
      const w = L0.west[i], e2 = L0.east[i], s = L0.south[i], n = L0.north[i];
      const ww = L0.west[w], ee = L0.east[e2], ss = L0.south[s], nn = L0.north[n];
      vx[i] = -(8 * (p[e2] - p[w]) - (p[ee] - p[ww])) / (12 * hx);
      vy[i] = -(8 * (p[n] - p[s]) - (p[nn] - p[ss])) / (12 * hy);
    }
    return { vx, vy, nx, ny, hx, hy, offset };
  }

  _sampleVecGrid(grid, x, y, out) {
    const { vx, vy, nx, ny, hx, hy, offset } = grid;
    grid.bx ??= buildBSpline2D(vx, nx, ny, true, offset);
    grid.by ??= buildBSpline2D(vy, nx, ny, true, offset);
    sampleBSpline2D(grid.bx, grid.by, nx, ny, hx, hy, this.width, this.height, true, offset, x, y, out);
  }

  // ---- Drops, Growth & Push Composition ----

  _advanceDrop(op, dt) {
    op.elapsed += dt;
    const frac = op.dispersion === Infinity || op.elapsed >= op.growTime
      ? 1 : 1 - Math.exp(-op.dispersion * op.elapsed);
    const target = this._stillArea(op) * frac;
    const da = target - op.grown;
    if (op.poly && frac < 1 && da < Math.sqrt(op.grown) * 0.5) return false;
    op.grown = target;
    if (da > 0) this.growth.push([op, da]);
    if (!op.prim && op.grown > 0) this.landing.push(op);
    op._done = frac >= 1;
    return op._done;
  }

  _insertPrimitive(prim) {
    if (prim.under) {
      let at = 0;
      this.primitives.forEach((p, i) => { if (p.under === prim.under) at = i + 1; });
      this.primitives.splice(at, 0, prim);
    } else {
      this.primitives.push(prim);
    }
    this._zSorted = null;
    const e = this.epochs[prim.birthEpochIdx];
    if (e) e._accel = null;
  }

  _flushGrowth() {
    const growth = this.growth;
    const landing = this.landing;
    this.growth = [];
    this.landing = [];
    if (!growth.length && !landing.length) return;

    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const W = this.width, H = this.height;
    const activeDrops = this.active.filter((o) => o.kind === 'drop');
    const burst = growth.length > 1 || (growth.length === 1 && activeDrops.length > 1);
    const skipIds = new Set(growth.map(([op]) => op.prim?.id).filter(Boolean));
    let e;
    if (landing.length > 0) {
      e = this._curEpoch(true);
    } else {
      const refPrim = growth[0]?.[0]?.prim ?? activeDrops[0]?.prim;
      e = (refPrim && this.epochs[refPrim.birthEpochIdx] === this.epochs.at(-1))
        ? this.epochs[refPrim.birthEpochIdx]
        : this._curEpoch(false);
    }
    const epochIdx = this.epochs.length - 1;

    for (const op of landing) {
      if (op.clear && op.open !== undefined && op.open <= 0) continue;
      const r0 = Math.sqrt(op.grown);
      const id = this.nextPrimId++;
      const underHit = !op.clear ? this._sampleHit(op.x, op.y, { skipIds }) : null;
      const mergedParent = underHit && !underHit.frozen && underHit.color === op.color ? underHit.id : null;

      const n = 48;
      let _xy = null;
      if (burst) {
        _xy = new Float64Array(n * 2);
        for (let i = 0; i < n; i++) {
          const a = (i / n) * 2 * Math.PI;
          _xy[i * 2] = r0 * Math.cos(a);
          _xy[i * 2 + 1] = r0 * Math.sin(a);
        }
      }
      const prim = {
        id,
        kind: op.clear ? (burst ? 'clearCell' : 'clear') : (burst ? 'cell' : 'drop'),
        cx: op.x,
        cy: op.y,
        r: r0,
        _xy,
        _n: burst ? n : 0,
        xy: EMPTY_F64,
        n: 0,
        color: op.color,
        shimmer: op.shimmer ?? 0,
        gall: op.pressure,
        plainArea: Math.PI * op.maxArea,
        area: Math.PI * op.grown,
        tauSqueeze: 1,
        under: false,
        mergedParent,
        birthEpochIdx: epochIdx,
        zOrder: this.primitives.length + 1,
        frozen: false,
      };
      if (op.clear) {
        const underAll = this.shapesAt(op.x, op.y);
        prim.cutTargets = underAll.map((u) => u[0].id);
      }
      op.prim = prim;
      op.poly = prim;
      this._insertPrimitive(prim);
      skipIds.add(id);
    }

    if (growth.length === 1 && !burst) {
      const [op, da] = growth[0];
      const prim = op.prim;
      if (prim) {
        prim.r = Math.sqrt(op.grown);
        prim.area = Math.PI * op.grown;
        prim._xy = null;
        prim._n = 0;
        let pushOp = e.birthOps.find((b) => b.kind === 'dropPush' && b.primId === prim.id);
        if (pushOp) pushOp.s = op.grown;
        else e.birthOps.push({ kind: 'dropPush', primId: prim.id, cx: op.x, cy: op.y, s: op.grown });
      }
      if (tiled) {
        const corr = this._solveScreenedWaterCorr([[op.x, op.y, da]], skipIds);
        if (corr) {
          let maxV = 0;
          for (let i = 0; i < corr.vx.length; i++) {
            const spd = Math.hypot(corr.vx[i], corr.vy[i]);
            if (spd > maxV) maxV = spd;
          }
          if (maxV > 1e-12) {
            this._advectGrid((px, py, out) => this._sampleVecGrid(corr, px, py, out), 0.5, maxV, null, true);
          }
        }
      } else if (this.wallsOn) {
        const mx = op.x >= 0 ? W - op.x : -W - op.x;
        const my = op.y >= 0 ? H - op.y : -H - op.y;
        const mirrors = [[mx, op.y], [op.x, my], [mx, my]];
        const scale = Math.sqrt((W * H) / (W * H + Math.PI * da));
        const vel = (px, py, out) => {
          let vx = (scale - 1) * px, vy = (scale - 1) * py;
          for (const [ix, iy] of mirrors) {
            const dx = px - ix, dy = py - iy;
            const d2 = Math.max(dx * dx + dy * dy, 1);
            const f = Math.sqrt(1 + da / d2) - 1;
            vx += dx * f; vy += dy * f;
          }
          out[0] = vx; out[1] = vy;
        };
        this._advectGrid(vel, 1, Math.sqrt(da));
      }
      for (const [op] of growth) {
        if (op._done && op.stormont && !op.stormont.thrown && op.prim) {
          this._throwHoles(op);
        }
      }
      e._accel = null;
      return;
    }

    // Simultaneous multi-drop burst
    const sources = growth.map(([op, da]) => [op.x, op.y, da]);
    const corr = tiled ? this._solveScreenedWaterCorr(sources, skipIds) : null;

    // Local radial mutual interaction (torus field.correction & screened corr live in multiDropPush & e.ux/uy)
    const burstVelAt = (px, py, out) => {
      let vx = 0, vy = 0;
      for (const [op, da] of growth) {
        const [dx, dy] = tiled
          ? [wrapX(px - op.x, py - op.y, W, H, offset), wrapY(px - op.x, py - op.y, W, H, offset)]
          : [px - op.x, py - op.y];
        const r2 = dx * dx + dy * dy;
        const prevS = Math.max(1e-6, op.grown - da);
        const r2Eff = Math.max(r2, prevS);
        const f = (0.5 * da) / r2Eff;
        vx += dx * f;
        vy += dy * f;
      }
      out[0] = vx;
      out[1] = vy;
    };

    const vTmp = [0, 0];
    for (const op of activeDrops) {
      const p = op.prim;
      if (!p) continue;
      if (!p._xy) {
        const n = 48;
        p._xy = new Float64Array(n * 2);
        p._n = n;
        for (let i = 0; i < n; i++) {
          const a = (i / n) * 2 * Math.PI;
          p._xy[i * 2] = p.r * Math.cos(a);
          p._xy[i * 2 + 1] = p.r * Math.sin(a);
        }
        p.kind = p.kind === 'clear' ? 'clearCell' : 'cell';
      }
      for (let i = 0; i < p._n; i++) {
        const x = p.cx + p._xy[i * 2];
        const y = p.cy + p._xy[i * 2 + 1];
        burstVelAt(x, y, vTmp);
        const mx = x + 0.5 * vTmp[0], my = y + 0.5 * vTmp[1];
        burstVelAt(mx, my, vTmp);
        p._xy[i * 2] += vTmp[0];
        p._xy[i * 2 + 1] += vTmp[1];
      }
      let dcx = 0, dcy = 0;
      for (const [other, da] of growth) {
        if (other === op) continue;
        const [dx, dy] = tiled
          ? [wrapX(op.x - other.x, op.y - other.y, W, H, offset), wrapY(op.x - other.x, op.y - other.y, W, H, offset)]
          : [op.x - other.x, op.y - other.y];
        const r2 = Math.max(dx * dx + dy * dy, Math.max(1e-4, other.grown - da));
        const f = (0.5 * da) / r2;
        dcx += dx * f; dcy += dy * f;
      }
      op.x += dcx; op.y += dcy;
      p.area = Math.PI * op.grown;
      p.r = Math.sqrt(op.grown);
      let maxR = 0;
      for (let i = 0; i < p._n; i++) maxR = Math.max(maxR, Math.hypot(p._xy[i * 2], p._xy[i * 2 + 1]));
      p.rBound = maxR;
    }

    let multi = e.birthOps.find((b) => b.kind === 'multiDropPush');
    if (!multi) {
      multi = { kind: 'multiDropPush', sources: [], steps: 4 };
      e.birthOps.push(multi);
    }
    for (const [op, da] of growth) {
      const primId = op.prim?.id;
      const existing = multi.sources.find((s) => s.primId === primId);
      if (existing) {
        existing.cx = op.x;
        existing.cy = op.y;
        existing.s += da;
        existing.rCore2 = Math.max(4, existing.s * 0.25);
      } else {
        multi.sources.push({ primId, cx: op.x, cy: op.y, s: da, rCore2: Math.max(4, da * 0.25) });
      }
    }
    multi.steps = Math.max(4, Math.min(12, Math.ceil(Math.sqrt(multi.sources.length) * 2)));

    if (tiled && corr) {
      let maxV = 0;
      for (let i = 0; i < corr.vx.length; i++) {
        const spd = Math.hypot(corr.vx[i], corr.vy[i]);
        if (spd > maxV) maxV = spd;
      }
      if (maxV > 1e-12) {
        this._advectGrid((px, py, out) => this._sampleVecGrid(corr, px, py, out), 0.5, maxV, null, true);
      }
    }
    for (const [op] of growth) {
      if (op._done && op.stormont && !op.stormont.thrown && op.prim) {
        this._throwHoles(op);
      }
    }
    e._accel = null;
  }

  // ---- Stormont, HeartDrop, Hearts ----

  _throwHoles(op, s = op.stormont, family = null) {
    s.thrown = true;
    const prim = op.prim;
    if (!prim) return;
    const area = prim.area;
    const t = s.turpentine;
    const spacing = Math.sqrt(area / Math.PI) / (4 + 10 * t);
    const most = Math.min(400, Math.ceil(area / (0.9 * spacing * spacing)));
    const rOuter = prim.r ?? Math.sqrt(area / Math.PI);
    const spots = [];
    for (let tries = 0; tries < most * 25 && spots.length < most; tries++) {
      const ang = this.random() * 2 * Math.PI;
      const rad = rOuter * Math.sqrt(this.random()) * 0.92;
      const px = prim.cx + rad * Math.cos(ang);
      const py = prim.cy + rad * Math.sin(ang);
      if (spots.some(([qx, qy]) => (qx - px) ** 2 + (qy - py) ** 2 < spacing * spacing)) continue;
      spots.push([px, py]);
    }
    if (!spots.length) return;
    const gauss = () => Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random());
    const weights = spots.map(() => Math.exp(1.0 * gauss()));
    const total = weights.reduce((a, b) => a + b, 0);
    const share = (0.35 + 0.35 * t) * area;

    const flyScale = Math.sqrt(1 / (1 - (0.35 + 0.35 * t)));
    const e = this._curEpoch(true);
    const epochIdx = this.epochs.length - 1;
    const holeList = spots.map(([hx, hy], i) => {
      const a = (share * weights[i]) / total;
      const rad = Math.sqrt(a / Math.PI);
      return { cx: hx, cy: hy, r: rad, r0: rad };
    });
    const holePrim = {
      id: this.nextPrimId++,
      kind: 'stormontHoles',
      cx: prim.cx,
      cy: prim.cy,
      rBound: rOuter * flyScale + spacing,
      holes: holeList,
      xy: EMPTY_F64,
      n: 0,
      color: 'rgba(0,0,0,0)',
      shimmer: 0,
      birthEpochIdx: epochIdx,
      zOrder: this.primitives.length + 1,
      frozen: false,
      familyIds: family ? family.map((p) => p.id) : [prim.id],
    };
    this._insertPrimitive(holePrim);
    const flyArea = area * (flyScale * flyScale - 1);
    if (flyArea > 0) {
      prim.r = (prim.r ?? Math.sqrt(area / Math.PI)) * flyScale;
      prim.area = area * flyScale * flyScale;
      if (prim._xy) {
        for (let i = 0; i < prim._n * 2; i++) prim._xy[i] *= flyScale;
      }
      e.birthOps.push({ kind: 'dropPush', primId: prim.id, cx: prim.cx, cy: prim.cy, s: flyArea / Math.PI });
    }
    if (s.evaporation > 0) {
      this.pending.push({ kind: 'stormont', holePrim, area: share, evaporation: s.evaporation, elapsed: 0, at: this.time });
      this.pending.sort((a, b) => a.at - b.at);
    }
  }

  _advanceStormont(op) {
    op.elapsed = (op.elapsed ?? 0) + this.dt;
    const p = Math.min(1, op.elapsed / Math.max(this.dt, op.evaporation));
    const ease = p * p * (3 - 2 * p);
    const scale = Math.sqrt(1 - HOLES_CLOSE * ease);
    for (const h of op.holePrim.holes) h.r = h.r0 * scale;
    const e = this.epochs[op.holePrim.birthEpochIdx];
    if (e) e._accel = null;
    const dp = (ease - (op.lastEase ?? 0)) * HOLES_CLOSE * op.area;
    op.lastEase = ease;
    if (dp > 0) {
      this._curEpoch(false).postOps.push({
        kind: 'drainPush', cx: op.holePrim.cx, cy: op.holePrim.cy, s: dp / Math.PI,
      });
    }
    return op.elapsed >= op.evaporation;
  }

  _advanceHeartDrop(op, dt) {
    const [, p1] = this._ramp(op, dt);
    const target = op.area * p1;
    const da = target - op.grown;
    if (da <= 0 && op.prim) return op.elapsed >= op.duration;
    op.grown = target;
    const e = this._curEpoch(true);
    const epochIdx = this.epochs.length - 1;
    const heart = heartOutline({ x: 0, y: 0, area: Math.max(target, 1e-3), angle: op.angle, variation: op.variation, random: seeded(op.seed) });
    if (!op.prim) {
      op.prim = {
        id: this.nextPrimId++,
        kind: 'heart',
        cx: op.x,
        cy: op.y,
        _xy: heart.xy.subarray(0, heart.n * 2),
        _n: heart.n,
        xy: EMPTY_F64,
        n: 0,
        rBound: Math.sqrt(op.area / Math.PI) * 1.6,
        color: op.color,
        shimmer: op.shimmer ?? 0,
        plainArea: op.area,
        area: target,
        tauSqueeze: 1,
        under: false,
        birthEpochIdx: epochIdx,
        zOrder: this.primitives.length + 1,
        frozen: false,
      };
      this._insertPrimitive(op.prim);
    } else {
      op.prim._xy = heart.xy.subarray(0, heart.n * 2);
      op.prim._n = heart.n;
      op.prim.area = target;
      const be = this.epochs[op.prim.birthEpochIdx];
      if (be) be._accel = null;
    }
    if (da > 0) {
      const pushOp = e.birthOps.find((b) => b.kind === 'dropPush' && b.primId === op.prim.id);
      if (pushOp) pushOp.s = target / Math.PI;
      else e.birthOps.push({ kind: 'dropPush', primId: op.prim.id, cx: op.x, cy: op.y, s: target / Math.PI });
    }
    return op.elapsed >= op.duration;
  }

  _samplePrimCurrentOutline(p, n = 48) {
    const pts = new Float64Array(n * 2);
    const r = p.r ?? Math.sqrt((p.area || 1) / Math.PI);
    const curEpoch = this.epochs.length - 1;
    const out = [0, 0];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI;
      const tx = (p.cx ?? 0) + (p._xy ? p._xy[Math.min(p._n - 1, Math.floor((i / n) * p._n)) * 2] : r * Math.cos(a));
      const ty = (p.cy ?? 0) + (p._xy ? p._xy[Math.min(p._n - 1, Math.floor((i / n) * p._n)) * 2 + 1] : r * Math.sin(a));
      let x = tx, y = ty;
      for (let it = 0; it < 5; it++) {
        this._traceBack(x, y, curEpoch, p.birthEpochIdx, out, p.skipIntervals);
        const [ex, ey] = this._wrapVec(tx - out[0], ty - out[1]);
        x += ex;
        y += ey;
        if (ex * ex + ey * ey < 1e-4) break;
      }
      pts[i * 2] = x;
      pts[i * 2 + 1] = y;
    }
    return pts;
  }

  roundBodies({ min = 0, max = 1e6 } = {}) {
    const measured = [];
    for (const p of this.primitives) {
      if (p.frozen || p.kind === 'clear' || p.kind === 'clearCell' || p.kind === 'stormontHoles' || p.kind === 'liftHole') continue;
      if (p.kind === 'drop' && !this.epochs[p.birthEpochIdx]?.hasGrid && p.birthEpochIdx === this.epochs.length - 1) {
        const r = p.r;
        const area = Math.PI * r * r;
        if (area >= 1e-6) measured.push({ prim: p, area, cx: p.cx, cy: p.cy, r });
        continue;
      }
      if (p.kind === 'drop' || p.kind === 'cell') {
        const pts = this._samplePrimCurrentOutline(p, 48);
        const m = polyAreaCentroid(pts, 48);
        if (m.area >= 1e-6 && (4 * Math.PI * m.area) / (m.perim * m.perim) >= ROUND_ENOUGH) {
          measured.push({ prim: p, area: m.area, cx: m.cx, cy: m.cy, r: Math.sqrt(m.area / Math.PI) });
        }
      }
    }
    measured.sort((a, b) => b.area - a.area);
    const bodies = [];
    for (const m of measured) {
      const home = bodies.find((b) => Math.hypot(b.cx - m.cx, b.cy - m.cy) < 0.2 * b.r);
      if (home) home.loops.push(m);
      else bodies.push({ cx: m.cx, cy: m.cy, r: m.r, loops: [m] });
    }
    return bodies.filter(({ r }) => r >= min && r <= max);
  }

  _startHearts(op) {
    if (op.style === 'bend') {
      const bodies = this.roundBodies({ min: op.min, max: op.max });
      const random = seeded(op.seed);
      const RAYS = 180;
      op.bends = [];
      for (const body of bodies) {
        const bodySeed = Math.floor(random() * 2 ** 31);
        const outer = body.loops[0];
        const outerHeart = heartOutline({ x: 0, y: 0, area: outer.area, angle: op.angle + 90, variation: op.variation, random: seeded(bodySeed) });
        const reach = new Float64Array(RAYS);
        const push = new Float64Array(RAYS);
        for (let k = 0; k < RAYS; k++) {
          const t = (2 * Math.PI * k) / RAYS;
          const dx = Math.cos(t), dy = Math.sin(t);
          let r1 = 0;
          const { xy, n } = outerHeart;
          for (let i = 0, prev = n - 1; i < n; prev = i++) {
            const ax = xy[prev * 2], ay = xy[prev * 2 + 1];
            const ex = xy[i * 2] - ax, ey = xy[i * 2 + 1] - ay;
            const den = dx * ey - dy * ex;
            if (Math.abs(den) < 1e-12) continue;
            const u = (ax * dy - ay * dx) / den;
            const d = (ax * ey - ay * ex) / den;
            if (d > r1 && u >= 0 && u <= 1) r1 = d;
          }
          reach[k] = outer.r;
          push[k] = Math.max(0, r1 * r1 - outer.r * outer.r);
        }
        const bendOp = { kind: 'heartBendPush', cx: body.cx, cy: body.cy, reach, push, p: 0 };
        this._curEpoch(false).postOps.push(bendOp);
        for (const { prim, area } of body.loops) {
          const heart = heartOutline({ x: 0, y: 0, area, angle: op.angle + 90, variation: op.variation, random: seeded(bodySeed) });
          const from = new Float64Array(heart.n * 2);
          const rad = Math.sqrt(area / Math.PI);
          for (let i = 0; i < heart.n; i++) {
            const hx = heart.xy[i * 2], hy = heart.xy[i * 2 + 1];
            const len = Math.hypot(hx, hy) || 1;
            from[i * 2] = (hx / len) * rad;
            from[i * 2 + 1] = (hy / len) * rad;
          }
          prim.kind = 'heart';
          prim.cx = body.cx;
          prim.cy = body.cy;
          prim._xy = Float64Array.from(from);
          prim._n = heart.n;
          prim.rBound = Math.sqrt(area / Math.PI) * 1.6;
          prim.birthEpochIdx = this.epochs.length - 1;
          const e = this.epochs[prim.birthEpochIdx];
          if (e) e._accel = null;
          op.bends.push({ prim, from, to: heart.xy.subarray(0, heart.n * 2), n: heart.n, bendOp });
        }
      }
      this.active.push(op);
      return;
    }
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    for (const b of this.roundBodies({ min: op.min, max: op.max })) {
      const c = Math.cos(op.angle * DEG), s = Math.sin(op.angle * DEG);
      const from = [b.cx - c * b.r * (op.above / 100), b.cy - s * b.r * (op.above / 100)];
      const to = [b.cx + c * b.r * (op.below / 100), b.cy + s * b.r * (op.below / 100)];
      const rake = this.rake({ from, to, offsets: [0], speed: op.speed, D: 10, at: this.time });
      if (rake) rake.L = Math.max(0.25, (b.r * op.pull) / 100);
    }
    this.log = log;
    this._live = live;
  }

  _advanceHeartBend(op, dt) {
    const [, p] = this._ramp(op, dt);
    for (const { prim, from, to, n, bendOp } of op.bends) {
      if (prim.frozen) continue;
      bendOp.p = p;
      for (let i = 0; i < n * 2; i++) prim._xy[i] = from[i] + (to[i] - from[i]) * p;
      const e = this.epochs[prim.birthEpochIdx];
      if (e) e._accel = null;
    }
    return op.elapsed >= op.duration;
  }

  // ---- Tools: Tines, Combs, Swirls, Waves, Air, Shift, Turn, Erase, Freeze ----

  _flushPendingFlow() {
    const pf = this._pendingFlow;
    if (!pf) return;
    this._pendingFlow = null;

    if (pf.kind === 'air') {
      if (pf.span > 0) this._advectGrid(pf.velocity, pf.span, pf.speed);
      return;
    }
    if (pf.kind === 'swirl') {
      if (Math.abs(pf.amount) > 1e-12) {
        const amt = pf.amount, u = pf.unitVel;
        this._advectGrid((x, y, out) => { u(x, y, out); out[0] *= amt; out[1] *= amt; }, 1, Math.abs(amt) * pf.scale);
      }
      return;
    }
    if (pf.kind === 'rakeBatch') {
      const items = [...pf.items.values()].filter((it) => it.d1 > it.d0 + 1e-12);
      if (!items.length) return;
      const tiled = this.tileOn, offset = this.tileOffset;
      const W = this.width, H = this.height;
      const dims = this._dims();
      const hMin = Math.min(dims.hx, dims.hy);

      // Determine unified substep count across all simultaneous rake ops in this batch
      let subSteps = 1;
      for (const { op, d0, d1 } of items) {
        const aCore = Math.max(0.4 * op.L, 1.5 * hMin);
        const stepHint = op.waveAmp ? Math.max(0.5, op.waveLength / 16) : Math.min(2.0, 0.35 * aCore);
        const need = Math.max(1, Math.ceil((d1 - d0) / stepHint));
        if (need > subSteps) subSteps = need;
      }

      // Build backward substep sequence over [d0, d1]
      const subData = [];
      let bxMin = Infinity, byMin = Infinity, bxMax = -Infinity, byMax = -Infinity;
      let maxDs = 0;
      for (let st = subSteps - 1; st >= 0; st--) {
        const teeth = [];
        for (const { op, d0, d1 } of items) {
          const L = op.L;
          const aCore = Math.max(0.4 * L, 1.5 * hMin);
          const aCore2 = aCore * aCore;
          const fadeStart = 4 * L;
          const ds = (d1 - d0) / subSteps;
          if (ds > maxDs) maxDs = ds;
          const reach = 6 * L + ds;
          const reach2 = reach * reach;
          const pad = reach + 4;
          const s0 = d0 + ds * st;
          const s1 = s0 + ds;
          const offs = op.offs;
          for (let t = 0; t < offs.length; t++) {
            const [bx, by] = this._rakePoint(op, s0, offs[t]);
            const [ex, ey] = this._rakePoint(op, s1, offs[t]);
            const len = Math.hypot(ex - bx, ey - by);
            if (len < 1e-9) continue;
            const nx = (ex - bx) / len, ny = (ey - by) / len;
            teeth.push({ bx, by, ex, ey, nx, ny, len, L, aCore2, fadeStart, reach, reach2 });
            if (!tiled) {
              bxMin = Math.min(bxMin, bx - pad, ex - pad);
              byMin = Math.min(byMin, by - pad, ey - pad);
              bxMax = Math.max(bxMax, bx + pad, ex + pad);
              byMax = Math.max(byMax, by + pad, ey + pad);
            }
          }
        }
        if (teeth.length) subData.push(teeth);
      }
      if (!subData.length) return;

      // On GPU (MappedGL), use GPU _advectGrid per chunk; on CPU, integrate entire batch in 1 pass
      if (this.gpu) {
        for (let i = 0; i < subData.length; i++) {
          const teeth = subData[i];
          const vel = (px, py, out) => {
            let vx = 0, vy = 0;
            for (let t = 0; t < teeth.length; t++) {
              const s = teeth[t];
              for (let end = 0; end < 2; end++) {
                const exPt = end === 0 ? s.bx : s.ex;
                const eyPt = end === 0 ? s.by : s.ey;
                const dx = tiled ? wrapX(exPt - px, eyPt - py, W, H, offset) : exPt - px;
                const dy = tiled ? wrapY(exPt - px, eyPt - py, W, H, offset) : eyPt - py;
                const r2 = dx * dx + dy * dy;
                if (r2 >= s.reach2) continue;
                const tx = dx * s.nx + dy * s.ny, ty = dx * s.ny - dy * s.nx;
                const r = Math.sqrt(r2), ra = Math.sqrt(r2 + s.aCore2);
                let fade = 1, dfadeR = 0;
                if (r > s.fadeStart) {
                  const u = (r - s.fadeStart) / (s.reach - s.fadeStart);
                  fade = 1 - u * u * (3 - 2 * u);
                  dfadeR = (-6 * u * (1 - u)) / ((s.reach - s.fadeStart) * Math.max(r, 1e-12));
                }
                const ex = Math.exp(-ra / s.L), phi = 0.5 * fade * ex;
                const dphiR = 0.5 * ex * (dfadeR - fade / (ra * s.L));
                const inx = s.len * (phi + ty * ty * dphiR), iny = -s.len * tx * ty * dphiR;
                vx += inx * s.nx + iny * s.ny;
                vy += inx * s.ny - iny * s.nx;
              }
            }
            out[0] = vx; out[1] = vy;
          };
          this._advectGrid(vel, 1, maxDs, tiled ? null : [bxMin, byMin, bxMax, byMax]);
        }
        return;
      }

      let e = this.epochs.at(-1);
      if (!e || e.postOps.length > 0) e = this._newEpoch();
      this._ensureGrid(e);
      const { nx, ny, hx, hy, ux, uy } = e;
      const hw = W / 2, hh = H / 2;
      const walled = this.wallsOn;
      const wallBand = Math.min(W, H) * 0.08;
      const scratch = this._gridScratch?.length === nx * ny * 2
        ? this._gridScratch
        : (this._gridScratch = new Float64Array(nx * ny * 2));
      const nux = scratch.subarray(0, nx * ny);
      const nuy = scratch.subarray(nx * ny);
      if (!tiled && e.hasGrid) { nux.set(ux); nuy.set(uy); }
      else if (!tiled) { nux.fill(0); nuy.fill(0); }

      const j0 = !tiled ? Math.max(0, Math.floor((byMin + hh) / hy - 1)) : 0;
      const j1 = !tiled ? Math.min(ny - 1, Math.ceil((byMax + hh) / hy + 1)) : ny - 1;
      const i0 = !tiled ? Math.max(0, Math.floor((bxMin + hw) / hx - 1)) : 0;
      const i1 = !tiled ? Math.min(nx - 1, Math.ceil((bxMax + hw) / hx + 1)) : nx - 1;
      const oldDisp = [0, 0];

      for (let j = j0; j <= j1; j++) {
        const y = -hh + (j + 0.5) * hy;
        const row = j * nx;
        for (let i = i0; i <= i1; i++) {
          const x = -hw + (i + 0.5) * hx;
          const c = row + i;
          let px = x, py = y;
          for (let st = 0; st < subData.length; st++) {
            const teeth = subData[st];
            let mx = px, my = py;
            for (let it = 0; it < 3; it++) {
              let vx = 0, vy = 0;
              for (let t = 0; t < teeth.length; t++) {
                const s = teeth[t];
                for (let end = 0; end < 2; end++) {
                  const exPt = end === 0 ? s.bx : s.ex;
                  const eyPt = end === 0 ? s.by : s.ey;
                  const dx = tiled ? wrapX(exPt - mx, eyPt - my, W, H, offset) : exPt - mx;
                  const dy = tiled ? wrapY(exPt - mx, eyPt - my, W, H, offset) : eyPt - my;
                  const r2 = dx * dx + dy * dy;
                  if (r2 >= s.reach2) continue;
                  const tx = dx * s.nx + dy * s.ny, ty = dx * s.ny - dy * s.nx;
                  const r = Math.sqrt(r2), ra = Math.sqrt(r2 + s.aCore2);
                  let fade = 1, dfadeR = 0;
                  if (r > s.fadeStart) {
                    const u = (r - s.fadeStart) / (s.reach - s.fadeStart);
                    fade = 1 - u * u * (3 - 2 * u);
                    dfadeR = (-6 * u * (1 - u)) / ((s.reach - s.fadeStart) * Math.max(r, 1e-12));
                  }
                  const ex = Math.exp(-ra / s.L), phi = 0.5 * fade * ex;
                  const dphiR = 0.5 * ex * (dfadeR - fade / (ra * s.L));
                  const inx = s.len * (phi + ty * ty * dphiR), iny = -s.len * tx * ty * dphiR;
                  vx += inx * s.nx + iny * s.ny;
                  vy += inx * s.ny - iny * s.nx;
                }
              }
              if (walled) {
                const rx = hw - Math.abs(mx), ry = hh - Math.abs(my);
                if (rx < wallBand) vx *= Math.max(0, rx / wallBand);
                if (ry < wallBand) vy *= Math.max(0, ry / wallBand);
              }
              mx = px - 0.5 * vx;
              my = py - 0.5 * vy;
            }
            px = 2 * mx - px;
            py = 2 * my - py;
          }
          if (e.hasGrid) {
            this._sampleGrid(e, px, py, oldDisp);
            nux[c] = (px - x) + oldDisp[0];
            nuy[c] = (py - y) + oldDisp[1];
          } else {
            nux[c] = px - x;
            nuy[c] = py - y;
          }
        }
      }
      ux.set(nux);
      uy.set(nuy);
      e.bx = null;
      e.by = null;
      e.hasGrid = true;
      this._checkReanchor(e);
    }
  }

  _advanceRake(op, dt) {
    if (op.shear || op.width > 0) {
      if (this._pendingFlow) this._flushPendingFlow();
      return super._advanceRake(op, dt);
    }
    this._near = null;
    let next;
    if (op.ease > 0) {
      op.elapsed = (op.elapsed ?? 0) + dt;
      next = Math.min(this._easedDistance(op, op.elapsed), op.total);
    } else next = Math.min(op.dist + op.speed * dt, op.total);

    if (this._pendingFlow && this._pendingFlow.kind !== 'rakeBatch') {
      this._flushPendingFlow();
    }
    if (this._pendingFlow && !this._pendingFlow.items.has(op)) {
      let allDone = true;
      for (const it of this._pendingFlow.items.values()) {
        if (!it.done) { allDone = false; break; }
      }
      if (allDone) this._flushPendingFlow();
    }
    if (!this._pendingFlow) {
      this._pendingFlow = { kind: 'rakeBatch', items: new Map() };
    }
    const items = this._pendingFlow.items;
    let entry = items.get(op);
    if (!entry) {
      entry = { op, d0: op.dist, d1: next, done: next >= op.total };
      items.set(op, entry);
    } else {
      entry.d1 = next;
      entry.done = next >= op.total;
    }
    op.dist = next;
    let maxSpan = 0;
    let allDone = true;
    for (const it of items.values()) {
      if (it.d1 - it.d0 > maxSpan) maxSpan = it.d1 - it.d0;
      if (!it.done) allDone = false;
    }
    if (maxSpan >= 240 || (allDone && !this.active.some((a) => a !== op && a.kind === 'rake' && !a.shear && !(a.width > 0) && a.dist < a.total))) {
      this._flushPendingFlow();
    }
    return next >= op.total;
  }

  _tine(bx0, by0, ex0, ey0, L) {
    const len = Math.hypot(ex0 - bx0, ey0 - by0);
    if (len < 1e-9) return;
    const rpts = Math.max(1, Math.ceil(len / L));
    const ds = len / rpts;
    const nx = (ex0 - bx0) / len;
    const ny = (ey0 - by0) / len;
    const reach = 6 * L + ds;
    const reach2 = reach * reach;
    const tiled = this.tileOn;
    const offset = this.tileOffset;
    const W = this.width, H = this.height;
    const pad = reach + 4;
    const bounds = [Math.min(bx0, ex0) - pad, Math.min(by0, ey0) - pad, Math.max(bx0, ex0) + pad, Math.max(by0, ey0) + pad];

    const dims = this._dims();
    const hMin = Math.min(dims.hx, dims.hy);
    const aCore = Math.max(0.4 * L, 1.5 * hMin);
    const aCore2 = aCore * aCore;
    const fadeStart = 4 * L;
    const evalEndpoint = (dx, dy, dsHalf) => {
      const r2 = dx * dx + dy * dy;
      if (r2 >= reach2) return [0, 0];
      const tx = dx * nx + dy * ny;
      const ty = dx * ny - dy * nx;
      const r = Math.sqrt(r2);
      const ra = Math.sqrt(r2 + aCore2);
      let fade = 1, dfadeR = 0;
      if (r > fadeStart) {
        const u = (r - fadeStart) / (reach - fadeStart);
        fade = 1 - u * u * (3 - 2 * u);
        dfadeR = (-6 * u * (1 - u)) / ((reach - fadeStart) * Math.max(r, 1e-12));
      }
      const ex = Math.exp(-ra / L);
      const phi = 0.5 * fade * ex;
      const dphiR = 0.5 * ex * (dfadeR - fade / (ra * L));
      return [dsHalf * (phi + ty * ty * dphiR), -dsHalf * tx * ty * dphiR];
    };

    for (let k = 0; k < rpts; k++) {
      const bx = bx0 + nx * ds * k;
      const by = by0 + ny * ds * k;
      const ex = bx + nx * ds;
      const ey = by + ny * ds;
      const vel = (px, py, out) => {
        const dxB = tiled ? wrapX(bx - px, by - py, W, H, offset) : bx - px;
        const dyB = tiled ? wrapY(bx - px, by - py, W, H, offset) : by - py;
        const [axB, ayB] = evalEndpoint(dxB, dyB, ds);
        const dxE = tiled ? wrapX(ex - px, ey - py, W, H, offset) : ex - px;
        const dyE = tiled ? wrapY(ex - px, ey - py, W, H, offset) : ey - py;
        const [axE, ayE] = evalEndpoint(dxE, dyE, ds);
        const inx = axB + axE;
        const iny = ayB + ayE;
        out[0] = inx * nx + iny * ny;
        out[1] = inx * ny - iny * nx;
      };
      this._advectGrid(vel, 1, ds, tiled ? null : bounds);
    }
  }

  _tineBody(bx, by, ex, ey, a) {
    const len = Math.hypot(ex - bx, ey - by);
    if (len < 1e-9) return;
    const steps = Math.max(1, Math.ceil(len / (a * 0.5)));
    const ds = len / steps;
    const nx = (ex - bx) / len, ny = (ey - by) / len;
    const a2 = a * a, near = a * 6, far = a * 12;
    const tiled = this.tileOn, offset = this.tileOffset;
    const W = this.width, H = this.height;
    const bounds = [Math.min(bx, ex) - far - 4, Math.min(by, ey) - far - 4, Math.max(bx, ex) + far + 4, Math.max(by, ey) + far + 4];
    for (let k = 0; k < steps; k++) {
      const cx = bx + nx * ds * (k + 0.5);
      const cy = by + ny * ds * (k + 0.5);
      const vel = (px, py, out) => {
        const rx = tiled ? wrapX(px - cx, py - cy, W, H, offset) : px - cx;
        const ry = tiled ? wrapY(px - cx, py - cy, W, H, offset) : py - cy;
        const r2 = rx * rx + ry * ry;
        if (r2 >= far * far) { out[0] = 0; out[1] = 0; return; }
        const along = nx * rx + ny * ry;
        const across = ny * rx - nx * ry;
        const s = r2 + a2;
        const r = Math.sqrt(r2);
        const fade = r <= near ? 1 : (far - r) / (far - near);
        const dfade = r <= near || r === 0 ? 0 : -1 / ((far - near) * r);
        const c = (TINE_SLIP * a2 * ds) / (s * s);
        const moveAlong = c * fade * (s - 2 * across * across) + (TINE_SLIP * a2 * ds * dfade * across * across) / s;
        const moveAcross = c * fade * 2 * along * across - (TINE_SLIP * a2 * ds * dfade * along * across) / s;
        out[0] = moveAlong * nx + moveAcross * ny;
        out[1] = moveAlong * ny - moveAcross * nx;
      };
      this._advectGrid(vel, 1, TINE_SLIP * ds, tiled ? null : bounds);
    }
  }

  _combBudget() {}
  _combRefine() {}

  _combShear(op, d0, d1) {
    const sh = op.shear;
    const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
    const { ax, ay, bx, by, len } = op.segs[0];
    const mx = (bx - ax) / len, my = (by - ay) / len;
    const [nx, ny] = op.perp;
    const e = this._curEpoch(false);
    const p1 = sh.whole ? g(d1 / op.total) : 1;
    const F1 = sh.whole ? 0 : this._combLine(op, d1);
    let combOp = e.postOps.find((o) => o.kind === 'comb' && o.opId === op._combId);
    if (!combOp) {
      op._combId ??= this.nextPrimId++;
      combOp = { kind: 'comb', opId: op._combId, sh, ax, ay, mx, my, nx, ny, whole: sh.whole, p: p1, F1, w: sh.w };
      e.postOps.push(combOp);
    } else {
      combOp.p = p1;
      combOp.F1 = F1;
    }
    void d0;
  }

  _swirlTiledVel(cx, cy, theta, cacheKey) {
    if (cacheKey && this._swirlCache?.key === cacheKey) return this._swirlCache.vel;
    const { width: W, height: H } = this;
    const offset = this.tileOffset ?? null;
    const [wide, tall] = doubled(offset);
    const SWIRL_CELLS = 192;
    const nx = (W >= H ? SWIRL_CELLS : Math.round((SWIRL_CELLS * W) / H)) * wide;
    const ny = (W >= H ? Math.round((SWIRL_CELLS * H) / W) : SWIRL_CELLS) * tall;
    const size = nx * ny;
    const hx = (W * wide) / nx, hy = (H * tall) / ny;
    const kx = new Float64Array(nx), ky = new Float64Array(ny);
    for (let k = 0; k < nx; k++) kx[k] = (2 * Math.PI * (k < nx / 2 ? k : k - nx)) / (W * wide);
    for (let l = 0; l < ny; l++) ky[l] = (2 * Math.PI * (l < ny / 2 ? l : l - ny)) / (H * tall);
    const re = new Float64Array(size), im = new Float64Array(size);
    const out = [0, 0];
    let mean = 0;
    for (let l = 0; l < ny; l++) {
      const py = -H / 2 + (l + 0.5) * hy - cy;
      for (let k = 0; k < nx; k++) {
        const px = -W / 2 + (k + 0.5) * hx - cx;
        const dx = wrapX(px, py, W, H, offset);
        const dy = wrapY(px, py, W, H, offset);
        const rho = Math.hypot(dx, dy);
        const [t, slope] = theta(rho, out);
        const w = 2 * t + rho * slope;
        re[l * nx + k] = w;
        mean += w;
      }
    }
    mean /= size;
    for (let i = 0; i < size; i++) re[i] -= mean;
    fft2(re, im, nx, ny);
    const norm = 1 / size;
    const psiRe = new Float64Array(size), psiIm = new Float64Array(size);
    const bx = new Float64Array(nx), by = new Float64Array(ny);
    for (let k = 0; k < nx; k++) bx[k] = (2 + Math.cos(kx[k] * hx)) / 3;
    for (let l = 0; l < ny; l++) by[l] = (2 + Math.cos(ky[l] * hy)) / 3;
    const sigma2 = 2.25 * Math.max(hx, hy) * Math.max(hx, hy);
    for (let l = 0; l < ny; l++) {
      for (let k = 0; k < nx; k++) {
        const i = l * nx + k;
        const k2 = kx[k] * kx[k] + ky[l] * ky[l];
        if (k2 === 0) continue;
        const scale = (norm * Math.exp(-0.5 * k2 * sigma2)) / (-k2 * bx[k] * by[l]);
        psiRe[i] = re[i] * scale;
        psiIm[i] = im[i] * scale;
      }
    }
    fft2(psiRe, psiIm, nx, ny, true);
    const invHx = 1 / hx, invHy = 1 / hy;
    const bVal = (c0, c1, c2, c3, t) => {
      const u = 1 - t, t2 = t * t;
      return (u * u * u * c0 + (3 * t2 * t - 6 * t2 + 4) * c1 + (-3 * t2 * t + 3 * t2 + 3 * t + 1) * c2 + t2 * t * c3) / 6;
    };
    const bDer = (c0, c1, c2, c3, t) => {
      const u = 1 - t, t2 = t * t;
      return (-u * u * c0 + (3 * t2 - 4 * t) * c1 + (-3 * t2 + 2 * t + 1) * c2 + t2 * c3) * 0.5;
    };
    const vel = (x, y, o) => {
      const fx = (x + W / 2) / hx - 0.5;
      const fy = (y + H / 2) / hy - 0.5;
      const i0 = Math.floor(fx), j0 = Math.floor(fy);
      const tx = fx - i0, ty = fy - j0;
      const im = mod(i0 - 1, nx), i = mod(i0, nx), i1 = (i + 1) % nx, i2 = (i + 2) % nx;
      let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
      let dr0 = 0, dr1 = 0, dr2 = 0, dr3 = 0;
      for (let b = 0; b < 4; b++) {
        const row = mod(j0 + b - 1, ny) * nx;
        const p0 = psiRe[row + im], p1 = psiRe[row + i], p2 = psiRe[row + i1], p3 = psiRe[row + i2];
        const v = bVal(p0, p1, p2, p3, tx);
        const dv = bDer(p0, p1, p2, p3, tx);
        if (b === 0) { r0 = v; dr0 = dv; }
        else if (b === 1) { r1 = v; dr1 = dv; }
        else if (b === 2) { r2 = v; dr2 = dv; }
        else { r3 = v; dr3 = dv; }
      }
      o[0] = bDer(r0, r1, r2, r3, ty) * invHy;
      o[1] = -bVal(dr0, dr1, dr2, dr3, ty) * invHx;
    };
    if (cacheKey) this._swirlCache = { key: cacheKey, vel };
    return vel;
  }

  _advanceTimed(op, dt) {
    const [p0, p1] = op.kind === 'vortex' ? [0, 0] : this._ramp(op, dt);
    const dp = p1 - p0;
    switch (op.kind) {
      case 'jiggle': {
        const { nx, ny, offset, period } = op;
        const k = (2 * Math.PI) / period;
        const across = op.amplitude * dp;
        const along = op.compression * dp;
        if (along === 0) {
          if (this._pendingFlow) this._flushPendingFlow();
          const e = this._curEpoch(false);
          let jOp = e.postOps.find((o) => o.kind === 'jiggle' && o.opId === op._jiggleId);
          if (!jOp) {
            op._jiggleId ??= this.nextPrimId++;
            jOp = { kind: 'jiggle', opId: op._jiggleId, nx, ny, k, offset, amp: across };
            e.postOps.push(jOp);
          } else {
            jOp.amp += across;
          }
          break;
        }
        if (this._pendingFlow) this._flushPendingFlow();
        const vel = (x, y, out) => {
          const w = Math.sin(k * (x * nx + y * ny + offset));
          out[0] = w * (-ny * across + nx * along);
          out[1] = w * (nx * across + ny * along);
        };
        this._advectGrid(vel, 1, Math.hypot(across, along));
        break;
      }
      case 'wriggle': {
        const k = (2 * Math.PI) / op.period;
        const da = op.degrees * DEG * dp;
        if (this.tileOn) {
          const key = `wriggle/${op.x}/${op.y}/${op.period}/${this.width}/${this.height}/${this.tileOffset}`;
          const unitVel = this._swirlTiledVel(op.x, op.y, (rho, out) => {
            out[0] = Math.sin(k * rho);
            out[1] = k * Math.cos(k * rho);
            return out;
          }, key);
          if (this._pendingFlow && (this._pendingFlow.kind !== 'swirl' || this._pendingFlow.op !== op)) {
            this._flushPendingFlow();
          }
          if (!this._pendingFlow) this._pendingFlow = { kind: 'swirl', op, unitVel, amount: da, scale: 50 };
          else this._pendingFlow.amount += da;
          if (op.elapsed >= op.duration) this._flushPendingFlow();
          break;
        }
        if (this._pendingFlow) this._flushPendingFlow();
        const dr = op.radial * dp;
        const vel = (x, y, out) => {
          const dx = x - op.x, dy = y - op.y;
          const rho = Math.hypot(dx, dy);
          const ang = da * Math.sin(k * rho);
          out[0] = -dy * ang;
          out[1] = dx * ang;
          if (dr !== 0 && rho > 1e-6) {
            const grow = (dr * Math.cos(k * rho)) / rho;
            out[0] += dx * grow;
            out[1] += dy * grow;
          }
        };
        this._advectGrid(vel, 1, Math.abs(da) * Math.max(this.width, this.height) * 0.5);
        break;
      }
      case 'stir': {
        const dth = op.degrees * DEG * dp;
        if (this.tileOn) {
          const key = `stir/${op.x}/${op.y}/${op.radii.join(',')}/${op.Linv}/${this.width}/${this.height}/${this.tileOffset}`;
          const unitVel = this._swirlTiledVel(op.x, op.y, (rho, out) => {
            let a = 0, slope = 0;
            for (const r of op.radii) {
              const R = Math.abs(r);
              const dr = rho - R;
              const sAbs = Math.sqrt(dr * dr + 4.0);
              const e = Math.sign(r) * Math.exp((-(sAbs - 2.0) * op.Linv) / R);
              a += e;
              slope += e * (-(dr / sAbs) * op.Linv) / R;
            }
            out[0] = a;
            out[1] = slope;
            return out;
          }, key);
          if (this._pendingFlow && (this._pendingFlow.kind !== 'swirl' || this._pendingFlow.op !== op)) {
            this._flushPendingFlow();
          }
          if (!this._pendingFlow) this._pendingFlow = { kind: 'swirl', op, unitVel, amount: dth, scale: 80 };
          else this._pendingFlow.amount += dth;
          if (op.elapsed >= op.duration) this._flushPendingFlow();
          break;
        }
        if (this._pendingFlow) this._flushPendingFlow();
        const e = this._curEpoch(false);
        let sOp = e.postOps.find((o) => o.kind === 'stirOpen' && o.opId === op._stirId);
        if (!sOp) {
          op._stirId ??= this.nextPrimId++;
          sOp = { kind: 'stirOpen', opId: op._stirId, cx: op.x, cy: op.y, radii: op.radii, Linv: op.Linv, theta: dth };
          e.postOps.push(sOp);
        } else {
          sOp.theta += dth;
        }
        break;
      }
      case 'vortex': {
        if (this._pendingFlow) this._flushPendingFlow();
        op.elapsed += dt;
        const nu4t = Math.max(1e-6, 4 * this.viscosity * op.elapsed);
        const gamma = op.circulation / (2 * Math.PI);
        if (this.tileOn) {
          const vel = this._swirlTiledVel(op.x, op.y, (rho, out) => {
            const r2 = rho * rho;
            if (r2 < 1e-9) { out[0] = (gamma / nu4t) * dt; out[1] = 0; return out; }
            const e = Math.exp(-r2 / nu4t);
            const omega = (gamma / r2) * (1 - e);
            out[0] = omega * dt;
            out[1] = ((-2 * gamma / (r2 * rho)) * (1 - e) + (gamma / r2) * e * (2 * rho / nu4t)) * dt;
            return out;
          }, null);
          this._advectGrid(vel, 1, Math.abs(gamma * dt) / Math.sqrt(nu4t));
          break;
        }
        const vel = (x, y, out) => {
          const dx = x - op.x, dy = y - op.y;
          const r2 = dx * dx + dy * dy;
          if (r2 < 1e-9) { out[0] = 0; out[1] = 0; return; }
          const omega = (gamma / r2) * (1 - Math.exp(-r2 / nu4t));
          out[0] = -dy * omega * dt;
          out[1] = dx * omega * dt;
        };
        this._advectGrid(vel, 1, Math.abs(gamma * dt) / Math.sqrt(nu4t));
        break;
      }
      case 'air': {
        const span = op.duration * dp;
        if (span <= 0) break;
        const { velocity } = this._airField(op);
        if (this._pendingFlow && (this._pendingFlow.kind !== 'air' || this._pendingFlow.op !== op)) {
          this._flushPendingFlow();
        }
        if (!this._pendingFlow) this._pendingFlow = { kind: 'air', op, velocity, span, speed: op.speed };
        else this._pendingFlow.span += span;
        if (op.elapsed >= op.duration) this._flushPendingFlow();
        break;
      }
      case 'erase': {
        const ds = op.radius * op.radius * dp;
        if (ds > 0) {
          const e = this._curEpoch(false);
          let drain = e.postOps.find((o) => o.kind === 'drainPush' && o.opId === op._drainId);
          if (!drain) {
            op._drainId ??= this.nextPrimId++;
            drain = { kind: 'drainPush', opId: op._drainId, cx: op.x, cy: op.y, s: ds };
            e.postOps.push(drain);
          } else {
            drain.s += ds;
          }
        }
        break;
      }
      case 'shift': {
        const dx = op.dx * dp;
        const dy = op.dy * dp;
        const e = this._curEpoch(false);
        const last = e.postOps.at(-1);
        if (last?.kind === 'shift') { last.dx += dx; last.dy += dy; }
        else e.postOps.push({ kind: 'shift', dx, dy });
        break;
      }
      case 'turn': {
        const angle = op.degrees * DEG * dp;
        const e = this._curEpoch(false);
        const last = e.postOps.at(-1);
        if (last?.kind === 'turn' && last.cx === op.x && last.cy === op.y) last.angle += angle;
        else e.postOps.push({ kind: 'turn', cx: op.x, cy: op.y, angle });
        break;
      }
    }
    return op.elapsed >= op.duration;
  }

  _liftInk({ x, y, radius }) {
    const e = this._curEpoch(true);
    const epochIdx = this.epochs.length - 1;
    this._insertPrimitive({
      id: this.nextPrimId++,
      kind: 'liftHole',
      cx: x,
      cy: y,
      r: radius,
      xy: EMPTY_F64,
      n: 0,
      color: 'rgba(0,0,0,0)',
      shimmer: 0,
      birthEpochIdx: epochIdx,
      zOrder: this.primitives.length + 1,
      frozen: false,
    });
  }

  _applyFreeze({ action, x, y }) {
    if (action === 'all') {
      const curIdx = Math.max(0, this.epochs.length - 1);
      for (const p of this.primitives) {
        if (p.frozen) {
          if (p.frozenEpochIdx !== undefined && curIdx > p.frozenEpochIdx) {
            (p.skipIntervals ??= []).push([p.frozenEpochIdx + 1, curIdx]);
          }
          delete p.frozen;
          delete p.frozenEpochIdx;
          p.xy = EMPTY_F64;
          p.n = 0;
        }
      }
      this._zSorted = null;
      return;
    }
    const found = this.shapeAt(x, y, { frozen: action === 'unfreeze' });
    if (!found) return;
    const prim = this.primitives.find((p) => p.id === found[0].id);
    if (!prim) return;
    if (this.epochs.length === 0) this._newEpoch();
    const cur = this.epochs.at(-1);
    if (cur.hasGrid || cur.postOps.length > 0 || cur.birthOps.length > 0) this._newEpoch();
    const sealIdx = Math.max(0, this.epochs.length - 2);
    if (action === 'unfreeze') {
      if (prim.frozenEpochIdx !== undefined && sealIdx > prim.frozenEpochIdx) {
        (prim.skipIntervals ??= []).push([prim.frozenEpochIdx + 1, sealIdx]);
      }
      delete prim.frozen;
      delete prim.frozenEpochIdx;
      prim.xy = EMPTY_F64;
      prim.n = 0;
    } else {
      prim.frozen = true;
      prim.frozenEpochIdx = sealIdx;
      const outline = this._samplePrimCurrentOutline(prim, 32);
      prim.xy = outline;
      prim.n = outline.length / 2;
      const idx = this.primitives.indexOf(prim);
      if (idx >= 0) {
        this.primitives.splice(idx, 1);
        this.primitives.push(prim);
      }
    }
    this._zSorted = null;
  }

  _fitInside() {}

  // ---- Spatial Queries & Acceleration in Birth Coordinates ----

  _buildEpochAccel(epochIdx) {
    const e = this.epochs[epochIdx];
    if (!e || e._accel) return e?._accel;
    const prims = this.primitives.filter((p) => p.birthEpochIdx === epochIdx);
    if (!prims.length) return (e._accel = { prims: [] });
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const W = this.width, H = this.height;
    const cell = SUB_ACCEL_CELL;
    const nx = Math.max(4, Math.ceil(W / cell));
    const ny = Math.max(4, Math.ceil(H / cell));
    const hx = W / nx, hy = H / ny;
    const buckets = Array.from({ length: nx * ny }, () => []);
    for (const p of prims) {
      let x0, y0, x1, y1;
      if (p.kind === 'drop' || p.kind === 'clear' || p.kind === 'liftHole') {
        const margin = tiled && p.kind !== 'liftHole' ? Math.max(6, p.r * 0.25 + 4) : 3;
        const r = p.r + margin;
        x0 = p.cx - r; x1 = p.cx + r; y0 = p.cy - r; y1 = p.cy + r;
      } else if (p.kind === 'stormontHoles') {
        const r = p.rBound + 3;
        x0 = p.cx - r; x1 = p.cx + r; y0 = p.cy - r; y1 = p.cy + r;
      } else if (p.kind === 'cell' || p.kind === 'clearCell' || p.kind === 'heart' || p.kind === 'ribbon') {
        const [bx0, by0, bx1, by1] = polyBounds(p._xy, p._n);
        const ox = p.cx ?? 0, oy = p.cy ?? 0;
        x0 = ox + bx0 - 3; x1 = ox + bx1 + 3; y0 = oy + by0 - 3; y1 = oy + by1 + 3;
      } else if (p.kind === 'print') {
        x0 = Infinity; y0 = Infinity; x1 = -Infinity; y1 = -Infinity;
        for (const l of p._loops) {
          const [bx0, by0, bx1, by1] = polyBounds(l.xy, l.n);
          x0 = Math.min(x0, bx0 - 3); x1 = Math.max(x1, bx1 + 3);
          y0 = Math.min(y0, by0 - 3); y1 = Math.max(y1, by1 + 3);
        }
      } else {
        x0 = -W / 2; x1 = W / 2; y0 = -H / 2; y1 = H / 2;
      }
      const shifts = tiled ? latticeShifts(-W / 2 - x1, W / 2 - x0, -H / 2 - y1, H / 2 - y0, W, H, offset) : [[0, 0]];
      for (const [sx, sy] of shifts) {
        const c0 = Math.max(0, Math.floor((x0 + sx + W / 2) / hx));
        const c1 = Math.min(nx - 1, Math.floor((x1 + sx + W / 2) / hx));
        const r0 = Math.max(0, Math.floor((y0 + sy + H / 2) / hy));
        const r1 = Math.min(ny - 1, Math.floor((y1 + sy + H / 2) / hy));
        for (let rr = r0; rr <= r1; rr++) {
          for (let cc = c0; cc <= c1; cc++) {
            const list = buckets[rr * nx + cc];
            if (list.at(-1) !== p) list.push(p);
          }
        }
      }
    }
    e._accel = { prims, nx, ny, hx, hy, buckets };
    return e._accel;
  }

  _evalPrimAt(p, X, Y, outNormal = null, pad = 0) {
    const W = this.width, H = this.height;
    const tiled = this.tileOn, offset = tiled ? this.tileOffset : null;
    if (p.kind === 'drop' || p.kind === 'clear' || p.kind === 'liftHole') {
      const [dx0, dy0] = tiled ? [wrapX(X - p.cx, Y - p.cy, W, H, offset), wrapY(X - p.cx, Y - p.cy, W, H, offset)] : [X - p.cx, Y - p.cy];
      const margin = tiled && p.kind !== 'liftHole' ? Math.max(6, p.r * 0.25 + 4) : 0;
      if (dx0 * dx0 + dy0 * dy0 > (p.r + pad + margin) ** 2) return Infinity;
      let dx = dx0, dy = dy0;
      let dist = Math.hypot(dx, dy);
      let d = dist - p.r;
      if (tiled && (p.kind === 'drop' || p.kind === 'clear')) {
        const be = this.epochs[p.birthEpochIdx];
        const pushOp = be?.birthOps?.find((b) => b.kind === 'dropPush' && b.primId === p.id);
        if (pushOp && Math.abs(p.r * p.r - pushOp.s) < 1e-5 * Math.max(1, pushOp.s)) {
          let px = X, py = Y;
          if (be.hasBirthGrid) {
            const bg = [0, 0];
            this._sampleGrid(be, px, py, bg, true);
            px += bg[0]; py += bg[1];
          }
          const dxA = wrapX(px - pushOp.cx, py - pushOp.cy, W, H, offset);
          const dyA = wrapY(px - pushOp.cx, py - pushOp.cy, W, H, offset);
          const rA = Math.hypot(dxA, dyA);
          const band = Math.max(4, p.r * 0.15 + 2) + pad;
          if (rA < p.r - band || rA > p.r + band) {
            dx = dxA; dy = dyA; dist = rA; d = rA - p.r;
          } else {
            const field = this._getTileField();
            const N = 4, h = 1 / N, ds = pushOp.s / N, cVec = [0, 0];
            let collapsed = false;
            let nDx = dxA, nDy = dyA;
            for (let st = 0; st < N; st++) {
              let mx = px, my = py;
              for (let it = 0; it < 2; it++) {
                field.correction(wrapX(mx - pushOp.cx, my - pushOp.cy, W, H, offset), wrapY(mx - pushOp.cx, my - pushOp.cy, W, H, offset), cVec);
                mx = px - 0.25 * h * Math.PI * pushOp.s * cVec[0];
                my = py - 0.25 * h * Math.PI * pushOp.s * cVec[1];
              }
              px = 2 * mx - px; py = 2 * my - py;
              const dx2 = wrapX(px - pushOp.cx, py - pushOp.cy, W, H, offset);
              const dy2 = wrapY(px - pushOp.cx, py - pushOp.cy, W, H, offset);
              const r2 = dx2 * dx2 + dy2 * dy2;
              if (st === 0) { nDx = dx2; nDy = dy2; }
              if (r2 <= ds + 1e-12) {
                const rem = (N - st - r2 / ds) / N;
                const rBirth = Math.sqrt(Math.max(0, 1 - rem) * pushOp.s);
                d = rBirth - p.r;
                collapsed = true;
                break;
              }
              const sc = Math.sqrt(1 - ds / r2);
              px += dx2 * (sc - 1);
              py += dy2 * (sc - 1);
              mx = px; my = py;
              for (let it = 0; it < 2; it++) {
                field.correction(wrapX(mx - pushOp.cx, my - pushOp.cy, W, H, offset), wrapY(mx - pushOp.cx, my - pushOp.cy, W, H, offset), cVec);
                mx = px - 0.25 * h * Math.PI * pushOp.s * cVec[0];
                my = py - 0.25 * h * Math.PI * pushOp.s * cVec[1];
              }
              px = 2 * mx - px; py = 2 * my - py;
            }
            if (!collapsed) {
              const dxEnd = wrapX(px - pushOp.cx, py - pushOp.cy, W, H, offset);
              const dyEnd = wrapY(px - pushOp.cx, py - pushOp.cy, W, H, offset);
              d = Math.sqrt(dxEnd * dxEnd + dyEnd * dyEnd + pushOp.s) - p.r;
            }
            dx = nDx; dy = nDy; dist = Math.hypot(dx, dy);
          }
        }
      }
      if (d > pad) return Infinity;
      if (outNormal) {
        if (dist > 1e-12) { outNormal[0] = dx / dist; outNormal[1] = dy / dist; }
        else { outNormal[0] = 1; outNormal[1] = 0; }
      }
      return d;
    }
    if (p.kind === 'stormontHoles') {
      const [dx, dy] = tiled ? [wrapX(X - p.cx, Y - p.cy, W, H, offset), wrapY(X - p.cx, Y - p.cy, W, H, offset)] : [X - p.cx, Y - p.cy];
      if (dx * dx + dy * dy > (p.rBound + pad) ** 2) return Infinity;
      let best = Infinity;
      for (const h of p.holes) {
        const [hdx, hdy] = tiled ? [wrapX(X - h.cx, Y - h.cy, W, H, offset), wrapY(X - h.cx, Y - h.cy, W, H, offset)] : [X - h.cx, Y - h.cy];
        const dist = Math.hypot(hdx, hdy);
        const d = dist - h.r;
        if (d < best) {
          best = d;
          if (outNormal && d <= pad && dist > 1e-12) { outNormal[0] = hdx / dist; outNormal[1] = hdy / dist; }
        }
      }
      return best;
    }
    if (p.kind === 'cell' || p.kind === 'clearCell' || p.kind === 'heart') {
      const [dx, dy] = tiled ? [wrapX(X - p.cx, Y - p.cy, W, H, offset), wrapY(X - p.cx, Y - p.cy, W, H, offset)] : [X - p.cx, Y - p.cy];
      if (p.rBound && dx * dx + dy * dy > (p.rBound * 1.5 + pad) ** 2) return Infinity;
      return polySDF(p._xy, p._n, dx, dy, outNormal);
    }
    if (p.kind === 'ribbon') {
      if (tiled) {
        let best = Infinity;
        const [bx0, by0, bx1, by1] = p._box ?? (p._box = polyBounds(p._xy, p._n));
        const shifts = latticeShifts(X - bx1 - pad, X - bx0 + pad, Y - by1 - pad, Y - by0 + pad, W, H, offset);
        const tmpN = outNormal ? [0, 0] : null;
        for (const [sx, sy] of shifts) {
          const d = polySDF(p._xy, p._n, X - sx, Y - sy, tmpN);
          if (d < best) {
            best = d;
            if (outNormal) { outNormal[0] = tmpN[0]; outNormal[1] = tmpN[1]; }
          }
        }
        return best;
      }
      return polySDF(p._xy, p._n, X, Y, outNormal);
    }
    if (p.kind === 'print') {
      if (tiled) {
        let best = Infinity;
        if (!p._box) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const l of p._loops) {
            const [a, b, c, d] = polyBounds(l.xy, l.n);
            x0 = Math.min(x0, a); y0 = Math.min(y0, b); x1 = Math.max(x1, c); y1 = Math.max(y1, d);
          }
          p._box = [x0, y0, x1, y1];
        }
        const [bx0, by0, bx1, by1] = p._box;
        const shifts = latticeShifts(X - bx1 - pad, X - bx0 + pad, Y - by1 - pad, Y - by0 + pad, W, H, offset);
        const tmpN = outNormal ? [0, 0] : null;
        for (const [sx, sy] of shifts) {
          const d = loopsSDF(p._loops, X - sx, Y - sy, tmpN);
          if (d < best) {
            best = d;
            if (outNormal) { outNormal[0] = tmpN[0]; outNormal[1] = tmpN[1]; }
          }
        }
        return best;
      }
      return loopsSDF(p._loops, X, Y, outNormal);
    }
    return Infinity;
  }

  _getSortedPrims() {
    // Primitives are maintained in bottom-to-top draw order; reverse order is topmost-first.
    return this.primitives;
  }

  // Evaluate topmost hit (or all hits) at (x, y), returning { prim, X, Y, distBirth, nx, ny } when withDetails is true.
  _sampleHit(x, y, { frozenOnly = false, skipIds = null, all = false, withDetails = false } = {}) {
    if (!this.primitives.length) return all ? [] : null;
    const curEpochIdx = this.epochs.length - 1;
    const tiled = this.tileOn, offset = tiled ? this.tileOffset : null;
    const W = this.width, H = this.height;

    const epochCoords = new Map();
    const coordsAt = (targetEpoch, prim) => {
      if (prim.frozen || prim.skipIntervals) {
        const out = [0, 0];
        const start = prim.frozen ? prim.frozenEpochIdx : curEpochIdx;
        this._traceBack(x, y, start, targetEpoch, out, prim.skipIntervals);
        return out;
      }
      let c = epochCoords.get(targetEpoch);
      if (!c) {
        c = [0, 0];
        let bestHi = curEpochIdx + 1;
        let sx = x, sy = y;
        for (const [k, val] of epochCoords) {
          if (k > targetEpoch && k < bestHi) { bestHi = k; sx = val[0]; sy = val[1]; }
        }
        if (bestHi <= curEpochIdx) {
          const startEpoch = this.epochs[bestHi];
          const tmp = [0, 0];
          let px = sx, py = sy;
          if (startEpoch.hasBirthGrid) {
            this._sampleGrid(startEpoch, px, py, tmp, true);
            px += tmp[0];
            py += tmp[1];
          }
          for (let k = startEpoch.birthOps.length - 1; k >= 0; k--) {
            this._evalBirthOpInverse(startEpoch.birthOps[k], px, py, tmp);
            px = tmp[0]; py = tmp[1];
          }
          if (startEpoch.hasBirthGrid) {
            this._sampleGrid(startEpoch, px, py, tmp, true);
            px += tmp[0];
            py += tmp[1];
          }
          this._traceBack(px, py, bestHi - 1, targetEpoch, c);
        } else {
          this._traceBack(x, y, curEpochIdx, targetEpoch, c);
        }
        epochCoords.set(targetEpoch, c);
      }
      return c;
    };

    const list = this.primitives;
    const hits = all ? [] : null;
    let liftedAbove = false;
    let clearedAbove = false;
    const nTmp = withDetails ? [0, 0] : null;

    for (let k = list.length - 1; k >= 0; k--) {
      const p = list[k];
      if (frozenOnly && !p.frozen) continue;
      if (skipIds && skipIds.has(p.id)) continue;
      const [X, Y] = coordsAt(p.birthEpochIdx, p);
      const accel = this._buildEpochAccel(p.birthEpochIdx);
      if (accel && accel.prims.length >= 4 && !p.frozen) {
        const wx = tiled ? wrapX(X, Y, W, H, offset) : X;
        const wy = tiled ? wrapY(X, Y, W, H, offset) : Y;
        const cc = Math.floor((wx + W / 2) / accel.hx);
        const rr = Math.floor((wy + H / 2) / accel.hy);
        if (cc >= 0 && cc < accel.nx && rr >= 0 && rr < accel.ny) {
          if (!accel.buckets[rr * accel.nx + cc].includes(p)) continue;
        }
      }
      const d = this._evalPrimAt(p, X, Y, nTmp, 0);
      if (!(d <= 0)) continue;

      if (p.kind === 'liftHole') { liftedAbove = true; continue; }
      if (p.kind === 'clear' || p.kind === 'clearCell' || p.kind === 'stormontHoles') {
        clearedAbove = true;
        continue;
      }
      if (!p.frozen && (liftedAbove || clearedAbove)) {
        continue;
      }
      if (all) {
        hits.push(withDetails ? { prim: p, X, Y, distBirth: d, nx: nTmp[0], ny: nTmp[1] } : p);
        continue;
      }
      return withDetails ? { prim: p, X, Y, distBirth: d, nx: nTmp[0], ny: nTmp[1] } : p;
    }
    return all ? hits : null;
  }

  shapeAt(x, y, { frozen = false } = {}) {
    const hit = this._sampleHit(x, y, { frozenOnly: frozen });
    return hit ? [hit] : null;
  }

  shapesAt(x, y, { frozen = false, one = false } = {}) {
    if (one) {
      const s = this.shapeAt(x, y, { frozen });
      return s ? [s] : [];
    }
    return this._sampleHit(x, y, { frozenOnly: frozen, all: true }).map((h) => [h]);
  }

  _markInk(marked, cols, rows, step) {
    let any = false;
    for (let row = 0; row < rows; row++) {
      const y = -this.height / 2 + row * step;
      for (let col = 0; col < cols; col++) {
        const x = -this.width / 2 + col * step;
        if (this._sampleHit(x, y)) {
          marked[row * cols + col] = 1;
          any = true;
        }
      }
    }
    return any;
  }

  // ---- Step & Paint/Print Absorption ----

  step() {
    this._releaseGates();
    // Intercept paint & print ops before Marble.step() writes them to this.polys
    const remaining = [];
    for (const op of this.pending) {
      if (op.at <= this.time + 1e-9 && (op.kind === 'paint' || op.kind === 'print')) {
        const e = this._curEpoch(true);
        const epochIdx = this.epochs.length - 1;
        if (op.kind === 'paint') {
          const n = op.outline.length / 2;
          const xy = Float64Array.from(op.outline);
          const { area } = polyAreaCentroid(xy, n);
          this._insertPrimitive({
            id: this.nextPrimId++,
            kind: 'ribbon',
            _xy: xy,
            _n: n,
            xy: EMPTY_F64,
            n: 0,
            color: op.color,
            shimmer: op.shimmer ?? 0,
            plainArea: area,
            area,
            tauSqueeze: 1,
            under: op.under || false,
            isStripe: true,
            birthEpochIdx: epochIdx,
            zOrder: this.primitives.length + 1,
            frozen: false,
          });
        } else {
          const loops = op.contours.map((c) => ({ xy: Float64Array.from(c), n: c.length / 2 }));
          let area = 0;
          for (const l of loops) area += polyAreaCentroid(l.xy, l.n).area;
          this._insertPrimitive({
            id: this.nextPrimId++,
            kind: 'print',
            _loops: loops,
            _n: loops.reduce((s, l) => s + l.n, 0),
            xy: EMPTY_F64,
            n: 0,
            color: op.color,
            shimmer: op.shimmer ?? 0,
            plainArea: area,
            area,
            tauSqueeze: 1,
            under: false,
            birthEpochIdx: epochIdx,
            zOrder: this.primitives.length + 1,
            frozen: false,
          });
        }
        e._accel = null;
      } else {
        remaining.push(op);
      }
    }
    this.pending = remaining;
    super.step();
    if (!this.busy && this._pendingFlow) this._flushPendingFlow();
    this._zSorted = null;
  }

  // ---- Directional Normal Stretch & Shading ----

  // Computes physical distance to primitive boundary in current tank coords via ||(D Phi^{-1})^T n_X||^{-1}.
  _physicalEdgeDist(x, y, hit, outNormal = null) {
    const { prim, distBirth, nx, ny } = hit;
    const curEpochIdx = this.epochs.length - 1;
    const startEpoch = prim.frozen ? prim.frozenEpochIdx : curEpochIdx;
    if (startEpoch <= prim.birthEpochIdx && !this.epochs[prim.birthEpochIdx]?.hasGrid && !this.epochs[prim.birthEpochIdx]?.postOps.length) {
      if (outNormal) { outNormal[0] = nx; outNormal[1] = ny; }
      return -distBirth; // positive distance inside edge
    }
    const eps = 0.05;
    const inv2e = 1 / (2 * eps);
    const a = [0, 0], b = [0, 0], c = [0, 0], d = [0, 0];
    this._traceBack(x + eps, y, startEpoch, prim.birthEpochIdx, a, prim.skipIntervals);
    this._traceBack(x - eps, y, startEpoch, prim.birthEpochIdx, b, prim.skipIntervals);
    this._traceBack(x, y + eps, startEpoch, prim.birthEpochIdx, c, prim.skipIntervals);
    this._traceBack(x, y - eps, startEpoch, prim.birthEpochIdx, d, prim.skipIntervals);
    const j11 = (a[0] - b[0]) * inv2e;
    const j21 = (a[1] - b[1]) * inv2e;
    const j12 = (c[0] - d[0]) * inv2e;
    const j22 = (c[1] - d[1]) * inv2e;
    // (D Phi^{-1})^T n_X
    const tx = j11 * nx + j21 * ny;
    const ty = j12 * nx + j22 * ny;
    const stretch = Math.max(1e-4, Math.hypot(tx, ty));
    if (outNormal) { outNormal[0] = tx / stretch; outNormal[1] = ty / stretch; }
    return -distBirth / stretch;
  }

  _evalPixelRGBA(x, y, bathRgb, bathAlpha) {
    const hit = this._sampleHit(x, y, { withDetails: true });
    if (!hit) return [bathRgb[0], bathRgb[1], bathRgb[2], bathAlpha];

    const { prim } = hit;
    // Keep cells separate: pull boundary inward by directional normal stretch seam
    if (this.seamsDrawn) {
      const half = this.seam / 2;
      const dPhys = this._physicalEdgeDist(x, y, hit);
      const maxCheck = prim.isStripe ? half : Math.max(half, (this.seamShare * Math.sqrt(Math.max(1, prim.area))) / 2);
      if (dPhys < maxCheck) {
        // Check if inside a merged same-colour parent or touching another shape
        const probeStep = Math.max(this.seam * 1.5, 0.5);
        const under = this._sampleHit(x, y, { skipIds: new Set([prim.id]) });
        if (under && under.id === prim.mergedParent && under.color === prim.color) {
          // Merged inside same color: no seam!
        } else if (dPhys < (under || prim.isStripe ? half : maxCheck)) {
          // Inside seam channel: show whatever lies beneath (older ink or bath)
          if (under) {
            const [r, g, b, a] = parseColor(squeezedColour(under.color, under.tauSqueeze ?? 1));
            return [
              r * a + bathRgb[0] * (1 - a),
              g * a + bathRgb[1] * (1 - a),
              b * a + bathRgb[2] * (1 - a),
              Math.max(a, bathAlpha),
            ];
          }
          return [bathRgb[0], bathRgb[1], bathRgb[2], bathAlpha];
        }
      }
    }

    const col = squeezedColour(prim.color, prim.tauSqueeze ?? 1);
    const [r, g, b, a] = parseColor(col);
    if (a < 0.999) {
      const allHits = this._sampleHit(x, y, { all: true });
      let cr = bathRgb[0], cg = bathRgb[1], cb = bathRgb[2], ca = bathAlpha;
      for (let i = allHits.length - 1; i >= 0; i--) {
        const h = allHits[i];
        const [hr, hg, hb, ha] = parseColor(squeezedColour(h.color, h.tauSqueeze ?? 1));
        cr = hr * ha + cr * (1 - ha);
        cg = hg * ha + cg * (1 - ha);
        cb = hb * ha + cb * (1 - ha);
        ca = ha + ca * (1 - ha);
      }
      return [cr, cg, cb, ca];
    }
    return [r, g, b, a];
  }

  toRGBA(scale = null) {
    const pxPerMm = scale ?? (1 / Math.max(0.5, Math.min(2, this.gridCell * 0.5)));
    const width = Math.max(1, Math.round(this.width * pxPerMm));
    const height = Math.max(1, Math.round(this.height * pxPerMm));
    const data = new Uint8ClampedArray(width * height * 4);
    const bathParsed = parseColor(this.bath);
    const bathRgb = [bathParsed[0], bathParsed[1], bathParsed[2]];
    const bathAlpha = bathParsed[3];
    for (let py = 0; py < height; py++) {
      // Y up for toRGBA (row 0 = bottom of tank, matching GridInk convention)
      const y = ((py + 0.5) / height - 0.5) * this.height;
      for (let px = 0; px < width; px++) {
        const x = ((px + 0.5) / width - 0.5) * this.width;
        const [r, g, b, a] = this._evalPixelRGBA(x, y, bathRgb, bathAlpha);
        const q = (py * width + px) * 4;
        data[q] = r * 255;
        data[q + 1] = g * 255;
        data[q + 2] = b * 255;
        data[q + 3] = a * 255;
      }
    }
    return { data, width, height };
  }

  draw(ctx, pxPerMm) {
    const w = Math.max(1, Math.round(this.width * pxPerMm));
    const h = Math.max(1, Math.round(this.height * pxPerMm));
    const data = new Uint8ClampedArray(w * h * 4);
    const bathParsed = parseColor(this.bath);
    const bathRgb = [bathParsed[0], bathParsed[1], bathParsed[2]];
    const bathAlpha = bathParsed[3];
    for (let py = 0; py < h; py++) {
      // Canvas Y down: row 0 is top of tank (+H/2)
      const y = (0.5 - (py + 0.5) / h) * this.height;
      for (let px = 0; px < w; px++) {
        const x = ((px + 0.5) / w - 0.5) * this.width;
        const [r, g, b, a] = this._evalPixelRGBA(x, y, bathRgb, bathAlpha);
        const q = (py * w + px) * 4;
        data[q] = r * 255;
        data[q + 1] = g * 255;
        data[q + 2] = b * 255;
        data[q + 3] = a * 255;
      }
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    if (typeof ImageData !== 'undefined') {
      const canvas = this._drawCanvas?.width === w && this._drawCanvas?.height === h
        ? this._drawCanvas
        : (this._drawCanvas = Object.assign(document.createElement('canvas'), { width: w, height: h }));
      canvas.getContext('2d').putImageData(new ImageData(data, w, h), 0, 0);
      ctx.drawImage(canvas, 0, 0, ctx.canvas.width, ctx.canvas.height);
    }
    ctx.restore();
  }

  toSVG() {
    const { width: w, height: h } = this;
    let body = '';
    if (typeof document !== 'undefined') {
      const scale = Math.min(2, 800 / Math.max(w, h));
      const cw = Math.round(w * scale), ch = Math.round(h * scale);
      const canvas = Object.assign(document.createElement('canvas'), { width: cw, height: ch });
      this.draw(canvas.getContext('2d'), scale);
      body = `<image x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" href="${canvas.toDataURL()}"/>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-w / 2} ${-h / 2} ${w} ${h}" width="${w}mm" height="${h}mm">`
      + `<rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="${this.bath}"/>${body}</svg>`;
  }

  async printInk(width, height, options = {}, onProgress = () => {}) {
    const o = { ...PRINT_DEFAULTS, ...options };
    const paper = parseColor(o.paper).slice(0, 3);
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const noise = makePeriodicNoise(this.seed ?? 1, this.width, this.height, tiled, offset);
    const smooth = Math.max(1, Math.round(o.smooth ?? 2));
    const lookCache = new Map();
    const getLook = (prim) => {
      let look = lookCache.get(prim.id);
      if (look) return look;
      const [r, g, b, a] = parseColor(prim.color);
      const thickness = (prim.plainArea && prim.area > 0 ? Math.min(4, prim.plainArea / prim.area) : 1) * tintOf(prim.tauSqueeze ?? 1);
      const strength = (1 - o.paleness) + o.paleness * Math.sqrt(thickness);
      const absorb = [r, g, b].map((v, i) => {
        const seenThrough = Math.max(0.004, v * a + paper[i] * (1 - a));
        return -Math.log(Math.min(1, seenThrough / Math.max(paper[i], 0.004)));
      });
      const tint = [r, g, b];
      look = { absorb, tint, strength, lighter: tint.some((v, i) => v > paper[i]) };
      lookCache.set(prim.id, look);
      return look;
    };

    let spanish = null;
    if (o.spanish) {
      const sp = o.spanish;
      const { ux, uy, wavelength } = spanishWave(width, height, sp, tiled ? { offset } : null);
      const sMap = spanishMap({
        wavelength,
        along: Math.max(0, Math.min(1, sp.strength ?? 0.6)) * (0.95 * wavelength) / Math.PI,
        across: Math.max(0, sp.creases ?? 0) * wavelength * 0.5,
      });
      spanish = { ux, uy, sMap };
    }

    const data = new Uint8ClampedArray(width * height * 4);
    const samples = smooth * smooth;
    const W = this.width, H = this.height;
    const rimReach = Math.max(1e-6, o.rimWidth);

    const shadeSample = (sxPx, syPx, out) => {
      const mxPx = o.mirror ? width - sxPx : sxPx;
      const paperXMm = (sxPx / width) * W;
      const paperYMm = (syPx / height) * H;
      const fibre = 1 + (noise(paperXMm * 7, paperYMm * 7) - 0.5) * o.grain * 2;
      let gamma = 1;
      let tx, ty;
      if (spanish) {
        const p = mxPx * spanish.ux + syPx * spanish.uy;
        const q = -mxPx * spanish.uy + syPx * spanish.ux;
        const [a, b, g] = spanish.sMap(p, q);
        gamma = g;
        const fx = a * spanish.ux - b * spanish.uy;
        const fy = a * spanish.uy + b * spanish.ux;
        let rx = (fx / width - 0.5) * W;
        let ry = (0.5 - fy / height) * H;
        if (tiled) {
          const wx = wrapX(rx, ry, W, H, offset);
          const wy = wrapY(rx, ry, W, H, offset);
          rx = wx;
          ry = wy;
        }
        tx = rx;
        ty = ry;
      } else {
        tx = (mxPx / width - 0.5) * W;
        ty = (0.5 - syPx / height) * H;
      }

      const fx = tx + W / 2;
      const fy = H / 2 - ty;
      const hit = this._sampleHit(tx, ty, { withDetails: true });
      if (!hit) {
        out[0] += paper[0] * fibre;
        out[1] += paper[1] * fibre;
        out[2] += paper[2] * fibre;
        return;
      }
      const { prim } = hit;
      let dPhys = null;
      const tankNormal = [0, 0];
      if (this.seamsDrawn || o.rim) {
        dPhys = this._physicalEdgeDist(tx, ty, hit, tankNormal);
      }
      if (this.seamsDrawn) {
        const half = this.seam / 2;
        const maxCheck = prim.isStripe ? half : Math.max(half, (this.seamShare * Math.sqrt(Math.max(1, prim.area))) / 2);
        if (dPhys < maxCheck) {
          const under = this._sampleHit(tx, ty, { skipIds: new Set([prim.id]) });
          if (!(under && under.id === prim.mergedParent && under.color === prim.color)) {
            if (dPhys < (under || prim.isStripe ? half : maxCheck)) {
              if (!under) {
                out[0] += paper[0] * fibre;
                out[1] += paper[1] * fibre;
                out[2] += paper[2] * fibre;
                return;
              }
              const lookU = getLook(under);
              const sU = lookU.strength * (1 + (noise(fx, fy) - 0.5) * o.mottle * 2) * Math.sqrt(Math.max(0.05, gamma));
              for (let c = 0; c < 3; c++) {
                const v = lookU.lighter ? paper[c] + (lookU.tint[c] - paper[c]) * Math.min(1, sU) : paper[c] * Math.exp(-lookU.absorb[c] * sU);
                out[c] += v * fibre;
              }
              return;
            }
          }
        }
      }

      const look = getLook(prim);
      let s = look.strength * (1 + (noise(fx, fy) - 0.5) * o.mottle * 2);
      if (o.rim && dPhys !== null) {
        // Suppress false rim between two touching regions of the same colour
        let sameNeighbor = false;
        if (dPhys < rimReach * 3 && !this.seamsDrawn) {
          const probeDist = Math.max(0.25, dPhys + 0.35);
          const px = tx + tankNormal[0] * probeDist;
          const py = ty + tankNormal[1] * probeDist;
          const adj = this._sampleHit(px, py);
          if (adj && adj.color === prim.color) sameNeighbor = true;
        }
        if (!sameNeighbor) s *= 1 + o.rim * Math.exp(-Math.max(0, dPhys) / rimReach);
      }
      s *= Math.sqrt(Math.max(0.05, gamma));
      for (let c = 0; c < 3; c++) {
        const v = look.lighter ? paper[c] + (look.tint[c] - paper[c]) * Math.min(1, s) : paper[c] * Math.exp(-look.absorb[c] * s);
        out[c] += v * fibre;
      }
    };

    const out = [0, 0, 0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        out[0] = out[1] = out[2] = 0;
        for (let j = 0; j < smooth; j++) {
          const sy = y + (j + 0.5) / smooth;
          for (let k = 0; k < smooth; k++) {
            const sx = x + (k + 0.5) / smooth;
            shadeSample(sx, sy, out);
          }
        }
        const q = (y * width + x) * 4;
        data[q] = (out[0] / samples) * 255;
        data[q + 1] = (out[1] / samples) * 255;
        data[q + 2] = (out[2] / samples) * 255;
        data[q + 3] = 255;
      }
      if (y % 64 === 63) {
        if (typeof onProgress === 'function') onProgress((y + 1) / height * (o.soft > 0 ? 0.95 : 1));
        await new Promise((resolve) => setTimeout(resolve));
      }
    }

    if (o.soft > 0) {
      const radius = Math.max(1, Math.round(((o.soft * width) / W) / 2));
      const soft = periodicBlur(data, width, height, radius, tiled, offset);
      for (let y = 0; y < height; y++) {
        const pyMm = ((y + 0.5) / height) * H;
        for (let x = 0; x < width; x++) {
          const pxMm = ((x + 0.5) / width) * W;
          const m = Math.min(1, Math.max(0, (noise(pxMm, pyMm) - 0.3) / 0.35));
          const q = (y * width + x) * 4;
          for (let c = 0; c < 3; c++) data[q + c] += (soft[q + c] - data[q + c]) * m;
        }
      }
    }
    if (typeof onProgress === 'function') onProgress(1);
    return { width, height, data };
  }
}
