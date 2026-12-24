// Marangoni Fluid (CPU core & headless reference solver):
//
// Unified Helmholtz–Hodge fluid + finite-depth Marangoni surfactant engine:
//   u_s = u_inc + u_M,   div(u_inc) = 0,   curl(u_M) = 0
//
// 1. Bath momentum (2D spectral Navier–Stokes vorticity-streamfunction):
//    w_t + (u_inc · grad) w = nu lap w - lambda_0 w + curl(f_tool)
//    lambda_0 = max(flowFriction, pi^2 * nu / (4 H^2)),   H = 20 mm
//    Exact spectral viscous + Rayleigh floor-drag integration + clamped Catmull–Rom advection.
//
// 2. Exact finite-depth Marangoni velocity in the SAME 2D FFT pipeline:
//    u_M = -grad(phi_M),   phi_M_hat(k) = M(|k|) Pi_hat(k)
//    M(k) = K_scale * [sinh^2(kH) - (kH)^2] / [eta_eff * k * (sinh(2kH) - 2kH)]
//    with Taylor series for kH < 0.05 and asymptotic 1/(2 eta_eff k) for kH > 15.
//
// 3. O(1) 3-channel positivity-preserving FVM:
//    Tracks (Gamma_ink, G_weighted, Gamma_clear) across adaptive CFL substeps with
//    van Leer MUSCL reconstruction and symmetric Zalesak outflow limiting (Gamma >= 0,
//    machine-precision mass conservation, zero Gibbs ringing, stable at 10x+ overfill).
//
// 4. Cohesive-arrest shifted-Volmer EOS (plus optional linear EOS for analytical benchmarks):
//    Pi(Gamma, G) = max(0, G/(1 - min(phi, 0.95)) + knee(phi) - Pi_0), Pi_0 = 1/(1 - 1/Gamma_max)
//    Arrests isolated gall=1 drops cleanly at diameter 2*sqrt(A_eq/pi) matching Classic.
//
// 5. All 5 boundary conditions on one power-of-2 Stockham 2D FFT pipeline:
//    Straight [nx, ny], Brick [nx, 2*ny], Half-drop [2*nx, ny],
//    Walled [2*nx, 2*ny] (odd mirror for w/psi; even mirror for Pi/phi_M),
//    Open [nx, ny] padded by openMargin with smooth outer vorticity sponge.

import {
  ensureFaceConnected,
  analyzeObstacleMask,
  buildObstacleSolver,
  greenPeriodicLookup,
  greenWalledLookup,
  computeToolCorrection,
  computeDropObstacleCorrection,
  gridIdx,
} from './obstacles.js';
import {
  Marble, paintThinness, shellTints,
  THIN_NEUTRAL, WEAVE_POINTS, WEAVE_SHAPES,
} from './engine.js';
import { wrap, wrapX, wrapY, doubled, tileCell, tileTap, latticeShifts, texturePeriod, makeTileField } from './tile.js';
import { makeAir } from './air.js';
import { heartOutline } from './heartshape.js';
import { paintColour, tintOf } from './tint.js';
import { PRINT_DEFAULTS } from './print.js';
import { spanishMap, spanishWave } from './paper.js';
import { PIN_CAP_EPS, implicitPinDrag, computePinAlphas, computePinBetas } from './pincap.js';

const DEG = Math.PI / 180;
const TAU = 2 * Math.PI;

export const FILM_ALPHA = 0.2;
export const SMALL_PUSH = 0.02;

const DEFAULT_BATH_DEPTH = 20; // mm
const DEFAULT_GAMMA_MAX = 4.0;
const GAMMA_EQ = 1.0;
const PHI_KNEE = 0.95;
const K_FLOOR = 0.05;
const DEFAULT_K_SCALE = 22000;
const DEFAULT_FLOW_FRICTION = 0;
const DEFAULT_FLOW_COAST = 30;
const FLOW_CALM = 0.35; // mm/s
const MARANGONI_CALM = 0.6; // mm/s
const LONGEST_SPREAD = 8; // s
const VOLMER_SPEED_CAP = 900; // mm/s smooth physical surge limit (CFL-safe in <= 12 substeps)
export const HOLES_CLOSE = 0.6;
const TOOL_GRIP = 0.6;
const REANCHOR_FROB = 4.0;
const REANCHOR_TICKS = 25;
const FLOW_CHAIN_MAX = 12;
const GAMMA_VIS = 0.08;
const FEEDS_FLOW = new Set(['stir', 'vortex', 'jiggle', 'wriggle', 'air']);

const cubHermite = (p0, p1, p2, p3, t, a = -0.53) => {
  const t2 = t * t;
  const t3 = t2 * t;
  return (a * t3 - 2 * a * t2 + a * t) * p0
    + ((a + 2) * t3 - (a + 3) * t2 + 1) * p1
    + (-(a + 2) * t3 + (2 * a + 3) * t2 - a * t) * p2
    + (-a * t3 + a * t2) * p3;
};
const mod = (a, n) => ((a % n) + n) % n;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const plainAreaOf = (quantity, film) => (quantity * 1000) / film;

function nearestPow2(v, lo = 16, hi = 256) {
  const p = 1 << Math.ceil(Math.log2(Math.max(lo, Math.min(hi, v))) - 1e-6);
  return Math.max(lo, Math.min(hi, p));
}

export function parseColor(css) {
  if (!css || css === 'clear' || css === 'none') return [0, 0, 0, 0];
  const hex = /^#([0-9a-f]{3,8})$/i.exec(css)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex;
    const v = (i) => parseInt(full.slice(i, i + 2), 16) / 255;
    return [v(0), v(2), v(4), full.length >= 8 ? v(6) : 1];
  }
  const rgba = /^rgba?\(([^)]+)\)$/i.exec(css);
  if (rgba) {
    const [r, g, b, a = 1] = rgba[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    return [(r ?? 0) / 255, (g ?? 0) / 255, (b ?? 0) / 255, a];
  }
  if (typeof document !== 'undefined') {
    const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
  }
  return [31 / 255, 78 / 255, 121 / 255, 1];
}

export function parseColorRGBA(css) {
  const [r, g, b, a] = parseColor(css);
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), Math.round(a * 255)];
}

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

function cubicCatmull(p0, p1, p2, p3, t) {
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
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

function vanLeerLimiter(r) {
  return r > 0 ? (2 * r) / (1 + r) : 0;
}

function pointInFlatPoly(px, py, pts) {
  let inside = false;
  const n = pts.length / 2;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ay = pts[k * 2 + 1], by = pts[i * 2 + 1];
    if ((ay > py) !== (by > py) && px < pts[k * 2] + ((py - ay) * (pts[i * 2] - pts[k * 2])) / (by - ay)) {
      inside = !inside;
    }
  }
  return inside;
}

// Exact finite-depth Marangoni mobility multiplier M(k) with smooth small-kH Taylor
// and large-kH asymptotic branches (prevents float32 sinh overflow).
export function exactMarangoniMobility(k, H, etaEff, KScale = 1) {
  if (!(k > 0) || !(etaEff > 0)) return 0;
  const x = k * H;
  if (x < 0.05) {
    const x2 = x * x;
    return KScale * (H / (4 * etaEff)) * (1 - (2 / 15) * x2 + (46 / 4725) * x2 * x2);
  }
  if (x <= 15) {
    const sh = Math.sinh(x);
    const sh2 = Math.sinh(2 * x);
    return KScale * (sh * sh - x * x) / (etaEff * k * (sh2 - 2 * x));
  }
  return KScale / (2 * etaEff * k);
}

export const DROP_SHAPE_ANGLES = 64;

/**
 * Scales infinite-reach radial pushes on a torus by k = -ln(1 - x) / x
 * so the opened hole area matches the drop area despite the uniform torus sink.
 */
export function torusBatchScale(pushes, W, H) {
  let sumInfArea = 0;
  for (let i = 0; i < pushes.length; i++) {
    const p = pushes[i];
    if (!Number.isFinite(p[3]) && p[2] > 0) sumInfArea += Math.PI * p[2];
  }
  if (!(sumInfArea > 0)) return 1;
  const xEff = Math.min(sumInfArea / (W * H), 0.90);
  return xEff > 1e-6 ? -Math.log(1 - xEff) / xEff : 1 + 0.5 * xEff;
}

/**
 * Shared substep count for radial-push batches across CPU Fluid and WebGL2 FluidGL.
 */
export function computeRadialSteps(pushes, W, H, tiled, kScale, offset = null) {
  const sCap = (0.07 * Math.min(W, H)) ** 2;
  let maxInfS = 0;
  let sumS = 0;
  let maxPairRatio = 0;
  const n = pushes.length;
  for (let i = 0; i < n; i++) {
    const p = pushes[i];
    if (p[2] > 0) {
      const isInf = tiled && !Number.isFinite(p[3]);
      const sEff = isInf ? p[2] * kScale : p[2];
      sumS += sEff;
      if (isInf && sEff > maxInfS) maxInfS = sEff;
    }
  }
  if (n > 1 && n <= 64) {
    for (let i = 0; i < n; i++) {
      const pi = pushes[i];
      if (!(pi[2] > 0)) continue;
      const isInfI = tiled && !Number.isFinite(pi[3]);
      const sI = isInfI ? pi[2] * kScale : pi[2];
      for (let j = i + 1; j < n; j++) {
        const pj = pushes[j];
        if (!(pj[2] > 0)) continue;
        const isInfJ = tiled && !Number.isFinite(pj[3]);
        const sJ = isInfJ ? pj[2] * kScale : pj[2];
        const dx = tiled ? wrapX(pi[0] - pj[0], pi[1] - pj[1], W, H, offset) : pi[0] - pj[0];
        const dy = tiled ? wrapY(pi[0] - pj[0], pi[1] - pj[1], W, H, offset) : pi[1] - pj[1];
        const d2 = dx * dx + dy * dy;
        if (!isInfI && !isInfJ) {
          const maxReach = Math.max(pi[3], pj[3]);
          if (d2 >= maxReach * maxReach) continue;
        }
        const ratio = (sI + sJ) / Math.max(1, d2);
        if (ratio > maxPairRatio) maxPairRatio = ratio;
      }
    }
  }
  if (!(maxInfS > 0 || (n > 1 && sumS * 0.5 > sCap) || maxPairRatio > 0.35)) return 1;
  return Math.max(1, Math.min(64, Math.ceil(Math.max(
    maxInfS / sCap,
    n > 1 ? (sumS * 0.5) / sCap : 0,
    maxPairRatio / 0.35,
  ))));
}

/**
 * Builds the substep radial-push map shared by CPU flow inversion and pushed-hole contour tracing.
 */
export function makePeriodicRadialStepFn(pushes, W, H, tiled, offset, tileField, kScale, steps) {
  const invN = 1 / steps;
  const minSide = Math.min(W, H);
  const tileMaxReach = tiled ? 0.48 * minSide : Infinity;
  const r0 = 0.25 * minSide;
  const r1 = 0.45 * minSide;
  const r0sq = r0 * r0;
  const r1sq = r1 * r1;
  const corr = [0, 0];
  return (x, y, out, skipIdx = -1) => {
    let nx = x, ny = y;
    for (let k = 0; k < pushes.length; k++) {
      if (k === skipIdx) continue;
      const [cx, cy, s, reach] = pushes[k];
      const finiteReach = Number.isFinite(reach);
      const sEff = tiled && !finiteReach && s > 0 ? s * kScale : s;
      const ds = sEff * invN;
      const dx = tiled ? wrapX(x - cx, y - cy, W, H, offset) : x - cx;
      const dy = tiled ? wrapY(x - cx, y - cy, W, H, offset) : y - cy;
      const effReach = finiteReach ? Math.min(reach, tileMaxReach) : Infinity;
      const r2 = dx * dx + dy * dy;
      if (finiteReach && r2 >= effReach * effReach) continue;
      if (r2 < 1e-12) {
        nx += Math.sqrt(Math.max(0, ds));
      } else if (tiled && !finiteReach) {
        const fLin = ds / (2 * r2);
        let f = fLin;
        if (r2 < r1sq) {
          const fEx = Math.sqrt(Math.max(0, 1 + ds / r2)) - 1;
          if (r2 <= r0sq) {
            f = fEx;
          } else {
            const u = (Math.sqrt(r2) - r0) / (r1 - r0);
            const w = Math.cos(u * (Math.PI / 2)) ** 2;
            f = fLin + (fEx - fLin) * w;
          }
        }
        nx += dx * f;
        ny += dy * f;
      } else {
        let f = Math.sqrt(Math.max(0, 1 + ds / r2)) - 1;
        if (finiteReach) {
          const r = Math.sqrt(r2);
          const half = 0.5 * effReach;
          if (r > half) f *= Math.cos(((r - half) / half) * (Math.PI / 2)) ** 2;
        }
        nx += dx * f;
        ny += dy * f;
      }
      if (!finiteReach && tileField) {
        tileField.correction(dx, dy, corr);
        nx += Math.PI * ds * corr[0];
        ny += Math.PI * ds * corr[1];
      }
    }
    out[0] = nx; out[1] = ny;
  };
}

function invSingleRadial(dx, dy, ds, effReach, tiled, minS) {
  const r2 = dx * dx + dy * dy;
  if (!(ds > 0) || r2 < 1e-24) return [0, 0];
  const rp = Math.sqrt(r2);
  if (effReach > 0 && rp >= effReach) return [dx, dy];
  if (rp <= Math.sqrt(ds)) return [0, 0];

  let rBack;
  if (tiled && effReach <= 0) {
    const r0 = 0.25 * minS;
    const r1 = 0.45 * minS;
    const rp0 = Math.sqrt(r0 * r0 + ds);
    const rp1 = r1 + ds / (2 * r1);
    if (rp <= rp0) {
      rBack = Math.sqrt(Math.max(0, r2 - ds));
    } else if (rp >= rp1) {
      rBack = 0.5 * (rp + Math.sqrt(Math.max(0, r2 - 2 * ds)));
    } else {
      rBack = Math.max(r0, Math.sqrt(Math.max(0, r2 - ds)));
      for (let it = 0; it < 4; it++) {
        const u = (rBack - r0) / (r1 - r0);
        const w = Math.cos(u * (Math.PI / 2)) ** 2;
        const rB2 = rBack * rBack;
        const fLin = ds / (2 * rB2);
        const fEx = Math.sqrt(1 + ds / rB2) - 1;
        const fwd = rBack * (1 + fLin + (fEx - fLin) * w);
        rBack = Math.max(r0, Math.min(r1, rBack + (rp - fwd)));
      }
    }
  } else {
    const half = effReach > 0 ? 0.5 * effReach : Infinity;
    const rpHalf = Number.isFinite(half) ? Math.sqrt(half * half + ds) : Infinity;
    if (rp <= rpHalf) {
      rBack = Math.sqrt(Math.max(0, r2 - ds));
    } else {
      rBack = Math.max(half, Math.sqrt(Math.max(0, r2 - ds)));
      for (let it = 0; it < 4; it++) {
        const cf = Math.cos(((rBack - half) / half) * (Math.PI / 2));
        const f = (Math.sqrt(1 + ds / (rBack * rBack)) - 1) * cf * cf;
        const fwd = rBack * (1 + f);
        rBack = Math.max(half, Math.min(effReach, rBack + (rp - fwd)));
      }
    }
  }
  const sc = rBack / rp;
  return [dx * sc, dy * sc];
}

/**
 * Exact singular-core backward inverse of makePeriodicRadialStepFn.
 * Analytically inverts the dominant radial push so points inside r < rLand map to the drop center
 * instead of diverging across zero under Picard fixed-point iteration.
 */
export function makeRadialInverseFn(pushes, W, H, tiled, offset, tileField, kScale, steps) {
  const invN = 1 / steps;
  const minS = Math.min(W, H);
  const tileMaxReach = tiled ? 0.48 * minS : Infinity;
  const r0 = 0.25 * minS;
  const r1 = 0.45 * minS;
  const r0sq = r0 * r0;
  const r1sq = r1 * r1;
  const corr = [0, 0];
  const disp = [0, 0];
  const n = pushes.length;

  const evalOtherDisp = (px, py, skipRadialIdx, out) => {
    let ox = 0, oy = 0;
    for (let k = 0; k < n; k++) {
      const [cx, cy, s, reach] = pushes[k];
      const finiteReach = Number.isFinite(reach);
      const sEff = tiled && !finiteReach && s > 0 ? s * kScale : s;
      const ds = sEff * invN;
      if (!(ds > 0)) continue;
      const dx = tiled ? wrapX(px - cx, py - cy, W, H, offset) : px - cx;
      const dy = tiled ? wrapY(px - cx, py - cy, W, H, offset) : py - cy;
      const effReach = finiteReach ? Math.min(reach, tileMaxReach) : -1;
      const r2 = dx * dx + dy * dy;
      if (effReach > 0 && r2 >= effReach * effReach) continue;
      if (k !== skipRadialIdx) {
        if (r2 < 1e-12) {
          ox += Math.sqrt(ds);
        } else if (tiled && effReach <= 0) {
          const fLin = ds / (2 * r2);
          let f = fLin;
          if (r2 < r1sq) {
            const fEx = Math.sqrt(1 + ds / r2) - 1;
            if (r2 <= r0sq) {
              f = fEx;
            } else {
              const u = (Math.sqrt(r2) - r0) / (r1 - r0);
              const w = Math.cos(u * (Math.PI / 2)) ** 2;
              f = fLin + (fEx - fLin) * w;
            }
          }
          ox += dx * f;
          oy += dy * f;
        } else {
          let f = Math.sqrt(1 + ds / r2) - 1;
          if (effReach > 0) {
            const r = Math.sqrt(r2);
            const half = 0.5 * effReach;
            if (r > half) f *= Math.cos(((r - half) / half) * (Math.PI / 2)) ** 2;
          }
          ox += dx * f;
          oy += dy * f;
        }
      }
      if (!finiteReach && tileField) {
        tileField.correction(dx, dy, corr);
        ox += Math.PI * ds * corr[0];
        oy += Math.PI * ds * corr[1];
      }
    }
    out[0] = ox; out[1] = oy;
  };

  return (x, y, out) => {
    let bx = x, by = y;
    for (let st = 0; st < steps; st++) {
      let kStar = -1, bestScore = 0;
      for (let k = 0; k < n; k++) {
        const [cx, cy, s, reach] = pushes[k];
        const finiteReach = Number.isFinite(reach);
        const sEff = tiled && !finiteReach && s > 0 ? s * kScale : s;
        const ds = sEff * invN;
        if (!(ds > 0)) continue;
        const dx = tiled ? wrapX(bx - cx, by - cy, W, H, offset) : bx - cx;
        const dy = tiled ? wrapY(bx - cx, by - cy, W, H, offset) : by - cy;
        const effReach = finiteReach ? Math.min(reach, tileMaxReach) : -1;
        const r2 = dx * dx + dy * dy;
        if (effReach > 0 && r2 >= effReach * effReach) continue;
        const sc = ds / Math.max(1e-6, r2);
        if (sc > bestScore) { bestScore = sc; kStar = k; }
      }
      if (kStar < 0) continue;

      if (bestScore <= 0.04) {
        let qx = bx, qy = by;
        for (let it = 0; it < 4; it++) {
          evalOtherDisp(qx, qy, -1, disp);
          const nqx = bx - disp[0], nqy = by - disp[1];
          const ex = tiled ? wrapX(nqx - qx, nqy - qy, W, H, offset) : nqx - qx;
          const ey = tiled ? wrapY(nqx - qx, nqy - qy, W, H, offset) : nqy - qy;
          qx = nqx; qy = nqy;
          if (ex * ex + ey * ey < 1e-8) break;
        }
        bx = qx; by = qy;
        continue;
      }

      const [cx, cy, s, reach] = pushes[kStar];
      const finiteReach = Number.isFinite(reach);
      const sEff = tiled && !finiteReach && s > 0 ? s * kScale : s;
      const ds = sEff * invN;
      const effReach = finiteReach ? Math.min(reach, tileMaxReach) : -1;

      const dx0 = tiled ? wrapX(bx - cx, by - cy, W, H, offset) : bx - cx;
      const dy0 = tiled ? wrapY(bx - cx, by - cy, W, H, offset) : by - cy;
      const [rx0, ry0] = invSingleRadial(dx0, dy0, ds, effReach, tiled, minS);
      let qx = bx + (rx0 - dx0), qy = by + (ry0 - dy0);

      if (n > 1 || (!finiteReach && tileField)) {
        for (let it = 0; it < 4; it++) {
          evalOtherDisp(qx, qy, kStar, disp);
          const tx = tiled ? wrapX(bx - disp[0] - cx, by - disp[1] - cy, W, H, offset) : bx - disp[0] - cx;
          const ty = tiled ? wrapY(bx - disp[0] - cx, by - disp[1] - cy, W, H, offset) : by - disp[1] - cy;
          const [rx, ry] = invSingleRadial(tx, ty, ds, effReach, tiled, minS);
          const nqx = bx - disp[0] + (rx - tx), nqy = by - disp[1] + (ry - ty);
          const ex = tiled ? wrapX(nqx - qx, nqy - qy, W, H, offset) : nqx - qx;
          const ey = tiled ? wrapY(nqx - qx, nqy - qy, W, H, offset) : nqy - qy;
          qx = nqx; qy = nqy;
          if (ex * ex + ey * ey < 1e-8) break;
        }
      }
      bx = qx; by = qy;
    }
    out[0] = bx; out[1] = by;
    return out;
  };
}

/**
 * Traces the pushed hole boundary r(angle) for each periodic landing drop so stamps fit the oval hole.
 */
export function computePushedHoleShapes(pushes, specs, W, H, offset, tileField, kScale, steps, tiled = true) {
  const stepFn = makePeriodicRadialStepFn(pushes, W, H, tiled, offset, tileField, kScale, steps);
  const M = DROP_SHAPE_ANGLES;
  const out = [0, 0];
  const ptsX = new Float64Array(M);
  const ptsY = new Float64Array(M);
  const pts = new Array(M);
  for (let sIdx = 0; sIdx < specs.length; sIdx++) {
    const s = specs[sIdx];
    if (!s.pushHost || !(s.rLand > 0)) continue;
    const rInit = Math.max(0.05, 1e-3 * s.rLand);
    let sx = 0, sy = 0;
    for (let a = 0; a < M; a++) {
      const th = (a * TAU) / M;
      let px = s.cx + rInit * Math.cos(th);
      let py = s.cy + rInit * Math.sin(th);
      for (let st = 0; st < steps; st++) {
        stepFn(px, py, out);
        px = out[0];
        py = out[1];
      }
      ptsX[a] = px;
      ptsY[a] = py;
      sx += px;
      sy += py;
    }
    const cxH = sx / M;
    const cyH = sy / M;
    let rMax = 0;
    for (let a = 0; a < M; a++) {
      const dx = ptsX[a] - cxH;
      const dy = ptsY[a] - cyH;
      let ang = Math.atan2(dy, dx);
      if (ang < 0) ang += TAU;
      const r = Math.hypot(dx, dy);
      if (r > rMax) rMax = r;
      pts[a] = [ang, r];
    }
    pts.sort((u, v) => u[0] - v[0]);
    const prof = new Float32Array(M);
    const firstAng = pts[0][0];
    const lastAng = pts[M - 1][0];
    for (let k = 0; k < M; k++) {
      const th = (k * TAU) / M;
      if (th <= firstAng) {
        const span = firstAng - (lastAng - TAU);
        const t = span > 1e-12 ? (th - (lastAng - TAU)) / span : 0;
        prof[k] = pts[M - 1][1] * (1 - t) + pts[0][1] * t;
      } else if (th >= lastAng) {
        const span = (firstAng + TAU) - lastAng;
        const t = span > 1e-12 ? (th - lastAng) / span : 0;
        prof[k] = pts[M - 1][1] * (1 - t) + pts[0][1] * t;
      } else {
        let lo = 0, hi = M - 1;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (pts[mid][0] <= th) lo = mid;
          else hi = mid;
        }
        const span = pts[hi][0] - pts[lo][0];
        const t = span > 1e-12 ? (th - pts[lo][0]) / span : 0;
        prof[k] = pts[lo][1] * (1 - t) + pts[hi][1] * t;
      }
    }
    s.rProfile = prof;
    s.rMax = Math.max(s.rLand, rMax);
    s.stampCx = tiled ? wrapX(cxH, cyH, W, H, offset) : cxH;
    s.stampCy = tiled ? wrapY(cxH, cyH, W, H, offset) : cyH;
  }
}

/**
 * Evaluates a periodic 64-bin polar radius profile at offset (dx, dy).
 */
export function sampleDropProfile(rProfile, dx, dy, fallbackR) {
  if (!rProfile) return fallbackR;
  if (dx === 0 && dy === 0) return rProfile[0];
  let ang = Math.atan2(dy, dx);
  if (ang < 0) ang += TAU;
  const M = rProfile.length;
  const f = (ang * M) / TAU;
  const i0 = Math.floor(f) % M;
  const i1 = (i0 + 1) % M;
  const t = f - Math.floor(f);
  return rProfile[i0] * (1 - t) + rProfile[i1] * t;
}

// Radix-2 Stockham 1D FFT plan for power-of-2 length N.
function make1DFFT(N) {
  const stages = Math.round(Math.log2(N));
  const cosFwd = new Float64Array(N);
  const sinFwd = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const a = (TAU * i) / N;
    cosFwd[i] = Math.cos(a);
    sinFwd[i] = -Math.sin(a);
  }
  return { N, stages, cosFwd, sinFwd };
}

// Runs 2D Stockham FFT on interleaved/split (re, im) buffers of power-of-2 size (fx, fy).
export function fft2Pow2(plan, re, im, inverse = false) {
  const { fx, fy, px, py, tmpRe, tmpIm } = plan;
  const dir = inverse ? -1 : 1;
  const run1D = (plan1D, getOff, stride, count) => {
    const { N, stages, cosFwd, sinFwd } = plan1D;
    const halfN = N >> 1;
    let inRe = re, inIm = im, outRe = tmpRe, outIm = tmpIm;
    for (let s = 0; s < stages; s++) {
      const sub = 1 << s;
      const twoSub = sub << 1;
      const step = N / twoSub;
      const groups = N / twoSub;
      for (let line = 0; line < count; line++) {
        const base = getOff(line);
        for (let p = 0; p < groups; p++) {
          const inA = p * sub;
          const inB = inA + halfN;
          const out0 = p * twoSub;
          const out1 = out0 + sub;
          for (let q = 0; q < sub; q++) {
            const i0 = base + (inA + q) * stride;
            const i1 = base + (inB + q) * stride;
            const o0 = base + (out0 + q) * stride;
            const o1 = base + (out1 + q) * stride;
            const w = q * step;
            const c = cosFwd[w];
            const si = dir * sinFwd[w];
            const v0r = inRe[i0], v0i = inIm[i0];
            const v1r = inRe[i1], v1i = inIm[i1];
            const tr = v1r * c - v1i * si;
            const ti = v1r * si + v1i * c;
            outRe[o0] = v0r + tr;
            outIm[o0] = v0i + ti;
            outRe[o1] = v0r - tr;
            outIm[o1] = v0i - ti;
          }
        }
      }
      [inRe, inIm, outRe, outIm] = [outRe, outIm, inRe, inIm];
    }
    if (inRe !== re) {
      for (let line = 0; line < count; line++) {
        const base = getOff(line);
        for (let k = 0; k < N; k++) {
          const idx = base + k * stride;
          re[idx] = inRe[idx];
          im[idx] = inIm[idx];
        }
      }
    }
  };
  run1D(px, (y) => y * fx, 1, fy);
  run1D(py, (x) => x, fx, fx);
  if (inverse) {
    const invN = 1 / (fx * fy);
    for (let i = 0; i < fx * fy; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

function makeFFTPlan2D(fx, fy) {
  const n = fx * fy;
  return {
    fx, fy, n,
    px: make1DFFT(fx),
    py: make1DFFT(fy),
    re: new Float64Array(n),
    im: new Float64Array(n),
    tmpRe: new Float64Array(n),
    tmpIm: new Float64Array(n),
  };
}

function makePeriodicNoise(seed, W, H, offset, tiled) {
  const size = 256;
  const table = new Float32Array(size * size);
  let s = (seed >>> 0) || 1;
  for (let i = 0; i < table.length; i++) {
    s = Math.imul(s ^ (s >>> 15), 2246822519) >>> 0;
    s = (s ^ (s >>> 13)) >>> 0;
    table[i] = s / 4294967296;
  }
  const at = (x, y, px = 0, py = 0) => {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const a = x - fx;
    const b = y - fy;
    const u = a * a * (3 - 2 * a);
    const v = b * b * (3 - 2 * b);
    const c = (i, j) => {
      if (px > 0 && py > 0) {
        let ii = i, jj = j;
        if (ii < 0 || ii >= px || jj < 0 || jj >= py) {
          if (offset === 'brick') ii -= Math.floor(jj / py) * (px >> 1);
          else if (offset === 'halfDrop') jj -= Math.floor(ii / px) * (py >> 1);
          ii = ((ii % px) + px) % px;
          jj = ((jj % py) + py) % py;
        }
        return table[((Math.imul(ii, 73856093) ^ Math.imul(jj, 19349663)) >>> 0) & 65535];
      }
      return table[((j & 255) << 8) | (i & 255)];
    };
    return (c(fx, fy) * (1 - u) + c(fx + 1, fy) * u) * (1 - v) + (c(fx, fy + 1) * (1 - u) + c(fx + 1, fy + 1) * u) * v;
  };
  if (!tiled) {
    return (x, y) => at(x / 90, y / 90) * 0.5 + at(x / 31 + 40, y / 31) * 0.3 + at(x / 11, y / 11 + 90) * 0.2;
  }
  const fitCount = (span, period, even) => {
    let n = Math.max(1, Math.round(span / period));
    if (even && (n & 1)) n += n > 1 && span / period < n ? -1 : 1;
    return n;
  };
  const b1 = [fitCount(W, 90, offset === 'brick'), fitCount(H, 90, offset === 'halfDrop')];
  const b2 = [fitCount(W, 31, offset === 'brick'), fitCount(H, 31, offset === 'halfDrop')];
  const b3 = [fitCount(W, 11, offset === 'brick'), fitCount(H, 11, offset === 'halfDrop')];
  return (x, y) => {
    const ux = (x + W / 2) / W;
    const uy = (y + H / 2) / H;
    return (
      at(ux * b1[0], uy * b1[1], b1[0], b1[1]) * 0.5
      + at(ux * b2[0] + 40, uy * b2[1], b2[0], b2[1]) * 0.3
      + at(ux * b3[0], uy * b3[1] + 90, b3[0], b3[1]) * 0.2
    );
  };
}

function periodicBlur(data, w, h, radius, offset, tiled) {
  const out = Float32Array.from(data);
  const tmp = new Float32Array(data.length);
  const rad = Math.max(1, Math.round(radius));
  const invWin = 1 / (rad * 2 + 1);
  const tap = (x, y) => {
    if (!tiled) return (clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)) * 4;
    const [tx, ty] = tileTap(x, y, w, h, offset);
    return (ty * w + tx) * 4;
  };
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0;
        for (let k = -rad; k <= rad; k++) {
          const q = tap(x + k, y);
          r += out[q]; g += out[q + 1]; b += out[q + 2];
        }
        const q = (y * w + x) * 4;
        tmp[q] = r * invWin; tmp[q + 1] = g * invWin; tmp[q + 2] = b * invWin; tmp[q + 3] = out[q + 3];
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0;
        for (let k = -rad; k <= rad; k++) {
          const q = tap(x, y + k);
          r += tmp[q]; g += tmp[q + 1]; b += tmp[q + 2];
        }
        const q = (y * w + x) * 4;
        out[q] = r * invWin; out[q + 1] = g * invWin; out[q + 2] = b * invWin; out[q + 3] = tmp[q + 3];
      }
    }
  }
  return out;
}

export class Fluid extends Marble {
  constructor(options = {}) {
    super(options);
    this.gridCell = options.gridCell ?? null;
    this.bathDepth = options.bathDepth ?? DEFAULT_BATH_DEPTH;
    this.gammaMax = options.gammaMax ?? DEFAULT_GAMMA_MAX;
    this.eosMode = options.eosMode ?? 'soft'; // 'soft' (unjammed p=1/2) | 'volmer' | 'linear'
    this.linearAlpha = options.linearAlpha ?? 1.0;
    this.eta = options.eta ?? null;
    this.KScale = options.KScale ?? DEFAULT_K_SCALE;
    this.marangoniOn = options.marangoniOn ?? true;
    this.openMargin = options.openMargin ?? null;
    this.atlasMaxDim = options.atlasSize ?? 384;
    const maxTank = Math.max(this.width, this.height);
    this.physMaxDim = options.physMaxDim ?? (options.gridCell ? 256 : maxTank >= 600 ? 128 : 64);
    this.flowMaxDim = options.flowMaxDim ?? 192;
    this.flowTargetFull = options.flowTargetFull ?? false;
    this.flowTuning = options.flowTuning ?? {
      cell: 7,
      friction: options.flowFriction ?? DEFAULT_FLOW_FRICTION,
      coast: options.flowCoast ?? DEFAULT_FLOW_COAST,
      push: options.flowPush ?? 1,
    };
    this._initFluidState();
  }

  get tileSupported() { return true; }
  get tileOffsetSupported() { return true; }
  get seamSupported() { return true; }
  get seamsDrawn() { return this.separateOn; }
  get freezeSupported() { return true; }
  get eraseSupported() { return true; }
  get heartsSupported() { return true; }
  get calmSupported() { return true; }
  get flowSupported() { return true; }
  get wallsSupported() { return true; }
  get evenWalls() { return true; }
  get spreadFactor() { return 4; }
  get combShearSupported() { return true; }
  get gpu() { return null; }
  get primitives() { return this.cells; }

  get flowCell() { return this.flowTuning?.cell ?? 7; }

  setMarangoni(on = true) {
    this.marangoniOn = Boolean(on);
    return this;
  }

  setEosMode(mode = 'volmer', alpha = this.linearAlpha) {
    this.eosMode = mode;
    this.linearAlpha = alpha;
    return this;
  }

  setFlow(options = {}) {
    super.setFlow(options);
    return this;
  }

  reset() {
    super.reset();
    this._initFluidState();
  }

  _initFluidState() {
    this.cells = [];
    this.species = []; // lightweight compatibility summary (empty when tank is cleared)
    this.nextCellId = 1;
    this.frozenCells = new Set();
    this.flowing = false;
    this.flowAge = 0;
    this.flowSpeed = 0;
    this.flowSpeedM = 0;
    this.marangoniActive = false;
    this._marAge = 0;
    this._dom = null;
    this._fvm = null;
    this._vort = null;
    this._flow = null;
    this._flowChain = [];
    this._atlas = null;
    this._postOps = [];
    this._cellMap = new Map();
    this._landingBatch = [];
    this._feedBatch = [];
    this._pushQueue = [];
    this._movingTicks = 0;
    this._flowMoved = false;
    this._vortSeeded = false;
    this._velValid = false;
    this._fftCache = new Map();
    this._kCache = null;
    this._obs = null;
    this._obsDirty = false;
    this._obsGamma = null;
    this._cellColorCache = new Map();
  }

  get busy() {
    return super.busy || this.flowing || this.marangoniActive;
  }

  get _hasFlowTransform() { return this._flowMoved || (this._flowChain?.length ?? 0) > 0; }
  get fvm() { return this._fvm; }
  get vorticity() { return this._vort?.w ?? null; }
  set vorticity(arr) {
    const dom = this._ensureDomains();
    if (arr && arr.length === dom.N) {
      this._vort.w.set(arr);
      this._vortSeeded = true;
      this._velValid = false;
      this.flowing = true;
      this.flowAge = 0;
    }
  }

  seedVorticity(fn) {
    const dom = this._ensureDomains();
    const { nx, ny, hx, hy, x0, y0 } = dom;
    const w = this._vort.w;
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const x = x0 + (i + 0.5) * hx;
        w[j * nx + i] = fn(x, y);
      }
    }
    this._vortSeeded = true;
    this._velValid = false;
    this.flowing = true;
    this.flowAge = 0;
    this._solveVorticityStream();
    return this;
  }

  saveState() {
    const state = super.saveState();
    state.cells = this.cells.map((c) => ({ ...c, xy: c.xy ? Float64Array.from(c.xy) : new Float64Array(0) }));
    state.nextCellId = this.nextCellId;
    state.frozenCells = [...this.frozenCells];
    state.flowing = this.flowing;
    state.flowAge = this.flowAge;
    state._marAge = this._marAge ?? 0;
    state.flowSpeed = this.flowSpeed;
    state.flowSpeedM = this.flowSpeedM;
    state.marangoniActive = this.marangoniActive;
    state._movingTicks = this._movingTicks;
    state._flowMoved = this._flowMoved;
    state.marangoniOn = this.marangoniOn;
    state.eosMode = this.eosMode;
    state.linearAlpha = this.linearAlpha;
    state.bathDepth = this.bathDepth;
    state.gammaMax = this.gammaMax;
    state.eta = this.eta;
    state.KScale = this.KScale;
    state._postOps = this._postOps.map((op) => ({ ...op }));
    if (this._dom && this._fvm && this._vort && this._flow && this._atlas) {
      state.grid = {
        key: this._dom.key,
        nx: this._dom.nx, ny: this._dom.ny,
        mx: this._dom.mx, my: this._dom.my,
        ax: this._dom.ax, ay: this._dom.ay,
        gammaInk: Float64Array.from(this._fvm.gammaInk),
        gWeighted: Float64Array.from(this._fvm.gWeighted),
        gammaClear: Float64Array.from(this._fvm.gammaClear),
        w: Float64Array.from(this._vort.w),
        dx: Float64Array.from(this._flow.dx),
        dy: Float64Array.from(this._flow.dy),
        flowChain: (this._flowChain ?? []).map((l) => ({ dx: Float32Array.from(l.dx), dy: Float32Array.from(l.dy) })),
        cellId: Int32Array.from(this._atlas.cellId),
        tauCkpt: Float32Array.from(this._atlas.tauCkpt),
        signedDist: Float32Array.from(this._atlas.signedDist),
        cellSdf: Float32Array.from(this._atlas.cellSdf),
        inkMask: Float32Array.from(this._atlas.inkMask),
        rgb: Uint8Array.from(this._atlas.rgb),
        shimmer: Uint8Array.from(this._atlas.shimmer),
      };
    }
    return state;
  }

  loadState(state) {
    const restored = { ...state };
    const frozenList = restored.frozenCells;
    const savedGrid = restored.grid;
    const savedCells = restored.cells;
    const savedPostOps = restored._postOps;
    delete restored.grid;
    super.loadState(restored);
    this.frozenCells = new Set(frozenList ?? []);
    this.cells = (savedCells ?? []).map((c) => {
      const cell = { ...c, xy: c.xy ? Float64Array.from(c.xy) : new Float64Array(0) };
      if (this.frozenCells.has(cell.id)) cell.frozen = true;
      else delete cell.frozen;
      return cell;
    });
    this._freezeEpoch = (this._freezeEpoch ?? 0) + 1;
    this.nextCellId = state.nextCellId ?? (this.cells.reduce((m, c) => Math.max(m, c.id || 0), 0) + 1);
    this.flowing = Boolean(state.flowing);
    this.flowAge = state.flowAge ?? 0;
    this._marAge = state._marAge ?? 0;
    this.flowSpeed = state.flowSpeed ?? 0;
    this.flowSpeedM = state.flowSpeedM ?? 0;
    this.marangoniActive = Boolean(state.marangoniActive);
    this._movingTicks = state._movingTicks ?? 0;
    this._flowMoved = Boolean(state._flowMoved);
    this._vortSeeded = false;
    this._fvmMovedFlow = false;
    if (state.atlasMaxDim !== undefined) this.atlasMaxDim = state.atlasMaxDim;
    if (state.physMaxDim !== undefined) this.physMaxDim = state.physMaxDim;
    if (state.flowMaxDim !== undefined) this.flowMaxDim = state.flowMaxDim;
    if (state.marangoniOn !== undefined) this.marangoniOn = state.marangoniOn;
    if (state.eosMode !== undefined) this.eosMode = state.eosMode;
    if (state.linearAlpha !== undefined) this.linearAlpha = state.linearAlpha;
    if (state.bathDepth !== undefined) this.bathDepth = state.bathDepth;
    if (state.gammaMax !== undefined) this.gammaMax = state.gammaMax;
    if (state.eta !== undefined) this.eta = state.eta;
    if (state.KScale !== undefined) this.KScale = state.KScale;
    this._postOps = (savedPostOps ?? []).map((op) => ({ ...op }));
    this._cellMap = new Map(this.cells.map((c) => [c.id, c]));
    this._landingBatch = [];
    this._feedBatch = [];
    this._pushQueue = [];
    this._fftCache = new Map();
    this._kCache = null;
    this._obs = null;
    this._obsDirty = true;
    this._obsGamma = null;
    this._cellColorCache = new Map();
    this._velValid = false;
    this._flowChain = [];
    if (savedGrid) {
      this._dom = null;
      const dom = this._ensureDomains();
      if (dom.nx === savedGrid.nx && dom.ny === savedGrid.ny) {
        this._fvm.gammaInk.set(savedGrid.gammaInk);
        this._fvm.gWeighted.set(savedGrid.gWeighted);
        this._fvm.gammaClear.set(savedGrid.gammaClear);
        this._vort.w.set(savedGrid.w);
      }
      if (dom.mx === savedGrid.mx && dom.my === savedGrid.my) {
        this._flow.dx.set(savedGrid.dx);
        this._flow.dy.set(savedGrid.dy);
        if (Array.isArray(savedGrid.flowChain)) {
          this._flowChain = savedGrid.flowChain
            .filter((l) => l?.dx?.length === dom.mN && l?.dy?.length === dom.mN)
            .map((l) => ({ dx: Float32Array.from(l.dx), dy: Float32Array.from(l.dy) }));
        }
      }
      if (dom.ax === savedGrid.ax && dom.ay === savedGrid.ay) {
        this._atlas.cellId.set(savedGrid.cellId);
        this._atlas.tauCkpt.set(savedGrid.tauCkpt);
        this._atlas.signedDist.set(savedGrid.signedDist);
        if (savedGrid.cellSdf?.length === this._atlas.cellSdf.length) {
          this._atlas.cellSdf.set(savedGrid.cellSdf);
        } else {
          for (let i = 0; i < this._atlas.cellSdf.length; i++) {
            this._atlas.cellSdf[i] = Math.abs(this._atlas.signedDist[i]);
          }
        }
        this._atlas.inkMask.set(savedGrid.inkMask);
        this._atlas.rgb.set(savedGrid.rgb);
        this._atlas.shimmer.set(savedGrid.shimmer);
      }
      this._rebuildFrozenMask();
      if (this.flowing) this._solveVorticityStream(0);
    }
    this._syncSpeciesSummary();
    return this;
  }

  // ---- Domain, Grids & Boundary Layout -------------------------------------

  _domainKey() {
    const mode = this.tileOn ? (this.tileOffset ?? 'straight') : this.wallsOn ? 'walled' : 'open';
    return `${mode}|${this.width}|${this.height}|${this.gridCell ?? 'auto'}|${this.openMargin ?? 'auto'}`;
  }

  _ensureDomains() {
    const key = this._domainKey();
    if (this._dom && this._dom.key === key) return this._dom;

    const oldDom = this._dom;
    const oldFvm = this._fvm;
    const oldVort = this._vort;
    const oldFlow = this._flow;
    const oldAtlas = this._atlas;

    const tiled = Boolean(this.tileOn);
    const offset = tiled ? (this.tileOffset ?? null) : null;
    const walled = !tiled && Boolean(this.wallsOn);
    const mode = tiled ? (offset ?? 'straight') : walled ? 'walled' : 'open';

    const W = this.width, H = this.height;
    const margin = mode === 'open'
      ? (this.openMargin ?? Math.min(250, Math.max(60, Math.round(Math.max(W, H) * 0.25))))
      : 0;
    const Lx = W + 2 * margin;
    const Ly = H + 2 * margin;
    const x0 = -Lx / 2;
    const y0 = -Ly / 2;

    const target = this.gridCell ?? Math.max(4, Math.min(Lx, Ly) / 80);
    const nx = nearestPow2(Lx / target, 16, this.physMaxDim);
    const ny = nearestPow2(Ly / target, 16, this.physMaxDim);
    const hx = Lx / nx;
    const hy = Ly / ny;
    const N = nx * ny;

    const fx = mode === 'halfDrop' || mode === 'walled' ? 2 * nx : nx;
    const fy = mode === 'brick' || mode === 'walled' ? 2 * ny : ny;

    const sponge = new Float64Array(N).fill(1);
    if (mode === 'open' && margin > 0) {
      const sx0 = W / 2 + margin * 0.35;
      const sy0 = H / 2 + margin * 0.35;
      const span = Math.max(1e-6, margin * 0.65);
      for (let j = 0; j < ny; j++) {
        const dy = Math.max(0, Math.abs(y0 + (j + 0.5) * hy) - sy0) / span;
        for (let i = 0; i < nx; i++) {
          const dx = Math.max(0, Math.abs(x0 + (i + 0.5) * hx) - sx0) / span;
          const d = Math.min(1, Math.hypot(dx, dy));
          if (d > 0) sponge[j * nx + i] = Math.cos((Math.PI * d) / 2) ** 2;
        }
      }
    }

    // Flow map grid
    const fTargetBase = Math.max(1, Math.min(hx, hy) * 0.65);
    const fTarget = this.flowTargetFull ? Math.min(fTargetBase, Math.max(Lx, Ly) / this.flowMaxDim) : fTargetBase;
    let mx = Math.max(nx, Math.min(this.flowMaxDim, 2 * Math.round(Lx / (2 * fTarget))));
    let my = Math.max(ny, Math.min(this.flowMaxDim, 2 * Math.round(Ly / (2 * fTarget))));
    if (mx & 1) mx++;
    if (my & 1) my++;
    const mhx = Lx / mx, mhy = Ly / my;

    // Reference Atlas grid (covers exact tank when tiled/walled, or padded box when open)
    const aScale = Math.min(2, this.atlasMaxDim / Math.max(Lx, Ly));
    let ax = Math.max(64, 2 * Math.round((Lx * aScale) / 2));
    let ay = Math.max(64, 2 * Math.round((Ly * aScale) / 2));
    if (ax & 1) ax++;
    if (ay & 1) ay++;
    const ahx = Lx / ax, ahy = Ly / ay;

    this._dom = {
      key, mode, tiled, offset, walled, margin,
      W, H, Lx, Ly, x0, y0,
      nx, ny, hx, hy, N, fx, fy, sponge,
      mx, my, mhx, mhy, mN: mx * my,
      ax, ay, ahx, ahy, aN: ax * ay,
    };

    // Allocate or resample state buffers
    this._fvm = {
      nx, ny, hx, hy, x0, y0, N, tiled, offset, walled,
      gammaInk: new Float64Array(N),
      gWeighted: new Float64Array(N),
      gammaClear: new Float64Array(N),
      frozenMask: new Uint8Array(N),
      pi: new Float64Array(N),
      phiM: new Float64Array(N),
      uMx: new Float64Array(N),
      uMy: new Float64Array(N),
      fxInk: new Float64Array(N),
      fxG: new Float64Array(N),
      fxClr: new Float64Array(N),
      fyInk: new Float64Array(N),
      fyG: new Float64Array(N),
      fyClr: new Float64Array(N),
      uFaceX: new Float64Array(N),
      vFaceY: new Float64Array(N),
      outInk: new Float64Array(N),
      outG: new Float64Array(N),
      outClr: new Float64Array(N),
      accUx: new Float64Array(N),
      accUy: new Float64Array(N),
    };
    this._vort = {
      w: new Float64Array(N),
      wNext: new Float64Array(N),
      psi: new Float64Array(N),
      ux: new Float64Array(N),
      uy: new Float64Array(N),
    };
    this._flow = {
      dx: new Float64Array(mx * my),
      dy: new Float64Array(mx * my),
      tmpDx: new Float64Array(mx * my),
      tmpDy: new Float64Array(mx * my),
      frozenMask: new Uint8Array(mx * my),
      maxFrob: Math.SQRT2,
    };
    this._atlas = {
      ax, ay, ahx, ahy, aN: ax * ay, x0, y0, Lx, Ly, tiled, offset,
      rgb: new Uint8Array(ax * ay * 3),
      shimmer: new Uint8Array(ax * ay),
      cellId: new Int32Array(ax * ay),
      tauCkpt: new Float32Array(ax * ay).fill(1),
      signedDist: new Float32Array(ax * ay).fill(4 * Math.min(ahx, ahy)),
      cellSdf: new Float32Array(ax * ay).fill(4 * Math.min(ahx, ahy)),
      inkMask: new Float32Array(ax * ay),
    };

    if (oldDom && oldFvm) {
      this._resampleScalar(oldFvm.gammaInk, oldDom.nx, oldDom.ny, oldDom.x0, oldDom.y0, oldDom.hx, oldDom.hy, oldDom.tiled, oldDom.offset, this._fvm.gammaInk, this._dom);
      this._resampleScalar(oldFvm.gWeighted, oldDom.nx, oldDom.ny, oldDom.x0, oldDom.y0, oldDom.hx, oldDom.hy, oldDom.tiled, oldDom.offset, this._fvm.gWeighted, this._dom);
      this._resampleScalar(oldFvm.gammaClear, oldDom.nx, oldDom.ny, oldDom.x0, oldDom.y0, oldDom.hx, oldDom.hy, oldDom.tiled, oldDom.offset, this._fvm.gammaClear, this._dom);
      if (oldVort) {
        this._resampleScalar(oldVort.w, oldDom.nx, oldDom.ny, oldDom.x0, oldDom.y0, oldDom.hx, oldDom.hy, oldDom.tiled, oldDom.offset, this._vort.w, this._dom);
      }
      if (oldFlow && this._flowMoved) {
        this._resampleScalar(oldFlow.dx, oldDom.mx, oldDom.my, oldDom.x0, oldDom.y0, oldDom.mhx, oldDom.mhy, oldDom.tiled, oldDom.offset, this._flow.dx, { ...this._dom, nx: mx, ny: my, hx: mhx, hy: mhy });
        this._resampleScalar(oldFlow.dy, oldDom.mx, oldDom.my, oldDom.x0, oldDom.y0, oldDom.mhx, oldDom.mhy, oldDom.tiled, oldDom.offset, this._flow.dy, { ...this._dom, nx: mx, ny: my, hx: mhx, hy: mhy });
      }
      if (this._flowChain?.length) {
        const dstFlowDom = { ...this._dom, nx: mx, ny: my, hx: mhx, hy: mhy };
        this._flowChain = this._flowChain.map((layer) => {
          const ndx = new Float32Array(mx * my);
          const ndy = new Float32Array(mx * my);
          this._resampleScalar(layer.dx, oldDom.mx, oldDom.my, oldDom.x0, oldDom.y0, oldDom.mhx, oldDom.mhy, oldDom.tiled, oldDom.offset, ndx, dstFlowDom);
          this._resampleScalar(layer.dy, oldDom.mx, oldDom.my, oldDom.x0, oldDom.y0, oldDom.mhx, oldDom.mhy, oldDom.tiled, oldDom.offset, ndy, dstFlowDom);
          return { dx: ndx, dy: ndy };
        });
      }
      if (oldAtlas) {
        this._resampleAtlas(oldAtlas, oldDom, this._atlas, this._dom);
      }
      this._kCache = null;
      this._obs = null;
      this._obsDirty = true;
      this._rebuildFrozenMask();
    }
    this._kCache = null;
    this._obs = null;
    this._obsDirty = true;
    this._velValid = false;
    return this._dom;
  }

  _resampleScalar(src, snx, sny, sx0, sy0, shx, shy, sTiled, sOffset, dst, dDom) {
    const { nx, ny, x0, y0, hx, hy } = dDom;
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      const ry = (y - sy0) / shy - 0.5;
      const fy = sTiled ? ry : clamp(ry, 0, sny - 1.000001);
      const j0 = Math.floor(fy);
      const b = fy - j0;
      for (let i = 0; i < nx; i++) {
        const x = x0 + (i + 0.5) * hx;
        const rx = (x - sx0) / shx - 0.5;
        const fx = sTiled ? rx : clamp(rx, 0, snx - 1.000001);
        const i0 = Math.floor(fx);
        const a = fx - i0;
        let q00, q10, q01, q11;
        if (sTiled) {
          q00 = tileCell(j0, i0, snx, sny, sOffset);
          q10 = tileCell(j0, i0 + 1, snx, sny, sOffset);
          q01 = tileCell(j0 + 1, i0, snx, sny, sOffset);
          q11 = tileCell(j0 + 1, i0 + 1, snx, sny, sOffset);
        } else {
          const ci0 = clamp(i0, 0, snx - 1), ci1 = clamp(i0 + 1, 0, snx - 1);
          const cj0 = clamp(j0, 0, sny - 1), cj1 = clamp(j0 + 1, 0, sny - 1);
          q00 = cj0 * snx + ci0; q10 = cj0 * snx + ci1;
          q01 = cj1 * snx + ci0; q11 = cj1 * snx + ci1;
        }
        dst[j * nx + i] = (src[q00] * (1 - a) + src[q10] * a) * (1 - b)
          + (src[q01] * (1 - a) + src[q11] * a) * b;
      }
    }
  }

  _resampleAtlas(oldA, oldDom, newA, newDom) {
    const { ax, ay, ahx, ahy, x0, y0 } = newA;
    for (let j = 0; j < ay; j++) {
      const y = y0 + (j + 0.5) * ahy;
      const sj = clamp(Math.round((y - oldA.y0) / oldA.ahy - 0.5), 0, oldA.ay - 1);
      for (let i = 0; i < ax; i++) {
        const x = x0 + (i + 0.5) * ahx;
        const si = clamp(Math.round((x - oldA.x0) / oldA.ahx - 0.5), 0, oldA.ax - 1);
        const sq = sj * oldA.ax + si;
        const dq = j * ax + i;
        newA.cellId[dq] = oldA.cellId[sq];
        newA.tauCkpt[dq] = oldA.tauCkpt[sq];
        newA.signedDist[dq] = oldA.signedDist[sq];
        newA.cellSdf[dq] = oldA.cellSdf ? oldA.cellSdf[sq] : Math.abs(oldA.signedDist[sq]);
        newA.inkMask[dq] = oldA.inkMask[sq];
        newA.shimmer[dq] = oldA.shimmer[sq];
        newA.rgb[dq * 3] = oldA.rgb[sq * 3];
        newA.rgb[dq * 3 + 1] = oldA.rgb[sq * 3 + 1];
        newA.rgb[dq * 3 + 2] = oldA.rgb[sq * 3 + 2];
      }
    }
    void oldDom; void newDom;
  }

  _getFFT(fx, fy) {
    const k = `${fx}x${fy}`;
    let p = this._fftCache.get(k);
    if (!p) { p = makeFFTPlan2D(fx, fy); this._fftCache.set(k, p); }
    return p;
  }

  _wrapPos(x, y) {
    if (!this.tileOn) return [x, y];
    return [wrapX(x, y, this.width, this.height, this.tileOffset), wrapY(x, y, this.width, this.height, this.tileOffset)];
  }

  _wrapRel(dx, dy) {
    if (!this.tileOn) return [dx, dy];
    return [wrapX(dx, dy, this.width, this.height, this.tileOffset), wrapY(dx, dy, this.width, this.height, this.tileOffset)];
  }

  // ---- Spectral Table & Boundary Packing -----------------------------------

  _effectiveEta() {
    if (this.eta !== null && this.eta > 0) return this.eta;
    return clamp(100 * (this.viscosity / 100) ** 0.25, 40, 300);
  }

  _ensureKTable(dom) {
    const etaEff = this._effectiveEta();
    const H = this.bathDepth;
    const KScale = this.KScale;
    const key = `${dom.key}|${etaEff}|${H}|${KScale}`;
    if (this._kCache && this._kCache.key === key) return this._kCache;

    const { fx, fy, nx, ny, hx, hy, mode } = dom;
    const Lx = fx * hx, Ly = fy * hy;
    const n = fx * fy;
    const k2 = new Float64Array(n);
    const kxArr = new Float64Array(n);
    const kyArr = new Float64Array(n);
    const mob = new Float64Array(n);
    const mask = new Uint8Array(n);

    for (let l = 0; l < fy; l++) {
      const ly = l < fy / 2 ? l : l - fy;
      const ky = (TAU * ly) / Ly;
      for (let k = 0; k < fx; k++) {
        const kxInt = k < fx / 2 ? k : k - fx;
        const kx = (TAU * kxInt) / Lx;
        const q = l * fx + k;
        const kk = kx * kx + ky * ky;
        kxArr[q] = kx;
        kyArr[q] = ky;
        k2[q] = kk;
        const oddGlide = (mode === 'brick' || mode === 'halfDrop') && (((kxInt + ly) & 1) !== 0);
        if (kk === 0 || oddGlide) {
          mask[q] = 0;
          mob[q] = 0;
        } else {
          mask[q] = 1;
          // Radial high-k dealiasing above 25% of grid Nyquist damps grid-anisotropic capillary ringing
          // while preserving circular drop symmetry across 0/45/90 deg.
          const kRel = Math.hypot((2 * kxInt) / fx, (2 * ly) / fy);
          const kEx = kRel > 0.25 ? kRel - 0.25 : 0;
          const dealias = kEx > 0 ? Math.exp(-14 * kEx * kEx * kEx * kEx) : 1;
          mob[q] = exactMarangoniMobility(Math.sqrt(kk), H, etaEff, KScale) * dealias;
        }
      }
    }
    this._kCache = { key, k2, kxArr, kyArr, mob, mask, fx, fy, nx, ny };
    return this._kCache;
  }

  _packForFFT(src, re, im, dom, oddMirror = false) {
    const { nx, ny, fx, fy, mode } = dom;
    im.fill(0);
    if (mode === 'straight' || mode === 'open') {
      re.set(src);
      return;
    }
    if (mode === 'brick') {
      const half = nx >> 1;
      for (let j = 0; j < ny; j++) {
        const row = j * nx;
        const top = (j + ny) * nx;
        for (let i = 0; i < nx; i++) {
          const v = src[row + i];
          re[row + i] = v;
          re[top + ((i + half) % nx)] = v;
        }
      }
      return;
    }
    if (mode === 'halfDrop') {
      const half = ny >> 1;
      for (let j = 0; j < ny; j++) {
        const sRow = j * nx;
        const dRow = j * fx;
        const jShift = (j + half) % ny;
        for (let i = 0; i < nx; i++) {
          re[dRow + i] = src[sRow + i];
          re[dRow + i + nx] = src[jShift * nx + i];
        }
      }
      return;
    }
    // Walled: cell-centered odd-odd mirror (w, psi) or even-even mirror (Pi, phi_M)
    for (let j = 0; j < fy; j++) {
      const sy = j < ny ? j : 2 * ny - 1 - j;
      const signY = oddMirror && j >= ny ? -1 : 1;
      for (let i = 0; i < fx; i++) {
        const sx = i < nx ? i : 2 * nx - 1 - i;
        const signX = oddMirror && i >= nx ? -1 : 1;
        re[j * fx + i] = signX * signY * src[sy * nx + sx];
      }
    }
  }

  // ---- Bath Momentum (2D Spectral Navier-Stokes Vorticity-Streamfunction) --

  _floorDragRate() {
    const rayleigh = (Math.PI * Math.PI * this.viscosity) / (4 * this.bathDepth * this.bathDepth);
    const friction = this.flowTuning?.friction;
    // Do not let Wake's inherited calm default (0.25 /s) choke low-viscosity Rayleigh coasting (Item 1).
    if (friction === undefined || friction === null || (friction === 0.25 && this.viscosity < 50)) {
      return Math.max(DEFAULT_FLOW_FRICTION, rayleigh);
    }
    return Math.max(friction, rayleigh);
  }

  _sampleGridCatmull(arr, nx, ny, x0, y0, hx, hy, tiled, offset, x, y) {
    const rx = (x - x0) / hx - 0.5;
    const ry = (y - y0) / hy - 0.5;
    const fx = tiled ? rx : clamp(rx, 0, nx - 1.000001);
    const fy = tiled ? ry : clamp(ry, 0, ny - 1.000001);
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const interior = ix >= 1 && ix + 2 < nx && iy >= 1 && iy + 2 < ny;
    let lo = Infinity, hi = -Infinity;
    let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
    for (let r = -1; r <= 2; r++) {
      const jj = iy + r;
      let p0, p1, p2, p3;
      if (interior) {
        const base = jj * nx + ix;
        p0 = base - 1; p1 = base; p2 = base + 1; p3 = base + 2;
      } else if (tiled) {
        if (!offset) {
          const rjj = (((jj % ny) + ny) % ny) * nx;
          p0 = rjj + ((ix - 1) % nx + nx) % nx;
          p1 = rjj + (ix % nx + nx) % nx;
          p2 = rjj + ((ix + 1) % nx + nx) % nx;
          p3 = rjj + ((ix + 2) % nx + nx) % nx;
        } else {
          p0 = tileCell(jj, ix - 1, nx, ny, offset);
          p1 = tileCell(jj, ix, nx, ny, offset);
          p2 = tileCell(jj, ix + 1, nx, ny, offset);
          p3 = tileCell(jj, ix + 2, nx, ny, offset);
        }
      } else {
        const cjj = clamp(jj, 0, ny - 1);
        const row = cjj * nx;
        p0 = row + clamp(ix - 1, 0, nx - 1);
        p1 = row + clamp(ix, 0, nx - 1);
        p2 = row + clamp(ix + 1, 0, nx - 1);
        p3 = row + clamp(ix + 2, 0, nx - 1);
      }
      const f0 = arr[p0], f1 = arr[p1], f2 = arr[p2], f3 = arr[p3];
      if (r === 0 || r === 1) {
        if (f1 < lo) lo = f1;
        if (f2 < lo) lo = f2;
        if (f1 > hi) hi = f1;
        if (f2 > hi) hi = f2;
      }
      const val = cubicCatmull(f0, f1, f2, f3, tx);
      if (r === -1) r0 = val;
      else if (r === 0) r1 = val;
      else if (r === 1) r2 = val;
      else r3 = val;
    }
    return clamp(cubicCatmull(r0, r1, r2, r3, ty), lo, hi);
  }

  _samplePairCatmull(arrX, arrY, nx, ny, x0, y0, hx, hy, tiled, offset, x, y, out) {
    const rx = (x - x0) / hx - 0.5;
    const ry = (y - y0) / hy - 0.5;
    const fx = tiled ? rx : clamp(rx, 0, nx - 1.000001);
    const fy = tiled ? ry : clamp(ry, 0, ny - 1.000001);
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const interior = ix >= 1 && ix + 2 < nx && iy >= 1 && iy + 2 < ny;
    let loX = Infinity, hiX = -Infinity, loY = Infinity, hiY = -Infinity;
    let rx0 = 0, rx1 = 0, rx2 = 0, rx3 = 0;
    let ry0 = 0, ry1 = 0, ry2 = 0, ry3 = 0;
    for (let r = -1; r <= 2; r++) {
      const jj = iy + r;
      let p0, p1, p2, p3;
      if (interior) {
        const base = jj * nx + ix;
        p0 = base - 1; p1 = base; p2 = base + 1; p3 = base + 2;
      } else if (tiled) {
        if (!offset) {
          const rjj = (((jj % ny) + ny) % ny) * nx;
          p0 = rjj + ((ix - 1) % nx + nx) % nx;
          p1 = rjj + (ix % nx + nx) % nx;
          p2 = rjj + ((ix + 1) % nx + nx) % nx;
          p3 = rjj + ((ix + 2) % nx + nx) % nx;
        } else {
          p0 = tileCell(jj, ix - 1, nx, ny, offset);
          p1 = tileCell(jj, ix, nx, ny, offset);
          p2 = tileCell(jj, ix + 1, nx, ny, offset);
          p3 = tileCell(jj, ix + 2, nx, ny, offset);
        }
      } else {
        const cjj = clamp(jj, 0, ny - 1);
        const row = cjj * nx;
        p0 = row + clamp(ix - 1, 0, nx - 1);
        p1 = row + clamp(ix, 0, nx - 1);
        p2 = row + clamp(ix + 1, 0, nx - 1);
        p3 = row + clamp(ix + 2, 0, nx - 1);
      }
      const x0v = arrX[p0], x1v = arrX[p1], x2v = arrX[p2], x3v = arrX[p3];
      const y0v = arrY[p0], y1v = arrY[p1], y2v = arrY[p2], y3v = arrY[p3];
      if (r === 0 || r === 1) {
        if (x1v < loX) loX = x1v;
        if (x2v < loX) loX = x2v;
        if (x1v > hiX) hiX = x1v;
        if (x2v > hiX) hiX = x2v;
        if (y1v < loY) loY = y1v;
        if (y2v < loY) loY = y2v;
        if (y1v > hiY) hiY = y1v;
        if (y2v > hiY) hiY = y2v;
      }
      const vx = cubicCatmull(x0v, x1v, x2v, x3v, tx);
      const vy = cubicCatmull(y0v, y1v, y2v, y3v, tx);
      if (r === -1) { rx0 = vx; ry0 = vy; }
      else if (r === 0) { rx1 = vx; ry1 = vy; }
      else if (r === 1) { rx2 = vx; ry2 = vy; }
      else { rx3 = vx; ry3 = vy; }
    }
    out[0] = clamp(cubicCatmull(rx0, rx1, rx2, rx3, ty), loX, hiX);
    out[1] = clamp(cubicCatmull(ry0, ry1, ry2, ry3, ty), loY, hiY);
  }

  _sampleVecBilinear(vx, vy, nx, ny, x0, y0, hx, hy, tiled, offset, x, y, out) {
    const rx = (x - x0) / hx - 0.5;
    const ry = (y - y0) / hy - 0.5;
    const fx = tiled ? rx : clamp(rx, 0, nx - 1.000001);
    const fy = tiled ? ry : clamp(ry, 0, ny - 1.000001);
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const a = fx - i0, b = fy - j0;
    let q00, q10, q01, q11;
    if (tiled) {
      q00 = tileCell(j0, i0, nx, ny, offset);
      q10 = tileCell(j0, i0 + 1, nx, ny, offset);
      q01 = tileCell(j0 + 1, i0, nx, ny, offset);
      q11 = tileCell(j0 + 1, i0 + 1, nx, ny, offset);
    } else {
      const ci0 = clamp(i0, 0, nx - 1), ci1 = clamp(i0 + 1, 0, nx - 1);
      const cj0 = clamp(j0, 0, ny - 1), cj1 = clamp(j0 + 1, 0, ny - 1);
      q00 = cj0 * nx + ci0; q10 = cj0 * nx + ci1;
      q01 = cj1 * nx + ci0; q11 = cj1 * nx + ci1;
    }
    const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
    out[0] = vx[q00] * w00 + vx[q10] * w10 + vx[q01] * w01 + vx[q11] * w11;
    out[1] = vy[q00] * w00 + vy[q10] * w10 + vy[q01] * w01 + vy[q11] * w11;
  }

  // Pure spectral Poisson solve psi = G(srcW) without viscous decay (used by bound-vorticity obstacle solver).
  _solvePoissonField(srcW, dom = this._dom, kt = this._ensureKTable(dom)) {
    const { nx, ny, fx, fy, walled } = dom;
    const plan = this._getFFT(fx, fy);
    const { re, im } = plan;
    const { k2, mask } = kt;
    this._packForFFT(srcW, re, im, dom, walled);
    fft2Pow2(plan, re, im, false);
    for (let q = 0; q < fx * fy; q++) {
      if (!mask[q]) { re[q] = 0; im[q] = 0; continue; }
      const invK2 = 1 / k2[q];
      re[q] *= invK2;
      im[q] *= invK2;
    }
    fft2Pow2(plan, re, im, true);
    const outPsi = new Float64Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      const sRow = j * fx;
      const dRow = j * nx;
      for (let i = 0; i < nx; i++) outPsi[dRow + i] = re[sRow + i];
    }
    return outPsi;
  }

  _ensureObstacleSolver(dom = this._ensureDomains()) {
    if (!this.frozenCells.size) {
      this._obs = null;
      this._obsDirty = false;
      this._obsGamma = null;
      return null;
    }
    if (this._obs && !this._obsDirty && this._obs.key === dom.key) return this._obs;
    const fvm = this._fvm;
    const an = analyzeObstacleMask(fvm.frozenMask, dom.nx, dom.ny, {
      tiled: dom.tiled,
      offset: dom.offset,
      walled: dom.walled,
    });
    if (an.m === 0) {
      this._obs = { key: dom.key, m: 0, analysis: an, mode: 'empty', solveDeltaGamma: () => {}, buildPackedInverseF32: () => null };
      this._obsDirty = false;
      this._obsGamma = null;
      return this._obs;
    }
    const kt = this._ensureKTable(dom);
    const plan = this._getFFT(dom.fx, dom.fy);
    const { re, im } = plan;
    const { k2, mask } = kt;
    const { fx, fy, nx, ny, walled } = dom;
    re.fill(0);
    im.fill(0);
    if (walled) {
      // Single unmirrored delta at (0,0) on [2*nx, 2*ny] gives gTable for 4-image odd-mirror lookup.
      re[0] = 1;
    } else {
      const deltaSrc = new Float64Array(nx * ny);
      deltaSrc[0] = 1;
      this._packForFFT(deltaSrc, re, im, dom, false);
    }
    fft2Pow2(plan, re, im, false);
    for (let q = 0; q < fx * fy; q++) {
      const useMode = walled ? k2[q] > 0 : mask[q];
      if (!useMode) { re[q] = 0; im[q] = 0; continue; }
      const invK2 = 1 / k2[q];
      re[q] *= invK2;
      im[q] *= invK2;
    }
    fft2Pow2(plan, re, im, true);
    const gTable = Float64Array.from(re);
    const greenFn = walled ? greenWalledLookup(gTable, fx, fy) : greenPeriodicLookup(gTable, fx, fy);
    const solver = buildObstacleSolver(an, greenFn, { maxDense: 2048 });
    solver.key = dom.key;
    this._obs = solver;
    this._obsDirty = false;
    this._obsGamma = new Float64Array(solver.m);
    return solver;
  }

  _solveVorticityStream(dt = 0) {
    const dom = this._ensureDomains();
    const { nx, ny, fx, fy, hx, hy, walled, sponge } = dom;
    const { w, psi, ux, uy } = this._vort;
    const kt = this._ensureKTable(dom);
    const plan = this._getFFT(fx, fy);
    const { re, im } = plan;
    const lambda0 = this._floorDragRate();
    const nu = this.viscosity;
    const obs = this._ensureObstacleSolver(dom);

    // Pack vorticity (odd-odd mirror if walled) -> forward FFT
    this._packForFFT(w, re, im, dom, walled);
    fft2Pow2(plan, re, im, false);

    // Exact spectral integration: w_hat^{n+1} = w_hat^* * exp(-(nu k^2 + lambda_0) dt)
    // Pack w_hat + i * psi_hat into ONE inverse FFT so both real fields return together.
    const { k2, mask } = kt;
    for (let q = 0; q < fx * fy; q++) {
      if (!mask[q]) { re[q] = 0; im[q] = 0; continue; }
      const decay = dt > 0 ? Math.exp(-(nu * k2[q] + lambda0) * dt) : 1;
      const wr = re[q] * decay;
      const wi = im[q] * decay;
      const invK2 = 1 / k2[q];
      const pr = wr * invK2;
      const pi = wi * invK2;
      re[q] = wr - pi;
      im[q] = wi + pr;
    }
    fft2Pow2(plan, re, im, true);

    for (let j = 0; j < ny; j++) {
      const sRow = j * fx;
      const dRow = j * nx;
      for (let i = 0; i < nx; i++) {
        w[dRow + i] = re[sRow + i] * sponge[dRow + i];
        psi[dRow + i] = im[sRow + i];
      }
    }

    // Bound-vorticity solid obstacle projection: enforce psi = const_b on each free frozen body
    // (0 on wall-touching bodies) while keeping net added circulation = 0 and generating no-slip shedding.
    if (obs && obs.m > 0) {
      const { interiorCells, rimCells } = obs.analysis;
      const deltaGamma = this._obsGamma;
      if (obs.mode === 'dense') {
        obs.solveDeltaGamma(psi, deltaGamma);
      } else if (obs.mode === 'cg') {
        obs.solveDeltaGammaCG(psi, (rc, vec) => {
          const src = new Float64Array(nx * ny);
          for (let r = 0; r < obs.m; r++) src[rc[r]] = vec[r];
          return this._solvePoissonField(src, dom, kt);
        }, deltaGamma, null, 12);
      }
      for (let r = 0; r < obs.m; r++) w[rimCells[r]] += deltaGamma[r];
      // Second pass: Poisson solve G(w + gamma) without re-applying viscous decay.
      this._packForFFT(w, re, im, dom, walled);
      fft2Pow2(plan, re, im, false);
      for (let q = 0; q < fx * fy; q++) {
        if (!mask[q]) { re[q] = 0; im[q] = 0; continue; }
        const invK2 = 1 / k2[q];
        re[q] *= invK2;
        im[q] *= invK2;
      }
      fft2Pow2(plan, re, im, true);
      for (let j = 0; j < ny; j++) {
        const sRow = j * fx;
        const dRow = j * nx;
        for (let i = 0; i < nx; i++) psi[dRow + i] = re[sRow + i];
      }
      for (let k = 0; k < interiorCells.length; k++) w[interiorCells[k]] = 0;
    }

    // Extract divergence-free velocity u_inc = (d psi / dy, -d psi / dx)
    let top = 0;
    const inv2hx = 1 / (2 * hx), inv2hy = 1 / (2 * hy);
    const { tiled, offset } = dom;
    const solidMask = obs?.m > 0 ? obs.analysis.solidMask : this._fvm.frozenMask;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (solidMask[q]) { ux[q] = 0; uy[q] = 0; continue; }
        let pL, pR, pD, pU;
        if (tiled) {
          pL = psi[tileCell(j, i - 1, nx, ny, offset)];
          pR = psi[tileCell(j, i + 1, nx, ny, offset)];
          pD = psi[tileCell(j - 1, i, nx, ny, offset)];
          pU = psi[tileCell(j + 1, i, nx, ny, offset)];
        } else if (walled) {
          // psi is odd-reflected across walls: psi[-1] = -psi[0], psi[nx] = -psi[nx-1]
          pL = i > 0 ? psi[q - 1] : -psi[q];
          pR = i < nx - 1 ? psi[q + 1] : -psi[q];
          pD = j > 0 ? psi[q - nx] : -psi[q];
          pU = j < ny - 1 ? psi[q + nx] : -psi[q];
        } else {
          pL = psi[j * nx + mod(i - 1, nx)];
          pR = psi[j * nx + mod(i + 1, nx)];
          pD = psi[mod(j - 1, ny) * nx + i];
          pU = psi[mod(j + 1, ny) * nx + i];
        }
        const vx = (pU - pD) * inv2hy;
        const vy = -(pR - pL) * inv2hx;
        ux[q] = vx;
        uy[q] = vy;
        const sp = Math.hypot(vx, vy);
        if (sp > top) top = sp;
      }
    }
    this._velValid = true;
    return top;
  }

  _stepVorticity(dt) {
    const dom = this._ensureDomains();
    const { nx, ny, hx, hy, x0, y0, tiled, offset } = dom;
    const { w, wNext, ux, uy } = this._vort;

    if (!this._velValid) this._solveVorticityStream(0);
    const obs = this._ensureObstacleSolver(dom);
    const rimIdx = obs?.m > 0 ? obs.analysis.rimIndex : null;

    // 1. Semi-Lagrangian clamped Catmull-Rom vorticity advection
    const vMid = [0, 0];
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (this._fvm.frozenMask[q]) {
          // Keep bound vorticity on solid rim cells so spectral viscosity diffuses it into fluid
          // for natural boundary-layer shedding; keep strictly interior solid cells at 0.
          wNext[q] = (rimIdx && rimIdx[q] >= 0) ? w[q] : 0;
          continue;
        }
        const x = x0 + (i + 0.5) * hx;
        const mx = x - 0.5 * dt * ux[q];
        const my = y - 0.5 * dt * uy[q];
        this._sampleVecBilinear(ux, uy, nx, ny, x0, y0, hx, hy, tiled, offset, mx, my, vMid);
        const sx = x - dt * vMid[0];
        const sy = y - dt * vMid[1];
        wNext[q] = this._sampleGridCatmull(w, nx, ny, x0, y0, hx, hy, tiled, offset, sx, sy);
      }
    }
    w.set(wNext);

    // 2. Inject Brinkman/curl forcing from moving tines and kinematic tools
    if (this._pushQueue.length) {
      if (!this.flowTuning?.jet) {
        const sigmaMin = 0.7 * Math.max(hx, hy);
        const pushObjs = this._pushQueue.map((p) => {
          const [px, py, fx, fy, dWake, pDt, U, L, a, tx, ty] = p;
          const fMag = Math.hypot(fx, fy) || 1;
          return {
            px, py, fx, fy,
            sigma: Math.max(dWake * 0.5, sigmaMin),
            dtPiece: pDt ?? dt,
            U: U ?? 0,
            L: L ?? 0,
            a: a ?? 0,
            tx: tx ?? fx / fMag,
            ty: ty ?? fy / fMag,
          };
        });
        const geom = { tiled, offset, walls: this.wallsOn, width: this.width, height: this.height };
        computePinBetas(pushObjs, (px, py, out) => this._sampleBathVel(px, py, out), geom, PIN_CAP_EPS);
        for (let i = 0; i < pushObjs.length; i++) {
          this._pushQueue[i][2] = pushObjs[i].fx;
          this._pushQueue[i][3] = pushObjs[i].fy;
        }
      }
      for (const p of this._pushQueue) {
        const [px, py, fx, fy, dWake, pDt] = p;
        const sigma = Math.max(dWake * 0.5, 0.7 * Math.max(hx, hy));
        const inv2Sig2 = 1 / (2 * sigma * sigma);
        const reach = 3.5 * sigma;
        const coef = (pDt ?? dt) / (TAU * sigma ** 4);
        const iFrom = Math.floor((px - reach - x0) / hx);
        const iTo = Math.ceil((px + reach - x0) / hx);
        const jFrom = Math.floor((py - reach - y0) / hy);
        const jTo = Math.ceil((py + reach - y0) / hy);
        const jLo = tiled ? jFrom : Math.max(0, jFrom);
        const jHi = tiled ? jTo : Math.min(ny - 1, jTo);
        const iLo = tiled ? iFrom : Math.max(0, iFrom);
        const iHi = tiled ? iTo : Math.min(nx - 1, iTo);
        for (let j = jLo; j <= jHi; j++) {
          const y = y0 + (j + 0.5) * hy;
          for (let i = iLo; i <= iHi; i++) {
            const x = x0 + (i + 0.5) * hx;
            const dx = tiled ? wrapX(x - px, y - py, this.width, this.height, offset) : x - px;
            const dy = tiled ? wrapY(x - px, y - py, this.width, this.height, offset) : y - py;
            const r2 = dx * dx + dy * dy;
            if (r2 > reach * reach) continue;
            const q = tiled ? tileCell(j, i, nx, ny, offset) : j * nx + i;
            if (!this._fvm.frozenMask[q]) {
              w[q] += coef * (fx * dy - fy * dx) * Math.exp(-r2 * inv2Sig2);
            }
          }
        }
      }
      this._pushQueue.length = 0;
      this.flowAge = 0;
    }

    if (this._vort.feedX && this._fedFlow) {
      const fxArr = this._vort.feedX, fyArr = this._vort.feedY;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          if (this._fvm.frozenMask[q]) continue;
          const e = i < nx - 1 ? q + 1 : tiled ? tileCell(j, i + 1, nx, ny, offset) : q;
          const west = i > 0 ? q - 1 : tiled ? tileCell(j, i - 1, nx, ny, offset) : q;
          const n = j < ny - 1 ? q + nx : tiled ? tileCell(j + 1, i, nx, ny, offset) : q;
          const s = j > 0 ? q - nx : tiled ? tileCell(j - 1, i, nx, ny, offset) : q;
          const dVy = (fyArr[e] - fyArr[west]) / (2 * hx);
          const dVx = (fxArr[n] - fxArr[s]) / (2 * hy);
          w[q] += TOOL_GRIP * (dVy - dVx);
        }
      }
      fxArr.fill(0);
      fyArr.fill(0);
      this._fedFlow = false;
      this.flowAge = 0;
    }

    // 3. Exact spectral viscosity + Rayleigh drag integration & streamfunction inversion
    const top = this._solveVorticityStream(dt);
    this.flowSpeed = top;
    this.flowAge += dt;
    const maxCoast = this.flowTuning?.coast ?? DEFAULT_FLOW_COAST;
    if (top < FLOW_CALM || this.flowAge > maxCoast) {
      this._stopFlow();
    } else {
      this.flowing = true;
    }
    this._vortSeeded = false;
  }

  _stopFlow() {
    if (this._vort) {
      this._vort.w.fill(0);
      this._vort.psi.fill(0);
      this._vort.ux.fill(0);
      this._vort.uy.fill(0);
    }
    this.flowing = false;
    this.flowAge = 0;
    this.flowSpeed = 0;
    this._pushQueue.length = 0;
    this._fedFlow = false;
    this._velValid = true;
  }

  // ---- EOS & Finite-Depth Marangoni Solver ---------------------------------

  _computePressure(gInk, gW, gClr) {
    if (!this.marangoniOn) return 0;
    const gTot = gInk + gClr;
    if (!(gTot > 1e-12)) return 0;
    if (this.eosMode === 'linear') {
      return this.linearAlpha * gTot;
    }
    if (this.eosMode === 'soft') {
      // Boundary-neutral ideal-area-mixing law: Q = sum_i g_i * Gamma_i, Pi = 2.5 * max(0, sqrt(Q) - 1.0).
      // Equilibrium gives A_i ~ g_i * m_i with zero mixed-boundary pressure dip; films below Q = 1 have
      // Pi = 0 and yield area when compressed by stronger films.
      return 2.5 * Math.max(0, Math.sqrt(Math.max(0, gW)) - GAMMA_EQ);
    }
    const gMax = this.gammaMax;
    const phi = gTot / gMax;
    const pi0 = 1 / (1 - GAMMA_EQ / gMax);
    let pRaw;
    if (phi <= PHI_KNEE) {
      pRaw = gW / (1 - phi);
    } else {
      const k = 1 - PHI_KNEE;
      pRaw = (gW / phi) * ((phi - PHI_KNEE * PHI_KNEE) / (k * k));
    }
    return Math.max(0, pRaw - pi0);
  }

  _solveMarangoniPotential() {
    const dom = this._ensureDomains();
    const { nx, ny, fx, fy } = dom;
    const fvm = this._fvm;
    const kt = this._ensureKTable(dom);
    const plan = this._getFFT(fx, fy);
    const { re, im } = plan;

    // Pack Pi with even-even mirror when walled (zero normal velocity at walls)
    this._packForFFT(fvm.pi, re, im, dom, false);
    fft2Pow2(plan, re, im, false);

    const { mob, mask } = kt;
    for (let q = 0; q < fx * fy; q++) {
      if (!mask[q]) { re[q] = 0; im[q] = 0; continue; }
      const m = mob[q];
      re[q] *= m;
      im[q] *= m;
    }
    fft2Pow2(plan, re, im, true);

    for (let j = 0; j < ny; j++) {
      const sRow = j * fx;
      const dRow = j * nx;
      for (let i = 0; i < nx; i++) {
        fvm.phiM[dRow + i] = re[sRow + i];
      }
    }
  }

  _hasSurfactant() {
    if (!this._fvm) return false;
    const { gammaInk, gammaClear, N } = this._fvm;
    for (let q = 0; q < N; q++) {
      if (gammaInk[q] > 1e-9 || gammaClear[q] > 1e-9) return true;
    }
    return false;
  }

  totalGammaGrid() {
    const dom = this._ensureDomains();
    const out = new Float64Array(dom.N);
    const { gammaInk, gammaClear } = this._fvm;
    for (let q = 0; q < dom.N; q++) out[q] = gammaInk[q] + gammaClear[q];
    return out;
  }

  totalSurfactantMass() {
    if (!this._fvm) return 0;
    const { hx, hy, N, gammaInk, gammaClear } = this._fvm;
    let sum = 0;
    for (let q = 0; q < N; q++) sum += gammaInk[q] + gammaClear[q];
    return sum * hx * hy;
  }

  inkMass() {
    if (!this._fvm) return 0;
    const { hx, hy, N, gammaInk } = this._fvm;
    let sum = 0;
    for (let q = 0; q < N; q++) sum += gammaInk[q];
    return sum * hx * hy;
  }

  clearMass() {
    if (!this._fvm) return 0;
    const { hx, hy, N, gammaClear } = this._fvm;
    let sum = 0;
    for (let q = 0; q < N; q++) sum += gammaClear[q];
    return sum * hx * hy;
  }

  speciesMass() {
    return [this.inkMass(), this.clearMass()];
  }

  // 1-pass separable 4th-order Shapiro filter [-1, 4, 10, 4, -1] / 16 on the flushed FVM advection
  // velocity field; zeroes Nyquist checkerboard oscillations while preserving smooth drop fronts.
  _smoothFvmVel(vx, vy, dom) {
    const fvm = this._fvm;
    const { nx, ny, N, tiled, offset } = dom;
    const { frozenMask } = fvm;
    if (!fvm.velTmpX || fvm.velTmpX.length !== N) {
      fvm.velTmpX = new Float64Array(N);
      fvm.velTmpY = new Float64Array(N);
    }
    const tx = fvm.velTmpX;
    const ty = fvm.velTmpY;
    const at = (arr, i, j) => {
      let q;
      if (tiled) {
        q = tileCell(j, i, nx, ny, offset);
      } else {
        if (i < 0 || i >= nx || j < 0 || j >= ny) return 0;
        q = j * nx + i;
      }
      return frozenMask[q] ? 0 : arr[q];
    };
    const inv16 = 1 / 16;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (frozenMask[q]) {
          tx[q] = 0;
          ty[q] = 0;
          continue;
        }
        tx[q] = (-at(vx, i - 2, j) + 4 * at(vx, i - 1, j) + 10 * vx[q] + 4 * at(vx, i + 1, j) - at(vx, i + 2, j)) * inv16;
        ty[q] = (-at(vy, i - 2, j) + 4 * at(vy, i - 1, j) + 10 * vy[q] + 4 * at(vy, i + 1, j) - at(vy, i + 2, j)) * inv16;
      }
    }
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (frozenMask[q]) {
          vx[q] = 0;
          vy[q] = 0;
          continue;
        }
        vx[q] = (-at(tx, i, j - 2) + 4 * at(tx, i, j - 1) + 10 * tx[q] + 4 * at(tx, i, j + 1) - at(tx, i, j + 2)) * inv16;
        vy[q] = (-at(ty, i, j - 2) + 4 * at(ty, i, j - 1) + 10 * ty[q] + 4 * at(ty, i, j + 1) - at(ty, i, j + 2)) * inv16;
      }
    }
  }

  // Advances 3-channel positivity-preserving FVM + substepped flow map advection, returning peak Marangoni speed
  _stepFVMAndVelocity(dt, includeBathFlow = true) {
    const dom = this._ensureDomains();
    const { nx, ny, hx, hy, N, tiled, offset, walled } = dom;
    const fvm = this._fvm;
    const {
      gammaInk, gWeighted, gammaClear, frozenMask,
      pi, phiM, uMx, uMy,
      fxInk, fxG, fxClr, fyInk, fyG, fyClr,
      uFaceX, vFaceY, outInk, outG, outClr, accUx, accUy,
    } = fvm;
    const { ux: uIncX, uy: uIncY } = this._vort;
    const gMax = this.gammaMax;
    const useJamming = this.eosMode === 'volmer';
    const useSpeedCap = this.eosMode !== 'linear';

    uMx.fill(0);
    uMy.fill(0);
    accUx.fill(0);
    accUy.fill(0);

    let left = dt;
    let peakMarangoni = 0;
    let movedFlow = false;
    let accDt = 0;
    let accMove = 0;
    const maxSubs = 24;
    const invHx = 1 / hx, invHy = 1 / hy;
    const flowCellMin = Math.min(dom.mhx, dom.mhy);
    const flushThresh = 0.9 * flowCellMin;

    for (let sub = 0; sub < maxSubs && left > 1e-10; sub++) {
      let maxPi = 0;
      if (this.marangoniOn) {
        const sponge = dom.mode === 'open' ? dom.sponge : null;
        for (let q = 0; q < N; q++) {
          if (frozenMask[q]) { pi[q] = 0; continue; }
          let p = this._computePressure(gammaInk[q], gWeighted[q], gammaClear[q]);
          if (sponge) p *= sponge[q];
          pi[q] = p;
          if (p > maxPi) maxPi = p;
        }
        // Neutralize solid obstacle pressure by smoothly infilling from neighboring fluid cells
        // so frozen ink never acts as a permanent surfactant radiator in the FFT.
        if (this.frozenCells.size > 0 && maxPi > 1e-12) {
          for (let pass = 0; pass < 2; pass++) {
            for (let j = 0; j < ny; j++) {
              for (let i = 0; i < nx; i++) {
                const q = j * nx + i;
                if (!frozenMask[q]) continue;
                let sum = 0, cnt = 0;
                for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
                  const nb = gridIdx(i + dx, j + dy, nx, ny, tiled, offset);
                  if (nb >= 0 && !frozenMask[nb]) { sum += pi[nb]; cnt++; }
                }
                if (cnt > 0) pi[q] = sum / cnt;
              }
            }
          }
        }
      } else {
        pi.fill(0);
      }

      if (maxPi > 1e-12) {
        this._solveMarangoniPotential();
      } else {
        phiM.fill(0);
      }

      let maxU = 0;
      // Face velocities (East and North faces of each cell q); outer boundary faces are zero-flux when !tiled
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          const fq = frozenMask[q];

          // East face
          let uf = 0;
          if (!fq && (tiled || i < nx - 1)) {
            const e = tiled ? tileCell(j, i + 1, nx, ny, offset) : q + 1;
            if (!frozenMask[e]) {
              let um = 0;
              if (maxPi > 1e-12) {
                const phiFace = (gammaInk[q] + gammaClear[q] + gammaInk[e] + gammaClear[e]) * 0.5 / gMax;
                const jam = useJamming ? Math.max(K_FLOOR, 1 - Math.min(phiFace, PHI_KNEE)) : 1;
                um = -(phiM[e] - phiM[q]) * invHx * jam;
                if (useSpeedCap) um /= Math.hypot(1, um / VOLMER_SPEED_CAP);
                if (Math.abs(um) > peakMarangoni) peakMarangoni = Math.abs(um);
              }
              const ui = includeBathFlow ? 0.5 * (uIncX[q] + uIncX[e]) : 0;
              uf = um + ui;
              if (Math.abs(uf) * invHx > maxU) maxU = Math.abs(uf) * invHx;
            }
          }
          uFaceX[q] = uf;

          // North face
          let vf = 0;
          if (!fq && (tiled || j < ny - 1)) {
            const n = tiled ? tileCell(j + 1, i, nx, ny, offset) : q + nx;
            if (!frozenMask[n]) {
              let vm = 0;
              if (maxPi > 1e-12) {
                const phiFace = (gammaInk[q] + gammaClear[q] + gammaInk[n] + gammaClear[n]) * 0.5 / gMax;
                const jam = useJamming ? Math.max(K_FLOOR, 1 - Math.min(phiFace, PHI_KNEE)) : 1;
                vm = -(phiM[n] - phiM[q]) * invHy * jam;
                if (useSpeedCap) vm /= Math.hypot(1, vm / VOLMER_SPEED_CAP);
                if (Math.abs(vm) > peakMarangoni) peakMarangoni = Math.abs(vm);
              }
              const vi = includeBathFlow ? 0.5 * (uIncY[q] + uIncY[n]) : 0;
              vf = vm + vi;
              if (Math.abs(vf) * invHy > maxU) maxU = Math.abs(vf) * invHy;
            }
          }
          vFaceY[q] = vf;
        }
      }

      if (maxU < 1e-12) break;

      let maxDiv = maxU;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          const wIdx = tiled ? tileCell(j, i - 1, nx, ny, offset) : i > 0 ? q - 1 : -1;
          const sIdx = tiled ? tileCell(j - 1, i, nx, ny, offset) : j > 0 ? q - nx : -1;
          const d = ((wIdx >= 0 ? Math.abs(uFaceX[wIdx]) : 0) + ((tiled || i < nx - 1) ? Math.abs(uFaceX[q]) : 0)) * invHx
            + ((sIdx >= 0 ? Math.abs(vFaceY[sIdx]) : 0) + ((tiled || j < ny - 1) ? Math.abs(vFaceY[q]) : 0)) * invHy;
          if (d > maxDiv) maxDiv = d;
        }
      }

      // Always enforce strict CFL <= 0.25 on every substep (never dump remaining dt at CFL >> 1, T-1).
      const step = Math.min(left, 0.25 / maxDiv);
      const sx = step * invHx;
      const sy = step * invHy;

      outInk.fill(0);
      outG.fill(0);
      outClr.fill(0);

      // Reconstruct instantaneous cell-centered total velocity (u_inc + u_M) for accumulated characteristic tracking
      let subPeakU = 0;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          const wIdx = tiled ? tileCell(j, i - 1, nx, ny, offset) : i > 0 ? q - 1 : -1;
          const sIdx = tiled ? tileCell(j - 1, i, nx, ny, offset) : j > 0 ? q - nx : -1;
          const uL = wIdx >= 0 ? uFaceX[wIdx] : 0;
          const uR = (tiled || i < nx - 1) ? uFaceX[q] : 0;
          const vD = sIdx >= 0 ? vFaceY[sIdx] : 0;
          const vU = (tiled || j < ny - 1) ? vFaceY[q] : 0;
          const vx = 0.5 * (uL + uR);
          const vy = 0.5 * (vD + vU);
          uMx[q] = vx;
          uMy[q] = vy;
          accUx[q] += step * vx;
          accUy[q] += step * vy;
          const sp = Math.abs(vx) + Math.abs(vy);
          if (sp > subPeakU) subPeakU = sp;
        }
      }
      accDt += step;
      accMove += step * subPeakU;
      movedFlow = true;

      const lastSub = sub === maxSubs - 1 || left - step <= 1e-10;
      if (accDt > 0 && (lastSub || accMove >= flushThresh)) {
        const invAccDt = 1 / accDt;
        for (let q = 0; q < N; q++) {
          accUx[q] *= invAccDt;
          accUy[q] *= invAccDt;
        }
        this._smoothFvmVel(accUx, accUy, dom);
        this._advectFlowField(accDt, accUx, accUy);
        accDt = 0;
        accMove = 0;
        if (!lastSub) {
          accUx.fill(0);
          accUy.fill(0);
        }
      }

      // Compute MUSCL van Leer face fluxes for East & North faces
      const musclVal = (arr, qUp, qDn, qFar) => {
        const cUp = arr[qUp];
        if (!(cUp > 0)) return 0;
        if (qFar < 0) return cUp;
        const cDn = arr[qDn];
        const cFar = arr[qFar];
        const d1 = cUp - cFar;
        const d2 = cDn - cUp;
        if (d1 * d2 <= 0) return cUp;
        return Math.max(0, cUp + (d1 * d2) / (d1 + d2));
      };

      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;

          // East face flux
          const uf = uFaceX[q];
          if (uf !== 0) {
            const e = tiled ? tileCell(j, i + 1, nx, ny, offset) : q + 1;
            const up = uf > 0 ? q : e;
            const dn = uf > 0 ? e : q;
            const far = uf > 0
              ? (tiled ? tileCell(j, i - 1, nx, ny, offset) : i > 0 ? q - 1 : -1)
              : (tiled ? tileCell(j, i + 2, nx, ny, offset) : i + 2 < nx ? q + 2 : -1);
            const rInk = musclVal(gammaInk, up, dn, far);
            const rClr = musclVal(gammaClear, up, dn, far);
            const rTot = rInk + rClr;
            let rG = 0;
            if (rTot > 0) {
              const gUp = (gammaInk[up] + gammaClear[up]) > 1e-12 ? gWeighted[up] / (gammaInk[up] + gammaClear[up]) : 1;
              const gDn = (gammaInk[dn] + gammaClear[dn]) > 1e-12 ? gWeighted[dn] / (gammaInk[dn] + gammaClear[dn]) : gUp;
              const gFar = far >= 0 && (gammaInk[far] + gammaClear[far]) > 1e-12 ? gWeighted[far] / (gammaInk[far] + gammaClear[far]) : gUp;
              let gFace = gUp;
              const d1 = gUp - gFar, d2 = gDn - gUp;
              if (d1 * d2 > 0) gFace = clamp(gUp + (d1 * d2) / (d1 + d2), Math.min(gUp, gDn), Math.max(gUp, gDn));
              rG = rTot * gFace;
            }
            fxInk[q] = rInk * uf;
            fxG[q] = rG * uf;
            fxClr[q] = rClr * uf;
            const dIdx = uf > 0 ? q : e;
            outInk[dIdx] += Math.abs(fxInk[q]) * sx;
            outG[dIdx] += Math.abs(fxG[q]) * sx;
            outClr[dIdx] += Math.abs(fxClr[q]) * sx;
          } else {
            fxInk[q] = fxG[q] = fxClr[q] = 0;
          }

          // North face flux
          const vf = vFaceY[q];
          if (vf !== 0) {
            const n = tiled ? tileCell(j + 1, i, nx, ny, offset) : q + nx;
            const up = vf > 0 ? q : n;
            const dn = vf > 0 ? n : q;
            const far = vf > 0
              ? (tiled ? tileCell(j - 1, i, nx, ny, offset) : j > 0 ? q - nx : -1)
              : (tiled ? tileCell(j + 2, i, nx, ny, offset) : j + 2 < ny ? q + 2 * nx : -1);
            const rInk = musclVal(gammaInk, up, dn, far);
            const rClr = musclVal(gammaClear, up, dn, far);
            const rTot = rInk + rClr;
            let rG = 0;
            if (rTot > 0) {
              const gUp = (gammaInk[up] + gammaClear[up]) > 1e-12 ? gWeighted[up] / (gammaInk[up] + gammaClear[up]) : 1;
              const gDn = (gammaInk[dn] + gammaClear[dn]) > 1e-12 ? gWeighted[dn] / (gammaInk[dn] + gammaClear[dn]) : gUp;
              const gFar = far >= 0 && (gammaInk[far] + gammaClear[far]) > 1e-12 ? gWeighted[far] / (gammaInk[far] + gammaClear[far]) : gUp;
              let gFace = gUp;
              const d1 = gUp - gFar, d2 = gDn - gUp;
              if (d1 * d2 > 0) gFace = clamp(gUp + (d1 * d2) / (d1 + d2), Math.min(gUp, gDn), Math.max(gUp, gDn));
              rG = rTot * gFace;
            }
            fyInk[q] = rInk * vf;
            fyG[q] = rG * vf;
            fyClr[q] = rClr * vf;
            const dIdx = vf > 0 ? q : n;
            outInk[dIdx] += Math.abs(fyInk[q]) * sy;
            outG[dIdx] += Math.abs(fyG[q]) * sy;
            outClr[dIdx] += Math.abs(fyClr[q]) * sy;
          } else {
            fyInk[q] = fyG[q] = fyClr[q] = 0;
          }
        }
      }

      // Coupled Zalesak positivity limiter per donor cell (preserves exact gWeighted / Gamma ratio bounds)
      for (let q = 0; q < N; q++) {
        const sInk = outInk[q] > gammaInk[q] && outInk[q] > 1e-15 ? (0.98 * gammaInk[q]) / outInk[q] : 1;
        const sG = outG[q] > gWeighted[q] && outG[q] > 1e-15 ? (0.98 * gWeighted[q]) / outG[q] : 1;
        const sClr = outClr[q] > gammaClear[q] && outClr[q] > 1e-15 ? (0.98 * gammaClear[q]) / outClr[q] : 1;
        const sMin = Math.min(sInk, sG, sClr);
        if (sMin < 1) this._zalesakBinds = (this._zalesakBinds ?? 0) + 1;
        outInk[q] = sMin;
        outG[q] = sMin;
        outClr[q] = sMin;
      }

      // Conservative flux update
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          if (fxInk[q] !== 0 || fxClr[q] !== 0 || fxG[q] !== 0) {
            const e = tiled ? tileCell(j, i + 1, nx, ny, offset) : q + 1;
            const dIdx = fxInk[q] + fxClr[q] >= 0 ? q : e;
            const dInk = fxInk[q] * sx * outInk[dIdx];
            const dG = fxG[q] * sx * outG[dIdx];
            const dClr = fxClr[q] * sx * outClr[dIdx];
            gammaInk[q] -= dInk; gammaInk[e] += dInk;
            gWeighted[q] -= dG; gWeighted[e] += dG;
            gammaClear[q] -= dClr; gammaClear[e] += dClr;
          }
          if (fyInk[q] !== 0 || fyClr[q] !== 0 || fyG[q] !== 0) {
            const n = tiled ? tileCell(j + 1, i, nx, ny, offset) : q + nx;
            const dIdx = fyInk[q] + fyClr[q] >= 0 ? q : n;
            const dInk = fyInk[q] * sy * outInk[dIdx];
            const dG = fyG[q] * sy * outG[dIdx];
            const dClr = fyClr[q] * sy * outClr[dIdx];
            gammaInk[q] -= dInk; gammaInk[n] += dInk;
            gWeighted[q] -= dG; gWeighted[n] += dG;
            gammaClear[q] -= dClr; gammaClear[n] += dClr;
          }
        }
      }
      for (let q = 0; q < N; q++) {
        if (gammaInk[q] < 0) gammaInk[q] = 0;
        if (gWeighted[q] < 0) gWeighted[q] = 0;
        if (gammaClear[q] < 0) gammaClear[q] = 0;
      }
      left -= step;
    }
    // Track any physical time dropped by maxSubs under strict CFL <= 0.25 (time-dilation diagnostic).
    if (left > 1e-6) this._cflDroppedDt = (this._cflDroppedDt ?? 0) + left;

    if (accDt > 0) {
      const invAccDt = 1 / accDt;
      for (let q = 0; q < N; q++) {
        accUx[q] *= invAccDt;
        accUy[q] *= invAccDt;
      }
      this._smoothFvmVel(accUx, accUy, dom);
      this._advectFlowField(accDt, accUx, accUy);
    }

    if (movedFlow) this._movingTicks++;
    this._fvmMovedFlow = movedFlow;
    this.flowSpeedM = peakMarangoni;
    return peakMarangoni;
  }

  // ---- Characteristic Flow Map (BiMocq2) & Atlas Re-anchoring --------------

  _isPosFrozen(x, y) {
    if (!this.frozenCells.size || !this._dom || !this._flow?.frozenMask) return false;
    const dom = this._dom;
    const fx = (x - dom.x0) / dom.mhx;
    const fy = (y - dom.y0) / dom.mhy;
    const ci = dom.tiled ? mod(Math.floor(fx), dom.mx) : clamp(Math.floor(fx), 0, dom.mx - 1);
    const cj = dom.tiled ? mod(Math.floor(fy), dom.my) : clamp(Math.floor(fy), 0, dom.my - 1);
    const q = dom.tiled ? tileCell(cj, ci, dom.mx, dom.my, dom.offset) : cj * dom.mx + ci;
    return Boolean(this._flow.frozenMask[q]);
  }

  _clampBacktraceOutsideFrozen(sx, sy, bx, by, steps = 5) {
    if (!this.frozenCells.size || !this._isPosFrozen(bx, by)) return [bx, by];
    let lo = 0, hi = 1;
    let lx = sx, ly = sy;
    const dom = this._dom;
    for (let s = 0; s < steps; s++) {
      const mid = 0.5 * (lo + hi);
      let mx = sx + (bx - sx) * mid;
      let my = sy + (by - sy) * mid;
      if (dom.walled) {
        const hw = dom.W / 2, hh = dom.H / 2;
        mx = clamp(mx, -hw, hw);
        my = clamp(my, -hh, hh);
      }
      if (this._isPosFrozen(mx, my)) {
        hi = mid;
      } else {
        lo = mid;
        lx = mx;
        ly = my;
      }
    }
    return [lx, ly];
  }

  _sampleDispLayer(dxArr, dyArr, x, y, out, selfDx = 0, selfDy = 0) {
    const dom = this._dom;
    const fl = this._flow;
    if (!dom || !dxArr || !dyArr) { out[0] = 0; out[1] = 0; return out; }
    if (!this.frozenCells.size) {
      this._samplePairCatmull(dxArr, dyArr, dom.mx, dom.my, dom.x0, dom.y0, dom.mhx, dom.mhy, dom.tiled, dom.offset, x, y, out);
      return out;
    }
    const { mx, my, x0, y0, mhx, mhy, tiled, offset } = dom;
    const fMask = fl.frozenMask;
    const rx = (x - x0) / mhx - 0.5;
    const ry = (y - y0) / mhy - 0.5;
    const fx = tiled ? rx : clamp(rx, 0, mx - 1.000001);
    const fy = tiled ? ry : clamp(ry, 0, my - 1.000001);
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tap = (ii, jj) => (tiled ? tileCell(jj, ii, mx, my, offset) : clamp(jj, 0, my - 1) * mx + clamp(ii, 0, mx - 1));
    let anyFrozen = false;
    for (let r = -1; r <= 2 && !anyFrozen; r++) {
      for (let c = -1; c <= 2; c++) {
        if (fMask[tap(ix + c, iy + r)]) { anyFrozen = true; break; }
      }
    }
    if (!anyFrozen) {
      this._samplePairCatmull(dxArr, dyArr, mx, my, x0, y0, mhx, mhy, tiled, offset, x, y, out);
      return out;
    }
    // Same-side fluid-only 2x2 bilinear fallback near frozen obstacles.
    const tx = fx - ix, ty = fy - iy;
    const qs = [tap(ix, iy), tap(ix + 1, iy), tap(ix, iy + 1), tap(ix + 1, iy + 1)];
    const ws = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty];
    let sx = 0, sy = 0, wSum = 0;
    for (let k = 0; k < 4; k++) {
      const qk = qs[k];
      if (!fMask[qk]) {
        const w = ws[k];
        sx += dxArr[qk] * w;
        sy += dyArr[qk] * w;
        wSum += w;
      }
    }
    if (wSum > 1e-6) {
      out[0] = sx / wSum;
      out[1] = sy / wSum;
    } else {
      out[0] = selfDx;
      out[1] = selfDy;
    }
    return out;
  }

  _sampleFlowDisp(x, y, out, selfDx = 0, selfDy = 0) {
    const fl = this._flow;
    if (!this._dom || !fl || !this._flowMoved) { out[0] = 0; out[1] = 0; return out; }
    return this._sampleDispLayer(fl.dx, fl.dy, x, y, out, selfDx, selfDy);
  }

  _advectFlowField(dt, velX, velY, countTick = false) {
    const dom = this._ensureDomains();
    const fl = this._flow;
    const { nx, ny, hx, hy, tiled, offset, mx, my, mhx, mhy, x0, y0, walled, W, H } = dom;
    const { dx, dy, tmpDx, tmpDy, frozenMask: fMask } = fl;
    const hw = W / 2, hh = H / 2;
    const hasFrozen = this.frozenCells.size > 0;
    const v1 = [0, 0], v2 = [0, 0], oldD = [0, 0];

    for (let j = 0; j < my; j++) {
      const y = y0 + (j + 0.5) * mhy;
      for (let i = 0; i < mx; i++) {
        const q = j * mx + i;
        if (hasFrozen && fMask[q]) {
          tmpDx[q] = dx[q];
          tmpDy[q] = dy[q];
          continue;
        }
        const x = x0 + (i + 0.5) * mhx;
        this._sampleVecBilinear(velX, velY, nx, ny, x0, y0, hx, hy, tiled, offset, x, y, v1);
        let mxp = x - 0.5 * dt * v1[0];
        let myp = y - 0.5 * dt * v1[1];
        if (walled) { mxp = clamp(mxp, -hw, hw); myp = clamp(myp, -hh, hh); }
        let bx, by;
        if (hasFrozen && this._isPosFrozen(mxp, myp)) {
          [bx, by] = this._clampBacktraceOutsideFrozen(x, y, x - dt * v1[0], y - dt * v1[1]);
        } else {
          this._sampleVecBilinear(velX, velY, nx, ny, x0, y0, hx, hy, tiled, offset, mxp, myp, v2);
          bx = x - dt * v2[0];
          by = y - dt * v2[1];
          if (walled) { bx = clamp(bx, -hw, hw); by = clamp(by, -hh, hh); }
          if (hasFrozen && this._isPosFrozen(bx, by)) {
            [bx, by] = this._clampBacktraceOutsideFrozen(x, y, bx, by);
          }
        }
        this._sampleFlowDisp(bx, by, oldD, dx[q], dy[q]);
        const [rx, ry] = tiled ? this._wrapRel(bx - x, by - y) : [bx - x, by - y];
        tmpDx[q] = rx + oldD[0];
        tmpDy[q] = ry + oldD[1];
      }
    }
    dx.set(tmpDx);
    dy.set(tmpDy);
    this._flowMoved = true;
    if (countTick) this._movingTicks++;
  }

  _advectFlowByVelocity(dt, useInc, useMar) {
    const dom = this._ensureDomains();
    if (useInc && !useMar) {
      const stepCfl = this.flowSpeed > 1e-6 ? 0.35 * Math.min(dom.hx, dom.hy) / this.flowSpeed : dt;
      const nSub = Math.min(12, Math.max(1, Math.ceil(dt / Math.max(1e-6, stepCfl))));
      const subDt = dt / nSub;
      for (let s = 0; s < nSub; s++) {
        this._advectFlowField(subDt, this._vort.ux, this._vort.uy, s === nSub - 1);
      }
      return;
    }
    if (this.frozenCells.size > 0 && this.flowSpeedM > 1e-6) {
      const stepCfl = 0.35 * Math.min(dom.hx, dom.hy) / this.flowSpeedM;
      const nSub = Math.min(12, Math.max(1, Math.ceil(dt / Math.max(1e-6, stepCfl))));
      const subDt = dt / nSub;
      for (let s = 0; s < nSub; s++) {
        this._advectFlowField(subDt, this._fvm.uMx, this._fvm.uMy, s === nSub - 1);
      }
      return;
    }
    this._advectFlowField(dt, this._fvm.uMx, this._fvm.uMy, true);
  }

  _applyObstacleVelocityField(ux, uy) {
    const dom = this._ensureDomains();
    let maxU = 0;
    for (let i = 0; i < ux.length; i++) {
      const s = Math.hypot(ux[i], uy[i]);
      if (s > maxU) maxU = s;
    }
    if (!(maxU > 1e-9)) return;
    const hMin = Math.min(dom.hx, dom.hy);
    const nSub = Math.min(12, Math.max(1, Math.ceil(maxU / (0.35 * hMin))));
    const subDt = 1 / nSub;
    for (let s = 0; s < nSub; s++) {
      this._advectFlowField(subDt, ux, uy, false);
    }
  }

  _advectFvmByForwardFn(forwardFn) {
    const dom = this._ensureDomains();
    const { nx, ny, hx, hy, x0, y0, walled, W, H, tiled, offset } = dom;
    const hw = W / 2, hh = H / 2;
    const fvm = this._fvm;
    const dstInk = new Float64Array(dom.N);
    const dstG = new Float64Array(dom.N);
    const dstClr = new Float64Array(dom.N);
    const { gammaInk, gWeighted, gammaClear, frozenMask } = fvm;
    const out = [0, 0];
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        const vInk = gammaInk[q], vG = gWeighted[q], vClr = gammaClear[q];
        if (!(vInk > 0 || vClr > 0)) continue;
        if (frozenMask[q]) {
          dstInk[q] += vInk; dstG[q] += vG; dstClr[q] += vClr;
          continue;
        }
        const x = x0 + (i + 0.5) * hx;
        forwardFn(x, y, out);
        let tx = out[0], ty = out[1];
        if (tiled) [tx, ty] = this._wrapPos(tx, ty);
        else if (walled) { tx = clamp(tx, -hw + 0.5 * hx, hw - 0.5 * hx); ty = clamp(ty, -hh + 0.5 * hy, hh - 0.5 * hy); }
        const fx = (tx - x0) / hx - 0.5;
        const fy = (ty - y0) / hy - 0.5;
        const i0 = Math.floor(fx), j0 = Math.floor(fy);
        const a = fx - i0, b = fy - j0;
        const ws = [(1 - a) * (1 - b), a * (1 - b), (1 - a) * b, a * b];
        for (let k = 0; k < 4; k++) {
          const ci = i0 + (k & 1);
          const cj = j0 + (k >> 1);
          const idx = tiled ? tileCell(cj, ci, nx, ny, offset) : clamp(cj, 0, ny - 1) * nx + clamp(ci, 0, nx - 1);
          dstInk[idx] += vInk * ws[k];
          dstG[idx] += vG * ws[k];
          dstClr[idx] += vClr * ws[k];
        }
      }
    }
    gammaInk.set(dstInk);
    gWeighted.set(dstG);
    gammaClear.set(dstClr);
  }

  _composeToolForward(forwardFn, { skipObstacleCorrection = false, stepFn = null, steps = 1, inverseFn = null } = {}) {
    const dom = this._ensureDomains();
    const fl = this._flow;
    const { mx, my, mhx, mhy, x0, y0, walled, W, H, nx, ny, hx, hy, tiled, offset } = dom;
    const { dx, dy, tmpDx, tmpDy, frozenMask: fMask } = fl;
    const hw = W / 2, hh = H / 2;
    const hasFrozen = this.frozenCells.size > 0;
    const out = [0, 0], oldD = [0, 0];

    // Update backward displacement map via exact inverseFn when supplied, else fixed-point inversion of forwardFn
    for (let j = 0; j < my; j++) {
      const y = y0 + (j + 0.5) * mhy;
      for (let i = 0; i < mx; i++) {
        const q = j * mx + i;
        const x = x0 + (i + 0.5) * mhx;
        if (hasFrozen && fMask[q]) {
          tmpDx[q] = dx[q];
          tmpDy[q] = dy[q];
          continue;
        }
        let bx = x, by = y;
        if (inverseFn) {
          inverseFn(x, y, out);
          bx = out[0];
          by = out[1];
        } else if (steps > 1 && stepFn) {
          for (let m = 0; m < steps; m++) {
            let qx = bx, qy = by;
            for (let it = 0; it < 6; it++) {
              stepFn(qx, qy, out);
              const nxq = bx - (out[0] - qx);
              const nyq = by - (out[1] - qy);
              const err2 = (nxq - qx) * (nxq - qx) + (nyq - qy) * (nyq - qy);
              qx = nxq;
              qy = nyq;
              if (err2 < 1e-10) break;
            }
            bx = qx;
            by = qy;
          }
        } else {
          for (let it = 0; it < 6; it++) {
            forwardFn(bx, by, out);
            const nbx = x - (out[0] - bx);
            const nby = y - (out[1] - by);
            const err2 = (nbx - bx) * (nbx - bx) + (nby - by) * (nby - by);
            bx = nbx;
            by = nby;
            if (err2 < 1e-10) break;
          }
        }
        if (walled) { bx = clamp(bx, -hw, hw); by = clamp(by, -hh, hh); }
        if (hasFrozen && this._isPosFrozen(bx, by)) {
          [bx, by] = this._clampBacktraceOutsideFrozen(x, y, bx, by);
        }
        this._sampleFlowDisp(bx, by, oldD, dx[q], dy[q]);
        const [rx, ry] = tiled ? this._wrapRel(bx - x, by - y) : [bx - x, by - y];
        tmpDx[q] = rx + oldD[0];
        tmpDy[q] = ry + oldD[1];
      }
    }
    dx.set(tmpDx);
    dy.set(tmpDy);
    this._flowMoved = true;
    this._movingTicks++;

    if (!skipObstacleCorrection && hasFrozen) {
      const obs = this._ensureObstacleSolver(dom);
      if (obs && obs.m > 0) {
        const N = dom.N;
        const uxTool = new Float64Array(N);
        const uyTool = new Float64Array(N);
        const corrUx = new Float64Array(N);
        const corrUy = new Float64Array(N);
        for (let j = 0; j < ny; j++) {
          const y = y0 + (j + 0.5) * hy;
          for (let i = 0; i < nx; i++) {
            const q = j * nx + i;
            const x = x0 + (i + 0.5) * hx;
            forwardFn(x, y, out);
            uxTool[q] = out[0] - x;
            uyTool[q] = out[1] - y;
          }
        }
        computeToolCorrection({
          obs, uxTool, uyTool,
          applyGFn: (srcW) => this._solvePoissonField(srcW, dom),
          nx, ny, hx, hy, tiled, offset, walled,
          outUx: corrUx, outUy: corrUy,
        });
        this._applyObstacleVelocityField(corrUx, corrUy);
      }
    }

    // Conservatively advect FVM concentrations by forwardFn when surfactant is present
    if (this._hasSurfactant()) {
      this._advectFvmByForwardFn(forwardFn);
    }
  }

  _estimateMaxFrob() {
    const dom = this._dom;
    const fl = this._flow;
    if (!dom || !fl || !this._flowMoved) return Math.SQRT2;
    const { mx, my, mhx, mhy, tiled, offset } = dom;
    const { dx, dy } = fl;
    const inv2hx = 1 / (2 * mhx), inv2hy = 1 / (2 * mhy);
    let maxF2 = 2;
    for (let j = 0; j < my; j++) {
      for (let i = 0; i < mx; i++) {
        const l = tiled ? tileCell(j, i - 1, mx, my, offset) : j * mx + Math.max(0, i - 1);
        const r = tiled ? tileCell(j, i + 1, mx, my, offset) : j * mx + Math.min(mx - 1, i + 1);
        const d = tiled ? tileCell(j - 1, i, mx, my, offset) : Math.max(0, j - 1) * mx + i;
        const u = tiled ? tileCell(j + 1, i, mx, my, offset) : Math.min(my - 1, j + 1) * mx + i;
        const f11 = 1 + (dx[r] - dx[l]) * inv2hx;
        const f21 = (dy[r] - dy[l]) * inv2hx;
        const f12 = (dx[u] - dx[d]) * inv2hy;
        const f22 = 1 + (dy[u] - dy[d]) * inv2hy;
        const f2 = f11 * f11 + f21 * f21 + f12 * f12 + f22 * f22;
        if (f2 > maxF2) maxF2 = f2;
      }
    }
    fl.maxFrob = Math.sqrt(maxF2);
    return fl.maxFrob;
  }

  _invertPostOps(x, y, out) {
    let px = x, py = y;
    for (let k = this._postOps.length - 1; k >= 0; k--) {
      const op = this._postOps[k];
      if (op.kind === 'combShearWhole') {
        const move = this._combShift(op.sh, (px - op.ax) * op.nx + (py - op.ay) * op.ny) * (op.p - op.p0);
        px -= op.mx * move;
        py -= op.my * move;
      } else if (op.kind === 'combShear') {
        const { ax, ay, mx, my, nx, ny, sh, F0, F1 } = op;
        const w = sh.w;
        const rx = px - ax, ry = py - ay;
        const a = rx * mx + ry * my;
        const shift = this._combShift(sh, rx * nx + ry * ny);
        const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
        const dg = (u) => (u <= 0 || u >= 1 ? 0 : 6 * u * (1 - u));
        let a0 = a - shift * g((F1 - a) / w + 0.5);
        for (let it = 0; it < 8; it++) {
          const u = (F1 - a0) / w + 0.5;
          const f = a0 + shift * g(u) - a;
          if (Math.abs(f) < 1e-10) break;
          a0 -= f / (1 - (shift * dg(u)) / w);
        }
        const aPrev = a0 + shift * g((F0 - a0) / w + 0.5);
        const move = aPrev - a;
        px += mx * move;
        py += my * move;
      }
    }
    out[0] = px; out[1] = py;
    return out;
  }

  evalFlowInverse(x, y, out = [0, 0]) {
    if (!this._dom) { out[0] = x; out[1] = y; return out; }
    const tmp = [0, 0];
    this._invertPostOps(x, y, tmp);
    const disp = [0, 0];
    if (this._flowMoved) {
      this._sampleFlowDisp(tmp[0], tmp[1], disp);
      tmp[0] += disp[0];
      tmp[1] += disp[1];
    }
    const chain = this._flowChain;
    if (chain && chain.length) {
      for (let k = chain.length - 1; k >= 0; k--) {
        this._sampleDispLayer(chain[k].dx, chain[k].dy, tmp[0], tmp[1], disp);
        tmp[0] += disp[0];
        tmp[1] += disp[1];
      }
    }
    out[0] = tmp[0];
    out[1] = tmp[1];
    return out;
  }

  flowJacobianDet(x, y, eps = 0.05) {
    const a = [0, 0], b = [0, 0], c = [0, 0], d = [0, 0];
    this.evalFlowInverse(x + eps, y, a);
    this.evalFlowInverse(x - eps, y, b);
    this.evalFlowInverse(x, y + eps, c);
    this.evalFlowInverse(x, y - eps, d);
    const [abx, aby] = this._wrapRel(a[0] - b[0], a[1] - b[1]);
    const [cdx, cdy] = this._wrapRel(c[0] - d[0], c[1] - d[1]);
    return (abx * cdy - aby * cdx) / (4 * eps * eps);
  }

  _sampleScalarKeys(arr, nx, ny, x0, y0, hx, hy, tiled, offset, x, y, aCoef, loClamp, hiClamp) {
    const rx = (x - x0) / hx - 0.5;
    const ry = (y - y0) / hy - 0.5;
    const fx = tiled ? rx : clamp(rx, 0, nx - 1.000001);
    const fy = tiled ? ry : clamp(ry, 0, ny - 1.000001);
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const interior = ix >= 1 && ix + 2 < nx && iy >= 1 && iy + 2 < ny;
    let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
    for (let r = -1; r <= 2; r++) {
      const jj = iy + r;
      let p0, p1, p2, p3;
      if (interior) {
        const base = jj * nx + ix;
        p0 = base - 1; p1 = base; p2 = base + 1; p3 = base + 2;
      } else if (tiled) {
        if (!offset) {
          const rjj = (((jj % ny) + ny) % ny) * nx;
          p0 = rjj + (((ix - 1) % nx) + nx) % nx;
          p1 = rjj + ((ix % nx) + nx) % nx;
          p2 = rjj + (((ix + 1) % nx) + nx) % nx;
          p3 = rjj + (((ix + 2) % nx) + nx) % nx;
        } else {
          p0 = tileCell(jj, ix - 1, nx, ny, offset);
          p1 = tileCell(jj, ix, nx, ny, offset);
          p2 = tileCell(jj, ix + 1, nx, ny, offset);
          p3 = tileCell(jj, ix + 2, nx, ny, offset);
        }
      } else {
        const row = clamp(jj, 0, ny - 1) * nx;
        p0 = row + clamp(ix - 1, 0, nx - 1);
        p1 = row + clamp(ix, 0, nx - 1);
        p2 = row + clamp(ix + 1, 0, nx - 1);
        p3 = row + clamp(ix + 2, 0, nx - 1);
      }
      const val = cubHermite(arr[p0], arr[p1], arr[p2], arr[p3], tx, aCoef);
      if (r === -1) r0 = val;
      else if (r === 0) r1 = val;
      else if (r === 1) r2 = val;
      else r3 = val;
    }
    return clamp(cubHermite(r0, r1, r2, r3, ty, aCoef), loClamp, hiClamp);
  }

  _evalCellSdf4x4(cid16, d16, targetCid, tx, ty, aCoef, sdfMax) {
    let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
    for (let r = 0; r < 4; r++) {
      const b = r * 4;
      const p0 = cid16[b] === targetCid ? d16[b] : -d16[b];
      const p1 = cid16[b + 1] === targetCid ? d16[b + 1] : -d16[b + 1];
      const p2 = cid16[b + 2] === targetCid ? d16[b + 2] : -d16[b + 2];
      const p3 = cid16[b + 3] === targetCid ? d16[b + 3] : -d16[b + 3];
      const val = cubHermite(p0, p1, p2, p3, tx, aCoef);
      if (r === 0) r0 = val;
      else if (r === 1) r1 = val;
      else if (r === 2) r2 = val;
      else r3 = val;
    }
    return clamp(cubHermite(r0, r1, r2, r3, ty, aCoef), -sdfMax, sdfMax);
  }

  _rebuildAtlasSdfFromMask(passes = 4) {
    const at = this._atlas;
    if (!at) return;
    const { ax, ay, ahx, ahy, aN, tiled, offset, inkMask, signedDist } = at;
    const hMin = Math.min(ahx, ahy);
    const sdfMax = 4 * hMin;
    const tap = (ii, jj) => (tiled ? tileCell(jj, ii, ax, ay, offset) : clamp(jj, 0, ay - 1) * ax + clamp(ii, 0, ax - 1));
    let cur = new Float32Array(aN);
    let nxt = new Float32Array(aN);
    for (let j = 0; j < ay; j++) {
      for (let i = 0; i < ax; i++) {
        const q = j * ax + i;
        const m = inkMask[q];
        const mL = inkMask[tap(i - 1, j)], mR = inkMask[tap(i + 1, j)];
        const mD = inkMask[tap(i, j - 1)], mU = inkMask[tap(i, j + 1)];
        const cross = (m >= 0.5) !== (mL >= 0.5) || (m >= 0.5) !== (mR >= 0.5)
                   || (m >= 0.5) !== (mD >= 0.5) || (m >= 0.5) !== (mU >= 0.5);
        if (cross || (m > 0.01 && m < 0.99)) {
          const gx = Math.max(Math.abs(mR - m), Math.abs(m - mL), 0.5 * Math.abs(mR - mL)) / ahx;
          const gy = Math.max(Math.abs(mU - m), Math.abs(m - mD), 0.5 * Math.abs(mU - mD)) / ahy;
          const g = Math.max(0.5 / hMin, Math.hypot(gx, gy));
          cur[q] = clamp((0.5 - m) / g, -sdfMax, sdfMax);
        } else {
          cur[q] = m >= 0.5 ? -sdfMax : sdfMax;
        }
      }
    }
    const diag = Math.hypot(ahx, ahy);
    for (let p = 0; p < passes; p++) {
      for (let j = 0; j < ay; j++) {
        for (let i = 0; i < ax; i++) {
          const q = j * ax + i;
          const c = cur[q];
          const sgn = c < 0 ? -1 : 1;
          let best = Math.abs(c);
          const qL = tap(i - 1, j), qR = tap(i + 1, j), qD = tap(i, j - 1), qU = tap(i, j + 1);
          const check = (v, step) => {
            if ((v < 0) === (c < 0)) { const cand = Math.abs(v) + step; if (cand < best) best = cand; }
            else { const cand = Math.max(0, step - Math.abs(v)); if (cand < best) best = cand; }
          };
          check(cur[qL], ahx); check(cur[qR], ahx); check(cur[qD], ahy); check(cur[qU], ahy);
          check(cur[tap(i - 1, j - 1)], diag); check(cur[tap(i + 1, j - 1)], diag);
          check(cur[tap(i - 1, j + 1)], diag); check(cur[tap(i + 1, j + 1)], diag);
          nxt[q] = sgn * Math.min(sdfMax, best);
        }
      }
      [cur, nxt] = [nxt, cur];
    }
    signedDist.set(cur);
  }

  _archiveFlowEpoch() {
    if (!this._flowMoved) return;
    if (this._postOps.length || this._flowChain.length >= FLOW_CHAIN_MAX) {
      this._reanchorAtlas();
      return;
    }
    this._flowChain.push({
      dx: Float32Array.from(this._flow.dx),
      dy: Float32Array.from(this._flow.dy),
    });
    this._flow.dx.fill(0);
    this._flow.dy.fill(0);
    this._flow.maxFrob = Math.SQRT2;
    this._flowMoved = false;
    this._movingTicks = 0;
  }

  _reanchorAtlas(customInvFn = null, opts = null) {
    if (!customInvFn && !this._hasFlowTransform && !this._postOps.length) return;
    const dom = this._ensureDomains();
    const at = this._atlas;
    const { ax, ay, ahx, ahy, x0, y0, aN, tiled, offset } = at;
    const hMin = Math.min(ahx, ahy);
    const sdfMax = 4 * hMin;
    const oldCid = at.cellId;
    const oldTau = at.tauCkpt;
    const oldDist = at.signedDist;
    const oldCellSdf = at.cellSdf;
    const oldMask = at.inkMask;
    const oldRgb = at.rgb;
    const oldShim = at.shimmer;

    const newCid = new Int32Array(aN);
    const newTau = new Float32Array(aN).fill(1);
    const newDist = new Float32Array(aN).fill(sdfMax);
    const newCellSdf = new Float32Array(aN).fill(sdfMax);
    const newMask = new Float32Array(aN);
    const newRgb = new Uint8Array(aN * 3);
    const newShim = new Uint8Array(aN);

    const evalInv = customInvFn ?? ((px, py, o) => this.evalFlowInverse(px, py, o));
    const radialDirect = Boolean(opts?.radialDirect);
    const bbox = opts?.bbox ?? null;
    const inv = [0, 0], invR = [0, 0], invL = [0, 0], invU = [0, 0], invD = [0, 0];
    const cid16 = new Int32Array(16);
    const d16 = new Float32Array(16);
    const uCids = new Int32Array(4);
    const uQs = new Int32Array(4);
    const uGroupW = new Float64Array(4);
    const uTapW = new Float64Array(4);
    const uPhis = new Float64Array(4);
    const eps = Math.min(ahx, ahy) * 0.5;
    const inv2e = 1 / (2 * eps);

    for (let j = 0; j < ay; j++) {
      const y = y0 + (j + 0.5) * ahy;
      for (let i = 0; i < ax; i++) {
        const q = j * ax + i;
        const x = x0 + (i + 0.5) * ahx;
        if ((this.frozenCells.size && oldCid[q] < 0)
          || (bbox && (x < bbox[0] || x > bbox[1] || y < bbox[2] || y > bbox[3]))) {
          newCid[q] = oldCid[q];
          newTau[q] = oldTau[q];
          newDist[q] = oldDist[q];
          newCellSdf[q] = oldCellSdf[q];
          newMask[q] = oldMask[q];
          newShim[q] = oldShim[q];
          newRgb[q * 3] = oldRgb[q * 3];
          newRgb[q * 3 + 1] = oldRgb[q * 3 + 1];
          newRgb[q * 3 + 2] = oldRgb[q * 3 + 2];
          continue;
        }
        evalInv(x, y, inv);

        let sx = inv[0], sy = inv[1];
        if (tiled) [sx, sy] = this._wrapPos(sx, sy);
        const rx = (sx - x0) / ahx - 0.5;
        const ry = (sy - y0) / ahy - 0.5;
        const fx = tiled ? rx : clamp(rx, 0, ax - 1.000001);
        const fy = tiled ? ry : clamp(ry, 0, ay - 1.000001);
        const i0 = Math.floor(fx), j0 = Math.floor(fy);
        const u = fx - i0, v = fy - j0;
        const tap = (ii, jj) => (tiled ? tileCell(jj, ii, ax, ay, offset) : clamp(jj, 0, ay - 1) * ax + clamp(ii, 0, ax - 1));
        const q00 = tap(i0, j0), q10 = tap(i0 + 1, j0), q01 = tap(i0, j0 + 1), q11 = tap(i0 + 1, j0 + 1);
        const w00 = (1 - u) * (1 - v), w10 = u * (1 - v), w01 = (1 - u) * v, w11 = u * v;

        if (radialDirect) {
          if (oldMask[q00] === 0 && oldMask[q10] === 0 && oldMask[q01] === 0 && oldMask[q11] === 0
            && oldDist[q00] >= 3.5 * hMin && oldDist[q10] >= 3.5 * hMin
            && oldDist[q01] >= 3.5 * hMin && oldDist[q11] >= 3.5 * hMin) {
            newCid[q] = 0;
            newTau[q] = 1;
            newDist[q] = sdfMax;
            newCellSdf[q] = sdfMax;
            newMask[q] = 0;
            newShim[q] = 0;
            continue;
          }
          const c00 = oldCid[q00];
          if (c00 > 0 && oldCid[q10] === c00 && oldCid[q01] === c00 && oldCid[q11] === c00
            && oldDist[q00] <= -3.5 * hMin && oldDist[q10] <= -3.5 * hMin
            && oldDist[q01] <= -3.5 * hMin && oldDist[q11] <= -3.5 * hMin
            && oldCellSdf[q00] >= 3.5 * hMin && oldCellSdf[q10] >= 3.5 * hMin
            && oldCellSdf[q01] >= 3.5 * hMin && oldCellSdf[q11] >= 3.5 * hMin) {
            const tInterp = oldTau[q00] * w00 + oldTau[q10] * w10 + oldTau[q01] * w01 + oldTau[q11] * w11;
            const baseAlpha = oldMask[q00] < 0.999 ? oldMask[q00] : 1;
            newCid[q] = c00;
            newTau[q] = clamp(tInterp, 0.25, 16.0);
            newDist[q] = -sdfMax;
            newCellSdf[q] = sdfMax;
            newMask[q] = baseAlpha;
            newShim[q] = oldShim[q00];
            newRgb[q * 3] = oldRgb[q00 * 3];
            newRgb[q * 3 + 1] = oldRgb[q00 * 3 + 1];
            newRgb[q * 3 + 2] = oldRgb[q00 * 3 + 2];
            continue;
          }
        }

        evalInv(x + eps, y, invR);
        evalInv(x - eps, y, invL);
        evalInv(x, y + eps, invU);
        evalInv(x, y - eps, invD);
        const [abx, aby] = this._wrapRel(invR[0] - invL[0], invR[1] - invL[1]);
        const [cdx, cdy] = this._wrapRel(invU[0] - invD[0], invU[1] - invD[1]);
        const j11 = abx * inv2e, j21 = aby * inv2e, j12 = cdx * inv2e, j22 = cdy * inv2e;
        const det = clamp(j11 * j22 - j12 * j21, 0.25, 8.0);
        const frob = Math.max(1, Math.hypot(j11, j21, j12, j22) * Math.SQRT1_2);

        // 4x4 parametric Keys(-0.53) SDF resample clamped to [-4*hMin, +4*hMin], then directional normal pullback.
        const dKeys = this._sampleScalarKeys(oldDist, ax, ay, x0, y0, ahx, ahy, tiled, offset, sx, sy, -0.53, -sdfMax, sdfMax);
        const deepInterior = dKeys <= -3.5 * hMin
          && oldDist[q00] <= -3.5 * hMin && oldDist[q10] <= -3.5 * hMin
          && oldDist[q01] <= -3.5 * hMin && oldDist[q11] <= -3.5 * hMin;
        const gx = (oldDist[tap(i0 + 1, j0)] - oldDist[tap(i0 - 1, j0)]) / (2 * ahx);
        const gy = (oldDist[tap(i0, j0 + 1)] - oldDist[tap(i0, j0 - 1)]) / (2 * ahy);
        const gLen = Math.hypot(gx, gy);
        const sNorm = gLen > 1e-3
          ? clamp(Math.hypot(j11 * (gx / gLen) + j21 * (gy / gLen), j12 * (gx / gLen) + j22 * (gy / gLen)), 0.15, 32)
          : frob;
        let sNormEff = sNorm;
        if (radialDirect && dKeys < 0 && gLen > 1e-3 && sNorm > 1) {
          const [dxPush, dyPush] = this._wrapRel(x - inv[0], y - inv[1]);
          const nDotDisp = (gx / gLen) * dxPush + (gy / gLen) * dyPush;
          if (nDotDisp < 0) sNormEff = 1;
        }
        const dScaled = deepInterior ? -sdfMax : clamp(dKeys / sNormEff, -sdfMax, sdfMax);
        const covRaw = clamp(0.5 - dScaled / hMin, 0, 1);

        // Collect unique non-frozen positive cellIds in the 2x2 neighborhood.
        let nUnique = 0;
        const tapQs = [q00, q10, q01, q11];
        const tapWs = [w00, w10, w01, w11];
        for (let k = 0; k < 4; k++) {
          const tq = tapQs[k];
          const ck = (oldMask[tq] > 0 && oldCid[tq] > 0) ? oldCid[tq] : 0;
          if (ck === 0) continue;
          const wk = tapWs[k];
          let found = -1;
          for (let m = 0; m < nUnique; m++) {
            if (uCids[m] === ck) { found = m; break; }
          }
          if (found >= 0) {
            uGroupW[found] += wk;
            if (wk > uTapW[found]) { uTapW[found] = wk; uQs[found] = tq; }
          } else {
            uCids[nUnique] = ck;
            uQs[nUnique] = tq;
            uGroupW[nUnique] = wk;
            uTapW[nUnique] = wk;
            nUnique++;
          }
        }

        if (covRaw <= 1e-4 || nUnique === 0) {
          newCid[q] = 0;
          newTau[q] = 1;
          newDist[q] = Math.max(0.5 * hMin, dScaled);
          newCellSdf[q] = clamp(Math.max(0.5 * hMin, dScaled), 0, sdfMax);
          newMask[q] = 0;
          newShim[q] = 0;
          continue;
        }

        let winCid = uCids[0];
        let winQ = uQs[0];
        let dCellOut = 0;
        const bathLimit = Math.max(0, -dScaled);
        if (nUnique === 1 && oldCid[q00] === winCid && oldCid[q10] === winCid
          && oldCid[q01] === winCid && oldCid[q11] === winCid
          && oldCellSdf[q00] >= 3.5 * hMin && oldCellSdf[q10] >= 3.5 * hMin
          && oldCellSdf[q01] >= 3.5 * hMin && oldCellSdf[q11] >= 3.5 * hMin) {
          dCellOut = Math.min(sdfMax, bathLimit);
        } else {
          let idx = 0;
          for (let r = -1; r <= 2; r++) {
            const jj = j0 + r;
            for (let cc = -1; cc <= 2; cc++) {
              const tq = tap(i0 + cc, jj);
              cid16[idx] = Math.abs(oldCid[tq]);
              d16[idx] = oldCellSdf[tq];
              idx++;
            }
          }
          let bestU = 0;
          let phi1 = -Infinity;
          let secondPhi = -Infinity;
          for (let m = 0; m < nUnique; m++) {
            const ph = this._evalCellSdf4x4(cid16, d16, uCids[m], u, v, -0.53, sdfMax);
            uPhis[m] = ph;
            if (m === 0) {
              phi1 = ph;
              bestU = 0;
            } else {
              const better = ph > phi1
                || (ph === phi1 && (uGroupW[m] > uGroupW[bestU] || (uGroupW[m] === uGroupW[bestU] && uCids[m] > uCids[bestU])));
              if (better) {
                secondPhi = phi1;
                phi1 = ph;
                bestU = m;
              } else if (ph > secondPhi) {
                secondPhi = ph;
              }
            }
          }
          winCid = uCids[bestU];
          winQ = uQs[bestU];
          const s5 = cid16[5] === winCid ? d16[5] : -d16[5];
          const s6 = cid16[6] === winCid ? d16[6] : -d16[6];
          const s9 = cid16[9] === winCid ? d16[9] : -d16[9];
          const s10 = cid16[10] === winCid ? d16[10] : -d16[10];
          const gcx = ((s6 - s5) + (s10 - s9)) / (2 * ahx);
          const gcy = ((s9 - s5) + (s10 - s6)) / (2 * ahy);
          const gLenC = Math.hypot(gcx, gcy);
          const sNormCell = gLenC > 1e-3
            ? clamp(Math.hypot(j11 * (gcx / gLenC) + j21 * (gcy / gLenC), j12 * (gcx / gLenC) + j22 * (gcy / gLenC)), 0.04, 32)
            : frob;
          const dRaw = nUnique >= 2
            ? (phi1 > 0 ? Math.min(phi1, 0.5 * (phi1 - secondPhi)) : Math.max(0, 0.5 * (phi1 - secondPhi)))
            : Math.max(0, phi1);
          dCellOut = Math.min(clamp(dRaw / sNormCell, 0, sdfMax), bathLimit);
        }

        const tInterp = oldTau[q00] * w00 + oldTau[q10] * w10 + oldTau[q01] * w01 + oldTau[q11] * w11;
        // Preserve semi-transparent user alpha inside interior ink (fringe texels have oldDist >= -0.5*hMin)
        const baseAlpha = (oldDist[winQ] < -0.5 * hMin && oldMask[winQ] < 0.999) ? oldMask[winQ] : 1;
        newCid[q] = winCid;
        newTau[q] = clamp(tInterp * det, 0.25, 16.0);
        newDist[q] = dScaled;
        newCellSdf[q] = dCellOut;
        newMask[q] = covRaw * baseAlpha;
        newShim[q] = oldShim[winQ];
        newRgb[q * 3] = oldRgb[winQ * 3];
        newRgb[q * 3 + 1] = oldRgb[winQ * 3 + 1];
        newRgb[q * 3 + 2] = oldRgb[winQ * 3 + 2];
      }
    }
    at.cellId = newCid;
    at.tauCkpt = newTau;
    at.signedDist = newDist;
    at.cellSdf = newCellSdf;
    at.inkMask = newMask;
    at.rgb = newRgb;
    at.shimmer = newShim;

    if (!customInvFn) {
      this._flow.dx.fill(0);
      this._flow.dy.fill(0);
      this._flow.maxFrob = Math.SQRT2;
      this._flowMoved = false;
      this._flowChain.length = 0;
      this._postOps.length = 0;
      this._movingTicks = 0;
    }
    void dom;
  }

  // ---- Stamping Ink & Clear Drops into Atlas & FVM -------------------------

  _depositDiskFVM(cx, cy, rLand, massInk, massG, massClear, rProfile = null, rMax = rLand) {
    const dom = this._ensureDomains();
    const { nx, ny, x0, y0, hx, hy, tiled, offset, walled } = dom;
    const fvm = this._fvm;
    const cellArea = hx * hy;
    const rBound = Math.max(rMax, 0.55 * Math.max(hx, hy));
    const reach = rBound + 0.5 * Math.max(hx, hy);
    const c0 = (cx - x0) / hx - 0.5;
    const r0 = (cy - y0) / hy - 0.5;
    const spanX = Math.ceil(reach / hx) + 1;
    const spanY = Math.ceil(reach / hy) + 1;
    const iStart = tiled ? Math.floor(c0) - spanX : Math.max(0, Math.floor(c0) - spanX);
    const iEnd = tiled ? Math.ceil(c0) + spanX : Math.min(nx - 1, Math.ceil(c0) + spanX);
    const jStart = tiled ? Math.floor(r0) - spanY : Math.max(0, Math.floor(r0) - spanY);
    const jEnd = tiled ? Math.ceil(r0) + spanY : Math.min(ny - 1, Math.ceil(r0) + spanY);
    const taps = [];
    let wSum = 0;
    const hMin = Math.min(hx, hy);
    const rFloor = 0.55 * Math.max(hx, hy);
    for (let j = jStart; j <= jEnd; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = iStart; i <= iEnd; i++) {
        const x = x0 + (i + 0.5) * hx;
        if (walled && (Math.abs(x) > this.width / 2 || Math.abs(y) > this.height / 2)) continue;
        const dx = x - cx, dy = y - cy;
        const d = Math.hypot(dx, dy);
        const rEff = rProfile ? Math.max(sampleDropProfile(rProfile, dx, dy, rLand), rFloor) : Math.max(rLand, rFloor);
        const w = clamp((rEff - d) / hMin + 0.5, 0, 1);
        if (w > 0) {
          const q = tiled ? tileCell(j, i, nx, ny, offset) : j * nx + i;
          if (!fvm.frozenMask[q]) {
            taps.push([q, w]);
            wSum += w;
          }
        }
      }
    }
    if (wSum <= 0) {
      const ci = tiled ? mod(Math.round(c0), nx) : clamp(Math.round(c0), 0, nx - 1);
      const cj = tiled ? mod(Math.round(r0), ny) : clamp(Math.round(r0), 0, ny - 1);
      const q = tiled ? tileCell(cj, ci, nx, ny, offset) : cj * nx + ci;
      if (!fvm.frozenMask[q]) {
        fvm.gammaInk[q] += massInk / cellArea;
        fvm.gWeighted[q] += massG / cellArea;
        fvm.gammaClear[q] += massClear / cellArea;
      }
      return;
    }
    const scale = 1 / (wSum * cellArea);
    for (const [q, w] of taps) {
      fvm.gammaInk[q] += massInk * w * scale;
      fvm.gWeighted[q] += massG * w * scale;
      fvm.gammaClear[q] += massClear * w * scale;
    }
  }

  _stampCircleAtlas(cx, cy, r, cellId, rgba, shimmer, tauCkpt, clear, rProfile = null, rMax = r, onlyCellId = 0) {
    const dom = this._ensureDomains();
    const at = this._atlas;
    const { ax, ay, ahx, ahy, x0, y0, tiled, offset, W, H } = dom;
    const hMin = Math.min(ahx, ahy);
    const sdfMax = 4 * hMin;
    const pad = 4.5 * Math.max(ahx, ahy);
    const rBound = rProfile ? rMax : r;
    const shifts = tiled
      ? latticeShifts(-W / 2 - (cx + rBound + pad), W / 2 - (cx - rBound - pad), -H / 2 - (cy + rBound + pad), H / 2 - (cy - rBound - pad), W, H, offset)
      : [[0, 0]];
    const storedId = this.frozenCells.has(cellId) ? -cellId : cellId;
    const alpha = clear ? 0 : rgba[3] / 255;
    const shimByte = Math.round(clamp(shimmer, 0, 1) * 255);

    for (const [sx, sy] of shifts) {
      const px = cx + sx, py = cy + sy;
      const i0 = Math.max(0, Math.floor((px - rBound - pad - x0) / ahx));
      const i1 = Math.min(ax - 1, Math.ceil((px + rBound + pad - x0) / ahx));
      const j0 = Math.max(0, Math.floor((py - rBound - pad - y0) / ahy));
      const j1 = Math.min(ay - 1, Math.ceil((py + rBound + pad - y0) / ahy));
      for (let j = j0; j <= j1; j++) {
        const y = y0 + (j + 0.5) * ahy;
        for (let i = i0; i <= i1; i++) {
          const x = x0 + (i + 0.5) * ahx;
          const q = j * ax + i;
          if (at.cellId[q] < 0) continue; // frozen cell stays on top
          if (clear && onlyCellId > 0 && at.cellId[q] !== 0 && at.cellId[q] !== onlyCellId) continue;
          const dx = x - px, dy = y - py;
          const rLocal = rProfile ? sampleDropProfile(rProfile, dx, dy, r) : r;
          const sd = clamp(Math.hypot(dx, dy) - rLocal, -sdfMax, sdfMax);
          if (sd < sdfMax) {
            if (clear) {
              at.signedDist[q] = clamp(Math.max(at.signedDist[q], -sd), -sdfMax, sdfMax);
              if (sd <= -0.5 * hMin) {
                at.cellId[q] = 0;
                at.tauCkpt[q] = 1;
                at.inkMask[q] = 0;
                at.shimmer[q] = 0;
                at.rgb[q * 3] = 0;
                at.rgb[q * 3 + 1] = 0;
                at.rgb[q * 3 + 2] = 0;
              } else if (sd < 0.5 * hMin && at.cellId[q] !== 0) {
                const keep = clamp(0.5 + sd / hMin, 0, 1);
                at.inkMask[q] = Math.min(at.inkMask[q], keep);
                if (at.inkMask[q] <= 1e-4) {
                  at.cellId[q] = 0;
                  at.tauCkpt[q] = 1;
                  at.inkMask[q] = 0;
                  at.shimmer[q] = 0;
                  at.rgb[q * 3] = 0;
                  at.rgb[q * 3 + 1] = 0;
                  at.rgb[q * 3 + 2] = 0;
                }
              }
              if (at.cellId[q] === 0) at.cellSdf[q] = clamp(at.signedDist[q], 0, sdfMax);
              else if (sd > 0) at.cellSdf[q] = Math.min(at.cellSdf[q], sd);
            } else {
              const prevCid = at.cellId[q];
              const absId = Math.abs(storedId);
              const sameCell = prevCid !== 0 && Math.abs(prevCid) === absId;
              at.signedDist[q] = clamp(Math.min(at.signedDist[q], sd), -sdfMax, sdfMax);
              if (sd <= -0.5 * hMin) {
                at.cellId[q] = storedId;
                at.tauCkpt[q] = tauCkpt;
                at.inkMask[q] = alpha;
                at.shimmer[q] = shimByte;
                at.rgb[q * 3] = rgba[0];
                at.rgb[q * 3 + 1] = rgba[1];
                at.rgb[q * 3 + 2] = rgba[2];
              } else if (sd < 0.5 * hMin) {
                const cov = clamp(0.5 - sd / hMin, 0, 1) * alpha;
                if (at.cellId[q] === 0) {
                  if (cov > at.inkMask[q]) {
                    at.cellId[q] = storedId;
                    at.tauCkpt[q] = tauCkpt;
                    at.inkMask[q] = cov;
                    at.shimmer[q] = shimByte;
                    at.rgb[q * 3] = rgba[0];
                    at.rgb[q * 3 + 1] = rgba[1];
                    at.rgb[q * 3 + 2] = rgba[2];
                  }
                } else if (sd <= 0) {
                  at.cellId[q] = storedId;
                  at.tauCkpt[q] = tauCkpt;
                  at.inkMask[q] = Math.max(at.inkMask[q], cov);
                  at.shimmer[q] = shimByte;
                  at.rgb[q * 3] = rgba[0];
                  at.rgb[q * 3 + 1] = rgba[1];
                  at.rgb[q * 3 + 2] = rgba[2];
                }
              }
              if (at.cellId[q] === 0) {
                at.cellSdf[q] = clamp(at.signedDist[q], 0, sdfMax);
              } else if (sd <= 0) {
                if (at.cellId[q] === storedId) {
                  at.cellSdf[q] = sameCell ? Math.max(at.cellSdf[q], clamp(-sd, 0, sdfMax)) : clamp(-sd, 0, sdfMax);
                } else if (!sameCell) {
                  at.cellSdf[q] = Math.min(at.cellSdf[q], Math.abs(sd));
                }
              } else if (prevCid === 0 && sd < 0.5 * hMin && at.cellId[q] === storedId) {
                at.cellSdf[q] = 0;
              } else if (!sameCell) {
                at.cellSdf[q] = Math.min(at.cellSdf[q], sd);
              }
            }
          }
        }
      }
    }
  }

  _stampPolyAtlas(loops, cellId, rgba, shimmer, evenodd = false, under = false, clear = false) {
    const dom = this._ensureDomains();
    const at = this._atlas;
    const { ax, ay, ahx, ahy, x0, y0, tiled, offset, W, H } = dom;
    let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
    for (const pts of loops) {
      for (let i = 0; i < pts.length; i += 2) {
        bx0 = Math.min(bx0, pts[i]); bx1 = Math.max(bx1, pts[i]);
        by0 = Math.min(by0, pts[i + 1]); by1 = Math.max(by1, pts[i + 1]);
      }
    }
    const shifts = tiled
      ? latticeShifts(-W / 2 - bx1, W / 2 - bx0, -H / 2 - by1, H / 2 - by0, W, H, offset)
      : [[0, 0]];
    const alpha = clear ? 0 : rgba[3] / 255;
    const shimByte = Math.round(clamp(shimmer, 0, 1) * 255);
    const stamped = new Uint8Array(ax * ay);

    for (const [sx, sy] of shifts) {
      const i0 = Math.max(0, Math.floor((bx0 + sx - x0) / ahx));
      const i1 = Math.min(ax - 1, Math.ceil((bx1 + sx - x0) / ahx));
      const j0 = Math.max(0, Math.floor((by0 + sy - y0) / ahy));
      const j1 = Math.min(ay - 1, Math.ceil((by1 + sy - y0) / ahy));
      for (let j = j0; j <= j1; j++) {
        const py = y0 + (j + 0.5) * ahy - sy;
        for (let i = i0; i <= i1; i++) {
          const px = x0 + (i + 0.5) * ahx - sx;
          const q = j * ax + i;
          if (at.cellId[q] < 0) continue;
          if (under && at.inkMask[q] > 0.5) continue;
          let inside;
          if (evenodd || loops.length > 1) {
            let cnt = 0;
            for (const pts of loops) if (pointInFlatPoly(px, py, pts)) cnt++;
            inside = (cnt & 1) === 1;
          } else {
            inside = pointInFlatPoly(px, py, loops[0]);
          }
          if (inside) {
            at.cellId[q] = clear ? 0 : cellId;
            at.tauCkpt[q] = 1;
            at.signedDist[q] = clear ? Math.min(ahx, ahy) : -Math.min(ahx, ahy);
            at.inkMask[q] = alpha;
            at.shimmer[q] = clear ? 0 : shimByte;
            at.rgb[q * 3] = rgba[0];
            at.rgb[q * 3 + 1] = rgba[1];
            at.rgb[q * 3 + 2] = rgba[2];
            stamped[q] = 1;
          }
        }
      }
    }
    this._rebuildAtlasSdfFromMask(4);
    const hMin = Math.min(ahx, ahy);
    const sdfMax = 4 * hMin;
    const tap = (ii, jj) => (tiled ? tileCell(jj, ii, ax, ay, offset) : clamp(jj, 0, ay - 1) * ax + clamp(ii, 0, ax - 1));
    let eCur = new Float32Array(at.cellSdf);
    let eNxt = new Float32Array(ax * ay);
    for (let j = 0; j < ay; j++) {
      for (let i = 0; i < ax; i++) {
        const q = j * ax + i;
        if (at.cellId[q] < 0) continue;
        const mL = stamped[tap(i - 1, j)], mR = stamped[tap(i + 1, j)];
        const mD = stamped[tap(i, j - 1)], mU = stamped[tap(i, j + 1)];
        const anyOut = !mL || !mR || !mD || !mU;
        const anyIn = mL || mR || mD || mU;
        if (stamped[q]) {
          eCur[q] = anyOut ? 0.5 * hMin : sdfMax;
        } else if (anyIn) {
          eCur[q] = Math.min(eCur[q], 0.5 * hMin);
        }
      }
    }
    const diag = Math.hypot(ahx, ahy);
    for (let p = 0; p < 4; p++) {
      for (let j = 0; j < ay; j++) {
        for (let i = 0; i < ax; i++) {
          const q = j * ax + i;
          const cId = Math.abs(at.cellId[q]);
          let best = eCur[q];
          const check = (nq, step) => {
            const nb = eCur[nq];
            const cand = Math.abs(at.cellId[nq]) === cId ? nb + step : Math.max(0, step - nb);
            if (cand < best) best = cand;
          };
          check(tap(i - 1, j), ahx); check(tap(i + 1, j), ahx);
          check(tap(i, j - 1), ahy); check(tap(i, j + 1), ahy);
          check(tap(i - 1, j - 1), diag); check(tap(i + 1, j - 1), diag);
          check(tap(i - 1, j + 1), diag); check(tap(i + 1, j + 1), diag);
          eNxt[q] = Math.min(sdfMax, best);
        }
      }
      [eCur, eNxt] = [eNxt, eCur];
    }
    at.cellSdf.set(eCur);
  }

  _ensureTileField() {
    const W = this.width, H = this.height;
    const offset = this.tileOffset ?? null;
    if (this._tileField && this._tileField.W === W && this._tileField.H === H && this._tileField.offset === offset) {
      return this._tileField;
    }
    this._tileField = makeTileField(W, H, offset);
    return this._tileField;
  }

  _radialPushBatch(pushes) {
    if (!pushes.length) return;
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const W = this.width, H = this.height;
    const kScale = tiled ? torusBatchScale(pushes, W, H) : 1;
    const steps = computeRadialSteps(pushes, W, H, tiled, kScale, offset);
    const hasPeriodicInf = tiled && pushes.some((p) => !Number.isFinite(p[3]));
    const tileField = hasPeriodicInf ? this._ensureTileField() : null;
    const stepFn = makePeriodicRadialStepFn(pushes, W, H, tiled, offset, tileField, kScale, steps);
    const forwardFn = steps === 1
      ? stepFn
      : (x, y, out) => {
          let px = x, py = y;
          for (let m = 0; m < steps; m++) {
            stepFn(px, py, out);
            px = out[0]; py = out[1];
          }
        };
    const inverseFn = makeRadialInverseFn(pushes, W, H, tiled, offset, tileField, kScale, steps);
    this._composeToolForward(forwardFn, { skipObstacleCorrection: true, stepFn: steps > 1 ? stepFn : null, steps, inverseFn });

    if (this.frozenCells.size > 0) {
      const dom = this._ensureDomains();
      const obs = this._ensureObstacleSolver(dom);
      if (obs && obs.m > 0) {
        const sealed = obs.analysis.sealedFluidMask;
        const outsideSources = [];
        for (const [cx, cy, s] of pushes) {
          const ci = tiled ? mod(Math.floor((cx - dom.x0) / dom.hx), dom.nx) : clamp(Math.floor((cx - dom.x0) / dom.hx), 0, dom.nx - 1);
          const cj = tiled ? mod(Math.floor((cy - dom.y0) / dom.hy), dom.ny) : clamp(Math.floor((cy - dom.y0) / dom.hy), 0, dom.ny - 1);
          const q = tiled ? tileCell(cj, ci, dom.nx, dom.ny, offset) : cj * dom.nx + ci;
          if (!sealed[q] && !obs.analysis.solidMask[q]) outsideSources.push([cx, cy, s]);
        }
        if (outsideSources.length) {
          const corrUx = new Float64Array(dom.N);
          const corrUy = new Float64Array(dom.N);
          computeDropObstacleCorrection({
            obs,
            sources: outsideSources,
            applyGFn: (srcW) => this._solvePoissonField(srcW, dom),
            x0: dom.x0, y0: dom.y0, nx: dom.nx, ny: dom.ny, hx: dom.hx, hy: dom.hy,
            W, H, tiled, offset, walled: dom.walled,
            outUx: corrUx, outUy: corrUy,
          });
          this._applyObstacleVelocityField(corrUx, corrUy);
        }
      }
    }
  }

  // ---- Scheduling & Marbling Tools -----------------------------------------

  drops(opts) {
    const prev = this._batchThrowId;
    this._batchThrowId = this.nextCellId++;
    try { return super.drops(opts); } finally { this._batchThrowId = prev; }
  }

  spray(opts) {
    const prev = this._batchThrowId;
    this._batchThrowId = this.nextCellId++;
    try { return super.spray(opts); } finally { this._batchThrowId = prev; }
  }

  fillDots(opts) {
    const prev = this._batchThrowId;
    this._batchThrowId = this.nextCellId++;
    try { return super.fillDots(opts); } finally { this._batchThrowId = prev; }
  }

  _placeBroom(op) {
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    const throwId = this.nextCellId++;
    try {
      op.drops.forEach((d, i) => {
        const dropOp = this.drop({
          x: d.x, y: d.y, quantity: d.quantity,
          spreading: d.spreading ?? op.spreading, dispersion: d.dispersion ?? op.dispersion, gall: d.gall ?? op.gall,
          color: d.color ?? op.color, shimmer: d.shimmer ?? op.shimmer,
          turpentine: op.turpentine ?? 0, evaporation: op.evaporation ?? 0,
          oil: op.oil ?? 0, bands: op.bands ?? 5,
          at: this.time + 0.3 * ((i * 0.6180339887) % 1),
        });
        if (dropOp) dropOp.throwId = throwId;
      });
    } finally {
      this.log = log;
      this._live = live;
    }
    return true;
  }

  drop({
    x = 0, y = 0, quantity = 1, dispersion = 0.8, spreading = 4,
    gall, thin, oil = 0, bands = 5, turpentine = 0, evaporation = 0,
    color = '#1f4e79', shimmer = 0, at,
  } = {}) {
    if (typeof color === 'object') ({ color, shimmer = 0 } = color);
    const args = { x, y, quantity, dispersion, spreading, color, shimmer };
    if (gall !== undefined && gall !== null) args.gall = gall;
    let baseSpreading = spreading;
    if (thin !== undefined && thin !== null && thin !== THIN_NEUTRAL && color !== 'clear') {
      args.thin = thin;
      gall ??= this._bathGall(color);
      const paint = paintThinness(thin, gall, this.gallMost);
      if (paint) {
        baseSpreading *= paint.spread;
        dispersion *= paint.speed;
        color = paintColour(color, paint.tau);
      }
    }
    if (turpentine > 0) Object.assign(args, { turpentine, evaporation });
    if (oil) {
      args.oil = oil;
      args.bands = bands;
      if (at !== undefined) args.at = at;
      const k = Math.max(2, Math.min(12, Math.round(bands)));
      const tints = shellTints(color, 3 * oil, k);
      const g = gall ?? this._bathGall(color);
      const op = {
        kind: 'shell', x, y, quantity, dispersion, spreading: baseSpreading,
        gall: g, shimmer, k, tints, next: 0, current: null, bands: [],
      };
      if (turpentine > 0) op.stormont = { turpentine: Math.min(1, turpentine), evaporation, thrown: false };
      return this._schedule('drop', args, op);
    }
    if (at !== undefined) args.at = at;
    const g = gall ?? this._bathGall(color);
    const clear = color === 'clear';
    const plain = plainAreaOf(quantity, this.film);
    const maxArea = plain / Math.PI;
    const growTime = dispersion === Infinity ? 0 : -Math.log(0.015) / dispersion;
    const op = {
      kind: 'drop', x, y, color: clear ? 'rgba(0,0,0,0)' : color, shimmer,
      quantity, dispersion, maxArea, growTime, grown: 0, elapsed: 0, poly: null,
      spreading: baseSpreading, baseSpreading,
      gall: g, gallValue: g ?? 1, gallExplicit: g !== undefined,
      clear,
      ...(this._batchThrowId ? { throwId: this._batchThrowId } : {}),
    };
    if (turpentine > 0) op.stormont = { turpentine: Math.min(1, turpentine), evaporation, thrown: false };
    return this._schedule('drop', args, op);
  }

  _advanceShell(op) {
    const c = op.current;
    const growing = c && (this.pending.includes(c) || this.active.includes(c));
    if (growing && c.age < 0.3) return false;
    if (op.next >= op.k) {
      if (growing) return false;
      const halo = op.bands[0];
      if (op.stormont && !op.stormont.thrown && halo) this._throwHoles(halo, op.stormont);
      return true;
    }
    const j = op.k - 1 - op.next;
    const halo = op.next === 0;
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    if (c) { op.x = c.x; op.y = c.y; }
    op.current = this.drop({
      x: op.x, y: op.y,
      quantity: halo ? op.quantity / op.k : (op.quantity * op.spreading) / op.k,
      dispersion: op.dispersion * 2,
      spreading: halo ? op.spreading : 1,
      gall: op.gall,
      color: op.tints[j], shimmer: op.shimmer, at: this.time,
    });
    op.bands.push(op.current);
    this.log = log;
    this._live = live;
    op.next++;
    return false;
  }

  _hostAtPoint(wx, wy) {
    const dom = this._ensureDomains();
    const { nx, ny, x0, y0, hx, hy, tiled, offset } = dom;
    const ci = tiled ? mod(Math.round((wx - x0) / hx - 0.5), nx) : clamp(Math.round((wx - x0) / hx - 0.5), 0, nx - 1);
    const cj = tiled ? mod(Math.round((wy - y0) / hy - 0.5), ny) : clamp(Math.round((wy - y0) / hy - 0.5), 0, ny - 1);
    const q = tiled ? tileCell(cj, ci, nx, ny, offset) : cj * nx + ci;
    const gInk = this._fvm.gammaInk[q];
    const gClr = this._fvm.gammaClear[q];
    const gTot = gInk + gClr;
    const hostGall = gTot > 1e-9 ? this._fvm.gWeighted[q] / gTot : 0;
    const hit = this._sampleAtlas(wx, wy);
    return { gTot, gInk, gClr, hostGall, hit };
  }

  _prepareLandingDrop(op, hostOverride = null) {
    const dom = this._ensureDomains();
    const [wx, wy] = this._wrapPos(op.x, op.y);
    if (this.frozenCells.size > 0 && this._isPosFrozen(wx, wy)) {
      op.sank = true;
      return null;
    }
    const plain = plainAreaOf(op.quantity, this.film);
    const inst = op.dispersion === Infinity;
    const gVal = op.gallValue ?? 1;
    const aEq = inst ? plain : plain * op.baseSpreading * ((3 * gVal + 1) / 4);
    const mass = inst ? plain : plain * op.baseSpreading;
    op.mass = mass;
    op.targetArea = aEq;

    const { gTot, gInk, gClr, hostGall, hit } = hostOverride ?? this._hostAtPoint(wx, wy);
    const sameColorHost = !op.clear && hit && !hit.clear && hit.color === op.color;
    let inSealedPocket = false;
    if (this.frozenCells.size > 0) {
      const obs = this._ensureObstacleSolver(dom);
      if (obs && obs.m > 0) {
        const ci = dom.tiled ? mod(Math.floor((wx - dom.x0) / dom.hx), dom.nx) : clamp(Math.floor((wx - dom.x0) / dom.hx), 0, dom.nx - 1);
        const cj = dom.tiled ? mod(Math.floor((wy - dom.y0) / dom.hy), dom.ny) : clamp(Math.floor((wy - dom.y0) / dom.hy), 0, dom.ny - 1);
        const qp = dom.tiled ? tileCell(cj, ci, dom.nx, dom.ny, dom.offset) : cj * dom.nx + ci;
        if (obs.analysis.sealedFluidMask[qp]) inSealedPocket = true;
      }
    }

    // Gall rule: explicit/bath gall <= host gall over a DIFFERENT-color host, or inside a sealed frozen ring
    if (inSealedPocket || (op.gallExplicit && !sameColorHost && gTot > 0.05 && gVal <= hostGall + 1e-9)) {
      if (op.clear) {
        op.sank = true;
        return null;
      }
      const rDot = Math.max(0.4, Math.sqrt(plain / Math.PI));
      const cellId = this.nextCellId++;
      const cellMeta = {
        id: cellId, color: op.color, shimmer: op.shimmer, clear: false,
        gall: gVal, throwTime: this.time, x: wx, y: wy, r: rDot, area: plain,
        xy: new Float64Array(0), n: 0, cell: true, passive: true,
      };
      this.cells.push(cellMeta);
      this._cellMap.set(cellId, cellMeta);
      op.cellId = cellId;
      op.poly = cellMeta;
      op.passive = true;
      return {
        op, cx: wx, cy: wy, rLand: rDot, cellId,
        rgba: parseColorRGBA(op.color), shimmer: op.shimmer,
        tauCkpt: 1, massInk: plain, massG: plain * gVal, massClear: 0,
        clear: false, pushHost: false,
      };
    }

    const cellArea = dom.hx * dom.hy;
    const hPhys = Math.sqrt(cellArea);
    const isSubCell = !inst && aEq <= 2.5 * cellArea;
    let rLand;
    if (inst) {
      rLand = Math.sqrt(plain / Math.PI);
    } else if (isSubCell) {
      rLand = Math.sqrt(aEq / Math.PI);
    } else {
      const rPlain = Math.sqrt(plain / Math.PI);
      const rEq = Math.sqrt(aEq / Math.PI);
      rLand = Math.min(0.85 * rEq, Math.max(rPlain, 0.65 * hPhys));
    }
    rLand = Math.min(rLand, Math.min(this.width, this.height) * 0.4);
    const aLand = Math.PI * rLand * rLand;
    const tauCkpt = inst || isSubCell ? 1.0 : clamp(mass / Math.max(1e-6, aLand), 1.0, 12.0);
    const clearHost = gClr ?? Math.max(0, (gTot ?? 0) - (gInk ?? 0));
    const hasHostInk = (op.clear ? gTot > 0.01 : clearHost > 0.01) || (hit && !hit.clear);

    let massInk = op.clear ? 0 : mass;
    let massG = mass * gVal;
    let massClear = op.clear ? mass : 0;
    if (!inst && !isSubCell) {
      const gamma0 = mass / Math.max(1e-6, aLand);
      const feedGammaCap = Math.max(2.0, 0.85 * this.gammaMax);
      if (gamma0 > feedGammaCap) {
        const frac0 = feedGammaCap / gamma0;
        const massInk0 = massInk * frac0;
        const massG0 = massG * frac0;
        const massClear0 = massClear * frac0;
        const feedDur = Math.min(0.50, Math.max(0.12, 0.04 * (gamma0 / feedGammaCap)));
        op.feedRemInk = massInk - massInk0;
        op.feedRemG = massG - massG0;
        op.feedRemClear = massClear - massClear0;
        op.feedRateInk = op.feedRemInk / feedDur;
        op.feedRateG = op.feedRemG / feedDur;
        op.feedRateClear = op.feedRemClear / feedDur;
        op.feedX = wx;
        op.feedY = wy;
        op.feedR = rLand;
        massInk = massInk0;
        massG = massG0;
        massClear = massClear0;
      }
    }

    // Same-color merge when drop lands inside an earlier cell of same color from a different throw
    let cellId;
    let cellMeta;
    const canMerge = !op.clear && hit && hit.color === op.color && !hit.clear
      && !(op.throwId && hit.throwId === op.throwId);
    if (canMerge) {
      cellId = hit.cellId;
      cellMeta = this._cellMap.get(cellId);
      if (cellMeta) cellMeta.area += aEq;
    } else {
      cellId = this.nextCellId++;
      cellMeta = {
        id: cellId, color: op.color, shimmer: op.shimmer, clear: op.clear,
        gall: gVal, throwTime: this.time, throwId: op.throwId ?? null,
        x: wx, y: wy, r: rLand, area: aEq,
        xy: new Float64Array(0), n: 0, cell: true, passive: inst || isSubCell,
      };
      this.cells.push(cellMeta);
      this._cellMap.set(cellId, cellMeta);
    }
    op.cellId = cellId;
    op.poly = cellMeta;
    op.landedInstant = inst || isSubCell;
    if (!op.landedInstant) { this.marangoniActive = true; this._marAge = 0; }

    return {
      op, cx: wx, cy: wy, rLand, cellId,
      rgba: parseColorRGBA(op.color), shimmer: op.shimmer,
      tauCkpt,
      massInk,
      massG,
      massClear,
      clear: op.clear,
      pushHost: hasHostInk,
    };
  }

  _flushLandingBatch() {
    if (!this._landingBatch.length) return;
    const batch = this._landingBatch.splice(0, this._landingBatch.length);
    const specs = [];
    for (const op of batch) {
      const s = this._prepareLandingDrop(op);
      if (s) specs.push(s);
    }
    if (!specs.length) return;

    // Re-anchor once before stamping a batch of landing drops if flow map moved
    if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();

    const pushes = [];
    for (const s of specs) {
      if (s.pushHost) {
        const reach = this.tileOn ? Infinity : Math.max(s.rLand * 8, 120);
        pushes.push([s.cx, s.cy, s.rLand * s.rLand, reach]);
      }
    }
    if (pushes.length) {
      const W = this.width, H = this.height;
      const tiled = this.tileOn;
      const offset = tiled ? (this.tileOffset ?? null) : null;
      const kScale = tiled ? torusBatchScale(pushes, W, H) : 1;
      const steps = computeRadialSteps(pushes, W, H, tiled, kScale, offset);
      const hasPeriodicInf = tiled && pushes.some((p) => !Number.isFinite(p[3]));
      const tileField = hasPeriodicInf ? this._ensureTileField() : null;
      if (tiled || pushes.length > 1) {
        computePushedHoleShapes(pushes, specs, W, H, offset, tileField, kScale, steps, tiled);
      }
      const useDirectAtlas = this.frozenCells.size === 0
        && (tiled ? (pushes.length === 1 && steps <= 8) : (pushes.length * steps <= 128));
      if (useDirectAtlas) {
        const stepFn = makePeriodicRadialStepFn(pushes, W, H, tiled, offset, tileField, kScale, steps);
        const forwardFn = steps === 1
          ? stepFn
          : (x, y, out) => {
              let px = x, py = y;
              for (let m = 0; m < steps; m++) {
                stepFn(px, py, out);
                px = out[0]; py = out[1];
              }
            };
        const inverseFn = makeRadialInverseFn(pushes, W, H, tiled, offset, tileField, kScale, steps);
        const dom = this._ensureDomains();
        const hw = W / 2, hh = H / 2;
        const clampedInv = dom.walled
          ? (x, y, out) => {
              inverseFn(x, y, out);
              out[0] = clamp(out[0], -hw, hw);
              out[1] = clamp(out[1], -hh, hh);
              return out;
            }
          : inverseFn;
        let bbox = null;
        if (!tiled) {
          const padX = 2 * dom.ahx, padY = 2 * dom.ahy;
          let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
          for (const p of pushes) {
            const rB = Number.isFinite(p[3]) ? p[3] : Math.max(W, H);
            xMin = Math.min(xMin, p[0] - rB - padX);
            xMax = Math.max(xMax, p[0] + rB + padX);
            yMin = Math.min(yMin, p[1] - rB - padY);
            yMax = Math.max(yMax, p[1] + rB + padY);
          }
          bbox = [xMin, xMax, yMin, yMax];
        }
        if (this._hasSurfactant()) this._advectFvmByForwardFn(forwardFn);
        this._reanchorAtlas(clampedInv, { radialDirect: true, bbox });
      } else {
        this._radialPushBatch(pushes);
        if (this._hasFlowTransform) this._reanchorAtlas();
      }
    } else if (this._hasFlowTransform) {
      this._reanchorAtlas();
    }

    for (const s of specs) {
      const cx = s.stampCx ?? s.cx;
      const cy = s.stampCy ?? s.cy;
      const rMax = s.rMax ?? s.rLand;
      this._depositDiskFVM(cx, cy, s.rLand, s.massInk, s.massG, s.massClear, s.rProfile ?? null, rMax);
      this._stampCircleAtlas(cx, cy, s.rLand, s.cellId, s.rgba, s.shimmer, s.tauCkpt, s.clear, s.rProfile ?? null, rMax);
    }
    this._syncSpeciesSummary();
  }

  _flushFeedBatch() {
    if (!this._feedBatch?.length) return;
    const batch = this._feedBatch.splice(0, this._feedBatch.length);
    for (const s of batch) {
      this._depositDiskFVM(s.cx, s.cy, s.rLand, s.massInk, s.massG, s.massClear, null, s.rLand);
    }
  }

  _syncSpeciesSummary() {
    // Lightweight summary for compatibility checks (e.g. controller empty check & cell counts)
    const byKey = new Map();
    for (const c of this.cells) {
      if (c.clear) continue;
      const k = `${c.color}|${c.gall}`;
      if (!byKey.has(k)) byKey.set(k, { id: byKey.size, color: c.color, gall: c.gall, clear: false });
    }
    this.species = [...byKey.values()];
  }

  _advanceDrop(op, dt) {
    if (!op.placed) {
      op.placed = true;
      op.age = 0;
      this._landingBatch.push(op);
      if (op.dispersion === Infinity && !op.stormont) return true;
      return false;
    }
    op.age += dt;
    if (op.sank || op.landedInstant || op.calmed) {
      if (op.stormont && !op.stormont.thrown && !op.sank) this._throwHoles(op);
      return true;
    }
    let stillFeeding = false;
    if ((op.feedRemInk ?? 0) + (op.feedRemClear ?? 0) > 1e-9) {
      const dmInk = Math.min(op.feedRemInk ?? 0, (op.feedRateInk ?? 0) * dt);
      const dmG = Math.min(op.feedRemG ?? 0, (op.feedRateG ?? 0) * dt);
      const dmClr = Math.min(op.feedRemClear ?? 0, (op.feedRateClear ?? 0) * dt);
      op.feedRemInk = Math.max(0, (op.feedRemInk ?? 0) - dmInk);
      op.feedRemG = Math.max(0, (op.feedRemG ?? 0) - dmG);
      op.feedRemClear = Math.max(0, (op.feedRemClear ?? 0) - dmClr);
      if (dmInk > 0 || dmClr > 0 || dmG > 0) {
        (this._feedBatch ??= []).push({
          cx: op.feedX ?? op.x, cy: op.feedY ?? op.y, rLand: op.feedR ?? 1,
          massInk: dmInk, massG: dmG, massClear: dmClr,
        });
        this.marangoniActive = true;
        this._marAge = 0;
      }
      stillFeeding = (op.feedRemInk + op.feedRemClear) > 1e-9;
    }
    const done = !stillFeeding && op.age > 0.25 && (!this.marangoniActive || this.flowSpeedM < MARANGONI_CALM || op.age > LONGEST_SPREAD);
    if (done && op.stormont && !op.stormont.thrown) this._throwHoles(op);
    return done;
  }

  _throwHoles(op, s = op.stormont) {
    s.thrown = true;
    const dom = this._ensureDomains();
    const area = Math.max(20, op.targetArea || plainAreaOf(op.quantity, this.film));
    const r = Math.sqrt(area / Math.PI);
    const t = clamp(s.turpentine, 0, 1);
    const W_tank = this.width, H_tank = this.height;
    const hw = W_tank * 0.5, hh = H_tank * 0.5;
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const tileField = tiled ? this._ensureTileField() : null;
    const hostCellId = op.cellId ?? 0;

    // Polydisperse blue-noise placement (<= 24 holes so every wave fits in 1 GPU batch).
    const most = Math.min(24, Math.max(7, Math.round(7 + 17 * t)));
    const maxRad = r * (0.72 + 0.06 * t);
    const spacing = (maxRad * 1.40) / Math.sqrt(most);
    const spots = [];
    for (let tries = 0; tries < most * 40 && spots.length < most; tries++) {
      const a = this.random() * TAU;
      const rad = maxRad * Math.sqrt(this.random());
      const px = op.x + rad * Math.cos(a);
      const py = op.y + rad * Math.sin(a);
      const hit = this._sampleAtlas(px, py);
      if (op.cellId && hit && hit.cellId !== op.cellId) continue;
      if (spots.some(([qx, qy]) => (qx - px) ** 2 + (qy - py) ** 2 < spacing * spacing)) continue;
      spots.push([px, py]);
    }
    if (!spots.length) return;

    const phi = Math.min(0.76, 0.18 + 0.58 * t);
    const tankArea = W_tank * H_tank;
    const maxShare = (tiled || this.wallsOn)
      ? Math.max(0, 0.85 * tankArea - area)
      : Math.max(0.55 * area, 0.90 * tankArea - area);
    const share = Math.min(maxShare, (phi / (1 - phi)) * area);
    if (!(share > 1)) return;

    const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, 1 - this.random()))) * Math.cos(TAU * this.random());
    const weights = spots.map(() => Math.exp(clamp(0.40 * gauss(), -0.65, 0.65)));
    const total = weights.reduce((a, b) => a + b, 0);
    const sqrtW = weights.map((w) => Math.sqrt((w * spots.length) / total));

    // Weighted repulsive relaxation around (op.x, op.y) for organic closed-cell packing.
    const baseSep = (maxRad * 1.75) / Math.sqrt(Math.max(1, spots.length));
    for (let iter = 0; iter < 5; iter++) {
      for (let i = 0; i < spots.length; i++) {
        let fx = 0, fy = 0;
        for (let j = 0; j < spots.length; j++) {
          if (i === j) continue;
          const dx = tiled ? wrapX(spots[i][0] - spots[j][0], spots[i][1] - spots[j][1], W_tank, H_tank, offset) : spots[i][0] - spots[j][0];
          const dy = tiled ? wrapY(spots[i][0] - spots[j][0], spots[i][1] - spots[j][1], W_tank, H_tank, offset) : spots[i][1] - spots[j][1];
          const d = Math.hypot(dx, dy);
          const sep = baseSep * 0.5 * (sqrtW[i] + sqrtW[j]);
          if (d > 1e-6 && d < sep) {
            const push = (0.25 * (sep - d)) / d;
            fx += dx * push;
            fy += dy * push;
          }
        }
        let ox = (tiled ? wrapX(spots[i][0] - op.x, spots[i][1] - op.y, W_tank, H_tank, offset) : spots[i][0] - op.x) + fx;
        let oy = (tiled ? wrapY(spots[i][0] - op.x, spots[i][1] - op.y, W_tank, H_tank, offset) : spots[i][1] - op.y) + fy;
        const dn = Math.hypot(ox, oy);
        const rLim = Math.max(r * 0.3, maxRad - 0.12 * baseSep * sqrtW[i]);
        if (dn > rLim) {
          ox *= rLim / dn;
          oy *= rLim / dn;
        }
        spots[i][0] = op.x + ox;
        spots[i][1] = op.y + oy;
      }
    }

    if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();

    const hrArr = spots.map((_, i) => Math.sqrt(Math.max(0.65, (share * weights[i]) / total) / Math.PI));
    const pts = spots.map(([x, y]) => this._wrapPos(x, y));

    // Grow cavities in 4 predictive incompressible waves with self-excluded center advection.
    const WAVES = 4;
    const maxFill = 0.74 + 0.20 * t;
    const waveFill = Math.min(0.95, maxFill + 0.03);
    const sCap = (0.07 * Math.min(W_tank, H_tank)) ** 2;
    const tmp = [0, 0];
    const pushedS = new Float64Array(pts.length);
    for (let w = 0; w < WAVES; w++) {
      let curS = 0, remTotal = 0;
      for (let i = 0; i < pts.length; i++) {
        curS += pushedS[i];
        remTotal += Math.max(0, hrArr[i] * hrArr[i] - pushedS[i]);
      }
      const dsGoal = remTotal / (WAVES - w);
      const expandEst = Math.min(1.28, Math.sqrt((r * r + curS + dsGoal) / Math.max(1, r * r + curS)));
      const rNext = pts.map((_, i) => Math.sqrt(pushedS[i] + Math.max(0, hrArr[i] * hrArr[i] - pushedS[i]) / (WAVES - w)));
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < pts.length; i++) {
          for (let j = i + 1; j < pts.length; j++) {
            const dx = tiled ? wrapX(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][0] - pts[i][0];
            const dy = tiled ? wrapY(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][1] - pts[i][1];
            const d = Math.hypot(dx, dy) * expandEst;
            if (rNext[i] + rNext[j] > waveFill * d) {
              const sc = (waveFill * d) / Math.max(1e-6, rNext[i] + rNext[j]);
              rNext[i] *= sc;
              rNext[j] *= sc;
            }
          }
        }
      }
      const wavePushes = pts.map(([hx, hy], i) => {
        const sW = Math.max(0, rNext[i] * rNext[i] - pushedS[i]);
        pushedS[i] += sW;
        return [hx, hy, sW, tiled ? Infinity : Math.max(rNext[i] * 6, r * 3.5, 100)];
      });
      const kScale = tiled ? torusBatchScale(wavePushes, W_tank, H_tank) : 1;
      let sumS = 0;
      for (const p of wavePushes) {
        if (p[2] > 0) sumS += p[2];
      }
      if (!(sumS > 0)) continue;
      const steps = computeRadialSteps(wavePushes, W_tank, H_tank, tiled, kScale, offset);
      void sCap;
      const stepFn = makePeriodicRadialStepFn(wavePushes, W_tank, H_tank, tiled, offset, tileField, kScale, steps);
      this._radialPushBatch(wavePushes);
      for (let i = 0; i < pts.length; i++) {
        let px = pts[i][0], py = pts[i][1];
        for (let st = 0; st < steps; st++) {
          stepFn(px, py, tmp, i);
          px = tmp[0]; py = tmp[1];
        }
        if (tiled) [px, py] = this._wrapPos(px, py);
        else if (this.wallsOn) { px = clamp(px, -hw + 1, hw - 1); py = clamp(py, -hh + 1, hh - 1); }
        pts[i][0] = px; pts[i][1] = py;
      }
    }
    if (this._hasFlowTransform) this._reanchorAtlas();

    // Post-push Voronoi-safe rStamp with outer-rim clamp and exact ink conservation.
    const minGapFloor = Math.max(1.5, 1.4 * Math.max(dom.ahx, dom.ahy));
    let totalPushedS = 0;
    for (let i = 0; i < pushedS.length; i++) totalPushedS += pushedS[i];
    const rExpanded = Math.sqrt(area / Math.PI + totalPushedS);
    const outerMargin = Math.max(3.5, 0.055 * rExpanded);
    const rStamp = Array.from(pushedS, (sVal) => Math.max(1.0, Math.sqrt(Math.max(0, sVal))));
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const dx = tiled ? wrapX(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][0] - pts[i][0];
          const dy = tiled ? wrapY(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][1] - pts[i][1];
          const d = Math.hypot(dx, dy);
          const minGap = Math.max(minGapFloor, (1 - maxFill) * d);
          const limit = Math.max(1.0, d - minGap);
          if (rStamp[i] + rStamp[j] > limit) {
            const sc = limit / (rStamp[i] + rStamp[j]);
            rStamp[i] *= sc;
            rStamp[j] *= sc;
          }
        }
      }
    }
    for (let i = 0; i < pts.length; i++) {
      const dx = tiled ? wrapX(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][0] - op.x;
      const dy = tiled ? wrapY(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][1] - op.y;
      const distC = Math.hypot(dx, dy);
      rStamp[i] = Math.min(rStamp[i], Math.max(1.0, rExpanded - distC - outerMargin));
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < pts.length; i++) {
        const dxC = tiled ? wrapX(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][0] - op.x;
        const dyC = tiled ? wrapY(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][1] - op.y;
        const distC = Math.hypot(dxC, dyC);
        let maxR = Math.min(1.35 * hrArr[i], Math.max(1.0, rExpanded - distC - outerMargin));
        for (let j = 0; j < pts.length; j++) {
          if (i === j) continue;
          const dx = tiled ? wrapX(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][0] - pts[i][0];
          const dy = tiled ? wrapY(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][1] - pts[i][1];
          const d = Math.hypot(dx, dy);
          const minGap = Math.max(minGapFloor, (1 - maxFill) * d);
          maxR = Math.min(maxR, Math.max(1.0, d - minGap - rStamp[j]));
        }
        if (maxR > rStamp[i]) rStamp[i] += 0.65 * (maxR - rStamp[i]);
      }
    }
    let rawStampS = 0;
    for (let i = 0; i < rStamp.length; i++) rawStampS += rStamp[i] * rStamp[i];
    if (rawStampS > totalPushedS && rawStampS > 0) {
      const sc = Math.sqrt(totalPushedS / rawStampS);
      for (let i = 0; i < rStamp.length; i++) rStamp[i] *= sc;
    }

    const evapFactor = s.evaporation > 0 ? Math.max(0.40, 1 - HOLES_CLOSE) : 0.95;
    const holeGall = 1.0;
    const holes = [];
    for (let i = 0; i < pts.length; i++) {
      const rs = rStamp[i];
      if (rs < 1.5) continue;
      const cx = pts[i][0], cy = pts[i][1];
      const aStamp = Math.PI * rs * rs;
      const mClr = aStamp * evapFactor;
      this._depositDiskFVM(cx, cy, rs, 0, mClr * holeGall, mClr, null, rs);
      this._stampCircleAtlas(cx, cy, rs, 0, [0, 0, 0, 0], 0, 1, true, null, rs, hostCellId);
      holes.push({ x: cx, y: cy, area: aStamp, r: rs });
    }
    this.marangoniActive = true;
    this._marAge = 0;
    if (s.evaporation > 0) {
      this.pending.push({ kind: 'stormont', holes, evaporation: s.evaporation, elapsed: 0, prev: 0, at: this.time + 0.15 });
      this.pending.sort((a, b) => a.at - b.at);
    }
  }

  _advanceStormont(op, dt) {
    op.elapsed += dt;
    const u = Math.min(1, op.elapsed / Math.max(0.05, op.evaporation));
    const k = 3;
    const p = (1 - Math.exp(-k * u)) / (1 - Math.exp(-k));
    const dp = p - (op.prev ?? 0);
    op.prev = p;
    if (dp > 0) {
      const tiled = this.tileOn, offset = tiled ? this.tileOffset : null;
      const W = this.width, H = this.height;
      const sources = op.holes.map((h) => [h.x, h.y, (-HOLES_CLOSE * h.area * dp) / Math.PI]);
      this._composeToolForward((x, y, out) => {
        let nx = x, ny = y;
        for (const [hx, hy, s] of sources) {
          const dx = tiled ? wrapX(x - hx, y - hy, W, H, offset) : x - hx;
          const dy = tiled ? wrapY(x - hx, y - hy, W, H, offset) : y - hy;
          const d2 = dx * dx + dy * dy;
          if (d2 > 1e-9 && d2 < 25 * Math.abs(s)) {
            const a = d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -0.95;
            nx += dx * a; ny += dy * a;
          }
        }
        out[0] = nx; out[1] = ny;
      });
    }
    return op.elapsed >= op.evaporation;
  }

  _calmInk() {
    // Deposit any unfed progressive surfactant mass immediately so calm() stops motion without losing ink.
    for (const op of this.active) {
      if (op.kind === 'drop') {
        op.calmed = true;
        const rInk = op.feedRemInk ?? 0;
        const rG = op.feedRemG ?? 0;
        const rClr = op.feedRemClear ?? 0;
        if (rInk > 0 || rG > 0 || rClr > 0) {
          (this._feedBatch ??= []).push({
            cx: op.feedX ?? op.x, cy: op.feedY ?? op.y, rLand: op.feedR ?? 1,
            massInk: rInk, massG: rG, massClear: rClr,
          });
          op.feedRemInk = 0;
          op.feedRemG = 0;
          op.feedRemClear = 0;
        }
      }
    }
    this._flushFeedBatch();
    this.marangoniActive = false;
    this._marAge = 0;
    this.flowSpeedM = 0;
  }

  // ---- Rake, Comb Shear, and Timed Fluid Tools -----------------------------

  rake(options = {}) {
    const op = super.rake(options);
    if (op) {
      op.D = options.D ?? 10;
    }
    return op;
  }

  _sampleBathVel(x, y, out) {
    if (!this.flowing || !this._vort?.ux) { out[0] = 0; out[1] = 0; return; }
    const dom = this._ensureDomains();
    this._sampleVecBilinear(this._vort.ux, this._vort.uy, dom.nx, dom.ny, dom.x0, dom.y0, dom.hx, dom.hy, dom.tiled, dom.offset, x, y, out);
  }

  _advanceRake(op, dt) {
    let next;
    if (op.ease > 0) {
      op.elapsed = (op.elapsed ?? 0) + dt;
      next = Math.min(this._easedDistance(op, op.elapsed), op.total);
    } else {
      next = Math.min(op.dist + op.speed * dt, op.total);
    }
    if (op.shear) {
      this._combShear(op, op.dist, next);
      op.dist = next;
      return next >= op.total;
    }
    const moved = next - op.dist;
    if (this.flowTuning?.jet) {
      const dom = this._ensureDomains();
      if (moved > 0) {
        const dWake = op.width > 0 ? Math.max(op.width, 0.35 * op.D) : Math.min(op.D * 0.3, 4.0);
        const U = moved / dt;
        const Re = (U * dWake) / Math.max(1, this.viscosity);
        const pushScale = this.flowTuning?.push ?? 1;
        const drag = pushScale * (1 + 10 / Math.max(Re, 0.1) ** (2 / 3));
        const sideways = 0.6 * clamp((Re - 40) / 200, 0, 1);
        const size = 0.5 * U * U * dWake;
        op.shedPhases ??= op.offs.map(() => this.random() * TAU);

        const segs = [];
        const pieces = op.waveAmp ? Math.max(1, Math.ceil((moved * WEAVE_POINTS) / op.waveLength)) : 1;
        for (let k = 0; k < pieces; k++) {
          const from = op.dist + (moved * k) / pieces;
          const to = op.dist + (moved * (k + 1)) / pieces;
          op.offs.forEach((off, idx) => {
            const [bx, by] = this._rakePoint(op, from, off);
            const [ex, ey] = this._rakePoint(op, to, off);
            segs.push([bx, by, ex, ey]);
            if (k === pieces - 1 && pushScale > 0) {
              const len = Math.hypot(ex - bx, ey - by) || 1;
              const tx = (ex - bx) / len, ty = (ey - by) / len;
              const vMid = [0, 0];
              this._sampleVecBilinear(this._vort.ux, this._vort.uy, dom.nx, dom.ny, dom.x0, dom.y0, dom.hx, dom.hy, dom.tiled, dom.offset, (bx + ex) * 0.5, (by + ey) * 0.5, vMid);
              const relU = Math.max(0, U - (vMid[0] * tx + vMid[1] * ty));
              const force = size * drag * (relU / Math.max(1e-6, U));
              op.shedPhases[idx] += TAU * 0.2 * (moved / Math.max(0.5, dWake));
              const side = size * sideways * Math.sin(op.shedPhases[idx]);
              this._pushQueue.push([ex, ey, tx * force - ty * side, ty * force + tx * side, dWake]);
              this.flowing = true;
            }
          });
        }
        this._applyTineSegments(segs, op.L, op.width);
      }
      op.dist = next;
      return next >= op.total;
    }

    if (moved > 0) {
      const dWake = op.width > 0 ? Math.max(op.width, 0.35 * op.D) : Math.min(op.D * 0.3, 4.0);
      const pieces = op.waveAmp ? Math.max(1, Math.ceil((moved * WEAVE_POINTS) / op.waveLength)) : 1;
      const dtPiece = dt / pieces;
      const hasPull = op.width * 0.5 <= op.L;
      op.shedPhases ??= op.offs.map(() => this.random() * TAU);
      const opSeq = (this._rakeOpSeq = (this._rakeOpSeq ?? 0) + 1);
      const bucket = (this._rakeTickSegs ??= []);
      for (let k = 0; k < pieces; k++) {
        const from = op.dist + (moved * k) / pieces;
        const to = op.dist + (moved * (k + 1)) / pieces;
        for (let idx = 0; idx < op.offs.length; idx++) {
          const [bx, by] = this._rakePoint(op, from, op.offs[idx]);
          const [ex, ey] = this._rakePoint(op, to, op.offs[idx]);
          const len = Math.hypot(ex - bx, ey - by);
          if (len < 1e-9) continue;
          bucket.push({
            op, opKey: `${opSeq}_${idx}`, toothIdx: idx, pieceIdx: k, pieces,
            bx, by, ex, ey, tx: (ex - bx) / len, ty: (ey - by) / len,
            U: len / dtPiece, L: op.L, width: op.width, dWake, hasPull, dtPiece,
          });
        }
      }
    }
    op.dist = next;
    return next >= op.total;
  }

  _flushRakeSegments() {
    if (!this._rakeTickSegs?.length) return;
    const items = this._rakeTickSegs.splice(0, this._rakeTickSegs.length);
    const dom = this._ensureDomains();
    const geom = { tiled: dom.tiled, offset: dom.offset, walls: this.wallsOn, width: this.width, height: this.height };
    const sampleVel = (px, py, out) => this._sampleBathVel(px, py, out);
    computePinAlphas(items, sampleVel, geom, PIN_CAP_EPS);

    const segs = items.map((s) => [s.bx, s.by, s.ex, s.ey, s.L, s.width, s.alpha, s.bodyScale]);
    this._applyTineSegments(segs, items[0].L, items[0].width);

    const pushScale = this.flowTuning?.push ?? 1;
    if (pushScale > 0) {
      const sigmaMin = 0.7 * Math.max(dom.hx, dom.hy);
      for (const s of items) {
        const sigma = Math.max(s.dWake * 0.5, sigmaMin);
        const drag = implicitPinDrag({
          U: s.U, ut: s.ut, dWake: s.dWake, viscosity: this.viscosity,
          pushScale, sigma, dt: s.dtPiece,
          sidewaysMax: 0.6, shedAt: 40, shedFull: 240, strouhal: 0.2,
          shedPhase: s.op.shedPhases[s.toothIdx],
        });
        s.op.shedPhases[s.toothIdx] = drag.nextShedPhase;
        const fx = s.tx * drag.Fn - s.ty * drag.side;
        const fy = s.ty * drag.Fn + s.tx * drag.side;
        this._pushQueue.push([s.ex, s.ey, fx, fy, s.dWake, s.dtPiece, s.U, s.L, s.width * 0.5, s.tx, s.ty]);
        this.flowing = true;
      }
    }
  }

  _evalTineSegmentsPoint(px, py, segs, L = 1, width = 0) {
    const tiled = this.tileOn, off = tiled ? this.tileOffset : null;
    const W = this.width, H = this.height;
    let x = px, y = py;
    for (let sIdx = 0; sIdx < segs.length; sIdx++) {
      const s = segs[sIdx];
      const [bx0, by0, ex0, ey0] = s;
      const segL = s[4] ?? L;
      const segW = s[5] ?? width;
      const alpha = s[6] ?? 1;
      const bodyScale = s[7] ?? 1;
      const a = segW / 2;
      const hasPull = a <= segL && alpha > 1e-6;
      const farBody = a * 12;
      const nearBody = a * 6;
      const a2 = a * a;
      const len = Math.hypot(ex0 - bx0, ey0 - by0);
      if (len < 1e-9) continue;
      const nx = (ex0 - bx0) / len, ny = (ey0 - by0) / len;
      if (hasPull) {
        const rpts = Math.max(1, Math.ceil(len / segL));
        const tU = len / rpts;
        const reach2 = (6 * segL + tU) * (6 * segL + tU);
        for (let k = 0; k < rpts; k++) {
          const bx = bx0 + nx * tU * k, by = by0 + ny * tU * k;
          const ex = bx + nx * tU, ey = by + ny * tU;
          const dxB = tiled ? wrapX(bx - x, by - y, W, H, off) : bx - x;
          const dyB = tiled ? wrapY(bx - x, by - y, W, H, off) : by - y;
          const r2 = dxB * dxB + dyB * dyB;
          if (r2 > reach2 || r2 < 1e-18) continue;
          const r = Math.sqrt(r2);
          const dxE = dxB + (ex - bx), dyE = dyB + (ey - by);
          const sDist = Math.max(Math.hypot(dxE, dyE), 1e-9);
          const txB = dxB * nx + dyB * ny, txE = dxE * nx + dyE * ny;
          const ty = dxB * ny - dyB * nx;
          const denR = Math.exp(r / segL) * r * segL * 2;
          const denS = Math.exp(sDist / segL) * sDist * segL * 2;
          const inx = ((r * segL - ty * ty) * tU) / denR + ((sDist * segL - ty * ty) * tU) / denS;
          const iny = (txB * ty * tU) / denR + (txE * ty * tU) / denS;
          x += alpha * (inx * nx + iny * ny);
          y += alpha * (inx * ny - iny * nx);
        }
      }
      if (segW > 0 && bodyScale > 1e-6) {
        const bodyL = a <= segL ? segL : 0;
        const steps = Math.max(1, Math.ceil(len / Math.max(0.25, a * 0.5)));
        const ds = len / steps;
        const v1 = [0, 0], v2 = [0, 0];
        for (let k = 0; k < steps; k++) {
          const cx = bx0 + nx * ds * (k + 0.5), cy = by0 + ny * ds * (k + 0.5);
          const rx = tiled ? wrapX(x - cx, y - cy, W, H, off) : x - cx;
          const ry = tiled ? wrapY(x - cx, y - cy, W, H, off) : y - cy;
          if (!this._evalTineBodyVel(rx, ry, nx, ny, a2, nearBody, farBody, bodyL, v1)) continue;
          const mx = x + 0.5 * ds * bodyScale * v1[0];
          const my = y + 0.5 * ds * bodyScale * v1[1];
          const rx2 = tiled ? wrapX(mx - cx, my - cy, W, H, off) : mx - cx;
          const ry2 = tiled ? wrapY(mx - cx, my - cy, W, H, off) : my - cy;
          if (this._evalTineBodyVel(rx2, ry2, nx, ny, a2, nearBody, farBody, bodyL, v2)) {
            x += ds * bodyScale * v2[0];
            y += ds * bodyScale * v2[1];
          } else {
            x += ds * bodyScale * v1[0];
            y += ds * bodyScale * v1[1];
          }
        }
      }
    }
    return [x, y];
  }

  _applyTineSegments(segs, L, width) {
    if (!segs.length) return;
    this._composeToolForward((px, py, out) => {
      const [x, y] = this._evalTineSegmentsPoint(px, py, segs, L, width);
      out[0] = x; out[1] = y;
    });
  }

  _combShear(op, d0, d1) {
    const sh = op.shear;
    const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
    const { ax, ay, bx, by, len } = op.segs[0];
    const mx = (bx - ax) / len, my = (by - ay) / len;
    const [nx, ny] = op.perp;
    op._shearId ??= this.nextCellId++;

    if (sh.whole) {
      const p0 = g(d0 / op.total), p1 = g(d1 / op.total);
      if (p1 === p0) return;
      const last = this._postOps.at(-1);
      if (last && last.kind === 'combShearWhole' && last.opId === op._shearId) last.p = p1;
      else {
        if (this._postOps.length) this._reanchorAtlas();
        this._postOps.push({ kind: 'combShearWhole', opId: op._shearId, ax, ay, mx, my, nx, ny, sh, p0, p: p1 });
      }
      return;
    }

    const F0 = this._combLine(op, d0), F1 = this._combLine(op, d1);
    const last = this._postOps.at(-1);
    if (last && last.kind === 'combShear' && last.opId === op._shearId) last.F1 = F1;
    else {
      if (this._postOps.length) this._reanchorAtlas();
      this._postOps.push({ kind: 'combShear', opId: op._shearId, ax, ay, mx, my, nx, ny, sh, F0, F1 });
    }
  }

  _map(f) {
    if (this._feedingFlow) {
      const dom = this._ensureDomains();
      const { nx, ny, hx, hy, x0, y0 } = dom;
      this._vort.feedX ??= new Float64Array(dom.N);
      this._vort.feedY ??= new Float64Array(dom.N);
      const out = [0, 0];
      for (let j = 0; j < ny; j++) {
        const y = y0 + (j + 0.5) * hy;
        for (let i = 0; i < nx; i++) {
          const x = x0 + (i + 0.5) * hx;
          f(x, y, out);
          const q = j * nx + i;
          this._vort.feedX[q] += out[0] - x;
          this._vort.feedY[q] += out[1] - y;
        }
      }
      this._fedFlow = true;
      this.flowing = true;
    }
    this._composeToolForward(f);
  }

  _advanceTimed(op, dt) {
    if (op.kind === 'erase') {
      if (this._gpuAuthoritative && typeof this._syncGpuToCpu === 'function') this._syncGpuToCpu();
      const [p0, p1] = this._ramp(op, dt);
      const dp = p1 - p0;
      const s = -op.radius * op.radius * dp;
      const [wx, wy] = this._wrapPos(op.x, op.y);
      const dom = this._ensureDomains();
      const { nx, ny, x0, y0, hx, hy } = dom;
      const fvm = this._fvm;
      for (let j = 0; j < ny; j++) {
        const y = y0 + (j + 0.5) * hy;
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          if (fvm.frozenMask[q]) continue;
          const x = x0 + (i + 0.5) * hx;
          const [dx, dy] = this._wrapRel(x - wx, y - wy);
          if (dx * dx + dy * dy + s <= 0) {
            fvm.gammaInk[q] = 0; fvm.gWeighted[q] = 0; fvm.gammaClear[q] = 0;
          }
        }
      }
      this._composeToolForward((px, py, out) => {
        const [dx, dy] = this._wrapRel(px - wx, py - wy);
        const d2 = dx * dx + dy * dy;
        const a = d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1;
        out[0] = px + dx * a;
        out[1] = py + dy * a;
      }, { skipObstacleCorrection: true });
      if (op.elapsed >= op.duration) {
        if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
        if (this._gpuAuthoritative && typeof this._syncGpuToCpu === 'function') this._syncGpuToCpu();
        this._stampCircleAtlas(wx, wy, Math.max(0.5, op.radius * 0.15), 0, [0, 0, 0, 0], 0, 1, true);
      }
      this._cpuModified = true;
      return op.elapsed >= op.duration;
    }
    this._feedingFlow = FEEDS_FLOW.has(op.kind);
    const done = super._advanceTimed(op, dt);
    this._feedingFlow = false;
    return done;
  }

  _buildHeart(op) {
    return heartOutline({
      x: op.x, y: op.y, area: Math.max(op.area, 1e-3),
      angle: op.angle, variation: op.variation, random: seeded(op.seed),
    });
  }

  _advanceHeartDrop(op, dt) {
    const [p0, p1] = this._ramp(op, dt);
    const target = op.area * p1;
    const da = target - op.grown;
    if (da > 0) this._radialPushBatch([[op.x, op.y, da / Math.PI, Infinity]]);
    op.grown = target;
    if (op.elapsed >= op.duration) {
      if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
      const heart = this._buildHeart(op);
      const cellId = this.nextCellId++;
      const cellMeta = {
        id: cellId, color: op.color, shimmer: op.shimmer, clear: false,
        gall: 1, throwTime: this.time, x: op.x, y: op.y, r: Math.sqrt(op.area / Math.PI),
        area: op.area, xy: heart.xy, n: heart.n, cell: true, passive: true,
      };
      this.cells.push(cellMeta);
      this._cellMap.set(cellId, cellMeta);
      op.cellId = cellId;
      op.poly = cellMeta;
      this._stampPolyAtlas([Array.from(heart.xy.subarray(0, heart.n * 2))], cellId, parseColorRGBA(op.color), op.shimmer, false, false, false);
      this._syncSpeciesSummary();
    }
    return op.elapsed >= op.duration;
  }

  _startHearts(op) {
    if (op.style === 'bend') {
      const rnd = seeded(op.seed ?? 1);
      const targets = this.cells.filter((c) => !c.clear && !c.passive && !this.frozenCells.has(c.id)
        && c.r >= op.min && c.r <= op.max);
      op.bends = targets.map((c) => ({
        cell: c,
        heart: heartOutline({
          x: c.x, y: c.y, area: Math.max(10, c.area), angle: (op.angle ?? 270) + 90,
          variation: op.variation ?? 0.3, random: seeded(Math.floor(rnd() * 2 ** 31)),
        }),
      }));
      this.active.push(op);
      return;
    }
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    const c = Math.cos((op.angle ?? 270) * DEG);
    const s = Math.sin((op.angle ?? 270) * DEG);
    for (const cell of this.cells) {
      if (cell.clear || this.frozenCells.has(cell.id)) continue;
      const r = cell.r || Math.sqrt((cell.area || 100) / Math.PI);
      if (r < op.min || r > op.max) continue;
      const from = [cell.x - c * r * ((op.above ?? 130) / 100), cell.y - s * r * ((op.above ?? 130) / 100)];
      const to = [cell.x + c * r * ((op.below ?? 130) / 100), cell.y + s * r * ((op.below ?? 130) / 100)];
      const rake = this.rake({ from, to, offsets: [0], speed: op.speed ?? 200, D: 10, at: this.time });
      if (rake) rake.L = Math.max(0.25, (r * (op.pull ?? 25)) / 100);
    }
    this.log = log;
    this._live = live;
  }

  _advanceHeartBend(op, dt) {
    const [, p] = this._ramp(op, dt);
    if (op.bends && p >= 1) {
      if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
      for (const { cell, heart } of op.bends) {
        // Clear old disk area around cell in atlas then stamp bent heart
        this._stampCircleAtlas(cell.x, cell.y, Math.sqrt(cell.area / Math.PI) * 1.1, 0, [0, 0, 0, 0], 0, 1, true);
        this._stampPolyAtlas([Array.from(heart.xy.subarray(0, heart.n * 2))], cell.id, parseColorRGBA(cell.color), cell.shimmer, false, false, false);
        cell.xy = heart.xy;
        cell.n = heart.n;
      }
    }
    return op.elapsed >= op.duration;
  }

  _liftInk({ x, y, radius }) {
    if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
    const [wx, wy] = this._wrapPos(x, y);
    const dom = this._ensureDomains();
    const { nx, ny, x0, y0, hx, hy } = dom;
    const fvm = this._fvm;
    const r2 = radius * radius;
    for (let j = 0; j < ny; j++) {
      const py = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (fvm.frozenMask[q]) continue;
        const px = x0 + (i + 0.5) * hx;
        const [dx, dy] = this._wrapRel(px - wx, py - wy);
        if (dx * dx + dy * dy <= r2) {
          fvm.gammaInk[q] = 0; fvm.gWeighted[q] = 0; fvm.gammaClear[q] = 0;
        }
      }
    }
    this._stampCircleAtlas(wx, wy, radius, 0, [0, 0, 0, 0], 0, 1, true);
  }

  _applyFreeze({ action, x, y }) {
    this._freezeEpoch = (this._freezeEpoch ?? 0) + 1;
    if (action === 'all') {
      this.frozenCells.clear();
      for (const c of this.cells) delete c.frozen;
      if (this._atlas) {
        const cid = this._atlas.cellId;
        for (let i = 0; i < cid.length; i++) if (cid[i] < 0) cid[i] = -cid[i];
      }
      if (this._fvm) this._fvm.frozenMask.fill(0);
      if (this._flow) this._flow.frozenMask.fill(0);
      this._obsDirty = true;
      this._obs = null;
      this._obsGamma = null;
      return;
    }
    const [wx, wy] = this._wrapPos(x, y);
    const hit = this._sampleAtlas(wx, wy, { frozen: action === 'unfreeze' });
    if (!hit || !hit.cellId) return;
    if (action === 'unfreeze') {
      this.frozenCells.delete(hit.cellId);
      const c = this._cellMap.get(hit.cellId);
      if (c) delete c.frozen;
      if (this._atlas) {
        const cid = this._atlas.cellId;
        for (let i = 0; i < cid.length; i++) if (cid[i] === -hit.cellId) cid[i] = hit.cellId;
      }
    } else {
      this.frozenCells.add(hit.cellId);
      const c = this._cellMap.get(hit.cellId);
      if (c) c.frozen = true;
      if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
      if (this._atlas) {
        const cid = this._atlas.cellId;
        for (let i = 0; i < cid.length; i++) if (cid[i] === hit.cellId) cid[i] = -hit.cellId;
      }
    }
    this._rebuildFrozenMask();
  }

  _rebuildFrozenMask() {
    const dom = this._ensureDomains();
    const fvm = this._fvm;
    const fl = this._flow;
    const at = this._atlas;
    fvm.frozenMask.fill(0);
    fl.frozenMask.fill(0);
    this._obsDirty = true;
    this._obs = null;
    if (!this.frozenCells.size) return;
    const { nx, ny, x0, y0, hx, hy, mx, my, mhx, mhy, tiled, offset } = dom;
    if (at) {
      // Conservative rasterization: any physics or flow cell touched by a frozen atlas texel becomes solid
      // so thin diagonal chevrons never break into dashes on coarse physics grids.
      const cid = at.cellId;
      for (let aj = 0; aj < at.ay; aj++) {
        const y = at.y0 + (aj + 0.5) * at.ahy;
        const fj = tiled ? mod(Math.floor((y - y0) / hy), ny) : clamp(Math.floor((y - y0) / hy), 0, ny - 1);
        const mj = tiled ? mod(Math.floor((y - y0) / mhy), my) : clamp(Math.floor((y - y0) / mhy), 0, my - 1);
        const aRow = aj * at.ax;
        for (let ai = 0; ai < at.ax; ai++) {
          if (cid[aRow + ai] >= 0) continue;
          const x = at.x0 + (ai + 0.5) * at.ahx;
          const fi = tiled ? mod(Math.floor((x - x0) / hx), nx) : clamp(Math.floor((x - x0) / hx), 0, nx - 1);
          const mi = tiled ? mod(Math.floor((x - x0) / mhx), mx) : clamp(Math.floor((x - x0) / mhx), 0, mx - 1);
          fvm.frozenMask[tiled ? tileCell(fj, fi, nx, ny, offset) : fj * nx + fi] = 1;
          fl.frozenMask[tiled ? tileCell(mj, mi, mx, my, offset) : mj * mx + mi] = 1;
        }
      }
    }
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (fvm.frozenMask[q]) continue;
        const x = x0 + (i + 0.5) * hx;
        const hit = this._sampleAtlas(x, y, { withTau: false });
        if (hit && this.frozenCells.has(hit.cellId)) fvm.frozenMask[q] = 1;
      }
    }
    for (let j = 0; j < my; j++) {
      const y = y0 + (j + 0.5) * mhy;
      for (let i = 0; i < mx; i++) {
        const q = j * mx + i;
        if (fl.frozenMask[q]) continue;
        const x = x0 + (i + 0.5) * mhx;
        const hit = this._sampleAtlas(x, y, { frozen: true });
        if (hit && this.frozenCells.has(hit.cellId)) fl.frozenMask[q] = 1;
      }
    }
    ensureFaceConnected(fvm.frozenMask, nx, ny, { tiled, offset });
    ensureFaceConnected(fl.frozenMask, mx, my, { tiled, offset });
  }

  _applyTile({ on, offset }) {
    super._applyTile({ on, offset });
    this._ensureDomains();
  }

  _refine() {}
  _simplify() {}
  _compact() {}
  _cullOutside() {}
  _cutFilaments() {}

  step() {
    const dt = this.dt;
    this._releaseGates();

    while (this.pending.length && this.pending[0].at <= this.time + 1e-9) {
      const op = this.pending.shift();
      if (op.kind === 'openWater') { this.openWaterOn = op.on; continue; }
      if (op.kind === 'coalesce') continue;
      if (op.kind === 'ribbonCut') { this.ribbonCutOn = op.on; continue; }
      if (op.kind === 'separate') {
        this.separateOn = op.on;
        this.seam = op.seam;
        this.seamShare = op.share ?? 0.03;
        this.dirty = true;
        continue;
      }
      if (op.kind === 'walls') {
        this.wallsOn = op.on;
        if (op.on) this.tileOn = false;
        this._ensureDomains();
        continue;
      }
      if (op.kind === 'tile') { this._applyTile(op); continue; }
      if (op.kind === 'freeze') { this._applyFreeze(op); continue; }
      if (op.kind === 'hearts') { this._startHearts(op); continue; }
      if (op.kind === 'calm') { this._calmInk(); continue; }
      if (op.kind === 'recordStart') {
        this._recordActive = true;
        this._recordOptions = op.options ?? {};
        this._recordEvents.push({ kind: 'start', tick: this.tick, time: this.time, options: this._recordOptions });
        continue;
      }
      if (op.kind === 'recordStop') {
        this._recordActive = false;
        this._recordEvents.push({ kind: 'stop', tick: this.tick, time: this.time });
        continue;
      }
      if (op.kind === 'lift') { this._liftInk(op); continue; }
      if (op.kind === 'paint') {
        if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
        const cellId = this.nextCellId++;
        const meta = {
          id: cellId, color: op.color, shimmer: op.shimmer, clear: false,
          gall: 1, throwTime: this.time, x: op.outline[0], y: op.outline[1], r: 10, area: 100,
          xy: new Float64Array(0), n: 0, under: op.under, cell: true, passive: true,
        };
        this.cells.push(meta);
        this._cellMap.set(cellId, meta);
        this._stampPolyAtlas([Array.from(op.outline)], cellId, parseColorRGBA(op.color), op.shimmer, false, Boolean(op.under), false);
        this._syncSpeciesSummary();
        continue;
      }
      if (op.kind === 'print') {
        if (this._hasFlowTransform || this._postOps.length) this._reanchorAtlas();
        const cellId = this.nextCellId++;
        const meta = {
          id: cellId, color: op.color, shimmer: op.shimmer, clear: false,
          gall: 1, throwTime: this.time, x: op.contours[0]?.[0] ?? 0, y: op.contours[0]?.[1] ?? 0,
          r: 20, area: 400, xy: new Float64Array(0), n: 0, cell: true, passive: true,
        };
        this.cells.push(meta);
        this._cellMap.set(cellId, meta);
        this._stampPolyAtlas(op.contours, cellId, parseColorRGBA(op.color), op.shimmer, true, false, false);
        this._syncSpeciesSummary();
        continue;
      }
      if (op.kind === 'drop') {
        op.at = this.time;
        this.sources.push(op);
      }
      this.active.push(op);
    }

    const hadComb = this._postOps.length > 0;
    this.active = this.active.filter((op) => {
      if (op.kind === 'drop') return !this._advanceDrop(op, dt);
      if (op.kind === 'stormont') return !this._advanceStormont(op, dt);
      if (op.kind === 'heartDrop') return !this._advanceHeartDrop(op, dt);
      if (op.kind === 'shell') return !this._advanceShell(op);
      if (op.kind === 'broom') return !this._placeBroom(op);
      if (op.kind === 'fillDots') return !this._advanceFillDots(op);
      if (op.kind === 'hearts') return !this._advanceHeartBend(op, dt);
      if (op.kind === 'rake') return !this._advanceRake(op, dt);
      return !this._advanceTimed(op, dt);
    });

    this._flushRakeSegments();
    this._flushLandingBatch();
    this._flushFeedBatch();

    // Bake finished analytic comb shear before continuous flow advects on top
    const hasActiveComb = this.active.some((op) => op.kind === 'rake' && op.shear);
    if (hadComb && !hasActiveComb && (this.flowing || this.marangoniActive)) {
      this._reanchorAtlas();
    }

    const runBath = this.flowing || this._vortSeeded || this._pushQueue.length > 0 || this._fedFlow;
    const runMar = this.marangoniOn && (this.marangoniActive || this._hasSurfactant());

    this._fvmMovedFlow = false;
    if (runBath) this._stepVorticity(dt);
    let marPeak = 0;
    if (runMar) marPeak = this._stepFVMAndVelocity(dt, this.flowing);
    else this.flowSpeedM = 0;

    if (this.marangoniActive) this._marAge = (this._marAge ?? 0) + dt;
    if (this.marangoniActive && (marPeak < MARANGONI_CALM || this._marAge > LONGEST_SPREAD) && !this.active.some((o) => o.kind === 'drop')) {
      this.marangoniActive = false;
    }

    const useInc = this.flowing && this.flowSpeed > 1e-6;
    if (useInc && !this._fvmMovedFlow) {
      this._advectFlowByVelocity(dt, true, false);
    }

    if (this._flowMoved && this._movingTicks >= REANCHOR_TICKS) {
      if (this._estimateMaxFrob() > REANCHOR_FROB) this._archiveFlowEpoch();
      else this._movingTicks = 0;
    }

    this.tick++;
    this.time += dt;
  }

  // ---- Spatial Queries & Sampling ------------------------------------------

  _sampleAtlas(x, y, { frozen = false, withTau = true } = {}) {
    if (!this._dom || !this._atlas) return null;
    const at = this._atlas;
    const { ax, ay, ahx, ahy, x0, y0, tiled, offset } = at;
    const inv = [0, 0];
    this.evalFlowInverse(x, y, inv);
    let sx = inv[0], sy = inv[1];
    if (tiled) [sx, sy] = this._wrapPos(sx, sy);
    else if (sx < x0 || sx >= x0 + at.Lx || sy < y0 || sy >= y0 + at.Ly) return null;

    const fx = (sx - x0) / ahx - 0.5;
    const fy = (sy - y0) / ahy - 0.5;
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const u = fx - i0, v = fy - j0;
    const tap = (ii, jj) => (tiled ? tileCell(jj, ii, ax, ay, offset) : clamp(jj, 0, ay - 1) * ax + clamp(ii, 0, ax - 1));
    const q00 = tap(i0, j0), q10 = tap(i0 + 1, j0), q01 = tap(i0, j0 + 1), q11 = tap(i0 + 1, j0 + 1);
    const mask = at.inkMask[q00] * (1 - u) * (1 - v) + at.inkMask[q10] * u * (1 - v)
      + at.inkMask[q01] * (1 - u) * v + at.inkMask[q11] * u * v;
    const hMin = Math.min(ahx, ahy);
    const sd00 = at.signedDist[q00], sd10 = at.signedDist[q10], sd01 = at.signedDist[q01], sd11 = at.signedDist[q11];
    const sdfLim = 4 * hMin + 1e-5;
    const sdfValid = Math.abs(sd00) <= sdfLim && Math.abs(sd10) <= sdfLim && Math.abs(sd01) <= sdfLim && Math.abs(sd11) <= sdfLim;
    const sdfSum = sd00 * (1 - u) * (1 - v) + sd10 * u * (1 - v) + sd01 * (1 - u) * v + sd11 * u * v;
    if (mask < 0.05 || (sdfValid ? sdfSum > 0 : mask < 0.5)) return null;

    const qNear = tap(Math.round(fx), Math.round(fy));
    let rawId = at.cellId[qNear];
    let qBest = qNear;
    if (rawId === 0) {
      if (mask < 0.5) return null;
      const ws = [(1 - u) * (1 - v), u * (1 - v), (1 - u) * v, u * v];
      const qs = [q00, q10, q01, q11];
      let bestW = -1;
      for (let k = 0; k < 4; k++) {
        const cid = at.cellId[qs[k]];
        if (cid !== 0 && ws[k] > bestW) { bestW = ws[k]; rawId = cid; qBest = qs[k]; }
      }
      if (rawId === 0) return null;
    }
    const isFrozen = rawId < 0;
    if (frozen && !isFrozen) return null;
    const cellId = Math.abs(rawId);
    const meta = this._cellMap.get(cellId);
    const det = withTau ? clamp(this.flowJacobianDet(x, y, Math.min(ahx, ahy)), 0.25, 8.0) : 1;
    return {
      cellId,
      color: meta?.color ?? `rgb(${at.rgb[qBest * 3]},${at.rgb[qBest * 3 + 1]},${at.rgb[qBest * 3 + 2]})`,
      shimmer: at.shimmer[qBest] / 255,
      clear: false,
      throwId: meta?.throwId ?? null,
      frozen: isFrozen,
      tau: clamp(at.tauCkpt[qBest] * det, 1.0, 8.0),
    };
  }

  shapeAt(x, y, { frozen = false } = {}) {
    const hit = this._sampleAtlas(x, y, { frozen });
    if (!hit) return null;
    const meta = this._cellMap.get(hit.cellId) ?? { id: hit.cellId, color: hit.color, shimmer: hit.shimmer, xy: new Float64Array(0), n: 0 };
    if (hit.frozen) meta.frozen = true;
    else delete meta.frozen;
    return [meta];
  }

  // Draws frozen ink masks, dashed outlines, and hover pick outlines from the cellId atlas (CPU fallback).
  drawFrozenOverlay(octx, _pxPerMm, { masked = false, hoverId = 0, hoverUnfreeze = false, dpr = 1 } = {}) {
    if (!this._dom || !this._atlas || (this.frozenCells.size === 0 && !hoverId)) return true;
    if (typeof document === 'undefined') return true;
    const w = octx.canvas.width;
    const h = octx.canvas.height;
    if (w <= 0 || h <= 0) return true;
    const ow = Math.min(w, 512);
    const oh = Math.max(1, Math.round(ow * (h / w)));
    const canvas = this._frozenOverlayCanvas ??= document.createElement('canvas');
    if (canvas.width !== ow || canvas.height !== oh) {
      canvas.width = ow;
      canvas.height = oh;
    }
    const cctx = canvas.getContext('2d');
    const img = cctx.createImageData(ow, oh);
    const data = img.data;
    const ids = new Int32Array(ow * oh);
    const W = this.width;
    const H = this.height;
    const at = this._atlas;
    const direct = !this._hasFlowTransform && !this._postOps.length;
    const { ax, ay, ahx, ahy, x0, y0, tiled, offset, cellId, inkMask, signedDist } = at;
    const hMin = Math.min(ahx, ahy);
    const sdfLim = 4 * hMin + 1e-5;
    const tap = (ii, jj) => (tiled ? tileCell(jj, ii, ax, ay, offset) : clamp(jj, 0, ay - 1) * ax + clamp(ii, 0, ax - 1));

    for (let y = 0; y < oh; y++) {
      const ym = (0.5 - (y + 0.5) / oh) * H;
      for (let x = 0; x < ow; x++) {
        const xm = ((x + 0.5) / ow - 0.5) * W;
        let raw = 0;
        if (direct) {
          let sx = xm, sy = ym;
          if (tiled) [sx, sy] = this._wrapPos(sx, sy);
          if (tiled || (sx >= x0 && sx < x0 + at.Lx && sy >= y0 && sy < y0 + at.Ly)) {
            const fx = (sx - x0) / ahx - 0.5;
            const fy = (sy - y0) / ahy - 0.5;
            const i0 = Math.floor(fx), j0 = Math.floor(fy);
            const u = fx - i0, v = fy - j0;
            const q00 = tap(i0, j0), q10 = tap(i0 + 1, j0), q01 = tap(i0, j0 + 1), q11 = tap(i0 + 1, j0 + 1);
            const mask = inkMask[q00] * (1 - u) * (1 - v) + inkMask[q10] * u * (1 - v)
              + inkMask[q01] * (1 - u) * v + inkMask[q11] * u * v;
            const sd00 = signedDist[q00], sd10 = signedDist[q10], sd01 = signedDist[q01], sd11 = signedDist[q11];
            const sdfValid = Math.abs(sd00) <= sdfLim && Math.abs(sd10) <= sdfLim && Math.abs(sd01) <= sdfLim && Math.abs(sd11) <= sdfLim;
            const sdfSum = sd00 * (1 - u) * (1 - v) + sd10 * u * (1 - v) + sd01 * (1 - u) * v + sd11 * u * v;
            if (mask >= 0.05 && (sdfValid ? sdfSum <= 0 : mask >= 0.5)) {
              raw = cellId[tap(Math.round(fx), Math.round(fy))];
              if (raw === 0 && mask >= 0.5) {
                const ws = [(1 - u) * (1 - v), u * (1 - v), (1 - u) * v, u * v];
                const qs = [q00, q10, q01, q11];
                let bestW = -1;
                for (let k = 0; k < 4; k++) {
                  const cid = cellId[qs[k]];
                  if (cid !== 0 && ws[k] > bestW) { bestW = ws[k]; raw = cid; }
                }
              }
            }
          }
        } else {
          const hit = this._sampleAtlas(xm, ym, { withTau: false });
          if (hit) raw = hit.frozen ? -hit.cellId : hit.cellId;
        }
        ids[y * ow + x] = raw;
      }
    }

    const dashPeriod = Math.max(6, Math.round(8 * Math.min(1.5, dpr)));
    const halfDash = dashPeriod >> 1;
    for (let y = 0; y < oh; y++) {
      const row = y * ow;
      for (let x = 0; x < ow; x++) {
        const cId = ids[row + x];
        if (cId === 0) continue;
        const isFrozen = cId < 0;
        const absId = isFrozen ? -cId : cId;
        const isHover = hoverId > 0 && absId === hoverId;
        if (!isFrozen && !isHover) continue;

        let r = 0, g = 0, b = 0, a = 0;
        if (isFrozen) {
          if (masked) { r = 255; g = 48; b = 88; a = 102; }
          const nL = x > 0 ? ids[row + x - 1] : 0;
          const nR = x + 1 < ow ? ids[row + x + 1] : 0;
          const nU = y > 0 ? ids[row - ow + x] : 0;
          const nD = y + 1 < oh ? ids[row + ow + x] : 0;
          if (nL !== cId || nR !== cId || nU !== cId || nD !== cId) {
            const white = ((x + y) % dashPeriod) < halfDash;
            r = white ? 255 : 0; g = white ? 255 : 0; b = white ? 255 : 0; a = 204;
          }
        }
        if (isHover) {
          let edge = false;
          for (let dy = -1; dy <= 1 && !edge; dy++) {
            const ny = y + dy;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              const nid = nx >= 0 && nx < ow && ny >= 0 && ny < oh ? Math.abs(ids[ny * ow + nx]) : 0;
              if (nid !== hoverId) { edge = true; break; }
            }
          }
          if (edge) {
            if (hoverUnfreeze) { r = 255; g = 255; b = 255; a = 240; }
            else { r = 255; g = 48; b = 88; a = 240; }
          }
        }
        if (a > 0) {
          const p = (row + x) * 4;
          data[p] = r; data[p + 1] = g; data[p + 2] = b; data[p + 3] = a;
        }
      }
    }

    cctx.putImageData(img, 0, 0);
    octx.drawImage(canvas, 0, 0, w, h);
    return true;
  }

  shapesAt(x, y, { frozen = false } = {}) {
    const s = this.shapeAt(x, y, { frozen });
    return s ? [s] : [];
  }

  get polys() {
    return this.cells.filter((c) => !c.clear);
  }
  set polys(v) { void v; }

  // Marks dotGrid cells occupied by settled ink (atlas) so fillDots(..., { over: false })
  // plans new dots only in bare water around existing ink and reopened clear cutouts.
  _markInk(marked, cols, rows, step) {
    if (!this._dom || !this._atlas) return false;
    const at = this._atlas;
    const W = this.width;
    const H = this.height;
    const tiled = Boolean(at.tiled);
    const offset = at.offset ?? null;
    let any = false;

    const markCell = (col, row) => {
      let c = col;
      let r = row;
      if (tiled) {
        if (offset === 'brick' && (r < 0 || r >= rows - 1)) c += (cols - 1) >> 1;
        if (offset === 'halfDrop' && (c < 0 || c >= cols - 1)) r += (rows - 1) >> 1;
        c = ((c % (cols - 1)) + cols - 1) % (cols - 1);
        r = ((r % (rows - 1)) + rows - 1) % (rows - 1);
      } else if (c < 0 || c >= cols || r < 0 || r >= rows) {
        return;
      }
      marked[r * cols + c] = 1;
      any = true;
    };

    if (!this._hasFlowTransform && !this._postOps.length) {
      const { ax, ay, ahx, ahy, x0, y0, cellId, inkMask, signedDist } = at;
      const sdfLim = 4 * Math.min(ahx, ahy) + 1e-5;
      const padX = Math.max(0, 0.5 * (ahx - step));
      const padY = Math.max(0, 0.5 * (ahy - step));
      for (let j = 0; j < ay; j++) {
        const py = y0 + (j + 0.5) * ahy;
        const r0 = Math.round((py - padY + H / 2) / step);
        const r1 = Math.round((py + padY + H / 2) / step);
        for (let i = 0; i < ax; i++) {
          const q = j * ax + i;
          if (cellId[q] === 0) continue;
          const m = inkMask[q];
          if (m < 0.05) continue;
          const sd = signedDist[q];
          if (Math.abs(sd) <= sdfLim ? sd > 0 : m < 0.5) continue;
          const px = x0 + (i + 0.5) * ahx;
          const c0 = Math.round((px - padX + W / 2) / step);
          const c1 = Math.round((px + padX + W / 2) / step);
          for (let r = r0; r <= r1; r++) {
            for (let c = c0; c <= c1; c++) markCell(c, r);
          }
        }
      }
    } else {
      const offs = [-0.375 * step, -0.125 * step, 0.125 * step, 0.375 * step];
      const maxX = at.x0 + at.Lx - 1e-6;
      const maxY = at.y0 + at.Ly - 1e-6;
      const hitAt = (x, y) => {
        let sx = x;
        let sy = y;
        if (!tiled) {
          if (sx < -W / 2 - 1e-6 || sx > W / 2 + 1e-6 || sy < -H / 2 - 1e-6 || sy > H / 2 + 1e-6) return false;
          sx = clamp(sx, at.x0, maxX);
          sy = clamp(sy, at.y0, maxY);
        }
        return Boolean(this._sampleAtlas(sx, sy, { withTau: false }));
      };
      const rowLim = tiled ? rows - 1 : rows;
      const colLim = tiled ? cols - 1 : cols;
      for (let row = 0; row < rowLim; row++) {
        const gy = row * step - H / 2;
        for (let col = 0; col < colLim; col++) {
          const gx = col * step - W / 2;
          let hit = hitAt(gx, gy);
          if (!hit) {
            outer: for (let oy = 0; oy < offs.length; oy++) {
              const sy = gy + offs[oy];
              for (let ox = 0; ox < offs.length; ox++) {
                if (hitAt(gx + offs[ox], sy)) { hit = true; break outer; }
              }
            }
          }
          if (hit) {
            marked[row * cols + col] = 1;
            any = true;
          }
        }
      }
    }

    if (tiled && any) {
      const nx = cols - 1;
      const ny = rows - 1;
      const rowShift = offset === 'halfDrop' ? ny >> 1 : 0;
      const colShift = offset === 'brick' ? nx >> 1 : 0;
      for (let row = 0; row < ny; row++) marked[row * cols + nx] = marked[((row + rowShift) % ny) * cols];
      for (let col = 0; col < nx; col++) marked[ny * cols + col] = marked[(col + colShift) % nx];
      marked[ny * cols + nx] = marked[rowShift * cols + colShift];
    }
    return any;
  }

  cellAreas(step = 3) {
    const areas = new Map();
    if (!this._dom) return areas;
    const dom = this._dom;
    const x0 = dom.tiled || dom.walled ? -this.width / 2 : dom.x0;
    const x1 = -x0;
    const y0 = dom.tiled || dom.walled ? -this.height / 2 : dom.y0;
    const y1 = -y0;
    const dA = step * step;
    for (let y = y0 + step * 0.5; y < y1; y += step) {
      for (let x = x0 + step * 0.5; x < x1; x += step) {
        const hit = this._sampleAtlas(x, y, { withTau: false });
        if (hit && hit.cellId > 0) areas.set(hit.cellId, (areas.get(hit.cellId) ?? 0) + dA);
      }
    }
    return areas;
  }

  cellArea(cellId, step = 2) {
    return this.cellAreas(step).get(cellId) ?? 0;
  }

  // ---- CPU Rendering & High-Res Print Export -------------------------------

  _evalPixelDetailed(x, y, eps) {
    const at = this._atlas;
    if (!at) return { cov: 0, cid: 0, r: 0, g: 0, b: 0, tau: 1, border: 0 };
    const { ax, ay, ahx, ahy, x0, y0, tiled, offset } = at;
    const inv = [0, 0], invR = [0, 0], invL = [0, 0], invU = [0, 0], invD = [0, 0];
    this.evalFlowInverse(x, y, inv);
    this.evalFlowInverse(x + eps, y, invR);
    this.evalFlowInverse(x - eps, y, invL);
    this.evalFlowInverse(x, y + eps, invU);
    this.evalFlowInverse(x, y - eps, invD);
    const [abx, aby] = this._wrapRel(invR[0] - invL[0], invR[1] - invL[1]);
    const [cdx, cdy] = this._wrapRel(invU[0] - invD[0], invU[1] - invD[1]);
    const inv2e = 1 / (2 * eps);
    const j11 = abx * inv2e, j21 = aby * inv2e, j12 = cdx * inv2e, j22 = cdy * inv2e;
    const det = clamp(j11 * j22 - j12 * j21, 0.25, 8.0);

    let sx = inv[0], sy = inv[1];
    if (tiled) [sx, sy] = this._wrapPos(sx, sy);
    else if (sx < x0 || sx >= x0 + at.Lx || sy < y0 || sy >= y0 + at.Ly) {
      return { cov: 0, cid: 0, r: 0, g: 0, b: 0, tau: 1, border: 0 };
    }

    const fx = (sx - x0) / ahx - 0.5;
    const fy = (sy - y0) / ahy - 0.5;
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const u = fx - i0, v = fy - j0;
    const tap = (ii, jj) => (tiled ? tileCell(jj, ii, ax, ay, offset) : clamp(jj, 0, ay - 1) * ax + clamp(ii, 0, ax - 1));
    const q00 = tap(i0, j0), q10 = tap(i0 + 1, j0), q01 = tap(i0, j0 + 1), q11 = tap(i0 + 1, j0 + 1);
    const ws = [(1 - u) * (1 - v), u * (1 - v), (1 - u) * v, u * v];
    const qs = [q00, q10, q01, q11];

    const hMin = Math.min(ahx, ahy);
    const sdfLim = 4 * hMin + 1e-5;
    let cov = 0, rSum = 0, gSum = 0, bSum = 0, tauSum = 0;
    let firstCid = 0;
    let sdfSum = 0, sdfValid = true, baseAlpha = 1, hasInterior = false, interiorAlpha = 0;
    const uCids = [0, 0, 0, 0];
    const uW = [0, 0, 0, 0];
    const uR = [0, 0, 0, 0];
    const uG = [0, 0, 0, 0];
    const uB = [0, 0, 0, 0];
    const uTau = [0, 0, 0, 0];
    let nUnique = 0;
    for (let k = 0; k < 4; k++) {
      const q = qs[k];
      const sd = at.signedDist[q];
      if (Math.abs(sd) > sdfLim) sdfValid = false;
      sdfSum += ws[k] * sd;
      const m = at.inkMask[q];
      const cid = Math.abs(at.cellId[q]);
      if (cid > 0 && m > 0) {
        const wk = ws[k] * m;
        cov += wk;
        rSum += at.rgb[q * 3] * wk;
        gSum += at.rgb[q * 3 + 1] * wk;
        bSum += at.rgb[q * 3 + 2] * wk;
        tauSum += at.tauCkpt[q] * wk;
        if (sd < -0.5 * hMin) {
          hasInterior = true;
          if (m > interiorAlpha) interiorAlpha = m;
        }
        if (!firstCid) firstCid = cid;
        let idxU = -1;
        for (let z = 0; z < nUnique; z++) if (uCids[z] === cid) { idxU = z; break; }
        if (idxU < 0) {
          idxU = nUnique++;
          uCids[idxU] = cid;
        }
        uW[idxU] += wk;
        uR[idxU] += at.rgb[q * 3] * wk;
        uG[idxU] += at.rgb[q * 3 + 1] * wk;
        uB[idxU] += at.rgb[q * 3 + 2] * wk;
        uTau[idxU] += at.tauCkpt[q] * wk;
      }
    }
    if (cov <= 1e-4) return { cov: 0, cid: 0, r: 0, g: 0, b: 0, tau: 1, border: 0 };
    if (hasInterior && interiorAlpha < 0.999) baseAlpha = interiorAlpha;
    let covOut = clamp(cov, 0, 1);
    if (sdfValid && Math.abs(sdfSum) < 2.5 * hMin) {
      const dKeys = this._sampleScalarKeys(at.signedDist, ax, ay, x0, y0, ahx, ahy, tiled, offset, sx, sy, -0.53, -4 * hMin, 4 * hMin);
      const gx = (at.signedDist[q10] - at.signedDist[q00] + at.signedDist[q11] - at.signedDist[q01]) / (2 * ahx);
      const gy = (at.signedDist[q01] - at.signedDist[q00] + at.signedDist[q11] - at.signedDist[q10]) / (2 * ahy);
      const gLen = Math.hypot(gx, gy);
      const sNorm = gLen > 1e-3
        ? clamp(Math.hypot(j11 * (gx / gLen) + j21 * (gy / gLen), j12 * (gx / gLen) + j22 * (gy / gLen)), 0.15, 32)
        : 1;
      const cutBase = this.ribbonCutOn !== false ? 0.075 : 0;
      const uCut = clamp((sNorm - 2) / 3, 0, 1);
      const cutShift = cutBase > 0 ? cutBase * (uCut * uCut * (3 - 2 * uCut)) * sNorm : 0;
      const edgeW = Math.max(0.12 * hMin, 1.15 * eps * sNorm);
      const tEdge = clamp((edgeW - (dKeys + cutShift)) / (2 * edgeW), 0, 1);
      covOut = tEdge * tEdge * (3 - 2 * tEdge) * baseAlpha;
    }
    if (covOut <= 1e-4) return { cov: 0, cid: 0, r: 0, g: 0, b: 0, tau: 1, border: 0 };

    let outCid = firstCid;
    let outR = rSum / cov;
    let outG = gSum / cov;
    let outB = bSum / cov;
    let outTau = tauSum / cov;
    let border = 0;

    if (nUnique >= 2 && at.cellSdf) {
      const sdfMax = 4 * hMin;
      const cid16 = new Int32Array(16);
      const d16 = new Float32Array(16);
      let idx = 0;
      for (let r = -1; r <= 2; r++) {
        const jj = j0 + r;
        for (let cc = -1; cc <= 2; cc++) {
          const tq = tap(i0 + cc, jj);
          cid16[idx] = Math.abs(at.cellId[tq]);
          d16[idx] = at.cellSdf[tq];
          idx++;
        }
      }
      const phis = [0, 0, 0, 0];
      let bestU = 0;
      let phi1 = -Infinity;
      let phi2 = -Infinity;
      for (let m = 0; m < nUnique; m++) {
        const ph = this._evalCellSdf4x4(cid16, d16, uCids[m], u, v, -0.53, sdfMax);
        phis[m] = ph;
        if (m === 0) {
          phi1 = ph;
          bestU = 0;
        } else if (ph > phi1) {
          phi2 = phi1;
          phi1 = ph;
          bestU = m;
        } else if (ph > phi2) {
          phi2 = ph;
        }
      }
      outCid = uCids[bestU];
      const s5 = cid16[5] === outCid ? d16[5] : -d16[5];
      const s6 = cid16[6] === outCid ? d16[6] : -d16[6];
      const s9 = cid16[9] === outCid ? d16[9] : -d16[9];
      const s10 = cid16[10] === outCid ? d16[10] : -d16[10];
      const gcx = ((s6 - s5) + (s10 - s9)) / (2 * ahx);
      const gcy = ((s9 - s5) + (s10 - s6)) / (2 * ahy);
      const dPhi1px = Math.max(1e-4, Math.hypot((j11 * gcx + j21 * gcy) * 2 * eps, (j12 * gcx + j22 * gcy) * 2 * eps));
      const phiMid = 0.5 * (phi1 + phi2);
      const hw = Math.max(1e-4, 0.65 * dPhi1px);
      let wTot = 0, rB = 0, gB = 0, bB = 0, tB = 0;
      for (let m = 0; m < nUnique; m++) {
        const tt = clamp((phis[m] - phiMid + hw) / (2 * hw), 0, 1);
        const wc = tt * tt * (3 - 2 * tt);
        if (wc > 0 && uW[m] > 0) {
          const invW = 1 / uW[m];
          rB += (uR[m] * invW) * wc;
          gB += (uG[m] * invW) * wc;
          bB += (uB[m] * invW) * wc;
          tB += (uTau[m] * invW) * wc;
          wTot += wc;
        }
      }
      if (wTot > 0) {
        outR = rB / wTot;
        outG = gB / wTot;
        outB = bB / wTot;
        outTau = tB / wTot;
      } else {
        const invW = 1 / Math.max(1e-9, uW[bestU]);
        outR = uR[bestU] * invW;
        outG = uG[bestU] * invW;
        outB = uB[bestU] * invW;
        outTau = uTau[bestU] * invW;
      }
      if (this.seamsDrawn) {
        const bt = clamp(((0.5 * (phi1 - phi2)) / dPhi1px) / 1.4, 0, 1);
        border = 1 - bt * bt * (3 - 2 * bt);
      }
    }
    const tau = clamp(outTau * det, 1.0, 8.0);
    return {
      cov: covOut,
      cid: outCid,
      r: outR,
      g: outG,
      b: outB,
      tau,
      border,
    };
  }

  _evalPixelRGBA(x, y, bathRGBA = [255, 255, 255, 255], eps = 0.5, out = [0, 0, 0, 255]) {
    const ba = bathRGBA[3] ?? 255;
    if (!this._dom || !this._atlas) {
      out[0] = bathRGBA[0]; out[1] = bathRGBA[1]; out[2] = bathRGBA[2]; out[3] = ba;
      return out;
    }
    const px = this._evalPixelDetailed(x, y, eps);
    if (px.cov <= 1e-4) {
      out[0] = bathRGBA[0]; out[1] = bathRGBA[1]; out[2] = bathRGBA[2]; out[3] = ba;
      return out;
    }
    const t = 1 / Math.sqrt(Math.max(1, px.tau));
    const borderDark = px.border > 0 ? (1 - 0.18 * px.border) : 1;
    const ir = 255 * (1 - Math.max(0, 1 - px.r / 255) ** t) * borderDark;
    const ig = 255 * (1 - Math.max(0, 1 - px.g / 255) ** t) * borderDark;
    const ib = 255 * (1 - Math.max(0, 1 - px.b / 255) ** t) * borderDark;
    const a = px.cov;
    const bAlpha = ba / 255;
    const outA = a + bAlpha * (1 - a);
    if (outA <= 0) {
      out[0] = out[1] = out[2] = out[3] = 0;
    } else {
      out[0] = Math.round((ir * a + bathRGBA[0] * bAlpha * (1 - a)) / outA);
      out[1] = Math.round((ig * a + bathRGBA[1] * bAlpha * (1 - a)) / outA);
      out[2] = Math.round((ib * a + bathRGBA[2] * bAlpha * (1 - a)) / outA);
      out[3] = Math.round(outA * 255);
    }
    return out;
  }

  _renderBuffer(width, height, options = {}) {
    const W = this.width, H = this.height;
    const bathRGBA = parseColorRGBA(options.bath ?? this.bath);
    const data = new Uint8ClampedArray(width * height * 4);
    const eps = Math.min(W / width, H / height) * 0.5;
    const rgba = [0, 0, 0, 255];
    for (let y = 0; y < height; y++) {
      const ym = (0.5 - (y + 0.5) / height) * H;
      for (let x = 0; x < width; x++) {
        const xm = ((x + 0.5) / width - 0.5) * W;
        this._evalPixelRGBA(xm, ym, bathRGBA, eps, rgba);
        const q = (y * width + x) * 4;
        data[q] = rgba[0]; data[q + 1] = rgba[1]; data[q + 2] = rgba[2]; data[q + 3] = rgba[3];
      }
    }
    return data;
  }

  toRGBA(scale = null) {
    const s = scale ?? 1;
    const w = Math.max(1, Math.round(this.width * s));
    const h = Math.max(1, Math.round(this.height * s));
    return { width: w, height: h, data: this._renderBuffer(w, h) };
  }

  drawExact(ctx, pxPerMm) {
    const w = Math.max(1, Math.round(this.width * pxPerMm));
    const h = Math.max(1, Math.round(this.height * pxPerMm));
    const rgba = this._renderBuffer(w, h);
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    if (typeof document !== 'undefined') {
      const c = this._drawCanvas ??= document.createElement('canvas');
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      const cctx = c.getContext('2d');
      cctx.putImageData(new ImageData(rgba, w, h), 0, 0);
      ctx.drawImage(c, 0, 0, w, h);
    }
    ctx.restore();
  }

  draw(ctx, pxPerMm) {
    const w = Math.max(1, Math.round(this.width * pxPerMm));
    const h = Math.max(1, Math.round(this.height * pxPerMm));
    const maxDim = this.busy ? 600 : 1200;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    const rw = Math.max(1, Math.round(w * scale));
    const rh = Math.max(1, Math.round(h * scale));
    const rgba = this._renderBuffer(rw, rh);
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    if (typeof document !== 'undefined') {
      const c = this._drawCanvas ??= document.createElement('canvas');
      if (c.width !== rw || c.height !== rh) { c.width = rw; c.height = rh; }
      const cctx = c.getContext('2d');
      const img = cctx.createImageData(rw, rh);
      img.data.set(rgba);
      cctx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(c, 0, 0, w, h);
    } else if (ctx.createImageData && ctx.putImageData) {
      const img = ctx.createImageData(rw, rh);
      img.data.set(rgba);
      ctx.putImageData(img, 0, 0);
    }
    ctx.restore();
  }

  toSVG() {
    const { width: w, height: h } = this;
    if (typeof document !== 'undefined') {
      const scale = Math.min(1, 1000 / Math.max(w, h));
      const rw = Math.max(1, Math.round(w * scale));
      const rh = Math.max(1, Math.round(h * scale));
      const rgba = this._renderBuffer(rw, rh);
      const canvas = Object.assign(document.createElement('canvas'), { width: rw, height: rh });
      const ctx = canvas.getContext('2d');
      const img = ctx.createImageData(rw, rh);
      img.data.set(rgba);
      ctx.putImageData(img, 0, 0);
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-w / 2} ${-h / 2} ${w} ${h}" width="${w}mm" height="${h}mm">`
        + `<image x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" href="${canvas.toDataURL()}"/></svg>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-w / 2} ${-h / 2} ${w} ${h}" width="${w}mm" height="${h}mm">`
      + `<rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="${this.bath}"/></svg>`;
  }

  async printInk(width, height, options = {}, onProgress = () => {}) {
    const o = { ...PRINT_DEFAULTS, ...options };
    const W = this.width, H = this.height;
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height || (w * H) / W));
    const smooth = Math.max(1, Math.round(o.smooth ?? 2));
    const sw = w * smooth, sh = h * smooth;
    const paper = parseColorRGBA(o.paper).slice(0, 3).map((v) => v / 255);
    const tiled = this.tileOn;
    const offset = tiled ? (this.tileOffset ?? null) : null;
    const noise = makePeriodicNoise(this.activeSeed ?? this.seed ?? 1, W, H, offset, tiled);

    let wave = null, lutOffA = null, lutSin = null, lutGam = null, lutN = 0, invWl = 0;
    if (o.spanish) {
      wave = spanishWave(sw, sh, o.spanish, tiled ? { offset } : null);
      const wl = wave.wavelength;
      const along = Math.max(0, Math.min(1, o.spanish.strength ?? 0.6)) * ((0.95 * wl) / Math.PI);
      const across = Math.max(0, o.spanish.creases ?? 0) * wl * 0.5;
      const sMap = spanishMap({ wavelength: wl, along, across });
      lutN = 1024;
      invWl = 1 / wl;
      lutOffA = new Float64Array(lutN + 1);
      lutSin = new Float64Array(lutN + 1);
      lutGam = new Float64Array(lutN + 1);
      for (let i = 0; i <= lutN; i++) {
        const p = (i / lutN) * wl;
        const [a, bShift, gam] = sMap(p, 0);
        lutOffA[i] = a - p;
        lutSin[i] = -bShift;
        lutGam[i] = gam;
      }
    }

    const data = new Uint8ClampedArray(w * h * 4);
    const mirror = Boolean(o.mirror);
    const eps = Math.min(W / sw, H / sh) * 0.5;
    const samples = smooth * smooth;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let outR = 0, outG = 0, outB = 0;
        for (let sj = 0; sj < smooth; sj++) {
          const sy = y * smooth + sj;
          const ymF = (0.5 - (sy + 0.5) / sh) * H;
          for (let sk = 0; sk < smooth; sk++) {
            const sx = x * smooth + sk;
            const xmF = ((sx + 0.5) / sw - 0.5) * W;
            const fibre = o.grain !== 0 ? 1 + (noise(xmF * 7, ymF * 7) - 0.5) * o.grain * 2 : 1;
            const msx = mirror ? sw - 1 - sx : sx;
            let bx = msx + 0.5, by = sy + 0.5, gammaS = 1;
            if (wave) {
              const p = bx * wave.ux + by * wave.uy;
              const q = -bx * wave.uy + by * wave.ux;
              const u = p * invWl;
              const t = (u - Math.floor(u)) * lutN;
              const i0 = Math.floor(t);
              const f = t - i0;
              const a = p + lutOffA[i0] * (1 - f) + lutOffA[i0 + 1] * f;
              const b = q - (lutSin[i0] * (1 - f) + lutSin[i0 + 1] * f);
              gammaS = Math.max(0.05, lutGam[i0] * (1 - f) + lutGam[i0 + 1] * f);
              bx = a * wave.ux - b * wave.uy;
              by = a * wave.uy + b * wave.ux;
            }
            let tx = (bx / sw - 0.5) * W;
            let ty = (0.5 - by / sh) * H;
            if (tiled) [tx, ty] = this._wrapPos(tx, ty);
            const px = this._evalPixelDetailed(tx, ty, eps);
            if (px.cov <= 1e-4) {
              outR += paper[0] * fibre; outG += paper[1] * fibre; outB += paper[2] * fibre;
              continue;
            }
            const tnt = [px.r / 255, px.g / 255, px.b / 255];
            const thick = Math.max(0.25, Math.min(4, px.tau)) * tintOf(px.tau);
            const mot = o.mottle !== 0 ? 1 + (noise(tx, ty) - 0.5) * o.mottle * 2 : 1;
            let s = ((1 - o.paleness) + o.paleness * Math.sqrt(thick)) * mot * Math.sqrt(gammaS);
            if (px.border > 0) s *= 1 + 0.25 * px.border;
            const lighter = tnt[0] > paper[0] || tnt[1] > paper[1] || tnt[2] > paper[2];
            let ir, ig, ib;
            if (lighter) {
              const sf = Math.min(1, s);
              ir = paper[0] + (tnt[0] - paper[0]) * sf;
              ig = paper[1] + (tnt[1] - paper[1]) * sf;
              ib = paper[2] + (tnt[2] - paper[2]) * sf;
            } else {
              const absR = -Math.log(Math.min(1, Math.max(0.004, tnt[0]) / Math.max(paper[0], 0.004)));
              const absG = -Math.log(Math.min(1, Math.max(0.004, tnt[1]) / Math.max(paper[1], 0.004)));
              const absB = -Math.log(Math.min(1, Math.max(0.004, tnt[2]) / Math.max(paper[2], 0.004)));
              ir = paper[0] * Math.exp(-absR * s);
              ig = paper[1] * Math.exp(-absG * s);
              ib = paper[2] * Math.exp(-absB * s);
            }
            outR += (paper[0] * (1 - px.cov) + ir * px.cov) * fibre;
            outG += (paper[1] * (1 - px.cov) + ig * px.cov) * fibre;
            outB += (paper[2] * (1 - px.cov) + ib * px.cov) * fibre;
          }
        }
        const q = (y * w + x) * 4;
        data[q] = (outR / samples) * 255;
        data[q + 1] = (outG / samples) * 255;
        data[q + 2] = (outB / samples) * 255;
        data[q + 3] = 255;
      }
      if (y % 64 === 0 && y > 0) {
        onProgress((0.9 * y) / h);
        await new Promise((resolve) => setTimeout(resolve));
      }
    }

    if (o.soft > 0) {
      const soft = periodicBlur(data, w, h, Math.max(1, (o.soft * w) / W / 2), offset, tiled);
      for (let y = 0; y < h; y++) {
        const ym = (0.5 - (y + 0.5) / h) * H;
        for (let x = 0; x < w; x++) {
          const xm = ((x + 0.5) / w - 0.5) * W;
          const m = Math.min(1, Math.max(0, (noise(xm, ym) - 0.3) / 0.35));
          const q = (y * w + x) * 4;
          for (let c = 0; c < 3; c++) data[q + c] += (soft[q + c] - data[q + c]) * m;
        }
      }
    }
    onProgress(1);
    return { width: w, height: h, data };
  }
}
