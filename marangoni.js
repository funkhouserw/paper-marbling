// Marangoni Film: Rigorous multi-species surfactant porous-medium / Volmer film simulator.
//
// Physics:
//   Gamma(x, t) = sum_j Gamma_j(x, t)
//   Pi(x, t)    = (sum_j g_j Gamma_j) / (1 - Gamma / Gamma_max)   (with C1 linear knee above 0.95 Gamma_max)
//   K(Gamma)    = K_0 * max(K_floor, 1 - Gamma / Gamma_max)
//   u(x, t)     = -K(Gamma) grad Pi
//   d Gamma_k / dt + div(Gamma_k u) = 0
//
// Dilute single-species limit (Gamma << Gamma_max, g = 1) reduces identically to the 2D Porous-Medium
// Equation d Gamma / dt = (K_0 / 2) Laplace(Gamma^2) (McNair et al. 2024/2025), yielding compact-support
// Barenblatt-Pattle self-similar spreading R(t) ~ t^(1/4).
//
// Numerics:
//   - Positivity-preserving conservative finite-volume solver with THINC sharp-interface species
//     reconstruction, Zalesak donor-cell outflow limiting, and adaptive explicit / semi-implicit PCG
//     pressure stepping across straight, brick (even nx), and half-drop (even ny) periodic lattices.
//   - Coupled bounded-epoch backward characteristic map Phi^{-1}(x) + analytical comb/push operators
//     so combed ribbons and stone veins remain razor-sharp without Eulerian smearing.

import {
  Marble, isTranslucent, gallPressure, paintThinness, shellTints,
  THIN_NEUTRAL, WEAVE_POINTS, WEAVE_SHAPES,
} from './engine.js';
import { wrap, wrapX, wrapY, doubled, tileCell, tileTap, latticeShifts, texturePeriod } from './tile.js';
import { makeAir } from './air.js';
import { heartOutline } from './heartshape.js';
import { squeezedColour, paintColour, tintOf } from './tint.js';
import { PRINT_DEFAULTS } from './print.js';
import { spanishMap, spanishWave } from './paper.js';

const DEG = Math.PI / 180;
const DEFAULT_CELL = 4; // mm FVM grid size
const DEFAULT_GAMMA_MAX = 10;
const DEFAULT_K0 = 1200; // mm^2/s
const KNEE_PHI = 0.95;
const K_FLOOR = 0.05; // mobility floor above 0.95 * Gamma_max so 10x overfill never stalls CFL
const CALM_SPEED = 0.25; // mm/s
const LONGEST_SPREAD = 10; // s on open water
const LONGEST_TORUS = 15; // s on bounded torus/walls
const MAX_EPOCHS = 64;
const MAX_POST_OPS = 40;
const SMALL_CLAIM_CELLS = 16;
const HOLES_CLOSE = 0.6;
const GAMMA_VIS = 0.05;
const THINC_BETA = 3.2;

const mod = (a, n) => ((a % n) + n) % n;
const plainAreaOf = (quantity, film) => (quantity * 1000) / film;

export function parseColorRGBA(color) {
  if (!color || color === 'clear' || color === 'none') return [0, 0, 0, 0];
  let m = /^#([0-9a-f]{3,8})$/i.exec(color);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
      h.length >= 8 ? parseInt(h.slice(6, 8), 16) : 255,
    ];
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(color);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    return [
      Math.round(parts[0] ?? 0),
      Math.round(parts[1] ?? 0),
      Math.round(parts[2] ?? 0),
      Math.round((parts[3] ?? 1) * 255),
    ];
  }
  if (typeof document !== 'undefined') {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  }
  return [31, 78, 121, 255];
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

function thincFace(fU, fD, fF, beta = THINC_BETA) {
  if ((fD - fU) * (fU - fF) <= 1e-14) return fU;
  const fMin = Math.min(fF, fD);
  const fMax = Math.max(fF, fD);
  const df = fMax - fMin;
  if (df < 1e-14) return fU;
  const theta = fD > fF ? 1 : -1;
  const n = (fU - fMin) / df;
  const B = Math.exp(theta * beta * (2 * n - 1));
  const th = Math.tanh(beta);
  const A = (B / Math.cosh(beta) - 1) / th;
  const arg = (A + th) / (1 + A * th);
  return Math.max(0, Math.min(1, fMin + 0.5 * df * (1 + theta * arg)));
}

function makePeriodicNoise(seed, W, H, offset, tiled) {
  const size = 256;
  const table = new Float32Array(size * size);
  let s = seed >>> 0 || 1;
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
    if (even && n % 2) n += n > 1 && span / period < n ? -1 : 1;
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
  const win = rad * 2 + 1;
  const invWin = 1 / win;
  const tap = (x, y) => {
    if (!tiled) {
      const cx = Math.max(0, Math.min(w - 1, x));
      const cy = Math.max(0, Math.min(h - 1, y));
      return (cy * w + cx) * 4;
    }
    const [tx, ty] = tileTap(x, y, w, h, offset);
    return (ty * w + tx) * 4;
  };
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < h; y++) {
      const rowOff = y * w * 4;
      let r = 0, g = 0, b = 0;
      for (let k = -rad; k <= rad; k++) {
        const q = tap(k, y);
        r += out[q]; g += out[q + 1]; b += out[q + 2];
      }
      tmp[rowOff] = r * invWin; tmp[rowOff + 1] = g * invWin; tmp[rowOff + 2] = b * invWin; tmp[rowOff + 3] = out[rowOff + 3];
      for (let x = 1; x < w; x++) {
        if (x > rad && x + rad < w) {
          const qSub = rowOff + (x - rad - 1) * 4;
          const qAdd = rowOff + (x + rad) * 4;
          r += out[qAdd] - out[qSub];
          g += out[qAdd + 1] - out[qSub + 1];
          b += out[qAdd + 2] - out[qSub + 2];
        } else {
          r = 0; g = 0; b = 0;
          for (let k = -rad; k <= rad; k++) {
            const q = tap(x + k, y);
            r += out[q]; g += out[q + 1]; b += out[q + 2];
          }
        }
        const q = rowOff + x * 4;
        tmp[q] = r * invWin; tmp[q + 1] = g * invWin; tmp[q + 2] = b * invWin; tmp[q + 3] = out[q + 3];
      }
    }
    const stride = w * 4;
    for (let x = 0; x < w; x++) {
      const colOff = x * 4;
      let r = 0, g = 0, b = 0;
      for (let k = -rad; k <= rad; k++) {
        const q = tap(x, k);
        r += tmp[q]; g += tmp[q + 1]; b += tmp[q + 2];
      }
      out[colOff] = r * invWin; out[colOff + 1] = g * invWin; out[colOff + 2] = b * invWin; out[colOff + 3] = tmp[colOff + 3];
      for (let y = 1; y < h; y++) {
        if (y > rad && y + rad < h) {
          const qSub = (y - rad - 1) * stride + colOff;
          const qAdd = (y + rad) * stride + colOff;
          r += tmp[qAdd] - tmp[qSub];
          g += tmp[qAdd + 1] - tmp[qSub + 1];
          b += tmp[qAdd + 2] - tmp[qSub + 2];
        } else {
          r = 0; g = 0; b = 0;
          for (let k = -rad; k <= rad; k++) {
            const q = tap(x, y + k);
            r += tmp[q]; g += tmp[q + 1]; b += tmp[q + 2];
          }
        }
        const q = y * stride + colOff;
        out[q] = r * invWin; out[q + 1] = g * invWin; out[q + 2] = b * invWin; out[q + 3] = tmp[q + 3];
      }
    }
  }
  return out;
}

export class Marangoni extends Marble {
  constructor(options = {}) {
    super(options);
    this.gridCell = options.gridCell ?? null;
    this.gammaMax = options.gammaMax ?? DEFAULT_GAMMA_MAX;
    this.K0 = options.K0 ?? DEFAULT_K0;
    this.arrestEnabled = options.arrestEnabled ?? true;
    this._initSimulation();
  }

  get tileSupported() { return true; }
  get tileOffsetSupported() { return true; }
  get seamSupported() { return true; }
  get seamsDrawn() { return this.separateOn; }
  get freezeSupported() { return true; }
  get eraseSupported() { return true; }
  get heartsSupported() { return true; }
  get calmSupported() { return true; }
  get flowSupported() { return false; }
  get spreadFactor() { return 4; }
  get evenWalls() { return true; }

  reset() {
    super.reset();
    this._initSimulation();
  }

  _initSimulation() {
    this.fvm = null;
    this.species = []; // [{ id, color, gall, clear, arr: Float64Array }]
    this.cells = []; // metadata per logical cell/drop/primitive: { id, speciesId, color, shimmer, clear, frozen, throwTime, x, y, r, area, passive }
    this.nextCellId = 1;
    this.epochs = [];
    this.baked = null; // { mx, my, hx, hy, x0, y0, cellId: Int32Array, speciesId: Int32Array }
    this.frozenCells = new Set();
    this.flowSpeed = 0;
    this._cellMap = new Map();
  }

  loadState(state) {
    super.loadState(state);
    this._scratch = null;
    this._fvmScratch = null;
    this._cellMap = new Map(this.cells.map((c) => [c.id, c]));
    if (this.fvm) this._rebuildLinks();
    return this;
  }

  // ---- Grid Management ----------------------------------------------------

  _gridParams() {
    const torus = this.tileOn;
    const offset = torus ? (this.tileOffset ?? null) : null;
    const walled = this.wallsOn;
    const pad = torus || walled ? 0 : Math.min(120, Math.round(Math.max(this.width, this.height) * 0.25));
    const target = Math.max(1, this.gridCell ?? Math.max(DEFAULT_CELL, Math.min(this.width, this.height) / 55));
    const nxBase = 2 * Math.max(4, Math.round(this.width / (2 * target)));
    const nyBase = 2 * Math.max(4, Math.round(this.height / (2 * target)));
    const hx = this.width / nxBase;
    const hy = this.height / nyBase;
    const padX = pad > 0 ? Math.ceil(pad / hx) : 0;
    const padY = pad > 0 ? Math.ceil(pad / hy) : 0;
    const nx = nxBase + 2 * padX;
    const ny = nyBase + 2 * padY;
    const x0 = -this.width / 2 - padX * hx;
    const y0 = -this.height / 2 - padY * hy;
    return {
      torus, offset, walled, padX, padY,
      nx, ny, nxBase, nyBase, hx, hy, x0, y0,
      mx: nx, my: ny, mxBase: nxBase, myBase: nyBase, mhx: hx, mhy: hy, mx0: x0, my0: y0,
      key: `${nx}x${ny}:${torus ? offset ?? 'straight' : walled ? 'walls' : 'open'}:${this.width}x${this.height}`,
    };
  }

  _rebuildLinks() {
    const g = this.fvm;
    if (!g) return;
    const { nx, ny, torus, offset } = g;
    const N = nx * ny;
    const east = new Int32Array(N);
    const west = new Int32Array(N);
    const north = new Int32Array(N);
    const south = new Int32Array(N);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        east[q] = i + 1 < nx ? q + 1 : torus ? tileCell(j, i + 1, nx, ny, offset) : -1;
        west[q] = i > 0 ? q - 1 : torus ? tileCell(j, i - 1, nx, ny, offset) : -1;
        north[q] = j + 1 < ny ? q + nx : torus ? tileCell(j + 1, i, nx, ny, offset) : -1;
        south[q] = j > 0 ? q - nx : torus ? tileCell(j - 1, i, nx, ny, offset) : -1;
      }
    }
    this._links = { east, west, north, south };
  }

  _ensureGrid() {
    const p = this._gridParams();
    if (this.fvm && this.fvm.key === p.key) {
      if (!this._links) this._rebuildLinks();
      return this.fvm;
    }
    const old = this.fvm;
    const N = p.nx * p.ny;
    this.fvm = {
      ...p,
      N,
      arrested: new Uint8Array(N),
      frozenMask: new Uint8Array(N),
      ux: new Float64Array(N),
      uy: new Float64Array(N),
    };
    this._rebuildLinks();

    if (old && this.species.length) {
      const oldCellArea = old.hx * old.hy;
      const newCellArea = p.hx * p.hy;
      for (const s of this.species) {
        const next = new Float64Array(N);
        for (let j = 0; j < old.ny; j++) {
          const y = old.y0 + (j + 0.5) * old.hy;
          for (let i = 0; i < old.nx; i++) {
            const val = s.arr[j * old.nx + i];
            if (!(val > 0)) continue;
            const x = old.x0 + (i + 0.5) * old.hx;
            let px = x, py = y;
            if (p.torus) {
              px = wrapX(x, y, this.width, this.height, p.offset);
              py = wrapY(x, y, this.width, this.height, p.offset);
            } else if (p.walled) {
              px = Math.max(-this.width / 2 + 0.5 * p.hx, Math.min(this.width / 2 - 0.5 * p.hx, x));
              py = Math.max(-this.height / 2 + 0.5 * p.hy, Math.min(this.height / 2 - 0.5 * p.hy, y));
            }
            const ci = Math.max(0, Math.min(p.nx - 1, Math.floor((px - p.x0) / p.hx)));
            const cj = Math.max(0, Math.min(p.ny - 1, Math.floor((py - p.y0) / p.hy)));
            next[cj * p.nx + ci] += val * (oldCellArea / newCellArea);
          }
        }
        s.arr = next;
      }
    }

    if (!this.epochs.length) this._pushEpoch();
    else if (old) this._remapEpochs(old, p);
    return this.fvm;
  }

  _remapEpochs(old, p) {
    const M = p.mx * p.my;
    for (const ep of this.epochs) {
      const nbx = new Float64Array(M);
      const nby = new Float64Array(M);
      for (let j = 0; j < p.my; j++) {
        const y = p.my0 + (j + 0.5) * p.mhy;
        for (let i = 0; i < p.mx; i++) {
          const x = p.mx0 + (i + 0.5) * p.mhx;
          const [ox, oy] = this._sampleVec(ep.bx, ep.by, old.mx, old.my, old.mx0, old.my0, old.mhx, old.mhy, old.torus, old.offset, x, y);
          nbx[j * p.mx + i] = ox;
          nby[j * p.mx + i] = oy;
        }
      }
      ep.bx = nbx;
      ep.by = nby;
    }
    if (this.baked) {
      const b = this.baked;
      const nCell = new Int32Array(M);
      const nSpec = new Int32Array(M);
      for (let j = 0; j < p.my; j++) {
        const y = p.my0 + (j + 0.5) * p.mhy;
        for (let i = 0; i < p.mx; i++) {
          const x = p.mx0 + (i + 0.5) * p.mhx;
          let qx = x, qy = y;
          if (p.torus) {
            qx = wrapX(x, y, this.width, this.height, p.offset);
            qy = wrapY(x, y, this.width, this.height, p.offset);
          }
          const oi = Math.round((qx - b.x0) / b.hx - 0.5);
          const oj = Math.round((qy - b.y0) / b.hy - 0.5);
          const ii = b.torus ? mod(oi, b.mx) : Math.max(0, Math.min(b.mx - 1, oi));
          const jj = b.torus ? mod(oj, b.my) : Math.max(0, Math.min(b.my - 1, oj));
          const src = jj * b.mx + ii;
          const dst = j * p.mx + i;
          nCell[dst] = b.cellId[src];
          nSpec[dst] = b.speciesId[src];
        }
      }
      this.baked = {
        mx: p.mx, my: p.my, hx: p.mhx, hy: p.mhy, x0: p.mx0, y0: p.my0,
        torus: p.torus, offset: p.offset, cellId: nCell, speciesId: nSpec,
      };
    }
  }

  _pushEpoch() {
    const g = this.fvm ?? this._ensureGrid();
    const M = g.mx * g.my;
    const ep = {
      bx: new Float64Array(M),
      by: new Float64Array(M),
      prims: [],
      postOps: [],
      maxGrad: 1,
    };
    this.epochs.push(ep);
    if (this.epochs.length > MAX_EPOCHS) this._bakeOldest();
    return ep;
  }

  _currentEpoch() {
    const g = this._ensureGrid();
    if (!this.epochs.length) return this._pushEpoch();
    const ep = this.epochs[this.epochs.length - 1];
    if (ep.postOps.length >= MAX_POST_OPS || ep.maxGrad > 8) return this._pushEpoch();
    void g;
    return ep;
  }

  _bakeOldest() {
    const g = this._ensureGrid();
    const { torus, offset } = g;
    const step = Math.max(1.5, Math.min(2.5, Math.min(g.mhx, g.mhy) * 0.5));
    const mx = 2 * Math.max(16, Math.round(this.width / (2 * step)));
    const my = 2 * Math.max(16, Math.round(this.height / (2 * step)));
    const mhx = this.width / mx, mhy = this.height / my;
    const mx0 = -this.width / 2, my0 = -this.height / 2;
    const cellId = new Int32Array(mx * my);
    const speciesId = new Int32Array(mx * my);
    for (let j = 0; j < my; j++) {
      const y = my0 + (j + 0.5) * mhy;
      for (let i = 0; i < mx; i++) {
        const x = mx0 + (i + 0.5) * mhx;
        const hit = this._evalEpochRange(x, y, 0, 0);
        if (hit) {
          cellId[j * mx + i] = hit.cellId;
          speciesId[j * mx + i] = hit.speciesId;
        }
      }
    }
    this.baked = { mx, my, hx: mhx, hy: mhy, x0: mx0, y0: my0, torus, offset, cellId, speciesId };
    this.epochs.shift();
  }

  // ---- Periodic / Clamped Vector & Scalar Samplers -------------------------

  _sampleVec(fxArr, fyArr, nx, ny, x0, y0, hx, hy, torus, offset, x, y) {
    const fx = (x - x0) / hx - 0.5;
    const fy = (y - y0) / hy - 0.5;
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fy);
    const a = fx - i0;
    const b = fy - j0;
    let p, q, r, t;
    if (torus) {
      p = tileCell(j0, i0, nx, ny, offset);
      q = tileCell(j0, i0 + 1, nx, ny, offset);
      r = tileCell(j0 + 1, i0, nx, ny, offset);
      t = tileCell(j0 + 1, i0 + 1, nx, ny, offset);
    } else {
      const ci0 = Math.max(0, Math.min(nx - 1, i0));
      const ci1 = Math.max(0, Math.min(nx - 1, i0 + 1));
      const cj0 = Math.max(0, Math.min(ny - 1, j0));
      const cj1 = Math.max(0, Math.min(ny - 1, j0 + 1));
      p = cj0 * nx + ci0;
      q = cj0 * nx + ci1;
      r = cj1 * nx + ci0;
      t = cj1 * nx + ci1;
    }
    const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
    return [
      fxArr[p] * w00 + fxArr[q] * w10 + fxArr[r] * w01 + fxArr[t] * w11,
      fyArr[p] * w00 + fyArr[q] * w10 + fyArr[r] * w01 + fyArr[t] * w11,
    ];
  }

  _wrapRel(dx, dy) {
    if (!this.tileOn) return [dx, dy];
    return [wrapX(dx, dy, this.width, this.height, this.tileOffset), wrapY(dx, dy, this.width, this.height, this.tileOffset)];
  }

  _wrapPos(x, y) {
    if (!this.tileOn) return [x, y];
    return [wrapX(x, y, this.width, this.height, this.tileOffset), wrapY(x, y, this.width, this.height, this.tileOffset)];
  }

  // ---- Species & Cell Helpers ---------------------------------------------

  _cellById(id) {
    let c = this._cellMap?.get(id);
    if (!c) {
      c = this.cells.find((x) => x.id === id);
      if (c && this._cellMap) this._cellMap.set(id, c);
    }
    return c;
  }

  _getOrCreateSpecies(color, gall, clear = false) {
    const g = this._ensureGrid();
    const found = this.species.find((s) => s.clear === clear && s.color === color && Math.abs(s.gall - gall) < 1e-12);
    if (found) return found;
    const s = { id: this.species.length, color, gall, clear, arr: new Float64Array(g.N) };
    this.species.push(s);
    return s;
  }

  _mobility(phi) {
    if (phi <= KNEE_PHI) return 1 - phi;
    const excess = phi - KNEE_PHI;
    return Math.max(2e-5, ((1 - KNEE_PHI) * (KNEE_PHI / phi)) / (1 + 16 * excess));
  }

  _pressure(gSum, gam) {
    if (!(gam > 0)) return 0;
    const gMax = this.gammaMax;
    const phi = gam / gMax;
    if (phi <= KNEE_PHI) return gSum / (1 - phi);
    const gBar = gSum / gam;
    return gBar * gMax * (KNEE_PHI / (1 - KNEE_PHI) + (phi - KNEE_PHI) / ((1 - KNEE_PHI) * (1 - KNEE_PHI)));
  }

  _dPressure(gSum, gam) {
    if (!(gam > 1e-15)) return 0;
    const gMax = this.gammaMax;
    const gBar = gSum / gam;
    const phi = gam / gMax;
    return phi <= KNEE_PHI ? gBar / ((1 - phi) * (1 - phi)) : gBar / ((1 - KNEE_PHI) * (1 - KNEE_PHI));
  }

  // ---- Public Scientific Diagnostics (mass, pressure, front, area) --------

  speciesMass(speciesIndex = null) {
    const g = this._ensureGrid();
    const cellArea = g.hx * g.hy;
    if (speciesIndex !== null) {
      const s = this.species[speciesIndex];
      if (!s) return 0;
      let sum = 0;
      for (let q = 0; q < g.N; q++) sum += s.arr[q];
      return sum * cellArea;
    }
    return this.species.map((s) => {
      let sum = 0;
      for (let q = 0; q < g.N; q++) sum += s.arr[q];
      return sum * cellArea;
    });
  }

  totalGammaGrid() {
    const g = this._ensureGrid();
    const out = new Float64Array(g.N);
    for (const s of this.species) {
      for (let q = 0; q < g.N; q++) out[q] += s.arr[q];
    }
    return out;
  }

  // ---- FVM Conservative Radial Displacement (Drop-on-Ink / HeartDrop / Erase) ----

  _radialDisplaceFVM(cx, cy, sArea, reachMax = Infinity) {
    const g = this._ensureGrid();
    if (!(sArea > 0) || !this.species.length) return;
    const { nx, ny, x0, y0, hx, hy, torus, offset, walled } = g;
    const W = this.width, H = this.height;
    const rLand = Math.sqrt(sArea);
    for (const sp of this.species) {
      const src = sp.arr;
      const dst = new Float64Array(g.N);
      for (let j = 0; j < ny; j++) {
        const y = y0 + (j + 0.5) * hy;
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          const val = src[q];
          if (!(val > 0)) continue;
          if (g.frozenMask[q]) { dst[q] += val; continue; }
          const x = x0 + (i + 0.5) * hx;
          const [dx, dy] = this._wrapRel(x - cx, y - cy);
          const r2 = dx * dx + dy * dy;
          if (r2 >= reachMax * reachMax) { dst[q] += val; continue; }
          let tx, ty;
          if (r2 < 1e-12) {
            tx = cx + rLand * 1.05;
            ty = cy;
          } else {
            const r = Math.sqrt(r2);
            const fade = Number.isFinite(reachMax) && r > 0.5 * reachMax
              ? Math.cos(((r - 0.5 * reachMax) / (0.5 * reachMax)) * (Math.PI / 2)) ** 2
              : 1;
            const rNew = Math.max(rLand * 1.02, r + (Math.sqrt(r2 + sArea) - r) * fade);
            const scale = rNew / r;
            tx = (torus ? x - dx : cx) + dx * scale;
            ty = (torus ? y - dy : cy) + dy * scale;
          }
          if (torus) {
            const wx = wrapX(tx, ty, W, H, offset);
            const wy = wrapY(tx, ty, W, H, offset);
            tx = wx;
            ty = wy;
          } else if (walled) {
            tx = Math.max(-W / 2 + 0.5 * hx, Math.min(W / 2 - 0.5 * hx, tx));
            ty = Math.max(-H / 2 + 0.5 * hy, Math.min(H / 2 - 0.5 * hy, ty));
          }
          const fx = (tx - x0) / hx - 0.5;
          const fy = (ty - y0) / hy - 0.5;
          const i0 = Math.floor(fx), j0 = Math.floor(fy);
          const a = fx - i0, b = fy - j0;
          const weights = [(1 - a) * (1 - b), a * (1 - b), (1 - a) * b, a * b];
          const coords = [[i0, j0], [i0 + 1, j0], [i0, j0 + 1], [i0 + 1, j0 + 1]];
          for (let k = 0; k < 4; k++) {
            const [ci, cj] = coords[k];
            let idx;
            if (torus) idx = tileCell(cj, ci, nx, ny, offset);
            else idx = Math.max(0, Math.min(ny - 1, cj)) * nx + Math.max(0, Math.min(nx - 1, ci));
            dst[idx] += val * weights[k];
          }
        }
      }
      sp.arr = dst;
    }
    this._wakeNear(cx, cy, Math.max(rLand * 4, 80));
  }

  _wakeNear(cx, cy, reach) {
    const g = this._ensureGrid();
    const { nx, ny, x0, y0, hx, hy, arrested } = g;
    const r2 = reach * reach;
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const x = x0 + (i + 0.5) * hx;
        const [dx, dy] = this._wrapRel(x - cx, y - cy);
        if (dx * dx + dy * dy <= r2) arrested[j * nx + i] = 0;
      }
    }
  }

  // ---- Scheduling & Tools -------------------------------------------------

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
          x: d.x, y: d.y, quantity: d.quantity, spreading: op.spreading, dispersion: op.dispersion, gall: op.gall, color: op.color, shimmer: op.shimmer,
          turpentine: op.turpentine ?? 0, evaporation: op.evaporation ?? 0, oil: op.oil ?? 0, bands: op.bands ?? 5,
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
    if (growing && c.elapsed < 0.5 * c.growTime) return false;
    if (op.next >= op.k) {
      if (growing) return false;
      const halo = op.bands[0];
      if (op.stormont && !op.stormont.thrown && halo) {
        this._throwHoles(halo, op.stormont);
      }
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

  _landDrop(op) {
    const g = this._ensureGrid();
    const { nx, ny, x0, y0, hx, hy, torus, offset, walled } = g;
    const [wx, wy] = this._wrapPos(op.x, op.y);
    const plain = plainAreaOf(op.quantity, this.film);
    const stormontFactor = op.stormont ? 1 / (1 - (0.35 + 0.35 * op.stormont.turpentine)) : 1;
    const mass = plain * op.baseSpreading * stormontFactor;
    op.mass = mass;
    op.targetArea = mass * (op.gallValue ?? 1);

    // Inspect host at landing center
    const ci = Math.max(0, Math.min(nx - 1, Math.round((wx - x0) / hx - 0.5)));
    const cj = Math.max(0, Math.min(ny - 1, Math.round((wy - y0) / hy - 0.5)));
    const cq = cj * nx + ci;
    let hostGam = 0, hostGsum = 0, hostTopGam = 0, hostColor = null;
    for (const s of this.species) {
      const v = s.arr[cq];
      if (v > 0) {
        hostGam += v;
        hostGsum += s.gall * v;
        if (v > hostTopGam) { hostTopGam = v; hostColor = s.color; }
      }
    }
    const hostGall = hostGam > 1e-9 ? hostGsum / hostGam : 0;
    const hostHit = this._sampleAt(wx, wy);
    const sameColorHost = !op.clear && ((hostHit && !hostHit.clear && hostHit.color === op.color) || hostColor === op.color);

    // Gall rule: if explicit gall is set and <= host gall over a DIFFERENT-colour host (or clear), sink (clear) or stay unexpanded dot
    if (op.gallExplicit && !sameColorHost && hostGam > 0.05 && op.gallValue <= hostGall + 1e-9) {
      if (op.clear) {
        op.sank = true;
        return;
      }
      // Small unexpanded inclusion at plain size
      const rDot = Math.max(0.5, Math.sqrt(plain / Math.PI));
      const sp = this._getOrCreateSpecies(op.color, op.gallValue, false);
      const cellId = this.nextCellId++;
      const cellMeta = {
        id: cellId, speciesId: sp.id, color: op.color, shimmer: op.shimmer, clear: false,
        gall: op.gallValue, throwTime: this.time, x: wx, y: wy, r: rDot, area: plain,
        xy: new Float64Array(0), n: 0, cell: true, passive: true,
      };
      this.cells.push(cellMeta);
      this._cellMap?.set(cellId, cellMeta);
      this.polys.push(cellMeta);
      op.cellId = cellId;
      op.poly = cellMeta;
      const ep = this._currentEpoch();
      ep.prims.push({ kind: 'disk', x: wx, y: wy, r: rDot, cellId, speciesId: sp.id, color: op.color, shimmer: op.shimmer, passive: true });
      this._depositMassDisk(sp.arr, wx, wy, rDot, plain);
      return;
    }

    // Drop opens!
    let rLand = Math.sqrt(plain / Math.PI);
    const claimArea = SMALL_CLAIM_CELLS * DEFAULT_CELL * DEFAULT_CELL;
    const landedAtClaim = !torus && !walled && this.arrestEnabled && mass <= claimArea;
    if (mass <= claimArea) {
      rLand = Math.max(rLand, Math.sqrt(mass / Math.PI));
    } else {
      rLand = Math.max(1.5 * Math.max(hx, hy), rLand);
    }
    rLand = Math.min(rLand, Math.min(this.width, this.height) * 0.35);

    const hasHostInk = hostGam > 0.01 || (hostHit && !hostHit.clear);
    if (hasHostInk) {
      // Conservatively radially displace host surfactant locally around the landing disk
      const reach = !torus ? Math.max(rLand * 8, 160) : Infinity;
      this._radialDisplaceFVM(wx, wy, rLand * rLand, reach);
      const ep = this._currentEpoch();
      if (ep.prims.length || this.baked) {
        ep.postOps.push({
          kind: 'radialPush', cx: wx, cy: wy, s: rLand * rLand, reach,
          torus, offset, W: this.width, H: this.height, walled,
        });
      }
    }

    const sp = this._getOrCreateSpecies(op.color, op.gallValue, op.clear);
    // Same-color merge when a drop from a separate throw lands centered inside an earlier cell of the same color
    let cellId;
    let cellMeta;
    const canMerge = !op.clear && hostHit && hostHit.color === op.color && !hostHit.clear
      && !(op.throwId && hostHit.throwId === op.throwId);
    if (canMerge) {
      cellId = hostHit.cellId;
      cellMeta = this._cellById(cellId);
      if (cellMeta) cellMeta.area += mass;
    } else {
      cellId = this.nextCellId++;
      cellMeta = {
        id: cellId, speciesId: sp.id, color: op.color, shimmer: op.shimmer, clear: op.clear,
        gall: op.gallValue, throwTime: this.time, throwId: op.throwId ?? null,
        x: wx, y: wy, r: rLand, area: Math.PI * rLand * rLand,
        xy: new Float64Array(0), n: 0, cell: true, passive: landedAtClaim, landedAtClaim,
      };
      this.cells.push(cellMeta);
      this._cellMap?.set(cellId, cellMeta);
      if (!op.clear) this.polys.push(cellMeta);
    }
    op.cellId = cellId;
    op.poly = cellMeta;

    const ep = this._currentEpoch();
    ep.prims.push({
      kind: 'disk', x: wx, y: wy, r: rLand, cellId, speciesId: sp.id,
      color: op.color, shimmer: op.shimmer, clear: op.clear, passive: landedAtClaim,
    });

    this._depositMassDisk(sp.arr, wx, wy, rLand, mass, landedAtClaim);
    if (landedAtClaim) {
      op.area = mass;
      op.landedAtClaim = true;
    } else {
      this._wakeNear(wx, wy, Math.max(rLand * 3.5, 40));
      this.flowSpeed = Infinity;
    }
  }

  _depositMassDisk(arr, cx, cy, rLand, mass, keepArrested = false) {
    const g = this._ensureGrid();
    const { nx, ny, x0, y0, hx, hy, torus, offset, walled } = g;
    const cellArea = hx * hy;
    const reach = rLand + 0.5 * Math.max(hx, hy);
    const c0 = (cx - x0) / hx - 0.5;
    const r0 = (cy - y0) / hy - 0.5;
    const spanX = Math.ceil(reach / hx) + 1;
    const spanY = Math.ceil(reach / hy) + 1;
    const taps = [];
    let wSum = 0;
    const iStart = torus ? Math.floor(c0) - spanX : Math.max(0, Math.floor(c0) - spanX);
    const iEnd = torus ? Math.ceil(c0) + spanX : Math.min(nx - 1, Math.ceil(c0) + spanX);
    const jStart = torus ? Math.floor(r0) - spanY : Math.max(0, Math.floor(r0) - spanY);
    const jEnd = torus ? Math.ceil(r0) + spanY : Math.min(ny - 1, Math.ceil(r0) + spanY);
    for (let j = jStart; j <= jEnd; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = iStart; i <= iEnd; i++) {
        const x = x0 + (i + 0.5) * hx;
        if (walled && (Math.abs(x) > this.width / 2 || Math.abs(y) > this.height / 2)) continue;
        const d = Math.hypot(x - cx, y - cy);
        const w = keepArrested
          ? (d <= rLand ? 1 : 0)
          : Math.max(0, Math.min(1, (rLand + 0.5 * Math.min(hx, hy) - d) / Math.min(hx, hy)));
        if (w > 0) {
          const q = torus ? tileCell(j, i, nx, ny, offset) : j * nx + i;
          taps.push([q, w]);
          wSum += w;
        }
      }
    }
    if (wSum <= 0) {
      const ci = torus ? mod(Math.round(c0), nx) : Math.max(0, Math.min(nx - 1, Math.round(c0)));
      const cj = torus ? mod(Math.round(r0), ny) : Math.max(0, Math.min(ny - 1, Math.round(r0)));
      const q = torus ? tileCell(cj, ci, nx, ny, offset) : cj * nx + ci;
      arr[q] += mass / cellArea;
      g.arrested[q] = keepArrested ? 1 : 0;
      return;
    }
    const scale = mass / (wSum * cellArea);
    for (const [q, w] of taps) {
      arr[q] += w * scale;
      g.arrested[q] = keepArrested ? 1 : 0;
    }
  }

  _advanceDrop(op, dt) {
    if (!op.placed) {
      op.placed = true;
      op.age = 0;
      this._landDrop(op);
      if (op.sank || op.landedAtClaim) return true;
    }
    op.age += dt;
    if (op.calmed) return true;
    this.growth.push(op);

    // Measure current area of this drop's species / cell if needed for non-torus arrest
    if (!this.tileOn && this.arrestEnabled) {
      if (op.age > 0.3 && op.targetArea && op.area >= op.targetArea * 0.96) {
        if (op.stormont && !op.stormont.thrown) this._throwHoles(op);
        return true;
      }
      if (op.age > 0.3 && (this.flowSpeed < CALM_SPEED || op.age > (this.wallsOn ? LONGEST_TORUS : LONGEST_SPREAD))) {
        if (op.stormont && !op.stormont.thrown) this._throwHoles(op);
        return true;
      }
      return false;
    }
    const done = op.age > 0.3 && (this.flowSpeed < CALM_SPEED || op.age > LONGEST_TORUS);
    if (done && op.stormont && !op.stormont.thrown) this._throwHoles(op);
    return done;
  }

  _throwHoles(op, s = op.stormont) {
    s.thrown = true;
    const area = Math.max(10, Math.min(op.area || op.targetArea || plainAreaOf(op.quantity, this.film), op.targetArea || Infinity));
    const r = Math.sqrt(area / Math.PI);
    const t = s.turpentine;
    const spacing = r / (4 + 12 * t);
    const spots = [];
    const most = Math.min(300, Math.ceil(area / (0.9 * spacing * spacing)));
    for (let tries = 0; tries < most * 25 && spots.length < most; tries++) {
      const a = this.random() * 2 * Math.PI;
      const rad = r * 0.9 * Math.sqrt(this.random());
      const px = op.x + rad * Math.cos(a);
      const py = op.y + rad * Math.sin(a);
      const here = this._sampleAt(px, py);
      if (op.cellId && here?.cellId !== op.cellId) continue;
      if (spots.some(([qx, qy]) => (qx - px) ** 2 + (qy - py) ** 2 < spacing * spacing)) continue;
      spots.push([px, py]);
    }
    if (!spots.length) return;
    const share = (0.35 + 0.35 * t) * area;
    const gauss = () => Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random());
    const weights = spots.map(() => Math.exp(0.8 * gauss()));
    const total = weights.reduce((a, b) => a + b, 0);
    const holes = [];
    const ep = this._currentEpoch();
    for (let i = 0; i < spots.length; i++) {
      const a = (share * weights[i]) / total;
      const hr = Math.sqrt(a / Math.PI);
      const [hx, hy] = this._wrapPos(spots[i][0], spots[i][1]);
      ep.prims.push({ kind: 'lift', x: hx, y: hy, r: hr, targetCellId: op.cellId ?? null });
      this._liftFVM(hx, hy, hr);
      holes.push({ x: hx, y: hy, area: a, r: hr });
    }
    if (s.evaporation > 0) {
      this.pending.push({ kind: 'stormont', holes, evaporation: s.evaporation, elapsed: 0, at: this.time });
      this.pending.sort((a, b) => a.at - b.at);
    }
  }

  _advanceStormont(op) {
    // Batched evaporation contraction: pull ink inward around each hole smoothly
    const dt = this.dt;
    const prev = Math.exp(-op.elapsed / Math.max(0.05, op.evaporation));
    op.elapsed += dt;
    const next = Math.exp(-op.elapsed / Math.max(0.05, op.evaporation));
    const dFrac = (prev - next) * HOLES_CLOSE;
    if (dFrac > 0) {
      const sources = op.holes.map((h) => [h.x, h.y, -h.area * dFrac / Math.PI]);
      const g = this._ensureGrid();
      this._composeMap((px, py, out) => {
        let x = px, y = py;
        for (const [hx, hy, s] of sources) {
          const [dx, dy] = this._wrapRel(px - hx, py - hy);
          const d2 = dx * dx + dy * dy;
          if (d2 > 1e-9 && d2 < 25 * Math.abs(s)) {
            const a = d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1;
            x += dx * a; y += dy * a;
          }
        }
        out[0] = x; out[1] = y;
      });
      void g;
    }
    return op.elapsed >= op.evaporation * 2;
  }

  _calmInk() {
    for (const op of this.active) {
      if (op.kind === 'drop') op.calmed = true;
    }
    this.flowSpeed = 0;
  }

  // ---- FVM Surfactant PDE Step --------------------------------------------

  _flow(dt, activeDrops = this.growth) {
    const g = this._ensureGrid();
    const S = this.species.length;
    if (!S) { this.flowSpeed = 0; return; }
    const { N, nx, ny, hx, hy, x0, y0, torus, offset, arrested, frozenMask } = g;
    const { east, west, north, south } = this._links;
    const K0 = this.K0;
    const gMax = this.gammaMax;
    const invHx2 = 1 / (hx * hx), invHy2 = 1 / (hy * hy);
    const hMin = Math.min(hx, hy);
    const allowArrest = !torus && this.arrestEnabled;

    const sc = (this._fvmScratch ??= {});
    if (sc.N !== N) {
      sc.N = N;
      sc.Gtot = new Float64Array(N);
      sc.Gsum = new Float64Array(N);
      sc.Pi = new Float64Array(N);
      sc.b = new Float64Array(N);
      sc.diag = new Float64Array(N);
      sc.ax = new Float64Array(N);
      sc.ay = new Float64Array(N);
      sc.res = new Float64Array(N);
      sc.p = new Float64Array(N);
      sc.z = new Float64Array(N);
      sc.Ap = new Float64Array(N);
      sc.Fx = [];
      sc.Fy = [];
      sc.outFlux = [];
    }
    while (sc.Fx.length < S) {
      sc.Fx.push(new Float64Array(N));
      sc.Fy.push(new Float64Array(N));
      sc.outFlux.push(new Float64Array(N));
    }
    const { Gtot, Gsum, Pi, b, diag, ax, ay, res, p, z, Ap, Fx, Fy, outFlux } = sc;

    g.ux.fill(0);
    g.uy.fill(0);

    let left = dt;
    let fastest = 0;
    const maxSubs = 24;
    for (let sub = 0; sub < maxSubs && left > 1e-10; sub++) {
      let maxKp = 0;
      for (let q = 0; q < N; q++) {
        let gam = 0, gs = 0;
        for (let s = 0; s < S; s++) {
          const v = this.species[s].arr[q];
          gam += v;
          gs += this.species[s].gall * v;
        }
        Gtot[q] = gam;
        Gsum[q] = gs;
        Pi[q] = this._pressure(gs, gam);
        if (gam > 1e-15) {
          const dPi = this._dPressure(gs, gam);
          const phi = gam / gMax;
          const kp = K0 * this._mobility(phi) * gam * dPi;
          if (kp > maxKp) maxKp = kp;
        }
      }

      // Estimate explicit max velocity for advective CFL
      let uPeak = 0;
      for (let q = 0; q < N; q++) {
        if (frozenMask[q]) continue;
        const e = east[q], n = north[q];
        const gL = Gtot[q];
        if (e >= 0 && !frozenMask[e] && (gL > 0 || Gtot[e] > 0)) {
          if (!allowArrest || (!(arrested[q] && (arrested[e] || Pi[q] >= Pi[e])) && !(arrested[e] && Pi[e] >= Pi[q]))) {
            const kFace = K0 * this._mobility(0.5 * (gL + Gtot[e]) / gMax);
            const u = Math.abs(kFace * (Pi[e] - Pi[q]) / hx);
            if (u > uPeak) uPeak = u;
          }
        }
        if (n >= 0 && !frozenMask[n] && (gL > 0 || Gtot[n] > 0)) {
          if (!allowArrest || (!(arrested[q] && (arrested[n] || Pi[q] >= Pi[n])) && !(arrested[n] && Pi[n] >= Pi[q]))) {
            const kFace = K0 * this._mobility(0.5 * (gL + Gtot[n]) / gMax);
            const v = Math.abs(kFace * (Pi[n] - Pi[q]) / hy);
            if (v > uPeak) uPeak = v;
          }
        }
      }

      const dtAdv = uPeak > 1e-9 ? (0.25 * hMin) / uPeak : left;
      const dtPar = maxKp > 1e-9 ? (0.18 * hMin * hMin) / maxKp : left;
      // Use explicit step whenever explicit CFL allows >= dt / 4 (avoids PCG overhead for moderate drops)
      const useImplicit = dtAdv > 4 * dtPar && (maxKp * Math.min(left, dtAdv)) / (hMin * hMin) > 0.2;
      const step = useImplicit ? Math.min(left, dtAdv) : Math.min(left, dtAdv, dtPar);
      const parNum = useImplicit ? 1 : 0;

      if (parNum > 0.2) {
        // Semi-implicit Backward Euler on Pi via Jacobi-preconditioned CG
        for (let q = 0; q < N; q++) {
          const gam = Gtot[q];
          const dPi = gam > 1e-15 ? this._dPressure(Gsum[q], gam) : 0;
          const w = dPi > 1e-12 && !frozenMask[q] ? 1 / (step * dPi) : 1e12;
          diag[q] = w;
          b[q] = w * Pi[q];
          res[q] = Pi[q];
        }
        for (let q = 0; q < N; q++) {
          if (frozenMask[q]) { ax[q] = 0; ay[q] = 0; continue; }
          const e = east[q], n = north[q];
          const gL = Gtot[q];
          let cx = 0, cy = 0;
          if (e >= 0 && !frozenMask[e] && (gL > 0 || Gtot[e] > 0) && (!allowArrest || (!(arrested[q] && (arrested[e] || Pi[q] >= Pi[e])) && !(arrested[e] && Pi[e] >= Pi[q])))) {
            const gAvg = 0.5 * (gL + Gtot[e]);
            cx = gAvg * K0 * this._mobility(gAvg / gMax) * invHx2;
          }
          if (n >= 0 && !frozenMask[n] && (gL > 0 || Gtot[n] > 0) && (!allowArrest || (!(arrested[q] && (arrested[n] || Pi[q] >= Pi[n])) && !(arrested[n] && Pi[n] >= Pi[q])))) {
            const gAvg = 0.5 * (gL + Gtot[n]);
            cy = gAvg * K0 * this._mobility(gAvg / gMax) * invHy2;
          }
          ax[q] = cx; ay[q] = cy;
          if (cx) { diag[q] += cx; diag[e] += cx; }
          if (cy) { diag[q] += cy; diag[n] += cy; }
        }
        const applyA = (v, out) => {
          for (let q = 0; q < N; q++) out[q] = diag[q] * v[q];
          for (let q = 0; q < N; q++) {
            const e = east[q], n = north[q], cx = ax[q], cy = ay[q];
            if (cx) { out[q] -= cx * v[e]; out[e] -= cx * v[q]; }
            if (cy) { out[q] -= cy * v[n]; out[n] -= cy * v[q]; }
          }
        };
        applyA(res, Ap);
        let rz = 0;
        for (let q = 0; q < N; q++) {
          const r0 = b[q] - Ap[q];
          res[q] = r0;
          const zi = r0 / diag[q];
          z[q] = zi; p[q] = zi; rz += r0 * zi;
        }
        const tol = 1e-6 * rz;
        for (let it = 0; it < 48 && rz > tol; it++) {
          applyA(p, Ap);
          let pAp = 0;
          for (let q = 0; q < N; q++) pAp += p[q] * Ap[q];
          if (!(pAp > 0)) break;
          const alpha = rz / pAp;
          let rzNew = 0;
          for (let q = 0; q < N; q++) {
            Pi[q] += alpha * p[q];
            res[q] -= alpha * Ap[q];
            const zi = res[q] / diag[q];
            z[q] = zi; rzNew += res[q] * zi;
          }
          const beta = rzNew / rz;
          for (let q = 0; q < N; q++) p[q] = z[q] + beta * p[q];
          rz = rzNew;
        }
      }

      // Compute conservative face fluxes and update species
      for (let s = 0; s < S; s++) outFlux[s].fill(0);
      let subMaxU = 0;

      for (let q = 0; q < N; q++) {
        const e = east[q], n = north[q];
        const gL = Gtot[q];

        // East face
        let uFace = 0;
        if (!frozenMask[q] && e >= 0 && !frozenMask[e] && (gL > 0 || Gtot[e] > 0) && (!allowArrest || (!(arrested[q] && (arrested[e] || Pi[q] >= Pi[e])) && !(arrested[e] && Pi[e] >= Pi[q])))) {
          const gR = Gtot[e];
          const phiFace = 0.5 * (gL + gR) / gMax;
          const kFace = K0 * this._mobility(phiFace);
          uFace = -kFace * (Pi[e] - Pi[q]) / hx;
          if (Math.abs(uFace) > subMaxU) subMaxU = Math.abs(uFace);
          const flux = 0.5 * (gL + gR) * uFace;
          if (flux !== 0) {
            if (S === 1) {
              Fx[0][q] = flux;
              if (flux > 0) outFlux[0][q] += flux * (step / hx);
              else outFlux[0][e] += -flux * (step / hx);
            } else {
              const up = flux > 0 ? q : e, dn = flux > 0 ? e : q;
              const far = flux > 0 ? (west[q] >= 0 ? west[q] : q) : (east[e] >= 0 ? east[e] : e);
              const betaFace = phiFace >= KNEE_PHI ? 0 : phiFace > 0.8 ? THINC_BETA * ((KNEE_PHI - phiFace) / (KNEE_PHI - 0.8)) : THINC_BETA;
              let fSum = 0;
              for (let s = 0; s < S; s++) {
                const arr = this.species[s].arr;
                const fU = Gtot[up] > 1e-15 ? arr[up] / Gtot[up] : 0;
                let fk = fU;
                if (betaFace > 0.1) {
                  const fD = Gtot[dn] > 1e-15 ? arr[dn] / Gtot[dn] : 0;
                  const fF = Gtot[far] > 1e-15 ? arr[far] / Gtot[far] : fU;
                  fk = thincFace(fU, fD, fF, betaFace);
                }
                Fx[s][q] = fk;
                fSum += fk;
              }
              const inv = fSum > 0 ? 1 / fSum : 0;
              for (let s = 0; s < S; s++) {
                const sf = flux * Fx[s][q] * inv;
                Fx[s][q] = sf;
                if (sf > 0) outFlux[s][q] += sf * (step / hx);
                else outFlux[s][e] += -sf * (step / hx);
              }
            }
          } else {
            for (let s = 0; s < S; s++) Fx[s][q] = 0;
          }
        } else {
          for (let s = 0; s < S; s++) Fx[s][q] = 0;
        }

        // North face
        let vFace = 0;
        if (!frozenMask[q] && n >= 0 && !frozenMask[n] && (gL > 0 || Gtot[n] > 0) && (!allowArrest || (!(arrested[q] && (arrested[n] || Pi[q] >= Pi[n])) && !(arrested[n] && Pi[n] >= Pi[q])))) {
          const gU = Gtot[n];
          const phiFace = 0.5 * (gL + gU) / gMax;
          const kFace = K0 * this._mobility(phiFace);
          vFace = -kFace * (Pi[n] - Pi[q]) / hy;
          if (Math.abs(vFace) > subMaxU) subMaxU = Math.abs(vFace);
          const flux = 0.5 * (gL + gU) * vFace;
          if (flux !== 0) {
            if (S === 1) {
              Fy[0][q] = flux;
              if (flux > 0) outFlux[0][q] += flux * (step / hy);
              else outFlux[0][n] += -flux * (step / hy);
            } else {
              const up = flux > 0 ? q : n, dn = flux > 0 ? n : q;
              const far = flux > 0 ? (south[q] >= 0 ? south[q] : q) : (north[n] >= 0 ? north[n] : n);
              const betaFace = phiFace >= KNEE_PHI ? 0 : phiFace > 0.8 ? THINC_BETA * ((KNEE_PHI - phiFace) / (KNEE_PHI - 0.8)) : THINC_BETA;
              let fSum = 0;
              for (let s = 0; s < S; s++) {
                const arr = this.species[s].arr;
                const fU = Gtot[up] > 1e-15 ? arr[up] / Gtot[up] : 0;
                let fk = fU;
                if (betaFace > 0.1) {
                  const fD = Gtot[dn] > 1e-15 ? arr[dn] / Gtot[dn] : 0;
                  const fF = Gtot[far] > 1e-15 ? arr[far] / Gtot[far] : fU;
                  fk = thincFace(fU, fD, fF, betaFace);
                }
                Fy[s][q] = fk;
                fSum += fk;
              }
              const inv = fSum > 0 ? 1 / fSum : 0;
              for (let s = 0; s < S; s++) {
                const sf = flux * Fy[s][q] * inv;
                Fy[s][q] = sf;
                if (sf > 0) outFlux[s][q] += sf * (step / hy);
                else outFlux[s][n] += -sf * (step / hy);
              }
            }
          } else {
            for (let s = 0; s < S; s++) Fy[s][q] = 0;
          }
        } else {
          for (let s = 0; s < S; s++) Fy[s][q] = 0;
        }

        // Accumulate cell-centered displacement velocity for characteristic map advection
        if (uFace !== 0) {
          const share = step / dt;
          g.ux[q] += 0.5 * uFace * share;
          if (e >= 0) g.ux[e] += 0.5 * uFace * share;
        }
        if (vFace !== 0) {
          const share = step / dt;
          g.uy[q] += 0.5 * vFace * share;
          if (n >= 0) g.uy[n] += 0.5 * vFace * share;
        }
      }

      // Positivity-preserving flux update
      for (let s = 0; s < S; s++) {
        const arr = this.species[s].arr;
        const out = outFlux[s];
        const fx = Fx[s], fy = Fy[s];
        for (let q = 0; q < N; q++) out[q] = out[q] > arr[q] && out[q] > 1e-15 ? arr[q] / out[q] : 1;
        for (let q = 0; q < N; q++) {
          const e = east[q], n = north[q];
          const sx = fx[q] * (step / hx) * (fx[q] > 0 ? out[q] : e >= 0 ? out[e] : 1);
          const sy = fy[q] * (step / hy) * (fy[q] > 0 ? out[q] : n >= 0 ? out[n] : 1);
          arr[q] -= sx + sy;
          if (e >= 0) arr[e] += sx;
          if (n >= 0) arr[n] += sy;
        }
        for (let q = 0; q < N; q++) if (arr[q] < 0 && arr[q] > -1e-13) arr[q] = 0;
      }

      if (allowArrest) {
        // Wake cells that received active surfactant
        for (let q = 0; q < N; q++) {
          let tot = 0;
          for (let s = 0; s < S; s++) tot += this.species[s].arr[q];
          if (tot > 1e-6 && arrested[q]) {
            if (Gtot[q] <= 1e-4) {
              arrested[q] = 0;
            } else {
              // Keep settled ink arrested unless an active neighbor pushes higher pressure into it
              const pq = Pi[q] + 0.005;
              const w = west[q], e = east[q], so = south[q], no = north[q];
              if ((w >= 0 && !arrested[w] && Pi[w] > pq) || (e >= 0 && !arrested[e] && Pi[e] > pq)
                  || (so >= 0 && !arrested[so] && Pi[so] > pq) || (no >= 0 && !arrested[no] && Pi[no] > pq)) {
                arrested[q] = 0;
              }
            }
          }
        }
      }

      fastest = Math.max(fastest, subMaxU);
      left -= step;
    }

    this.flowSpeed = fastest;

    // Advect characteristic map backward along FVM velocity (g.ux, g.uy)
    if (fastest > 1e-6) {
      const sampleU = (x, y, out) => {
        const [ux, uy] = this._sampleVec(g.ux, g.uy, nx, ny, x0, y0, hx, hy, torus, offset, x, y);
        out[0] = ux; out[1] = uy;
      };
      this._composeVelocity(sampleU, dt);
    }

    // Update active drops' occupied visible area estimates (per-drop share of species area)
    const cellArea = hx * hy;
    const spStats = new Map();
    for (const op of activeDrops) {
      if (op.clear || op.cellId === undefined) continue;
      const sp = this.species.find((s) => s.color === op.color && Math.abs(s.gall - op.gallValue) < 1e-12);
      if (!sp) continue;
      let st = spStats.get(sp.id);
      if (!st) {
        let covered = 0, massSum = 0;
        for (let q = 0; q < N; q++) {
          const v = sp.arr[q];
          if (v > GAMMA_VIS) covered += cellArea;
          massSum += v * cellArea;
        }
        st = { covered, massSum: Math.max(1e-9, massSum) };
        spStats.set(sp.id, st);
      }
      op.area = st.covered * Math.min(1, (op.mass ?? 0) / st.massSum);
    }
  }

  _flushGrowth() {
    const activeDrops = this.growth;
    this.growth = [];
    if (activeDrops.length) {
      this._flow(this.dt, activeDrops);
      // Mark finished drops' cells as arrested on open water
      const g = this.fvm;
      if (g && !g.torus && this.arrestEnabled) {
        if (!this.active.some((op) => op.kind === 'drop')) {
          g.arrested.fill(0);
          for (let q = 0; q < g.N; q++) {
            let tot = 0;
            for (let s = 0; s < this.species.length; s++) tot += this.species[s].arr[q];
            if (tot > 1e-6) g.arrested[q] = 1;
          }
        }
      }
    } else if (!this.active.some((op) => op.kind === 'drop')) {
      this.flowSpeed = 0;
    }
  }

  // ---- Characteristic Map Composition & Analytical Tools ------------------

  _composeVelocity(velFn, dt) {
    const ep = this._currentEpoch();
    if (ep.postOps.length > 0) {
      const fresh = this._pushEpoch();
      return this._composeVelocityOn(fresh, velFn, dt);
    }
    return this._composeVelocityOn(ep, velFn, dt);
  }

  _composeVelocityOn(ep, velFn, dt) {
    const g = this._ensureGrid();
    const { mx, my, mx0, my0, mhx, mhy, torus, offset, walled, nx, ny, x0, y0, hx, hy, frozenMask } = g;
    const oldBx = ep.bx;
    const oldBy = ep.by;
    const newBx = (ep._tmpBx?.length === mx * my ? ep._tmpBx : (ep._tmpBx = new Float64Array(mx * my)));
    const newBy = (ep._tmpBy?.length === mx * my ? ep._tmpBy : (ep._tmpBy = new Float64Array(mx * my)));
    const u1 = [0, 0], u2 = [0, 0];
    const hw = this.width / 2, hh = this.height / 2;

    for (let j = 0; j < my; j++) {
      const y = my0 + (j + 0.5) * mhy;
      const fy = Math.max(0, Math.min(ny - 1, Math.floor((y - y0) / hy)));
      for (let i = 0; i < mx; i++) {
        const q = j * mx + i;
        const x = mx0 + (i + 0.5) * mhx;
        const fx = Math.max(0, Math.min(nx - 1, Math.floor((x - x0) / hx)));
        if (frozenMask[fy * nx + fx]) {
          newBx[q] = oldBx[q];
          newBy[q] = oldBy[q];
          continue;
        }
        velFn(x, y, u1);
        const mxp = x - 0.5 * dt * u1[0];
        const myp = y - 0.5 * dt * u1[1];
        velFn(mxp, myp, u2);
        let px = x - dt * u2[0];
        let py = y - dt * u2[1];
        if (walled) {
          px = Math.max(-hw, Math.min(hw, px));
          py = Math.max(-hh, Math.min(hh, py));
        }
        const sfx = (px - mx0) / mhx - 0.5;
        const sfy = (py - my0) / mhy - 0.5;
        const i0 = Math.floor(sfx), j0 = Math.floor(sfy);
        const a = sfx - i0, b = sfy - j0;
        let p00, p10, p01, p11;
        if (torus) {
          p00 = tileCell(j0, i0, mx, my, offset);
          p10 = tileCell(j0, i0 + 1, mx, my, offset);
          p01 = tileCell(j0 + 1, i0, mx, my, offset);
          p11 = tileCell(j0 + 1, i0 + 1, mx, my, offset);
        } else {
          const ci0 = i0 < 0 ? 0 : i0 >= mx ? mx - 1 : i0;
          const ci1 = i0 + 1 < 0 ? 0 : i0 + 1 >= mx ? mx - 1 : i0 + 1;
          const cj0 = j0 < 0 ? 0 : j0 >= my ? my - 1 : j0;
          const cj1 = j0 + 1 < 0 ? 0 : j0 + 1 >= my ? my - 1 : j0 + 1;
          p00 = cj0 * mx + ci0; p10 = cj0 * mx + ci1;
          p01 = cj1 * mx + ci0; p11 = cj1 * mx + ci1;
        }
        const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
        newBx[q] = (px - x) + oldBx[p00] * w00 + oldBx[p10] * w10 + oldBx[p01] * w01 + oldBx[p11] * w11;
        newBy[q] = (py - y) + oldBy[p00] * w00 + oldBy[p10] * w10 + oldBy[p01] * w01 + oldBy[p11] * w11;
      }
    }
    ep.bx = newBx; ep.by = newBy;
    ep._tmpBx = oldBx; ep._tmpBy = oldBy;
    ep.maxGrad = this._estimateGrad(newBx, newBy, mx, my, mhx, mhy);
  }

  _composeMap(forwardFn) {
    // Forward map x' = T(x); invert locally via 2-step fixed point and compose into characteristic map + FVM
    const ep = this._currentEpoch();
    const g = this._ensureGrid();
    const { mx, my, mx0, my0, mhx, mhy, torus, offset, walled, nx, ny, x0, y0, hx, hy, frozenMask } = g;
    const targetEp = ep.postOps.length > 0 ? this._pushEpoch() : ep;
    const oldBx = targetEp.bx;
    const oldBy = targetEp.by;
    const newBx = (targetEp._tmpBx?.length === mx * my ? targetEp._tmpBx : (targetEp._tmpBx = new Float64Array(mx * my)));
    const newBy = (targetEp._tmpBy?.length === mx * my ? targetEp._tmpBy : (targetEp._tmpBy = new Float64Array(mx * my)));
    const out = [0, 0];
    const hw = this.width / 2, hh = this.height / 2;

    for (let j = 0; j < my; j++) {
      const y = my0 + (j + 0.5) * mhy;
      const fy = Math.max(0, Math.min(ny - 1, Math.floor((y - y0) / hy)));
      for (let i = 0; i < mx; i++) {
        const q = j * mx + i;
        const x = mx0 + (i + 0.5) * mhx;
        const fx = Math.max(0, Math.min(nx - 1, Math.floor((x - x0) / hx)));
        if (frozenMask[fy * nx + fx]) {
          newBx[q] = oldBx[q];
          newBy[q] = oldBy[q];
          continue;
        }
        forwardFn(x, y, out);
        const dx0 = out[0] - x, dy0 = out[1] - y;
        const px0 = x - dx0, py0 = y - dy0;
        forwardFn(px0, py0, out);
        let px = x - (out[0] - px0);
        let py = y - (out[1] - py0);
        if (walled) {
          px = Math.max(-hw, Math.min(hw, px));
          py = Math.max(-hh, Math.min(hh, py));
        }
        const sfx = (px - mx0) / mhx - 0.5;
        const sfy = (py - my0) / mhy - 0.5;
        const i0 = Math.floor(sfx), j0 = Math.floor(sfy);
        const a = sfx - i0, b = sfy - j0;
        let p00, p10, p01, p11;
        if (torus) {
          p00 = tileCell(j0, i0, mx, my, offset);
          p10 = tileCell(j0, i0 + 1, mx, my, offset);
          p01 = tileCell(j0 + 1, i0, mx, my, offset);
          p11 = tileCell(j0 + 1, i0 + 1, mx, my, offset);
        } else {
          const ci0 = i0 < 0 ? 0 : i0 >= mx ? mx - 1 : i0;
          const ci1 = i0 + 1 < 0 ? 0 : i0 + 1 >= mx ? mx - 1 : i0 + 1;
          const cj0 = j0 < 0 ? 0 : j0 >= my ? my - 1 : j0;
          const cj1 = j0 + 1 < 0 ? 0 : j0 + 1 >= my ? my - 1 : j0 + 1;
          p00 = cj0 * mx + ci0; p10 = cj0 * mx + ci1;
          p01 = cj1 * mx + ci0; p11 = cj1 * mx + ci1;
        }
        const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
        newBx[q] = (px - x) + oldBx[p00] * w00 + oldBx[p10] * w10 + oldBx[p01] * w01 + oldBx[p11] * w11;
        newBy[q] = (py - y) + oldBy[p00] * w00 + oldBy[p10] * w10 + oldBy[p01] * w01 + oldBy[p11] * w11;
      }
    }
    targetEp.bx = newBx;
    targetEp.by = newBy;
    targetEp._tmpBx = oldBx;
    targetEp._tmpBy = oldBy;
    targetEp.maxGrad = this._estimateGrad(newBx, newBy, mx, my, mhx, mhy);

    // Advect FVM concentrations conservatively by forwardFn
    this._advectFVMForward(forwardFn);
  }

  _advectFVMForward(forwardFn) {
    const g = this._ensureGrid();
    if (!this.species.length) return;
    const { nx, ny, x0, y0, hx, hy, torus, offset, walled, frozenMask } = g;
    const W = this.width, H = this.height;
    const out = [0, 0];
    const tgt = new Int32Array(g.N * 4);
    const wgt = new Float64Array(g.N * 4);

    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        const x = x0 + (i + 0.5) * hx;
        if (frozenMask[q]) {
          tgt[q * 4] = q; wgt[q * 4] = 1;
          continue;
        }
        forwardFn(x, y, out);
        let tx = out[0], ty = out[1];
        if (torus) {
          const wx = wrapX(tx, ty, W, H, offset);
          const wy = wrapY(tx, ty, W, H, offset);
          tx = wx;
          ty = wy;
        } else if (walled) {
          tx = Math.max(-W / 2 + 0.5 * hx, Math.min(W / 2 - 0.5 * hx, tx));
          ty = Math.max(-H / 2 + 0.5 * hy, Math.min(H / 2 - 0.5 * hy, ty));
        }
        const fx = (tx - x0) / hx - 0.5;
        const fy = (ty - y0) / hy - 0.5;
        const i0 = Math.floor(fx), j0 = Math.floor(fy);
        const a = fx - i0, b = fy - j0;
        const ws = [(1 - a) * (1 - b), a * (1 - b), (1 - a) * b, a * b];
        const cs = [[i0, j0], [i0 + 1, j0], [i0, j0 + 1], [i0 + 1, j0 + 1]];
        for (let k = 0; k < 4; k++) {
          const [ci, cj] = cs[k];
          const idx = torus ? tileCell(cj, ci, nx, ny, offset) : Math.max(0, Math.min(ny - 1, cj)) * nx + Math.max(0, Math.min(nx - 1, ci));
          tgt[q * 4 + k] = idx;
          wgt[q * 4 + k] = ws[k];
        }
      }
    }

    for (const sp of this.species) {
      const src = sp.arr;
      const dst = new Float64Array(g.N);
      for (let q = 0; q < g.N; q++) {
        const val = src[q];
        if (!(val > 0)) continue;
        const base = q * 4;
        dst[tgt[base]] += val * wgt[base];
        dst[tgt[base + 1]] += val * wgt[base + 1];
        dst[tgt[base + 2]] += val * wgt[base + 2];
        dst[tgt[base + 3]] += val * wgt[base + 3];
      }
      sp.arr = dst;
    }
  }

  _estimateGrad(bx, by, mx, my, hx, hy) {
    let worst = 1;
    for (let j = 1; j < my - 1; j += 2) {
      for (let i = 1; i < mx - 1; i += 2) {
        const q = j * mx + i;
        const dxdx = 1 + (bx[q + 1] - bx[q - 1]) / (2 * hx);
        const dxdy = (bx[q + mx] - bx[q - mx]) / (2 * hy);
        const dydx = (by[q + 1] - by[q - 1]) / (2 * hx);
        const dydy = 1 + (by[q + mx] - by[q - mx]) / (2 * hy);
        const nrm = Math.hypot(dxdx, dxdy, dydx, dydy);
        if (nrm > worst) worst = nrm;
      }
    }
    return worst;
  }

  _combShear(op, d0, d1) {
    // Store exact analytical comb shear in epoch.postOps for infinite-resolution sharp cusps!
    const sh = op.shear;
    const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
    const { ax, ay, bx, by, len } = op.segs[0];
    const mx = (bx - ax) / len, my = (by - ay) / len;
    const [nx, ny] = op.perp;
    const ep = this._currentEpoch();

    if (sh.whole) {
      const p0 = g(d0 / op.total), p1 = g(d1 / op.total);
      const dp = p1 - p0;
      if (dp === 0) return;
      // Coalesce consecutive ticks of the same whole-tile comb shear into one analytical postOp
      const last = ep.postOps.at(-1);
      op._shearId ??= this.nextCellId++;
      if (last && last.kind === 'combShearWhole' && last.opId === op._shearId) {
        last.p = p1;
      } else {
        ep.postOps.push({ kind: 'combShearWhole', opId: op._shearId, ax, ay, mx, my, nx, ny, sh, p0, p: p1 });
      }
      this._advectFVMForward((px, py, out) => {
        const move = this._combShift(sh, (px - ax) * nx + (py - ay) * ny) * dp;
        out[0] = px + mx * move;
        out[1] = py + my * move;
      });
      return;
    }

    const F0 = this._combLine(op, d0), F1 = this._combLine(op, d1);
    const { w } = sh;
    const dg = (u) => (u <= 0 || u >= 1 ? 0 : 6 * u * (1 - u));
    const start = (a, D, F) => {
      let a0 = a - D * g((F - a) / w + 0.5);
      for (let it = 0; it < 8; it++) {
        const u = (F - a0) / w + 0.5;
        const f = a0 + D * g(u) - a;
        if (Math.abs(f) < 1e-10) break;
        a0 -= f / (1 - (D * dg(u)) / w);
      }
      return a0;
    };
    const last = ep.postOps.at(-1);
    op._shearId ??= this.nextCellId++;
    if (last && last.kind === 'combShear' && last.opId === op._shearId) {
      last.F1 = F1;
    } else {
      ep.postOps.push({ kind: 'combShear', opId: op._shearId, ax, ay, mx, my, nx, ny, sh, F0, F1 });
    }
    const lo = F0 - w / 2 - sh.most - 1e-9;
    const hi = F1 + w / 2 + sh.most + 1e-9;
    this._advectFVMForward((px, py, out) => {
      out[0] = px; out[1] = py;
      const rx = px - ax, ry = py - ay;
      const a = rx * mx + ry * my;
      if (a < lo || a > hi) return;
      const D = this._combShift(sh, rx * nx + ry * ny);
      const a0 = start(a, D, F0);
      const move = a0 + D * g((F1 - a0) / w + 0.5) - a;
      out[0] = px + mx * move;
      out[1] = py + my * move;
    });
  }

  _advanceRake(op, dt) {
    let next;
    if (op.ease > 0) {
      op.elapsed = (op.elapsed ?? 0) + dt;
      next = Math.min(this._easedDistance(op, op.elapsed), op.total);
    } else next = Math.min(op.dist + op.speed * dt, op.total);
    if (op.shear) {
      this._combShear(op, op.dist, next);
      op.dist = next;
      return next >= op.total;
    }
    const g = this._ensureGrid();
    const dxArr = (this._rakeDx?.length === g.mx * g.my ? this._rakeDx : (this._rakeDx = new Float64Array(g.mx * g.my))).fill(0);
    const dyArr = (this._rakeDy?.length === g.mx * g.my ? this._rakeDy : (this._rakeDy = new Float64Array(g.mx * g.my))).fill(0);
    this._rakeBatch = { dxArr, dyArr };
    const pieces = op.waveAmp ? Math.max(1, Math.ceil(((next - op.dist) * WEAVE_POINTS) / op.waveLength)) : 1;
    for (let k = 0; k < pieces; k++) {
      const from = op.dist + ((next - op.dist) * k) / pieces;
      const to = op.dist + ((next - op.dist) * (k + 1)) / pieces;
      for (const off of op.offs) {
        const [bx, by] = this._rakePoint(op, from, off);
        const [ex, ey] = this._rakePoint(op, to, off);
        if (op.width / 2 <= op.L) this._tine(bx, by, ex, ey, op.L);
        if (op.width) this._tineBody(bx, by, ex, ey, op.width / 2);
      }
    }
    this._rakeBatch = null;
    const { mx, my, mx0, my0, mhx, mhy, torus, offset } = g;
    this._composeMap((px, py, out) => {
      const [sx, sy] = this._sampleVec(dxArr, dyArr, mx, my, mx0, my0, mhx, mhy, torus, offset, px, py);
      out[0] = px + sx;
      out[1] = py + sy;
    });
    op.dist = next;
    return next >= op.total;
  }

  _tine(bx0, by0, ex0, ey0, L) {
    const len = Math.hypot(ex0 - bx0, ey0 - by0);
    if (len < 1e-9) return;
    const rpts = Math.ceil(len / L);
    const tU = len / rpts;
    const nx = (ex0 - bx0) / len;
    const ny = (ey0 - by0) / len;
    const reach = 6 * L + tU;
    const reach2 = reach * reach;
    const tiled = this.tileOn;
    const off = this.tileOffset;
    const W = this.width, H = this.height;
    const g = this._ensureGrid();
    const { mx, my, mx0, my0, mhx, mhy } = g;
    const { dxArr, dyArr } = this._rakeBatch;
    for (let k = 0; k < rpts; k++) {
      const bx = bx0 + nx * tU * k;
      const by = by0 + ny * tU * k;
      const ex = bx + nx * tU;
      const ey = by + ny * tU;
      const [wbx, wby] = this._wrapPos(bx, by);
      const minX = wbx - reach, maxX = wbx + reach;
      const minY = wby - reach, maxY = wby + reach;
      const i0 = Math.floor((minX - mx0) / mhx) - 1, i1 = Math.ceil((maxX - mx0) / mhx) + 1;
      const j0 = Math.floor((minY - my0) / mhy) - 1, j1 = Math.ceil((maxY - my0) / mhy) + 1;
      const jFrom = tiled ? j0 : Math.max(0, j0), jTo = tiled ? j1 : Math.min(my - 1, j1);
      const iFrom = tiled ? i0 : Math.max(0, i0), iTo = tiled ? i1 : Math.min(mx - 1, i1);
      for (let jj = jFrom; jj <= jTo; jj++) {
        const py = my0 + (jj + 0.5) * mhy;
        for (let ii = iFrom; ii <= iTo; ii++) {
          const px = mx0 + (ii + 0.5) * mhx;
          const q = tiled ? tileCell(jj, ii, mx, my, off) : jj * mx + ii;
          const qx = mx0 + ((q % mx) + 0.5) * mhx;
          const qy = my0 + (Math.floor(q / mx) + 0.5) * mhy;
          const curX = qx + dxArr[q];
          const curY = qy + dyArr[q];
          const dxB = tiled ? wrapX(bx - curX, by - curY, W, H, off) : bx - curX;
          const dyB = tiled ? wrapY(bx - curX, by - curY, W, H, off) : by - curY;
          const r2 = dxB * dxB + dyB * dyB;
          if (r2 > reach2 || r2 < 1e-18) continue;
          const r = Math.sqrt(r2);
          const dxE = dxB + (ex - bx);
          const dyE = dyB + (ey - by);
          const s = Math.max(Math.hypot(dxE, dyE), 1e-9);
          const txB = dxB * nx + dyB * ny;
          const txE = dxE * nx + dyE * ny;
          const ty = dxB * ny - dyB * nx;
          const denR = Math.exp(r / L) * r * L * 2;
          const denS = Math.exp(s / L) * s * L * 2;
          const inx = ((r * L - ty * ty) * tU) / denR + ((s * L - ty * ty) * tU) / denS;
          const iny = (txB * ty * tU) / denR + (txE * ty * tU) / denS;
          dxArr[q] += inx * nx + iny * ny;
          dyArr[q] += inx * ny - iny * nx;
          void px; void py;
        }
      }
    }
  }

  _tineBody(bx, by, ex, ey, a) {
    const len = Math.hypot(ex - bx, ey - by);
    if (len < 1e-9) return;
    const steps = Math.ceil(len / (a * 0.5));
    const ds = len / steps;
    const nx = (ex - bx) / len, ny = (ey - by) / len;
    const a2 = a * a, near = a * 6, far = a * 12;
    const tiled = this.tileOn, off = this.tileOffset, W = this.width, H = this.height;
    const g = this._ensureGrid();
    const { mx, my, mx0, my0, mhx, mhy } = g;
    const { dxArr, dyArr } = this._rakeBatch;
    for (let k = 0; k < steps; k++) {
      const cx = bx + nx * ds * (k + 0.5);
      const cy = by + ny * ds * (k + 0.5);
      const [wcx, wcy] = this._wrapPos(cx, cy);
      const i0 = Math.floor((wcx - far - mx0) / mhx) - 1, i1 = Math.ceil((wcx + far - mx0) / mhx) + 1;
      const j0 = Math.floor((wcy - far - my0) / mhy) - 1, j1 = Math.ceil((wcy + far - my0) / mhy) + 1;
      const jFrom = tiled ? j0 : Math.max(0, j0), jTo = tiled ? j1 : Math.min(my - 1, j1);
      const iFrom = tiled ? i0 : Math.max(0, i0), iTo = tiled ? i1 : Math.min(mx - 1, i1);
      for (let jj = jFrom; jj <= jTo; jj++) {
        for (let ii = iFrom; ii <= iTo; ii++) {
          const q = tiled ? tileCell(jj, ii, mx, my, off) : jj * mx + ii;
          const qx = mx0 + ((q % mx) + 0.5) * mhx + dxArr[q];
          const qy = my0 + (Math.floor(q / mx) + 0.5) * mhy + dyArr[q];
          const rx = tiled ? wrapX(qx - cx, qy - cy, W, H, off) : qx - cx;
          const ry = tiled ? wrapY(qx - cx, qy - cy, W, H, off) : qy - cy;
          const r2 = rx * rx + ry * ry;
          if (r2 >= far * far) continue;
          const along = nx * rx + ny * ry;
          const across = ny * rx - nx * ry;
          const s = r2 + a2;
          const fade = r2 <= near * near ? 1 : (far - Math.sqrt(r2)) / (far - near);
          const c = (0.8 * a2 * ds * fade) / (s * s);
          const moveAlong = c * (s - 2 * across * across);
          const moveAcross = c * 2 * along * across;
          dxArr[q] += moveAlong * nx + moveAcross * ny;
          dyArr[q] += moveAlong * ny - moveAcross * nx;
        }
      }
    }
  }

  _map(f) {
    this._composeMap(f);
  }

  _advanceTimed(op, dt) {
    if (op.kind === 'erase') {
      const [p0, p1] = this._ramp(op, dt);
      const dp = p1 - p0;
      const s = -op.radius * op.radius * dp;
      const [wx, wy] = this._wrapPos(op.x, op.y);
      const g = this._ensureGrid();
      const { nx, ny, x0, y0, hx, hy, frozenMask } = g;
      // Remove FVM mass inside the drained core d2 + s <= 0 before contracting
      for (let j = 0; j < ny; j++) {
        const y = y0 + (j + 0.5) * hy;
        for (let i = 0; i < nx; i++) {
          const q = j * nx + i;
          if (frozenMask[q]) continue;
          const x = x0 + (i + 0.5) * hx;
          const [dx, dy] = this._wrapRel(x - wx, y - wy);
          if (dx * dx + dy * dy + s <= 0) {
            for (const sp of this.species) sp.arr[q] = 0;
          }
        }
      }
      this._composeMap((px, py, out) => {
        const [dx, dy] = this._wrapRel(px - wx, py - wy);
        const d2 = dx * dx + dy * dy;
        const a = d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1;
        out[0] = px + dx * a;
        out[1] = py + dy * a;
      });
      if (op.elapsed >= op.duration) {
        const ep = this._currentEpoch();
        ep.prims.push({ kind: 'lift', x: wx, y: wy, r: Math.max(0.5, op.radius * 0.15) });
      }
      return op.elapsed >= op.duration;
    }
    return super._advanceTimed(op, dt);
  }

  // ---- Non-spreading Primitives: Paint, Print, HeartDrop, Hearts, Erase, Freeze ----

  _advanceHeartDrop(op, dt) {
    const [p0, p1] = this._ramp(op, dt);
    const target = op.area * p1;
    const da = target - op.grown;
    if (da > 0) {
      this._radialDisplaceFVM(op.x, op.y, da / Math.PI);
      const ep = this._currentEpoch();
      ep.postOps.push({
        kind: 'radialPush', cx: op.x, cy: op.y, s: da / Math.PI,
        torus: this.tileOn, offset: this.tileOffset, W: this.width, H: this.height, walled: this.wallsOn,
      });
    }
    op.grown = target;
    const heart = heartOutline({
      x: op.x, y: op.y, area: Math.max(target, 1e-3),
      angle: op.angle, variation: op.variation, random: seeded(op.seed),
    });
    const pts = Array.from(heart.xy.subarray(0, heart.n * 2));
    if (!op.cellId) {
      const cellId = this.nextCellId++;
      const cellMeta = {
        id: cellId, speciesId: -1, color: op.color, shimmer: op.shimmer, clear: false,
        gall: 1, throwTime: this.time, x: op.x, y: op.y, r: Math.sqrt(op.area / Math.PI),
        area: op.area, xy: heart.xy, n: heart.n, passive: true,
      };
      this.cells.push(cellMeta);
      this._cellMap?.set(cellId, cellMeta);
      this.polys.push(cellMeta);
      op.cellId = cellId;
      op.poly = cellMeta;
      const ep = this._currentEpoch();
      op.prim = { kind: 'poly', pts, color: op.color, shimmer: op.shimmer, cellId, speciesId: -1, passive: true };
      ep.prims.push(op.prim);
    } else {
      op.prim.pts = pts;
      op.poly.xy = heart.xy;
      op.poly.n = heart.n;
    }
    return op.elapsed >= op.duration;
  }

  _startHearts(op) {
    if (op.style === 'bend') {
      // Bend round disk primitives in current epoch into hearts
      const ep = this._currentEpoch();
      const rnd = seeded(op.seed ?? 1);
      const targets = ep.prims.filter((p) => p.kind === 'disk' && !p.clear && !this.frozenCells.has(p.cellId)
        && p.r >= op.min && p.r <= op.max);
      if (!targets.length) return;
      op.bends = targets.map((prim) => {
        const area = Math.PI * prim.r * prim.r;
        const heart = heartOutline({
          x: prim.x, y: prim.y, area, angle: (op.angle ?? 270) + 90,
          variation: op.variation ?? 0.3, random: seeded(Math.floor(rnd() * 2 ** 31)),
        });
        return { prim, to: Array.from(heart.xy.subarray(0, heart.n * 2)), r: prim.r };
      });
      this.active.push(op);
      return;
    }
    // style === 'tine': pull a tine through each visible cell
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
      for (const b of op.bends) {
        b.prim.kind = 'poly';
        b.prim.pts = b.to;
      }
    }
    return op.elapsed >= op.duration;
  }

  _liftFVM(cx, cy, radius) {
    const g = this._ensureGrid();
    const { nx, ny, x0, y0, hx, hy, frozenMask } = g;
    const r2 = radius * radius;
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const q = j * nx + i;
        if (frozenMask[q]) continue;
        const x = x0 + (i + 0.5) * hx;
        const [dx, dy] = this._wrapRel(x - cx, y - cy);
        if (dx * dx + dy * dy <= r2) {
          for (const s of this.species) s.arr[q] = 0;
        }
      }
    }
  }

  _liftInk({ x, y, radius }) {
    const [wx, wy] = this._wrapPos(x, y);
    this._liftFVM(wx, wy, radius);
    const ep = this._currentEpoch();
    ep.prims.push({ kind: 'lift', x: wx, y: wy, r: radius });
  }

  _applyFreeze({ action, x, y }) {
    if (action === 'all') {
      this.frozenCells.clear();
      for (const p of this.polys) delete p.frozen;
      if (this.fvm) this.fvm.frozenMask.fill(0);
      return;
    }
    const [wx, wy] = this._wrapPos(x, y);
    const hit = this._sampleAt(wx, wy, { frozen: action === 'unfreeze' });
    if (!hit || !hit.cellId) return;
    if (action === 'unfreeze') {
      this.frozenCells.delete(hit.cellId);
      for (const p of this.polys) if (p.id === hit.cellId) delete p.frozen;
    } else {
      this.frozenCells.add(hit.cellId);
      for (const p of this.polys) {
        if (p.id === hit.cellId) {
          p.frozen = true;
          this._buildFreezeContour(p);
        }
      }
    }
    this._rebuildFrozenMask();
  }

  _buildFreezeContour(cellMeta) {
    const n = 32;
    const r = cellMeta.r || Math.sqrt((cellMeta.area || 100) / Math.PI);
    const xy = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI;
      xy[i * 2] = cellMeta.x + r * Math.cos(a);
      xy[i * 2 + 1] = cellMeta.y + r * Math.sin(a);
    }
    cellMeta.xy = xy;
    cellMeta.n = n;
  }

  _rebuildFrozenMask() {
    const g = this._ensureGrid();
    g.frozenMask.fill(0);
    if (!this.frozenCells.size) return;
    const { nx, ny, x0, y0, hx, hy } = g;
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const x = x0 + (i + 0.5) * hx;
        const hit = this._sampleAt(x, y);
        if (hit && this.frozenCells.has(hit.cellId)) g.frozenMask[j * nx + i] = 1;
      }
    }
  }

  _applyTile({ on, offset }) {
    super._applyTile({ on, offset });
    this._ensureGrid();
  }

  // Override step() to handle passive paint/print ops cleanly without polygon _refine/_simplify/_compact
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
      if (op.kind === 'coalesce') { this.coalesceOn = op.on; continue; }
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
        this._ensureGrid();
        continue;
      }
      if (op.kind === 'tile') { this._applyTile(op); continue; }
      if (op.kind === 'freeze') { this._applyFreeze(op); continue; }
      if (op.kind === 'hearts') { this._startHearts(op); continue; }
      if (op.kind === 'calm') { this._calmInk(); continue; }
      if (op.kind === 'lift') { this._liftInk(op); continue; }
      if (op.kind === 'paint') {
        const ep = this._currentEpoch();
        const cellId = this.nextCellId++;
        const meta = {
          id: cellId, speciesId: -1, color: op.color, shimmer: op.shimmer, clear: false,
          gall: 1, throwTime: this.time, x: op.outline[0], y: op.outline[1], r: 10, area: 100,
          xy: new Float64Array(0), n: 0, under: op.under, passive: true,
        };
        this.cells.push(meta);
        if (op.under) this.polys.unshift(meta);
        else this.polys.push(meta);
        const prim = { kind: 'poly', pts: Array.from(op.outline), color: op.color, shimmer: op.shimmer, cellId, speciesId: -1, under: op.under, passive: true };
        if (op.under) ep.prims.unshift(prim);
        else ep.prims.push(prim);
        continue;
      }
      if (op.kind === 'print') {
        const ep = this._currentEpoch();
        const cellId = this.nextCellId++;
        const meta = {
          id: cellId, speciesId: -1, color: op.color, shimmer: op.shimmer, clear: false,
          gall: 1, throwTime: this.time, x: op.contours[0]?.[0] ?? 0, y: op.contours[0]?.[1] ?? 0,
          r: 20, area: 400, xy: new Float64Array(0), n: 0, passive: true,
        };
        this.cells.push(meta);
        this.polys.push(meta);
        ep.prims.push({ kind: 'evenodd', loops: op.contours, color: op.color, shimmer: op.shimmer, cellId, speciesId: -1, passive: true });
        continue;
      }
      if (op.kind === 'drop') {
        op.at = this.time;
        this.sources.push(op);
      }
      this.active.push(op);
    }

    this.active = this.active.filter((op) => {
      if (op.kind === 'drop') return !this._advanceDrop(op, dt);
      if (op.kind === 'stormont') return !this._advanceStormont(op);
      if (op.kind === 'heartDrop') return !this._advanceHeartDrop(op, dt);
      if (op.kind === 'shell') return !this._advanceShell(op);
      if (op.kind === 'broom') return !this._placeBroom(op);
      if (op.kind === 'hearts') return !this._advanceHeartBend(op, dt);
      if (op.kind === 'rake') return !this._advanceRake(op, dt);
      return !this._advanceTimed(op, dt);
    });

    this._flushGrowth();
    this.tick++;
    this.time += dt;
  }

  // ---- Material / Characteristic Evaluation ------------------------------

  _invertPostOp(op, x, y) {
    switch (op.kind) {
      case 'combShearWhole': {
        const { ax, ay, mx, my, nx, ny, sh, p0, p } = op;
        const move = this._combShift(sh, (x - ax) * nx + (y - ay) * ny) * (p - p0);
        return [x - mx * move, y - my * move];
      }
      case 'combShear': {
        const { ax, ay, mx, my, nx, ny, sh, F0, F1 } = op;
        const w = sh.w;
        const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
        const dg = (u) => (u <= 0 || u >= 1 ? 0 : 6 * u * (1 - u));
        const rx = x - ax, ry = y - ay;
        const a1 = rx * mx + ry * my;
        const lo = F0 - w / 2 - sh.most - 1e-9;
        const hi = F1 + w / 2 + sh.most + 1e-9;
        if (a1 < lo || a1 > hi) return [x, y];
        const D = this._combShift(sh, rx * nx + ry * ny);
        // Solve a0 + D * g((F1 - a0)/w + 0.5) = a1
        let a0 = a1 - D * g((F1 - a1) / w + 0.5);
        for (let it = 0; it < 8; it++) {
          const u = (F1 - a0) / w + 0.5;
          const f = a0 + D * g(u) - a1;
          if (Math.abs(f) < 1e-10) break;
          a0 -= f / (1 - (D * dg(u)) / w);
        }
        const aOld = a0 + D * g((F0 - a0) / w + 0.5);
        const diff = aOld - a1;
        return [x + mx * diff, y + my * diff];
      }
      case 'radialPush': {
        const { cx, cy, s, reach = Infinity, torus, offset, W, H } = op;
        const dx = torus ? wrapX(x - cx, y - cy, W, H, offset) : x - cx;
        const dy = torus ? wrapY(x - cx, y - cy, W, H, offset) : y - cy;
        const r2 = dx * dx + dy * dy;
        if (Number.isFinite(reach) && r2 >= reach * reach) return [x, y];
        if (r2 <= s) return [cx, cy];
        if (!Number.isFinite(reach) || r2 <= 0.25 * reach * reach + s) {
          const factor = Math.sqrt(1 - s / r2);
          return [(torus ? x - dx : cx) + dx * factor, (torus ? y - dy : cy) + dy * factor];
        }
        const rOut = Math.sqrt(r2);
        let r = rOut;
        const halfR = 0.5 * reach;
        for (let it = 0; it < 4; it++) {
          const fade = r <= halfR ? 1 : r >= reach ? 0 : Math.cos(((r - halfR) / halfR) * (Math.PI / 2)) ** 2;
          const rNew = r + (Math.sqrt(r * r + s) - r) * fade;
          r -= (rNew - rOut);
          if (r < 0) { r = 0; break; }
        }
        const factor = r / rOut;
        return [(torus ? x - dx : cx) + dx * factor, (torus ? y - dy : cy) + dy * factor];
      }
      default:
        return [x, y];
    }
  }

  _evalPrim(prim, px, py) {
    const [wx, wy] = this._wrapPos(px, py);
    if (prim.kind === 'disk') {
      const [dx, dy] = this._wrapRel(wx - prim.x, wy - prim.y);
      return dx * dx + dy * dy <= prim.r * prim.r;
    }
    if (prim.kind === 'lift') {
      const [dx, dy] = this._wrapRel(wx - prim.x, wy - prim.y);
      return dx * dx + dy * dy <= prim.r * prim.r;
    }
    if (prim.kind === 'poly') {
      if (!prim._bbox) {
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < prim.pts.length; i += 2) {
          const x = prim.pts[i], y = prim.pts[i + 1];
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        prim._bbox = [x0, x1, y0, y1];
      }
      const [x0, x1, y0, y1] = prim._bbox;
      if (!this.tileOn) {
        if (px < x0 || px > x1 || py < y0 || py > y1) return false;
        return pointInFlatPoly(px, py, prim.pts);
      }
      const off = this.tileOffset ?? null;
      if (!prim._shifts || prim._shiftsKey !== `${off}:${this.width}:${this.height}`) {
        prim._shiftsKey = `${off}:${this.width}:${this.height}`;
        prim._shifts = latticeShifts(-this.width / 2 - x1, this.width / 2 - x0, -this.height / 2 - y1, this.height / 2 - y0, this.width, this.height, off);
      }
      for (const [sx, sy] of prim._shifts) {
        const qx = wx - sx, qy = wy - sy;
        if (qx >= x0 && qx <= x1 && qy >= y0 && qy <= y1 && pointInFlatPoly(qx, qy, prim.pts)) return true;
      }
      return false;
    }
    if (prim.kind === 'evenodd') {
      let count = 0;
      for (const loop of prim.loops) if (pointInFlatPoly(wx, wy, loop)) count++;
      return count % 2 === 1;
    }
    return false;
  }

  _evalEpochRange(x, y, fromIdx, toIdx) {
    const g = this.fvm;
    if (!g) return null;
    const { mx, my, mx0, my0, mhx, mhy, torus, offset } = g;
    let cx = x, cy = y;
    for (let e = toIdx; e >= fromIdx; e--) {
      const ep = this.epochs[e];
      for (let k = ep.postOps.length - 1; k >= 0; k--) {
        [cx, cy] = this._invertPostOp(ep.postOps[k], cx, cy);
      }
      const [sbx, sby] = this._sampleVec(ep.bx, ep.by, mx, my, mx0, my0, mhx, mhy, torus, offset, cx, cy);
      cx += sbx;
      cy += sby;
      let cutTarget = null;
      for (let p = ep.prims.length - 1; p >= 0; p--) {
        const prim = ep.prims[p];
        if (this._evalPrim(prim, cx, cy)) {
          if (prim.kind === 'lift') {
            if (!prim.targetCellId) return { cellId: 0, speciesId: -1, clear: true };
            cutTarget = prim.targetCellId;
            continue;
          }
          if (cutTarget && prim.cellId === cutTarget) return { cellId: 0, speciesId: -1, clear: true };
          return prim;
        }
      }
    }
    if (fromIdx === 0 && this.baked) {
      const b = this.baked;
      const [wx, wy] = this._wrapPos(cx, cy);
      const oi = Math.round((wx - b.x0) / b.hx - 0.5);
      const oj = Math.round((wy - b.y0) / b.hy - 0.5);
      const ii = b.torus ? mod(oi, b.mx) : Math.max(0, Math.min(b.mx - 1, oi));
      const jj = b.torus ? mod(oj, b.my) : Math.max(0, Math.min(b.my - 1, oj));
      const idx = jj * b.mx + ii;
      if (b.cellId[idx] > 0) {
        const c = this._cellById(b.cellId[idx]);
        if (c) return { cellId: c.id, speciesId: b.speciesId[idx], color: c.color, shimmer: c.shimmer, clear: c.clear, passive: c.passive };
      }
    }
    return null;
  }

  _fvmAt(x, y) {
    const g = this.fvm;
    if (!g || !this.species.length) return { gamma: 0, speciesId: -1, color: null, clear: false };
    const { nx, ny, x0, y0, hx, hy, torus, offset } = g;
    const fx = (x - x0) / hx - 0.5;
    const fy = (y - y0) / hy - 0.5;
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const a = fx - i0, b = fy - j0;
    const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
    const idx = (jj, ii) => (torus
      ? tileCell(jj, ii, nx, ny, offset)
      : Math.max(0, Math.min(ny - 1, jj)) * nx + Math.max(0, Math.min(nx - 1, ii)));
    const q00 = idx(j0, i0), q10 = idx(j0, i0 + 1), q01 = idx(j0 + 1, i0), q11 = idx(j0 + 1, i0 + 1);
    let gamma = 0;
    let bestS = -1;
    let bestVal = 0;
    for (let s = 0; s < this.species.length; s++) {
      const arr = this.species[s].arr;
      const v = arr[q00] * w00 + arr[q10] * w10 + arr[q01] * w01 + arr[q11] * w11;
      gamma += v;
      if (v > bestVal) { bestVal = v; bestS = s; }
    }
    const sp = bestS >= 0 ? this.species[bestS] : null;
    return { gamma, speciesId: bestS, color: sp?.color ?? null, clear: sp?.clear ?? false };
  }

  _sampleAt(x, y, { frozen = false } = {}) {
    if (!this.fvm || (!this.epochs.length && !this.baked)) return null;
    const [wx, wy] = this._wrapPos(x, y);
    const fvm = this._fvmAt(wx, wy);
    const hit = this.epochs.length ? this._evalEpochRange(wx, wy, 0, this.epochs.length - 1) : null;

    if (hit && hit.cellId > 0) {
      const isFrozen = this.frozenCells.has(hit.cellId);
      if (frozen && !isFrozen) return null;
      if (hit.clear) return null;
      if (!hit.passive && !isFrozen && fvm.gamma <= GAMMA_VIS) return null;
      const meta = this._cellById(hit.cellId);
      return {
        cellId: hit.cellId,
        speciesId: hit.speciesId,
        color: hit.color,
        shimmer: hit.shimmer ?? 0,
        clear: false,
        passive: hit.passive,
        throwId: meta?.throwId ?? null,
        throwTime: meta?.throwTime ?? null,
        gamma: Math.max(fvm.gamma, 1),
        frozen: isFrozen,
      };
    }

    // FVM wet-dry front fallback: attribute to nearest cell of the dominant species (so multi-drop throws stay distinct)
    if (fvm.gamma > GAMMA_VIS && fvm.speciesId >= 0 && !fvm.clear) {
      let bestC = null, bestD2 = Infinity;
      const spCells = (this._cellsBySpecies ??= new Map());
      let list = spCells.get(fvm.speciesId);
      if (!list || list._len !== this.cells.length) {
        list = this.cells.filter((x) => x.speciesId === fvm.speciesId);
        list._len = this.cells.length;
        spCells.set(fvm.speciesId, list);
      }
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        const dx = this.tileOn ? wrapX(wx - c.x, wy - c.y, this.width, this.height, this.tileOffset) : wx - c.x;
        const dy = this.tileOn ? wrapY(wx - c.x, wy - c.y, this.width, this.height, this.tileOffset) : wy - c.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) { bestD2 = d2; bestC = c; }
      }
      const cid = bestC ? bestC.id : fvm.speciesId + 1;
      if (bestC?.landedAtClaim) return null;
      const isFrozen = this.frozenCells.has(cid);
      if (frozen && !isFrozen) return null;
      return {
        cellId: cid,
        speciesId: fvm.speciesId,
        color: fvm.color,
        shimmer: bestC?.shimmer ?? 0,
        clear: false,
        passive: false,
        throwId: bestC?.throwId ?? null,
        throwTime: bestC?.throwTime ?? null,
        gamma: fvm.gamma,
        frozen: isFrozen,
      };
    }
    return null;
  }

  shapeAt(x, y, { frozen = false } = {}) {
    const hit = this._sampleAt(x, y, { frozen });
    if (!hit) return null;
    const meta = this._cellById(hit.cellId) ?? {
      id: hit.cellId, color: hit.color, shimmer: hit.shimmer, xy: new Float64Array(0), n: 0,
    };
    return [meta];
  }

  cellAreas(step = 3) {
    const g = this._ensureGrid();
    const x0 = g.torus || g.walled ? -this.width / 2 : g.x0;
    const x1 = g.torus || g.walled ? this.width / 2 : -g.x0;
    const y0 = g.torus || g.walled ? -this.height / 2 : g.y0;
    const y1 = g.torus || g.walled ? this.height / 2 : -g.y0;
    const areas = new Map();
    const dA = step * step;
    for (let y = y0 + step * 0.5; y < y1; y += step) {
      for (let x = x0 + step * 0.5; x < x1; x += step) {
        const hit = this._sampleAt(x, y);
        if (hit && hit.cellId > 0) areas.set(hit.cellId, (areas.get(hit.cellId) ?? 0) + dA);
      }
    }
    return areas;
  }

  cellArea(cellId, step = 2) {
    return this.cellAreas(step).get(cellId) ?? 0;
  }

  shapesAt(x, y, { frozen = false } = {}) {
    const s = this.shapeAt(x, y, { frozen });
    return s ? [s] : [];
  }

  // ---- Rendering & High-Res Export ----------------------------------------

  _renderBuffer(width, height, options = {}) {
    const W = this.width, H = this.height;
    const bathRGBA = parseColorRGBA(options.bath ?? this.bath);
    const data = new Uint8ClampedArray(width * height * 4);
    const cellIds = new Int32Array(width * height);
    const gammas = new Float32Array(width * height);
    const colors = new Array(width * height);
    const tiled = this.tileOn;
    const offset = tiled ? (this.tileOffset ?? null) : null;
    const stepX = W / width, stepY = H / height;

    for (let y = 0; y < height; y++) {
      const ym = (0.5 - (y + 0.5) / height) * H;
      for (let x = 0; x < width; x++) {
        const xm = ((x + 0.5) / width - 0.5) * W;
        const i = y * width + x;
        const hit = this._sampleAt(xm, ym);
        if (hit) {
          cellIds[i] = hit.cellId;
          gammas[i] = hit.gamma;
          colors[i] = hit.color;
        }
      }
    }

    const seam = this.seamsDrawn ? this.seam : 0;
    const pxSeam = seam > 0 ? Math.max(1, Math.round(seam / Math.min(stepX, stepY))) : 0;
    const nbr = (x, y) => {
      if (!tiled) {
        if (x < 0 || x >= width || y < 0 || y >= height) return 0;
        return cellIds[y * width + x];
      }
      let xx = x, yy = y;
      if (offset === 'brick') xx -= Math.floor(yy / height) * Math.floor(width / 2);
      else if (offset === 'halfDrop') yy -= Math.floor(xx / width) * Math.floor(height / 2);
      return cellIds[mod(yy, height) * width + mod(xx, width)];
    };

    const colorCache = new Map();
    const getRGB = (css) => {
      let c = colorCache.get(css);
      if (!c) { c = parseColorRGBA(css); colorCache.set(css, c); }
      return c;
    };

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const cid = cellIds[i];
        const q = i * 4;
        if (!cid) {
          data[q] = bathRGBA[0]; data[q + 1] = bathRGBA[1]; data[q + 2] = bathRGBA[2]; data[q + 3] = bathRGBA[3];
          continue;
        }
        let tau = Math.max(1, gammas[i]);
        let isGap = false;
        if (seam > 0 && pxSeam > 0) {
          const nL = nbr(x - pxSeam, y), nR = nbr(x + pxSeam, y), nU = nbr(x, y - pxSeam), nD = nbr(x, y + pxSeam);
          const diffCell = (nL > 0 && nL !== cid) || (nR > 0 && nR !== cid) || (nU > 0 && nU !== cid) || (nD > 0 && nD !== cid);
          if (diffCell) {
            // Plateau border darkening along cell-cell contact + hairline seam
            const nL1 = nbr(x - 1, y), nR1 = nbr(x + 1, y), nU1 = nbr(x, y - 1), nD1 = nbr(x, y + 1);
            if ((nL1 > 0 && nL1 !== cid) || (nU1 > 0 && nU1 !== cid)) isGap = true;
            else tau = Math.max(tau, 1.65);
          }
        }
        if (isGap) {
          data[q] = bathRGBA[0]; data[q + 1] = bathRGBA[1]; data[q + 2] = bathRGBA[2]; data[q + 3] = bathRGBA[3];
          continue;
        }
        const finalCol = tau > 1.02 ? squeezedColour(colors[i], tau) : colors[i];
        const [r, g, b, a] = getRGB(finalCol);
        const alpha = a / 255;
        data[q] = Math.round(r * alpha + bathRGBA[0] * (1 - alpha));
        data[q + 1] = Math.round(g * alpha + bathRGBA[1] * (1 - alpha));
        data[q + 2] = Math.round(b * alpha + bathRGBA[2] * (1 - alpha));
        data[q + 3] = Math.max(a, bathRGBA[3]);
      }
    }
    return data;
  }

  draw(ctx, pxPerMm) {
    const w = Math.max(1, Math.round(this.width * pxPerMm));
    const h = Math.max(1, Math.round(this.height * pxPerMm));
    // Cap live drawing buffer during active ticks for responsiveness; full res when idle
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

  _prepareFastSampler(paper) {
    const colorMap = new Map();
    const absR = [0], absG = [0], absB = [0];
    const tntR = [0], tntG = [0], tntB = [0];
    const lighter = [0];
    const regColor = (css) => {
      if (!css || css === 'clear' || css === 'none') return 0;
      let idx = colorMap.get(css);
      if (idx !== undefined) return idx;
      idx = absR.length;
      colorMap.set(css, idx);
      const [r, g, b, a] = parseColorRGBA(css);
      const af = a / 255;
      const tr = r / 255, tg = g / 255, tb = b / 255;
      const seenR = Math.max(0.004, tr * af + paper[0] * (1 - af));
      const seenG = Math.max(0.004, tg * af + paper[1] * (1 - af));
      const seenB = Math.max(0.004, tb * af + paper[2] * (1 - af));
      absR.push(-Math.log(Math.min(1, seenR / Math.max(paper[0], 0.004))));
      absG.push(-Math.log(Math.min(1, seenG / Math.max(paper[1], 0.004))));
      absB.push(-Math.log(Math.min(1, seenB / Math.max(paper[2], 0.004))));
      tntR.push(tr); tntG.push(tg); tntB.push(tb);
      lighter.push(tr > paper[0] || tg > paper[1] || tb > paper[2] ? 1 : 0);
      return idx;
    };

    const g = this.fvm;
    const W = this.width, H = this.height;
    const tiled = this.tileOn;
    const offset = tiled ? (this.tileOffset ?? null) : null;
    const S = this.species.length;
    const spArr = new Array(S);
    const spCol = new Int32Array(S);
    const spClr = new Uint8Array(S);
    const spCX = new Array(S), spCY = new Array(S), spCId = new Array(S), spCClaim = new Array(S);
    for (let s = 0; s < S; s++) {
      const sp = this.species[s];
      spArr[s] = sp.arr;
      spClr[s] = sp.clear ? 1 : 0;
      spCol[s] = sp.clear ? 0 : regColor(sp.color);
      const list = this.cells.filter((c) => c.speciesId === s);
      const L = list.length;
      const cx = new Float64Array(L), cy = new Float64Array(L);
      const cid = new Int32Array(L), clm = new Uint8Array(L);
      for (let i = 0; i < L; i++) {
        cx[i] = list[i].x; cy[i] = list[i].y;
        cid[i] = list[i].id; clm[i] = list[i].landedAtClaim ? 1 : 0;
      }
      spCX[s] = cx; spCY[s] = cy; spCId[s] = cid; spCClaim[s] = clm;
    }

    const baked = this.baked;
    const bakedCol = new Map();
    if (baked) {
      for (const c of this.cells) if (!c.clear) bakedCol.set(c.id, regColor(c.color));
    }

    const domX0 = g && !tiled && !g.walled ? g.x0 : -W / 2;
    const domX1 = -domX0;
    const domY0 = g && !tiled && !g.walled ? g.y0 : -H / 2;
    const domY1 = -domY0;
    const bgX = 32, bgY = 24;
    const bdx = (domX1 - domX0) / bgX, bdy = (domY1 - domY0) / bgY;

    // Pre-build Voronoi candidate buckets per species so nearest-cell lookup inspects ~1-3 cells
    const vgX = 24, vgY = 18;
    const vdx = (domX1 - domX0) / vgX, vdy = (domY1 - domY0) / vgY;
    const vDiag = Math.hypot(vdx, vdy);
    const spVoro = new Array(S);
    for (let s = 0; s < S; s++) {
      const L = spCX[s].length;
      if (L <= 4) { spVoro[s] = null; continue; }
      const scx = spCX[s], scy = spCY[s];
      const buckets = new Array(vgX * vgY);
      for (let bj = 0; bj < vgY; bj++) {
        const cy = domY0 + (bj + 0.5) * vdy;
        for (let bi = 0; bi < vgX; bi++) {
          const cx = domX0 + (bi + 0.5) * vdx;
          let minD = Infinity;
          const dists = new Float64Array(L);
          for (let i = 0; i < L; i++) {
            const dx = tiled ? wrapX(cx - scx[i], cy - scy[i], W, H, offset) : cx - scx[i];
            const dy = tiled ? wrapY(cx - scx[i], cy - scy[i], W, H, offset) : cy - scy[i];
            const d = Math.hypot(dx, dy);
            dists[i] = d;
            if (d < minD) minD = d;
          }
          const thresh = minD + vDiag;
          const cand = [];
          for (let i = 0; i < L; i++) if (dists[i] <= thresh) cand.push(i);
          buckets[bj * vgX + bi] = Int32Array.from(cand);
        }
      }
      spVoro[s] = buckets;
    }

    const epData = this.epochs.map((ep) => {
      const prims = ep.prims;
      const P = prims.length;
      const pCol = new Int32Array(P);
      const pPassive = new Uint8Array(P);
      const pClear = new Uint8Array(P);
      const pFrozen = new Uint8Array(P);
      const pBox = new Array(P);
      const buckets = Array.from({ length: bgX * bgY }, () => []);
      for (let p = P - 1; p >= 0; p--) {
        const prim = prims[p];
        pCol[p] = prim.clear ? 0 : regColor(prim.color);
        pPassive[p] = prim.passive ? 1 : 0;
        pClear[p] = prim.clear ? 1 : 0;
        pFrozen[p] = prim.cellId > 0 && this.frozenCells.has(prim.cellId) ? 1 : 0;
        let x0, x1, y0, y1;
        if (prim.kind === 'disk' || prim.kind === 'lift') {
          x0 = prim.x - prim.r; x1 = prim.x + prim.r;
          y0 = prim.y - prim.r; y1 = prim.y + prim.r;
        } else if (prim.kind === 'poly') {
          if (!prim._bbox) {
            let ax0 = Infinity, ax1 = -Infinity, ay0 = Infinity, ay1 = -Infinity;
            for (let i = 0; i < prim.pts.length; i += 2) {
              const x = prim.pts[i], y = prim.pts[i + 1];
              if (x < ax0) ax0 = x; if (x > ax1) ax1 = x;
              if (y < ay0) ay0 = y; if (y > ay1) ay1 = y;
            }
            prim._bbox = [ax0, ax1, ay0, ay1];
          }
          [x0, x1, y0, y1] = prim._bbox;
          if (tiled && (!prim._shifts || prim._shiftsKey !== `${offset}:${W}:${H}`)) {
            prim._shiftsKey = `${offset}:${W}:${H}`;
            prim._shifts = latticeShifts(-W / 2 - x1, W / 2 - x0, -H / 2 - y1, H / 2 - y0, W, H, offset);
          }
        } else if (prim.kind === 'evenodd') {
          x0 = Infinity; x1 = -Infinity; y0 = Infinity; y1 = -Infinity;
          for (const loop of prim.loops) {
            for (let i = 0; i < loop.length; i += 2) {
              const x = loop[i], y = loop[i + 1];
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
          }
        } else {
          x0 = 0; x1 = -1; y0 = 0; y1 = -1;
        }
        pBox[p] = [x0, x1, y0, y1];
        const shifts = tiled
          ? (prim.kind === 'poly' ? prim._shifts : latticeShifts(-W / 2 - x1, W / 2 - x0, -H / 2 - y1, H / 2 - y0, W, H, offset))
          : [[0, 0]];
        for (const [sx, sy] of shifts) {
          const i0 = Math.max(0, Math.floor((x0 + sx - domX0) / bdx));
          const i1 = Math.min(bgX - 1, Math.floor((x1 + sx - domX0) / bdx));
          const j0 = Math.max(0, Math.floor((y0 + sy - domY0) / bdy));
          const j1 = Math.min(bgY - 1, Math.floor((y1 + sy - domY0) / bdy));
          for (let bj = j0; bj <= j1; bj++) {
            const row = bj * bgX;
            for (let bi = i0; bi <= i1; bi++) buckets[row + bi].push(p);
          }
        }
      }
      return { ep, pCol, pPassive, pClear, pFrozen, pBox, buckets: buckets.map((b) => Int32Array.from(b)) };
    });

    const nx = g ? g.nx : 0, ny = g ? g.ny : 0, x0 = g ? g.x0 : 0, y0 = g ? g.y0 : 0;
    const hx = g ? g.hx : 1, hy = g ? g.hy : 1;
    const mx = g ? g.mx : 0, my = g ? g.my : 0, mx0 = g ? g.mx0 : 0, my0 = g ? g.my0 : 0;
    const mhx = g ? g.mhx : 1, mhy = g ? g.mhy : 1;
    const epLen = epData.length;
    const hasData = Boolean(g && (epLen || baked));
    const hasPassive = this.cells.some((c) => c.passive);
    const hasFrozen = this.frozenCells.size > 0;

    const samplePoint = (x, y, out) => {
      if (!hasData) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
      const wx = tiled && (x < -W / 2 || x >= W / 2 || y < -H / 2 || y >= H / 2) ? wrapX(x, y, W, H, offset) : x;
      const wy = tiled && (x < -W / 2 || x >= W / 2 || y < -H / 2 || y >= H / 2) ? wrapY(x, y, W, H, offset) : y;

      // Inline _fvmAt
      let fvmGamma = 0, bestS = -1, bestVal = 0;
      if (S > 0) {
        const fx = (wx - x0) / hx - 0.5;
        const fy = (wy - y0) / hy - 0.5;
        const i0 = Math.floor(fx), j0 = Math.floor(fy);
        const a = fx - i0, b = fy - j0;
        const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
        let q00, q10, q01, q11;
        if (i0 >= 0 && i0 < nx - 1 && j0 >= 0 && j0 < ny - 1) {
          q00 = j0 * nx + i0; q10 = q00 + 1; q01 = q00 + nx; q11 = q01 + 1;
        } else if (tiled) {
          q00 = tileCell(j0, i0, nx, ny, offset);
          q10 = tileCell(j0, i0 + 1, nx, ny, offset);
          q01 = tileCell(j0 + 1, i0, nx, ny, offset);
          q11 = tileCell(j0 + 1, i0 + 1, nx, ny, offset);
        } else {
          const ci0 = i0 < 0 ? 0 : i0 >= nx ? nx - 1 : i0;
          const ci1 = i0 + 1 < 0 ? 0 : i0 + 1 >= nx ? nx - 1 : i0 + 1;
          const cj0 = j0 < 0 ? 0 : j0 >= ny ? ny - 1 : j0;
          const cj1 = j0 + 1 < 0 ? 0 : j0 + 1 >= ny ? ny - 1 : j0 + 1;
          q00 = cj0 * nx + ci0; q10 = cj0 * nx + ci1; q01 = cj1 * nx + ci0; q11 = cj1 * nx + ci1;
        }
        for (let s = 0; s < S; s++) {
          const arr = spArr[s];
          const v = arr[q00] * w00 + arr[q10] * w10 + arr[q01] * w01 + arr[q11] * w11;
          fvmGamma += v;
          if (v > bestVal) { bestVal = v; bestS = s; }
        }
      }
      if (!hasPassive && !hasFrozen && fvmGamma <= GAMMA_VIS) { out[0] = 0; out[1] = 0; out[2] = 0; return; }

      // Epoch chain
      let cx = wx, cy = wy;
      let hitCid = 0, hitCol = 0, hitClr = false, hitPassive = false, hitFrozen = false;
      let found = false;
      for (let e = epLen - 1; e >= 0 && !found; e--) {
        const ed = epData[e];
        const ep = ed.ep;
        const ops = ep.postOps;
        for (let k = ops.length - 1; k >= 0; k--) {
          const op = ops[k];
          if (op.kind === 'radialPush') {
            const dx = op.torus ? wrapX(cx - op.cx, cy - op.cy, op.W, op.H, op.offset) : cx - op.cx;
            const dy = op.torus ? wrapY(cx - op.cx, cy - op.cy, op.W, op.H, op.offset) : cy - op.cy;
            const r2 = dx * dx + dy * dy;
            const reach = op.reach ?? Infinity;
            if (Number.isFinite(reach) && r2 >= reach * reach) continue;
            if (r2 <= op.s) { cx = op.cx; cy = op.cy; }
            else if (!Number.isFinite(reach) || r2 <= 0.25 * reach * reach + op.s) {
              const factor = Math.sqrt(1 - op.s / r2);
              cx = (op.torus ? cx - dx : op.cx) + dx * factor;
              cy = (op.torus ? cy - dy : op.cy) + dy * factor;
            } else {
              const rOut = Math.sqrt(r2);
              let r = rOut;
              const halfR = 0.5 * reach;
              for (let it = 0; it < 4; it++) {
                const fade = r <= halfR ? 1 : r >= reach ? 0 : Math.cos(((r - halfR) / halfR) * (Math.PI / 2)) ** 2;
                r -= (r + (Math.sqrt(r * r + op.s) - r) * fade - rOut);
                if (r < 0) { r = 0; break; }
              }
              const factor = r / rOut;
              cx = (op.torus ? cx - dx : op.cx) + dx * factor;
              cy = (op.torus ? cy - dy : op.cy) + dy * factor;
            }
          } else {
            const inv = this._invertPostOp(op, cx, cy);
            cx = inv[0];
            cy = inv[1];
          }
        }
        // Sample bx, by inline
        {
          const fx = (cx - mx0) / mhx - 0.5;
          const fy = (cy - my0) / mhy - 0.5;
          const i0 = Math.floor(fx), j0 = Math.floor(fy);
          const a = fx - i0, b = fy - j0;
          let p0, p1, p2, p3;
          if (i0 >= 0 && i0 < mx - 1 && j0 >= 0 && j0 < my - 1) {
            p0 = j0 * mx + i0; p1 = p0 + 1; p2 = p0 + mx; p3 = p2 + 1;
          } else if (tiled) {
            p0 = tileCell(j0, i0, mx, my, offset);
            p1 = tileCell(j0, i0 + 1, mx, my, offset);
            p2 = tileCell(j0 + 1, i0, mx, my, offset);
            p3 = tileCell(j0 + 1, i0 + 1, mx, my, offset);
          } else {
            const ci0 = i0 < 0 ? 0 : i0 >= mx ? mx - 1 : i0;
            const ci1 = i0 + 1 < 0 ? 0 : i0 + 1 >= mx ? mx - 1 : i0 + 1;
            const cj0 = j0 < 0 ? 0 : j0 >= my ? my - 1 : j0;
            const cj1 = j0 + 1 < 0 ? 0 : j0 + 1 >= my ? my - 1 : j0 + 1;
            p0 = cj0 * mx + ci0; p1 = cj0 * mx + ci1; p2 = cj1 * mx + ci0; p3 = cj1 * mx + ci1;
          }
          const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
          cx += ep.bx[p0] * w00 + ep.bx[p1] * w10 + ep.bx[p2] * w01 + ep.bx[p3] * w11;
          cy += ep.by[p0] * w00 + ep.by[p1] * w10 + ep.by[p2] * w01 + ep.by[p3] * w11;
        }
        if (!ep.prims.length) continue;
        const qx = tiled && (cx < -W / 2 || cx >= W / 2 || cy < -H / 2 || cy >= H / 2) ? wrapX(cx, cy, W, H, offset) : cx;
        const qy = tiled && (cx < -W / 2 || cx >= W / 2 || cy < -H / 2 || cy >= H / 2) ? wrapY(cx, cy, W, H, offset) : cy;
        const bi = Math.max(0, Math.min(bgX - 1, Math.floor((qx - domX0) / bdx)));
        const bj = Math.max(0, Math.min(bgY - 1, Math.floor((qy - domY0) / bdy)));
        const list = ed.buckets[bj * bgX + bi];
        let cutTarget = 0;
        for (let idx = 0; idx < list.length; idx++) {
          const p = list[idx];
          const prim = ep.prims[p];
          let inside = false;
          if (prim.kind === 'disk' || prim.kind === 'lift') {
            const dx = tiled ? wrapX(qx - prim.x, qy - prim.y, W, H, offset) : qx - prim.x;
            const dy = tiled ? wrapY(qx - prim.x, qy - prim.y, W, H, offset) : qy - prim.y;
            inside = dx * dx + dy * dy <= prim.r * prim.r;
          } else if (prim.kind === 'poly') {
            const [bx0, bx1, by0, by1] = ed.pBox[p];
            if (!tiled) {
              inside = cx >= bx0 && cx <= bx1 && cy >= by0 && cy <= by1 && pointInFlatPoly(cx, cy, prim.pts);
            } else {
              for (const [sx, sy] of prim._shifts) {
                const px = qx - sx, py = qy - sy;
                if (px >= bx0 && px <= bx1 && py >= by0 && py <= by1 && pointInFlatPoly(px, py, prim.pts)) {
                  inside = true; break;
                }
              }
            }
          } else if (prim.kind === 'evenodd') {
            let cnt = 0;
            for (const loop of prim.loops) if (pointInFlatPoly(qx, qy, loop)) cnt++;
            inside = (cnt & 1) === 1;
          }
          if (inside) {
            if (prim.kind === 'lift') {
              if (!prim.targetCellId) { hitCid = 0; hitClr = true; found = true; break; }
              cutTarget = prim.targetCellId;
              continue;
            }
            if (cutTarget && prim.cellId === cutTarget) { hitCid = 0; hitClr = true; found = true; break; }
            hitCid = prim.cellId;
            hitCol = ed.pCol[p];
            hitClr = ed.pClear[p] === 1;
            hitPassive = ed.pPassive[p] === 1;
            hitFrozen = ed.pFrozen[p] === 1;
            found = true;
            break;
          }
        }
      }

      if (!found && baked) {
        const bqx = tiled ? wrapX(cx, cy, W, H, offset) : cx;
        const bqy = tiled ? wrapY(cx, cy, W, H, offset) : cy;
        const oi = Math.round((bqx - baked.x0) / baked.hx - 0.5);
        const oj = Math.round((bqy - baked.y0) / baked.hy - 0.5);
        const ii = baked.torus ? mod(oi, baked.mx) : Math.max(0, Math.min(baked.mx - 1, oi));
        const jj = baked.torus ? mod(oj, baked.my) : Math.max(0, Math.min(baked.my - 1, oj));
        const bIdx = jj * baked.mx + ii;
        const cid = baked.cellId[bIdx];
        if (cid > 0) {
          const c = this._cellById(cid);
          if (c) {
            hitCid = cid;
            hitCol = bakedCol.get(cid) ?? 0;
            hitClr = Boolean(c.clear);
            hitPassive = Boolean(c.passive);
            hitFrozen = this.frozenCells.has(cid);
            found = true;
          }
        }
      }

      if (found) {
        if (hitCid <= 0 || hitClr) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
        if (!hitPassive && !hitFrozen && fvmGamma <= GAMMA_VIS) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
        out[0] = hitCid;
        out[1] = hitCol;
        out[2] = fvmGamma > 1 ? fvmGamma : 1;
        return;
      }

      if (fvmGamma > GAMMA_VIS && bestS >= 0 && !spClr[bestS]) {
        const scx = spCX[bestS], scy = spCY[bestS], scid = spCId[bestS], sclm = spCClaim[bestS];
        const vBuckets = spVoro[bestS];
        let bestIdx = -1;
        if (vBuckets) {
          const vbi = Math.max(0, Math.min(vgX - 1, Math.floor((wx - domX0) / vdx)));
          const vbj = Math.max(0, Math.min(vgY - 1, Math.floor((wy - domY0) / vdy)));
          const cand = vBuckets[vbj * vgX + vbi];
          if (cand.length === 1) {
            bestIdx = cand[0];
          } else {
            let bestD2 = Infinity;
            for (let k = 0; k < cand.length; k++) {
              const i = cand[k];
              const dx = tiled ? wrapX(wx - scx[i], wy - scy[i], W, H, offset) : wx - scx[i];
              const dy = tiled ? wrapY(wx - scx[i], wy - scy[i], W, H, offset) : wy - scy[i];
              const d2 = dx * dx + dy * dy;
              if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
            }
          }
        } else {
          const L = scx.length;
          let bestD2 = Infinity;
          for (let i = 0; i < L; i++) {
            const dx = tiled ? wrapX(wx - scx[i], wy - scy[i], W, H, offset) : wx - scx[i];
            const dy = tiled ? wrapY(wx - scx[i], wy - scy[i], W, H, offset) : wy - scy[i];
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) { bestD2 = d2; bestIdx = i; }
          }
        }
        if (bestIdx >= 0 && sclm[bestIdx]) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
        out[0] = bestIdx >= 0 ? scid[bestIdx] : bestS + 1;
        out[1] = spCol[bestS];
        out[2] = fvmGamma;
        return;
      }
      out[0] = 0; out[1] = 0; out[2] = 0;
    };

    return { samplePoint, absR, absG, absB, tntR, tntG, tntB, lighter };
  }

  async printInk(width, height, options = {}, onProgress = () => {}) {
    const o = { ...PRINT_DEFAULTS, ...options };
    const W = this.width, H = this.height;
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height || (w * H) / W));
    const smooth = Math.max(1, Math.round(o.smooth ?? 2));
    const adaptive = smooth > 1 && w * h > 500_000;
    const sw = adaptive ? w : w * smooth;
    const sh = adaptive ? h : h * smooth;
    const sEff = adaptive ? 1 : smooth;
    const paper = parseColorRGBA(o.paper).slice(0, 3).map((v) => v / 255);
    const tiled = this.tileOn;
    const offset = tiled ? (this.tileOffset ?? null) : null;
    const rawNoise = makePeriodicNoise(this.seed ?? 1, W, H, offset, tiled);
    const noise = (() => {
      if (w * h <= 250_000) return rawNoise;
      const N = 512;
      const grid = new Float32Array(N * N);
      for (let j = 0; j < N; j++) {
        const y = ((j + 0.5) / N - 0.5) * H;
        for (let i = 0; i < N; i++) grid[j * N + i] = rawNoise(((i + 0.5) / N - 0.5) * W, y);
      }
      return (x, y) => {
        const fx = ((x + W / 2) / W) * N - 0.5;
        const fy = ((y + H / 2) / H) * N - 0.5;
        let i0 = Math.floor(fx), j0 = Math.floor(fy);
        const a = fx - i0, b = fy - j0;
        let i1 = i0 + 1, j1 = j0 + 1;
        const tap = (ii, jj) => {
          if (tiled) {
            if (ii < 0 || ii >= N || jj < 0 || jj >= N) {
              if (offset === 'brick') ii -= Math.floor(jj / N) * (N >> 1);
              else if (offset === 'halfDrop') jj -= Math.floor(ii / N) * (N >> 1);
            }
            return grid[(((jj % N) + N) % N) * N + (((ii % N) + N) % N)];
          }
          return grid[(((jj % N) + N) % N) * N + (((ii % N) + N) % N)];
        };
        if (i0 >= 0 && i1 < N && j0 >= 0 && j1 < N) {
          const q = j0 * N + i0;
          return (grid[q] * (1 - a) + grid[q + 1] * a) * (1 - b) + (grid[q + N] * (1 - a) + grid[q + N + 1] * a) * b;
        }
        return (tap(i0, j0) * (1 - a) + tap(i1, j0) * a) * (1 - b) + (tap(i0, j1) * (1 - a) + tap(i1, j1) * a) * b;
      };
    })();

    let wave = null, lutOffA = null, lutSin = null, lutGam = null, lutN = 0, invWl = 0;
    let waveFull = null, invWlFull = 0;
    if (o.spanish) {
      wave = spanishWave(sw, sh, o.spanish, tiled ? { offset } : null);
      if (adaptive) waveFull = spanishWave(w * smooth, h * smooth, o.spanish, tiled ? { offset } : null);
      const wl = wave.wavelength;
      const along = Math.max(0, Math.min(1, o.spanish.strength ?? 0.6)) * ((0.95 * wl) / Math.PI);
      const across = Math.max(0, o.spanish.creases ?? 0) * wl * 0.5;
      const sMap = spanishMap({ wavelength: wl, along, across });
      lutN = 1024;
      invWl = 1 / wl;
      if (waveFull) invWlFull = 1 / waveFull.wavelength;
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

    const { samplePoint, absR, absG, absB, tntR, tntG, tntB, lighter } = this._prepareFastSampler(paper);
    const data = new Uint8ClampedArray(w * h * 4);
    const seam = this.seamsDrawn ? this.seam : 0;
    const rimReach = Math.max(0.2, o.rimWidth ?? 1.5);
    const samples = sEff * sEff;
    const mirror = Boolean(o.mirror);
    const dSeam = seam > 0 ? Math.max(1, Math.round((seam * 0.5 * sw) / W)) : 0;
    const dInner = seam > 0 ? Math.max(1, Math.round((seam * 0.15 * sw) / W)) : 0;
    const dRim = o.rim > 0 ? Math.max(1, Math.round((rimReach * 0.6 * sw) / W)) : 0;
    const halo = Math.max(dSeam, dRim, 1);
    const stripRows = Math.max(64, Math.min(h, Math.floor(800_000 / Math.max(1, sw))));
    const maxBufSy = stripRows * sEff + 2 * halo;

    const sCid = new Int32Array(sw * maxBufSy);
    const sCol = new Uint16Array(sw * maxBufSy);
    const sGam = new Float32Array(sw * maxBufSy);
    const sSx = new Float32Array(sw * maxBufSy);
    const sSy = new Float32Array(sw * maxBufSy);
    const sGamS = wave ? new Float32Array(sw * maxBufSy) : null;
    const tmp = new Float64Array(3);
    const invSw = 1 / sw, invSh = 1 / sh;
    const rimBoost = o.rim > 0 ? o.rim * Math.exp(-0.3 / rimReach) : 0;

    const mapSubpixel = (sx, sy, fullW, fullH, wv, iWl, outMeta) => {
      const msx = mirror ? fullW - 1 - sx : sx;
      let bx, by, gammaS = 1;
      if (wv) {
        const px = msx + 0.5, py = sy + 0.5;
        const p = px * wv.ux + py * wv.uy;
        const q = -px * wv.uy + py * wv.ux;
        const u = p * iWl;
        const t = (u - Math.floor(u)) * lutN;
        const i0 = Math.floor(t);
        const f = t - i0;
        const a = p + lutOffA[i0] * (1 - f) + lutOffA[i0 + 1] * f;
        const b = q - (lutSin[i0] * (1 - f) + lutSin[i0 + 1] * f);
        gammaS = Math.max(0.05, lutGam[i0] * (1 - f) + lutGam[i0 + 1] * f);
        bx = a * wv.ux - b * wv.uy;
        by = a * wv.uy + b * wv.ux;
      } else {
        bx = msx + 0.5;
        by = sy + 0.5;
      }
      let tx = (bx / fullW - 0.5) * W;
      let ty = (0.5 - by / fullH) * H;
      if (tiled) {
        const wx = wrapX(tx, ty, W, H, offset);
        const wy = wrapY(tx, ty, W, H, offset);
        tx = wx; ty = wy;
      }
      samplePoint(tx, ty, tmp);
      if (outMeta) { outMeta[0] = tx; outMeta[1] = ty; outMeta[2] = gammaS; }
    };

    const fullSw = w * smooth, fullSh = h * smooth;
    const dSeamFull = seam > 0 ? Math.max(1, Math.round((seam * 0.5 * fullSw) / W)) : 0;
    const dInnerFull = seam > 0 ? Math.max(1, Math.round((seam * 0.15 * fullSw) / W)) : 0;
    const dRimFull = o.rim > 0 ? Math.max(1, Math.round((rimReach * 0.6 * fullSw) / W)) : 0;
    const fullSamples = smooth * smooth;
    const subMeta = new Float64Array(3);

    for (let yStart = 0; yStart < h; yStart += stripRows) {
      const yEnd = Math.min(h, yStart + stripRows);
      const syBase = yStart * sEff - halo;
      const syCount = (yEnd - yStart) * sEff + 2 * halo;
      for (let r = 0; r < syCount; r++) {
        const gsy = syBase + r;
        const syActual = tiled ? mod(gsy, sh) : Math.max(0, Math.min(sh - 1, gsy));
        const brickShift = tiled && offset === 'brick' && (gsy < 0 || gsy >= sh)
          ? -Math.floor(gsy / sh) * (sw >> 1) : 0;
        const rowOff = r * sw;
        for (let sx = 0; sx < sw; sx++) {
          const sxTiled = brickShift ? mod(sx + brickShift, sw) : sx;
          const msx = mirror ? sw - 1 - sxTiled : sxTiled;
          let bx, by, gammaS = 1;
          if (wave) {
            const px = msx + 0.5, py = syActual + 0.5;
            const p = px * wave.ux + py * wave.uy;
            const q = -px * wave.uy + py * wave.ux;
            const u = p * invWl;
            const t = (u - Math.floor(u)) * lutN;
            const i0 = Math.floor(t);
            const f = t - i0;
            const a = p + lutOffA[i0] * (1 - f) + lutOffA[i0 + 1] * f;
            const b = q - (lutSin[i0] * (1 - f) + lutSin[i0 + 1] * f);
            gammaS = Math.max(0.05, lutGam[i0] * (1 - f) + lutGam[i0 + 1] * f);
            bx = a * wave.ux - b * wave.uy;
            by = a * wave.uy + b * wave.ux;
          } else {
            bx = msx + 0.5;
            by = syActual + 0.5;
          }
          let tx = (bx * invSw - 0.5) * W;
          let ty = (0.5 - by * invSh) * H;
          if (tiled && (tx < -W / 2 || tx >= W / 2 || ty < -H / 2 || ty >= H / 2)) {
            const wx = wrapX(tx, ty, W, H, offset);
            const wy = wrapY(tx, ty, W, H, offset);
            tx = wx; ty = wy;
          }
          samplePoint(tx, ty, tmp);
          const idx = rowOff + sx;
          sCid[idx] = tmp[0];
          sCol[idx] = tmp[1];
          sGam[idx] = tmp[2];
          sSx[idx] = tx;
          sSy[idx] = ty;
          if (sGamS) sGamS[idx] = gammaS;
        }
      }

      const nbrCid = (sx, syGlobal, rLocal) => {
        if (sx >= 0 && sx < sw && rLocal >= 0 && rLocal < syCount) return sCid[rLocal * sw + sx];
        if (!tiled) {
          const cx = sx < 0 ? 0 : sx >= sw ? sw - 1 : sx;
          const cy = syGlobal < 0 ? 0 : syGlobal >= sh ? sh - 1 : syGlobal;
          mapSubpixel(cx, cy, sw, sh, wave, invWl, null);
          return tmp[0];
        }
        const [tx, ty] = tileTap(sx, syGlobal, sw, sh, offset);
        const rr = ty - syBase;
        if (rr >= 0 && rr < syCount) return sCid[rr * sw + tx];
        mapSubpixel(tx, ty, sw, sh, wave, invWl, null);
        return tmp[0];
      };

      for (let y = yStart; y < yEnd; y++) {
        for (let x = 0; x < w; x++) {
          if (adaptive) {
            const rLocal = y - syBase;
            const idx = rLocal * sw + x;
            const cid = sCid[idx];
            const nL = nbrCid(x - 1, y, rLocal), nR = nbrCid(x + 1, y, rLocal);
            const nU = nbrCid(x, y - 1, rLocal - 1), nD = nbrCid(x, y + 1, rLocal + 1);
            const edgeDiff = cid !== nL || cid !== nR || cid !== nU || cid !== nD;
            if (edgeDiff) {
              let isRim1 = false, isGap1 = false, isSeamDark1 = false;
              if (cid > 0) {
                if (dRim > 0) {
                  isRim1 = nbrCid(x - dRim, y, rLocal) === 0 || nbrCid(x + dRim, y, rLocal) === 0
                    || nbrCid(x, y - dRim, rLocal - dRim) === 0 || nbrCid(x, y + dRim, rLocal + dRim) === 0;
                }
                if (dSeam > 0) {
                  const s1 = nbrCid(x - dSeam, y, rLocal), s2 = nbrCid(x + dSeam, y, rLocal);
                  const s3 = nbrCid(x, y - dSeam, rLocal - dSeam), s4 = nbrCid(x, y + dSeam, rLocal + dSeam);
                  if ((s1 > 0 && s1 !== cid) || (s2 > 0 && s2 !== cid) || (s3 > 0 && s3 !== cid) || (s4 > 0 && s4 !== cid)) {
                    const i1 = nbrCid(x - dInner, y, rLocal), i3 = nbrCid(x, y - dInner, rLocal - dInner);
                    if ((i1 > 0 && i1 !== cid) || (i3 > 0 && i3 !== cid)) isGap1 = true;
                    else isSeamDark1 = true;
                  }
                }
              }
              let outR = 0, outG = 0, outB = 0;
              for (let sj = 0; sj < smooth; sj++) {
                const syF = y * smooth + sj;
                const ymF = (0.5 - (syF + 0.5) / fullSh) * H;
                for (let sk = 0; sk < smooth; sk++) {
                  const sxF = x * smooth + sk;
                  const xmF = ((sxF + 0.5) / fullSw - 0.5) * W;
                  const fibre = o.grain !== 0 ? 1 + (noise(xmF * 7, ymF * 7) - 0.5) * o.grain * 2 : 1;
                  mapSubpixel(sxF, syF, fullSw, fullSh, waveFull, invWlFull, subMeta);
                  const cF = tmp[0], colF = tmp[1], gF = tmp[2];
                  if (cF === 0 || isGap1) { outR += paper[0] * fibre; outG += paper[1] * fibre; outB += paper[2] * fibre; continue; }
                  let tau = gF > 1 ? gF : 1;
                  if (isSeamDark1 && tau < 1.65) tau = 1.65;
                  const thick = Math.max(0.25, Math.min(4, tau)) * tintOf(tau);
                  const mot = o.mottle !== 0 ? 1 + (noise(subMeta[0], subMeta[1]) - 0.5) * o.mottle * 2 : 1;
                  let s = ((1 - o.paleness) + o.paleness * Math.sqrt(thick)) * mot;
                  if (isRim1) s *= 1 + rimBoost;
                  if (waveFull) s *= Math.sqrt(subMeta[2]);
                  if (lighter[colF]) {
                    const sf = s < 1 ? s : 1;
                    outR += (paper[0] + (tntR[colF] - paper[0]) * sf) * fibre;
                    outG += (paper[1] + (tntG[colF] - paper[1]) * sf) * fibre;
                    outB += (paper[2] + (tntB[colF] - paper[2]) * sf) * fibre;
                  } else {
                    outR += paper[0] * Math.exp(-absR[colF] * s) * fibre;
                    outG += paper[1] * Math.exp(-absG[colF] * s) * fibre;
                    outB += paper[2] * Math.exp(-absB[colF] * s) * fibre;
                  }
                }
              }
              const q = (y * w + x) * 4;
              data[q] = (outR / fullSamples) * 255;
              data[q + 1] = (outG / fullSamples) * 255;
              data[q + 2] = (outB / fullSamples) * 255;
              data[q + 3] = 255;
              continue;
            }
          }
          let outR = 0, outG = 0, outB = 0;
          for (let sj = 0; sj < sEff; sj++) {
            const sy = y * sEff + sj;
            const rLocal = sy - syBase;
            const ym = (0.5 - (sy + 0.5) * invSh) * H;
            const rowOff = rLocal * sw;
            for (let sk = 0; sk < sEff; sk++) {
              const sx = x * sEff + sk;
              const xm = ((sx + 0.5) * invSw - 0.5) * W;
              const fibre = o.grain !== 0 ? 1 + (noise(xm * 7, ym * 7) - 0.5) * o.grain * 2 : 1;
              const idx = rowOff + sx;
              const cid = sCid[idx];
              if (cid === 0) {
                outR += paper[0] * fibre;
                outG += paper[1] * fibre;
                outB += paper[2] * fibre;
                continue;
              }
              let tau = sGam[idx] > 1 ? sGam[idx] : 1;
              let isGap = false;
              if (dSeam > 0) {
                const n1 = nbrCid(sx - dSeam, sy, rLocal);
                const n2 = nbrCid(sx + dSeam, sy, rLocal);
                const n3 = nbrCid(sx, sy - dSeam, rLocal - dSeam);
                const n4 = nbrCid(sx, sy + dSeam, rLocal + dSeam);
                const diff = (n1 > 0 && n1 !== cid) || (n2 > 0 && n2 !== cid)
                  || (n3 > 0 && n3 !== cid) || (n4 > 0 && n4 !== cid);
                if (diff) {
                  const i1 = nbrCid(sx - dInner, sy, rLocal);
                  const i3 = nbrCid(sx, sy - dInner, rLocal - dInner);
                  if ((i1 > 0 && i1 !== cid) || (i3 > 0 && i3 !== cid)) isGap = true;
                  else if (tau < 1.65) tau = 1.65;
                }
              }
              if (isGap) {
                outR += paper[0] * fibre;
                outG += paper[1] * fibre;
                outB += paper[2] * fibre;
                continue;
              }
              const colIdx = sCol[idx];
              const thick = Math.max(0.25, Math.min(4, tau)) * tintOf(tau);
              const mot = o.mottle !== 0 ? 1 + (noise(sSx[idx], sSy[idx]) - 0.5) * o.mottle * 2 : 1;
              let s = ((1 - o.paleness) + o.paleness * Math.sqrt(thick)) * mot;
              if (dRim > 0) {
                const edge = nbrCid(sx - dRim, sy, rLocal) === 0 || nbrCid(sx + dRim, sy, rLocal) === 0
                  || nbrCid(sx, sy - dRim, rLocal - dRim) === 0 || nbrCid(sx, sy + dRim, rLocal + dRim) === 0;
                if (edge) s *= 1 + rimBoost;
              }
              if (sGamS) s *= Math.sqrt(sGamS[idx]);
              if (lighter[colIdx]) {
                const sf = s < 1 ? s : 1;
                outR += (paper[0] + (tntR[colIdx] - paper[0]) * sf) * fibre;
                outG += (paper[1] + (tntG[colIdx] - paper[1]) * sf) * fibre;
                outB += (paper[2] + (tntB[colIdx] - paper[2]) * sf) * fibre;
              } else {
                outR += paper[0] * Math.exp(-absR[colIdx] * s) * fibre;
                outG += paper[1] * Math.exp(-absG[colIdx] * s) * fibre;
                outB += paper[2] * Math.exp(-absB[colIdx] * s) * fibre;
              }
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
