// Wake: Film, plus a bath that keeps moving. Tools push momentum into a 2D flow on a coarse grid:
//     w_t + u.grad w = nu lap w - friction w + curl(force),   u from w by a streamfunction
// Viscosity sets how long the flow lasts, so a thick bath loses it almost at once and a thin one
// coasts on after the tool stops. Past a Reynolds number of about 40, each tine also pushes from
// side to side at the rate a cylinder sheds vortices, which leaves a wobbling wake.
import { Film } from './film.js';
import { fft2, sinePlan } from './dst.js';
import { wrapX, wrapY, doubled, tileCell } from './tile.js';
import { thickness, squeezedColour, WEAVE_POINTS } from './engine.js';
import { PIN_CAP_EPS, implicitPinDrag, computePinAlphas, computePinBetas } from './pincap.js';
import {
  analyzeObstacleMask, buildObstacleSolver, greenPeriodicLookup,
  greenWalledLookup, rasterizeFrozenPolys, pushOutOfFrozenPolys,
} from './obstacles.js';

const CELL = 7; // mm
// Without walls or a tile the bath goes on past the page (as Film's MARGIN), so its flow does too: a whorl
// carries on off the page instead of flattening against its edge (row 82). The grid's own edge, this far
// out, still holds the flow.
const FLOW_MARGIN = 250; // mm
// The next length the sine transforms do cheaply: no prime factor above 7 (dst.js costs n × its factors).
const smooth = (n) => { for (;; n++) { let m = n; for (const p of [2, 3, 5, 7]) while (m % p === 0) m /= p; if (m === 1) return n; } };
const DEPTH = 15; // mm of bath. Friction from the tank floor is about viscosity / depth^2.
const LEAST_FRICTION = 0.25; // per second, so that even a very thin bath calms down
const CALM = 0.4; // mm/s. Below this the flow is too slow to see, and stops.
const LONGEST_COAST = 25; // seconds
const DRAG = 1; // how much of a tine's drag goes into the bath
const SHED_AT = 40; // Reynolds number where a wake starts to wobble
const SHED_FULL = 240; // and where the wobble reaches full strength
const STROUHAL = 0.2;
const MOST_SIDEWAYS = 0.6;
const TOOL_GRIP = 0.6; // per second: how fast stir, vortex, jiggle, wriggle and air set the bath moving
const FEEDS_FLOW = new Set(['stir', 'vortex', 'jiggle', 'wriggle', 'air']);
const mod = (i, n) => ((i % n) + n) % n;
const WIDEST_DRAG = 40; // mm. The closed-form tine drag is for thick baths, where it stays local.
const BODY_REACH = 13; // a wide tine's pull reaches 12 half-widths
const CHUNK = 128; // points to a box when skipping outlines far from a tine
const WORKER_VERTICES = 4000;
const WHILE_MOVING_PX = 0.5; // how far a thinned outline may stray from the real one
const AT_REST_PX = 0.2;

// One worker for the page. A frame from a tank that has since gone is ignored.
let worker;
let inFlight = false;
let onFrame = null;
function start() {
  if (worker !== undefined) return worker;
  worker = null;
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  try {
    worker = new Worker(new URL('./drawworker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      inFlight = false;
      onFrame?.(data);
    };
    worker.onerror = () => { worker = null; inFlight = false; };
  } catch {
    worker = null;
  }
  return worker;
}

const boxesOf = new WeakMap(); // kept apart from the outlines so that saved tanks don't carry them

const hitsTiled = (b0, b1, b2, b3, x0, x1, y0, y1, W, H, offset) => {
  if (offset === 'brick') {
    for (let j = Math.ceil((y0 - b3) / H); j <= Math.floor((y1 - b2) / H); j++) {
      const o = (j * W) / 2;
      if (Math.ceil((x0 - b1 - o) / W) <= Math.floor((x1 - b0 - o) / W)) return true;
    }
    return false;
  }
  if (offset === 'halfDrop') {
    for (let i = Math.ceil((x0 - b1) / W); i <= Math.floor((x1 - b0) / W); i++) {
      const o = (i * H) / 2;
      if (Math.ceil((y0 - b3 - o) / H) <= Math.floor((y1 - b2 - o) / H)) return true;
    }
    return false;
  }
  return Math.ceil((x0 - b1) / W) <= Math.floor((x1 - b0) / W)
    && Math.ceil((y0 - b3) / H) <= Math.floor((y1 - b2) / H);
};

export class Wake extends Film {
  constructor(options = {}) {
    super(options);
    // Keep `vorticity` enumerable for saveState()/tests while supporting adaptive half-res coasting under the hood.
    Object.defineProperty(this, 'vorticity', {
      enumerable: true,
      configurable: true,
      get: () => {
        if (this._coarseFlow) this._promoteToFull();
        return this._vortFull;
      },
      set: (v) => {
        this._vortFull = v;
        this._coarseFlow = false;
        this._lowHighModeTicks = 0;
        this._maxVort = undefined;
      },
    });
  }

  reset() {
    super.reset();
    this._vortFull = undefined;
    this._vortCoarse = null;
    this._coarseFlow = false;
    this._lowHighModeTicks = 0;
    this._maxVort = undefined;
  }

  // Wake renders off-thread via drawworker thinning, so it keeps a larger budget and finer ribbons.
  get detailBudget() { return this.pointBudget ?? 60000; }

  get thinnestCut() { return 0.15; }

  get flowCell() { return this.flowTuning?.cell ?? CELL; }

  // Changing the grid keeps the flow by resampling it. The other settings apply from the next tick.
  setFlow(options) {
    const was = this.flowCell;
    const old = this.vorticity ? this._flowGrid : null;
    super.setFlow(options);
    if (old && this.flowCell !== was) this.vorticity = this._resampled(this.vorticity, old);
    this._fg = null;
    this._coarseFlow = false;
    this._lowHighModeTicks = 0;
    this._maxVort = undefined;
    return this;
  }

  _resampleGrid(w, old, g, out = new Float64Array(g.nx * g.ny)) {
    const tiled = old.tiled ?? this.tileOn;
    const off = old.offset ?? (tiled ? this.tileOffset : null);
    for (let y = 0; y < g.ny; y++) {
      const ry = (g.y0 + (y + 0.5) * g.hy - old.y0) / old.hy - 0.5;
      const fy = tiled ? ry : Math.max(0, Math.min(old.ny - 1.000001, ry));
      const j = Math.floor(fy);
      const c = fy - j;
      for (let x = 0; x < g.nx; x++) {
        const rx = (g.x0 + (x + 0.5) * g.hx - old.x0) / old.hx - 0.5;
        const fx = tiled ? rx : Math.max(0, Math.min(old.nx - 1.000001, rx));
        const i = Math.floor(fx);
        const a = fx - i;
        const p = tileCell(j, i, old.nx, old.ny, off), q = tileCell(j, i + 1, old.nx, old.ny, off);
        const r = tileCell(j + 1, i, old.nx, old.ny, off), t = tileCell(j + 1, i + 1, old.nx, old.ny, off);
        out[y * g.nx + x] = (w[p] * (1 - a) + w[q] * a) * (1 - c) + (w[r] * (1 - a) + w[t] * a) * c;
      }
    }
    return out;
  }

  // The vorticity of one grid read at the cell centres of another, so a change of grid keeps the flow.
  _resampled(w, old) {
    return this._resampleGrid(w, old, this._gridFor(this.flowCell));
  }

  _promoteToFull() {
    if (!this._coarseFlow) return;
    const fullG = this._flowGrid;
    if (fullG.half && this._vortCoarse) {
      if (this._vortFull?.length !== fullG.nx * fullG.ny) this._vortFull = new Float64Array(fullG.nx * fullG.ny);
      this._resampleGrid(this._vortCoarse, fullG.half, fullG, this._vortFull);
    }
    this._coarseFlow = false;
    this._lowHighModeTicks = 0;
  }

  // The flow grid: the page, or with no walls and no tile the page and FLOW_MARGIN round it.
  get _flowPadded() { return !this.tileOn && !this.wallsOn; }

  _gridFor(cell) {
    if (this._flowPadded) {
      const W = this.width + 2 * FLOW_MARGIN, H = this.height + 2 * FLOW_MARGIN;
      const nx = smooth(Math.max(2, Math.round(W / cell))), ny = smooth(Math.max(2, Math.round(H / cell)));
      return { nx, ny, hx: W / nx, hy: H / ny, x0: -W / 2, y0: -H / 2, W, H };
    }
    let nx = Math.max(2, Math.round(this.width / cell));
    let ny = Math.max(2, Math.round(this.height / cell));
    if (this.tileOn) {
      // Keep tiled FFT lengths 7-smooth while preserving even parity for half-tile offset shifts.
      nx = this.tileOffset === 'brick' ? 2 * smooth(Math.max(1, Math.round(nx / 2))) : smooth(nx);
      ny = this.tileOffset === 'halfDrop' ? 2 * smooth(Math.max(1, Math.round(ny / 2))) : smooth(ny);
    }
    return { nx, ny, hx: this.width / nx, hy: this.height / ny, x0: -this.width / 2, y0: -this.height / 2, W: this.width, H: this.height };
  }

  _buildGrid({ tiled, offset, padded, nx, ny, hx, hy, x0, y0, W, H }) {
    const lambda = new Float64Array(nx * ny);
    for (let l = 0; l < ny; l++) {
      for (let k = 0; k < nx; k++) {
        // Walls allow sine waves, which fit half a wave in the tank. A tile allows whole waves, both ways.
        lambda[l * nx + k] = tiled
          ? (2 * Math.PI * (k < nx / 2 ? k : k - nx) / W) ** 2 + (2 * Math.PI * (l < ny / 2 ? l : l - ny) / H) ** 2
          : (Math.PI * (k + 1) / W) ** 2 + (Math.PI * (l + 1) / H) ** 2;
      }
    }
    const size = nx * ny;
    return {
      tiled, offset, padded, nx, ny, hx, hy, x0, y0, W, H,
      lambda, px: sinePlan(nx), py: sinePlan(ny),
      a: new Float64Array(size), b: new Float64Array(size),
      psi: new Float64Array(size), ux: new Float64Array(size), uy: new Float64Array(size), next: new Float64Array(size),
    };
  }

  get _flowGrid() {
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const padded = this._flowPadded;
    if (this._fg?.tiled === tiled && this._fg.offset === offset && this._fg.padded === padded) return this._fg;
    const dims = this._gridFor(this.flowCell);
    this._fg = this._buildGrid({ tiled, offset, padded, ...dims });
    this._coarseFlow = false;
    this._lowHighModeTicks = 0;
    this._maxVort = undefined;
    return this._fg;
  }

  _halfGridFor(g) {
    if (g.half !== undefined) return g.half;
    if (g.nx < 48 || g.ny < 48) { g.half = null; return null; }
    const nx = g.offset === 'brick' ? 2 * smooth(Math.max(8, Math.round(g.nx / 4))) : smooth(Math.max(16, Math.round(g.nx / 2)));
    const ny = g.offset === 'halfDrop' ? 2 * smooth(Math.max(8, Math.round(g.ny / 4))) : smooth(Math.max(16, Math.round(g.ny / 2)));
    g.half = this._buildGrid({ tiled: g.tiled, offset: g.offset, padded: g.padded, nx, ny, hx: g.W / nx, hy: g.H / ny, x0: g.x0, y0: g.y0, W: g.W, H: g.H });
    return g.half;
  }

  // Sine transforms along x then y, which make the vorticity zero at the walls.
  _forward(g, from, to) {
    const { nx, ny, px, py, a } = g;
    for (let y = 0; y < ny; y++) px.forward(from, y * nx, 1, a, y * nx, 1);
    for (let k = 0; k < nx; k++) py.forward(a, k, nx, to, k, nx);
  }

  _inverse(g, from, to) {
    const { nx, ny, px, py, a } = g;
    for (let k = 0; k < nx; k++) py.inverse(from, k, nx, a, k, nx);
    for (let y = 0; y < ny; y++) px.inverse(a, y * nx, 1, to, y * nx, 1);
  }

  _solvePoisson(g, srcW) {
    const { tiled, offset, nx, ny, W, H } = g;
    const out = new Float64Array(nx * ny);
    if (!tiled) {
      const { b, lambda } = g;
      this._forward(g, srcW, b);
      for (let i = 0; i < b.length; i++) b[i] /= lambda[i];
      this._inverse(g, b, out);
      return out;
    }
    if (!offset) {
      const { lambda, a, b } = g;
      const size = nx * ny;
      const invSize = 1 / size;
      b.set(srcW);
      a.fill(0);
      fft2(b, a, nx, ny);
      for (let i = 0; i < size; i++) {
        const lam = lambda[i];
        if (lam === 0) { b[i] = 0; a[i] = 0; }
        else { b[i] *= invSize / lam; a[i] *= invSize / lam; }
      }
      fft2(b, a, nx, ny, true);
      out.set(b);
      return out;
    }
    const [wide, tall] = doubled(offset);
    const fx = nx * wide, fy = ny * tall, size = fx * fy;
    if (!g.big) {
      const lambda = new Float64Array(size);
      for (let l = 0; l < fy; l++) {
        for (let k = 0; k < fx; k++) {
          lambda[l * fx + k] = (2 * Math.PI * (k < fx / 2 ? k : k - fx) / (W * wide)) ** 2
            + (2 * Math.PI * (l < fy / 2 ? l : l - fy) / (H * tall)) ** 2;
        }
      }
      g.big = { lambda, re: new Float64Array(size), im: new Float64Array(size) };
    }
    const { lambda, re, im } = g.big;
    const invSize = 1 / size;
    for (let l = 0; l < fy; l++) for (let k = 0; k < fx; k++) re[l * fx + k] = srcW[tileCell(l, k, nx, ny, offset)];
    im.fill(0);
    fft2(re, im, fx, fy);
    for (let i = 0; i < size; i++) {
      const lam = lambda[i];
      if (lam === 0) { re[i] = 0; im[i] = 0; }
      else { re[i] *= invSize / lam; im[i] *= invSize / lam; }
    }
    fft2(re, im, fx, fy, true);
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) out[y * nx + x] = re[y * fx + x];
    return out;
  }

  _ensureFlowObstacles(g) {
    const entries = this._frozenEntries();
    if (!entries.length) return null;
    const { tiled, offset, padded, nx, ny, hx, hy, x0, y0, W, H } = g;
    const walled = !tiled;
    const key = `${this._freezeEpoch}|${tiled ? 1 : 0}|${offset ?? ''}|${padded ? 1 : 0}|${nx}x${ny}`;
    if (this._flowObsCache?.key === key) return this._flowObsCache;
    let greenFn;
    if (!tiled) {
      const fx = 2 * nx, fy = 2 * ny, fsz = fx * fy;
      const gre = new Float64Array(fsz), gim = new Float64Array(fsz);
      for (let l = 1; l <= ny; l++) {
        for (let k = 1; k <= nx; k++) {
          const v = 1 / (((Math.PI * k / W) ** 2 + (Math.PI * l / H) ** 2) * fsz);
          const km = fx - k, lm = fy - l;
          gre[l * fx + k] = v;
          if (km < fx && lm < fy) gre[lm * fx + km] = v;
          if (k < nx && km < fx) gre[l * fx + km] = v;
          if (l < ny && lm < fy) gre[lm * fx + k] = v;
        }
      }
      fft2(gre, gim, fx, fy);
      greenFn = greenWalledLookup(gre, fx, fy);
    } else if (!offset) {
      const size = nx * ny;
      const re = new Float64Array(size), im = new Float64Array(size);
      for (let l = 0; l < ny; l++) {
        for (let k = 0; k < nx; k++) {
          const la = g.lambda[l * nx + k];
          re[l * nx + k] = la > 0 ? 1 / (la * size) : 0;
        }
      }
      fft2(re, im, nx, ny, true);
      greenFn = greenPeriodicLookup(re, nx, ny);
    } else {
      const [wide, tall] = doubled(offset);
      const fx = nx * wide, fy = ny * tall, size = fx * fy;
      if (!g.big) {
        const lambda = new Float64Array(size);
        for (let l = 0; l < fy; l++) {
          for (let k = 0; k < fx; k++) {
            lambda[l * fx + k] = (2 * Math.PI * (k < fx / 2 ? k : k - fx) / (W * wide)) ** 2
              + (2 * Math.PI * (l < fy / 2 ? l : l - fy) / (H * tall)) ** 2;
          }
        }
        g.big = { lambda, re: new Float64Array(size), im: new Float64Array(size) };
      }
      const { lambda } = g.big;
      const re = new Float64Array(size), im = new Float64Array(size);
      re[0] = 1;
      if (offset === 'brick') re[ny * fx + (nx >> 1)] = 1;
      else if (offset === 'halfDrop') re[(ny >> 1) * fx + nx] = 1;
      fft2(re, im, fx, fy);
      const invSize = 1 / size;
      for (let i = 0; i < size; i++) {
        const la = lambda[i];
        if (la === 0) { re[i] = 0; im[i] = 0; }
        else { re[i] *= invSize / la; im[i] *= invSize / la; }
      }
      fft2(re, im, fx, fy, true);
      greenFn = greenPeriodicLookup(re, fx, fy);
    }
    const mask = rasterizeFrozenPolys(entries.map((e) => e.poly), {
      x0, y0, hx, hy, nx, ny, tiled, offset, W: this.width, H: this.height,
    });
    const an = analyzeObstacleMask(mask, nx, ny, { tiled, offset, walled });
    const obs = buildObstacleSolver(an, greenFn, { maxDense: 2048 });
    this._flowObsCache = {
      key,
      g: { nx, ny, hx, hy, x0, y0, tiled, offset, walled },
      obs,
      solveG: (srcW) => this._solvePoisson(g, srcW),
      entries,
    };
    return this._flowObsCache;
  }

  _obstacleContext() {
    return this._ensureFlowObstacles(this._flowGrid);
  }

  // Thin baths drag less widely. The rest of what a tine does there goes into the flow.
  rake(options) {
    const op = super.rake(options);
    if (op) {
      op.D = options.D ?? 10;
      op.width = options.width ?? 0;
      // Continuous drag-reach cap through width = 0 (no discontinuity between 0 and 0.1 mm, A-2).
      const maxL = Math.min(WIDEST_DRAG, 18 + (WIDEST_DRAG - 18) * Math.min(1, op.width / 12));
      op.L = Math.min(op.L, maxL);
      op.shedPhases = op.offs.map(() => this.random() * 2 * Math.PI);
    }
    return op;
  }

  _sampleFlowVel(x, y, out) {
    const g = this._coarseFlow ? this._flowGrid.half : this._flowGrid;
    if (!g?.ux || !this.flowing) { out[0] = 0; out[1] = 0; return; }
    const fx = (x - g.x0) / g.hx - 0.5;
    const fy = (y - g.y0) / g.hy - 0.5;
    const i0 = g.tiled ? Math.floor(fx) : Math.max(0, Math.min(g.nx - 2, Math.floor(fx)));
    const j0 = g.tiled ? Math.floor(fy) : Math.max(0, Math.min(g.ny - 2, Math.floor(fy)));
    const a = g.tiled ? fx - i0 : Math.max(0, Math.min(1, fx - i0));
    const c = g.tiled ? fy - j0 : Math.max(0, Math.min(1, fy - j0));
    const T = (yy, xx) => (g.tiled
      ? tileCell(yy, xx, g.nx, g.ny, g.offset)
      : Math.max(0, Math.min(g.ny - 1, yy)) * g.nx + Math.max(0, Math.min(g.nx - 1, xx)));
    const q00 = T(j0, i0), q10 = T(j0, i0 + 1), q01 = T(j0 + 1, i0), q11 = T(j0 + 1, i0 + 1);
    const w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
    out[0] = g.ux[q00] * w00 + g.ux[q10] * w10 + g.ux[q01] * w01 + g.ux[q11] * w11;
    out[1] = g.uy[q00] * w00 + g.uy[q10] * w10 + g.uy[q01] * w01 + g.uy[q11] * w11;
  }

  _advanceRake(op, dt) {
    if (this.flowTuning?.jet) {
      const from = op.dist;
      const done = super._advanceRake(op, dt);
      const moved = op.dist - from;
      // A fine comb handled by the analytical zero-net-flux comb shear (_combShear) should not also
      // inject hundreds of unscreened point-tine impulses into the bath vorticity solver.
      if (moved > 0 && !op.shear) {
        const U = moved / dt;
        const dNeedle = Math.min(op.D * 0.7, 7.0);
        const dWake = Math.max(op.width, dNeedle);
        const Re = (U * dWake) / this.viscosity;
        const drag = (this.flowTuning?.push ?? DRAG) * (1 + 10 / Math.max(Re, 0.1) ** (2 / 3));
        const sideways = MOST_SIDEWAYS * Math.max(0, Math.min(1, (Re - SHED_AT) / (SHED_FULL - SHED_AT)));
        const size = 0.5 * U * U * dWake;
        op.offs.forEach((off, i) => {
          const [ax, ay] = this._rakePoint(op, from, off);
          const [bx, by] = this._rakePoint(op, op.dist, off);
          const len = Math.hypot(bx - ax, by - ay) || 1;
          const tx = (bx - ax) / len;
          const ty = (by - ay) / len;
          const push = size * drag;
          op.shedPhases[i] += 2 * Math.PI * STROUHAL * (moved / dWake);
          const side = size * sideways * Math.sin(op.shedPhases[i]);
          if (!this._frozenEntries().length || !this._isPointFrozenPoly(bx, by)) {
            (this._push ??= []).push([bx, by, tx * push - ty * side, ty * push + tx * side, dWake]);
          }
        });
      }
      return done;
    }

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
    const moved = next - op.dist;
    if (moved > 0) {
      const pieces = op.waveAmp ? Math.max(1, Math.ceil((moved * WEAVE_POINTS) / op.waveLength)) : 1;
      const dtPiece = dt / pieces;
      const dNeedle = Math.min(op.D * 0.7, 7.0);
      const dWake = Math.max(op.width, dNeedle);
      const hasPull = op.width / 2 <= op.L;
      op.shedPhases ??= op.offs.map(() => this.random() * 2 * Math.PI);
      const opSeq = (this._rakeOpSeq = (this._rakeOpSeq ?? 0) + 1);
      const segs = (this._rakeTickItems ??= []);
      for (let k = 0; k < pieces; k++) {
        const from = op.dist + (moved * k) / pieces;
        const to = op.dist + (moved * (k + 1)) / pieces;
        for (let toothIdx = 0; toothIdx < op.offs.length; toothIdx++) {
          const off = op.offs[toothIdx];
          const [bx, by] = this._rakePoint(op, from, off);
          const [ex, ey] = this._rakePoint(op, to, off);
          const len = Math.hypot(ex - bx, ey - by);
          if (len < 1e-9) continue;
          segs.push({
            op, opKey: `${opSeq}_${toothIdx}`, toothIdx, pieceIdx: k, pieces,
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
    if (!this._rakeTickItems?.length) return;
    const items = this._rakeTickItems.splice(0, this._rakeTickItems.length);
    if (this._coarseFlow) this._promoteToFull();
    const g = this._flowGrid;
    const geom = { tiled: this.tileOn, offset: this.tileOffset, walls: this.wallsOn, width: this.width, height: this.height };
    const sampleVel = (x, y, out) => this._sampleFlowVel(x, y, out);
    computePinAlphas(items, sampleVel, geom, PIN_CAP_EPS);

    this._near = null;
    this._nearBody = null;
    const prevSweep = this._inTineSweep;
    this._inTineSweep = true;
    const hasFrozen = this._frozenEntries().length > 0;
    try {
      for (const s of items) {
        if (s.hasPull && s.alpha > 1e-6) {
          this._tineScale = s.alpha;
          this._tine(s.bx, s.by, s.ex, s.ey, s.L);
        }
        if (s.width > 0 && s.bodyScale > 1e-6) {
          this._tineScale = s.bodyScale;
          this._tineBody(s.bx, s.by, s.ex, s.ey, s.width / 2, s.hasPull ? s.L : 0);
        }
      }
    } finally {
      this._tineScale = 1;
      this._inTineSweep = prevSweep;
      this._near = null;
      this._nearBody = null;
    }

    if (hasFrozen && !this._skipRakeDeflect) {
      const tiled = this.tileOn, off = this.tileOffset, W = this.width, H = this.height;
      const bVel = [0, 0];
      this._deflectToolGrid((px, py, out) => {
        let x = px, y = py;
        for (const sg of items) {
          const len = Math.hypot(sg.ex - sg.bx, sg.ey - sg.by);
          if (len < 1e-9) continue;
          const nx = sg.tx, ny = sg.ty;
          if (sg.hasPull && sg.alpha > 1e-6) {
            const rpts = Math.max(1, Math.ceil(len / sg.L));
            const tU = len / rpts;
            const reach2 = (6 * sg.L + tU) * (6 * sg.L + tU);
            for (let k = 0; k < rpts; k++) {
              const bx = sg.bx + nx * tU * k, by = sg.by + ny * tU * k;
              const ex = bx + nx * tU, ey = by + ny * tU;
              const dxB = tiled ? wrapX(bx - x, by - y, W, H, off) : bx - x;
              const dyB = tiled ? wrapY(bx - x, by - y, W, H, off) : by - y;
              const r2 = dxB * dxB + dyB * dyB;
              if (r2 > reach2 || r2 < 1e-18) continue;
              const r = Math.sqrt(r2);
              const dxE = dxB + (ex - bx), dyE = dyB + (ey - by);
              const s = Math.max(Math.hypot(dxE, dyE), 1e-9);
              const txB = dxB * nx + dyB * ny, txE = dxE * nx + dyE * ny;
              const ty = dxB * ny - dyB * nx;
              const denR = Math.exp(r / sg.L) * r * sg.L * 2;
              const denS = Math.exp(s / sg.L) * s * sg.L * 2;
              const inx = ((r * sg.L - ty * ty) * tU) / denR + ((s * sg.L - ty * ty) * tU) / denS;
              const iny = (txB * ty * tU) / denR + (txE * ty * tU) / denS;
              x += sg.alpha * (inx * nx + iny * ny);
              y += sg.alpha * (inx * ny - iny * nx);
            }
          }
          if (sg.width > 0 && sg.bodyScale > 1e-6) {
            const a = sg.width / 2, a2 = a * a, farBody = a * 12, nearBody = a * 6, bodyL = sg.hasPull ? sg.L : 0;
            const steps = Math.max(1, Math.ceil(len / a));
            const ds = len / steps;
            for (let k = 0; k < steps; k++) {
              const cx = sg.bx + nx * ds * (k + 0.5), cy = sg.by + ny * ds * (k + 0.5);
              const rx = tiled ? wrapX(x - cx, y - cy, W, H, off) : x - cx;
              const ry = tiled ? wrapY(x - cx, y - cy, W, H, off) : y - cy;
              if (this._evalTineBodyVel(rx, ry, nx, ny, a2, nearBody, farBody, bodyL, bVel)) {
                x += sg.bodyScale * ds * bVel[0];
                y += sg.bodyScale * ds * bVel[1];
              }
            }
          }
        }
        out[0] = x - px;
        out[1] = y - py;
      });
    }

    const pushScale = this.flowTuning?.push ?? DRAG;
    if (pushScale > 0) {
      const sigmaMin = Math.max(g.hx, g.hy);
      for (const sg of items) {
        if (hasFrozen && this._isPointFrozenPoly(sg.ex, sg.ey)) continue;
        const sigma = Math.max(sg.dWake, sigmaMin);
        const drag = implicitPinDrag({
          U: sg.U, ut: sg.ut, dWake: sg.dWake, viscosity: this.viscosity,
          pushScale, sigma, dt: sg.dtPiece,
          sidewaysMax: MOST_SIDEWAYS, shedAt: SHED_AT, shedFull: SHED_FULL, strouhal: STROUHAL,
          shedPhase: sg.op.shedPhases[sg.toothIdx],
        });
        sg.op.shedPhases[sg.toothIdx] = drag.nextShedPhase;
        const fx = sg.tx * drag.Fn - sg.ty * drag.side;
        const fy = sg.ty * drag.Fn + sg.tx * drag.side;
        (this._push ??= []).push([sg.ex, sg.ey, fx, fy, sg.dWake, sg.dtPiece, sg.U, sg.L, sg.width * 0.5, sg.tx, sg.ty]);
      }
    }
  }

  // Chunk bounding-box skipping: runs far from a tine's reach are skipped, including across
  // periodic tile images (tileOn) and inside walls (wallsOn).
  _boxes(poly) {
    const known = boxesOf.get(poly);
    if (known && known.xy === poly.xy && known.n === poly.n && known.moved === this._moved) return known.boxes;
    const boxes = new Float64Array(Math.ceil(poly.n / CHUNK) * 4);
    for (let c = 0; c < boxes.length / 4; c++) this._box(poly, boxes, c);
    boxesOf.set(poly, { boxes, xy: poly.xy, n: poly.n, moved: this._moved });
    return boxes;
  }

  _box(poly, boxes, c) {
    const { xy, n } = poly;
    let left = Infinity, right = -Infinity, low = Infinity, high = -Infinity;
    for (let i = c * CHUNK, end = Math.min(n, (c + 1) * CHUNK) * 2; i * 2 < end; i++) {
      const x = xy[i * 2], y = xy[i * 2 + 1];
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < low) low = y;
      if (y > high) high = y;
    }
    boxes[c * 4] = left; boxes[c * 4 + 1] = right; boxes[c * 4 + 2] = low; boxes[c * 4 + 3] = high;
  }

  _within(bx, by, ex, ey, reach, run) {
    this._region = [Math.min(bx, ex) - reach, Math.max(bx, ex) + reach, Math.min(by, ey) - reach, Math.max(by, ey) + reach];
    try { return run(); } finally { this._region = null; }
  }

  _tine(bx, by, ex, ey, L) {
    return this._within(bx, by, ex, ey, 7 * L + 1, () => super._tine(bx, by, ex, ey, L));
  }

  _tineBody(bx, by, ex, ey, a, L = 0) {
    return this._within(bx, by, ex, ey, BODY_REACH * a + 1, () => super._tineBody(bx, by, ex, ey, a, L));
  }

  // A tool's own motion, read at every point of the flow grid, sets the bath turning with it.
  _map(f, options) {
    if (this._feeding && !this._inObstacleCorr) {
      const g = this._flowGrid;
      const { nx, ny, hx, hy } = g;
      const moveX = g.moveX ??= new Float64Array(nx * ny);
      const moveY = g.moveY ??= new Float64Array(nx * ny);
      const out = [0, 0];
      for (let y = 0; y < ny; y++) {
        const py = g.y0 + (y + 0.5) * hy;
        for (let x = 0; x < nx; x++) {
          const px = g.x0 + (x + 0.5) * hx;
          f(px, py, out);
          moveX[y * nx + x] += out[0] - px;
          moveY[y * nx + x] += out[1] - py;
        }
      }
      this._fed = true;
    }
    const region = this._region;
    if (!region || this._feeding) {
      this._moved = (this._moved ?? 0) + 1;
      return super._map(f, options);
    }
    const { slowNearWalls = true, clamp = true } = options ?? {};
    const walls = this.wallsOn && clamp;
    const tiled = this.tileOn;
    const resist = walls && slowNearWalls;
    const hw = this.width / 2, hh = this.height / 2;
    const band = Math.min(this.width, this.height) * 0.1;
    const out = [0, 0];
    const apply = (x, y) => {
      f(x, y, out);
      if (this._tineScale !== undefined && this._tineScale !== 1) {
        out[0] = x + this._tineScale * (out[0] - x);
        out[1] = y + this._tineScale * (out[1] - y);
      }
      if (resist) {
        const dx = out[0] - x, dy = out[1] - y;
        const roomX = this.evenWalls ? hw - Math.abs(x) : dx > 0 ? hw - x : x + hw;
        const roomY = this.evenWalls ? hh - Math.abs(y) : dy > 0 ? hh - y : y + hh;
        if (roomX < band) out[0] = x + dx * Math.max(roomX, 0) / band;
        if (roomY < band) out[1] = y + dy * Math.max(roomY, 0) / band;
      }
      if (walls) {
        out[0] = Math.max(-hw, Math.min(hw, out[0]));
        out[1] = Math.max(-hh, Math.min(hh, out[1]));
      }
    };
    const [x0, x1, y0, y1] = region;
    const W = this.width, H = this.height, offset = this.tileOffset;
    for (const poly of this.polys) {
      if (poly.frozen) continue;
      const { xy, n } = poly;
      const boxes = this._boxes(poly);
      for (let c = 0, count = boxes.length / 4; c < count; c++) {
        const b0 = boxes[c * 4], b1 = boxes[c * 4 + 1], b2 = boxes[c * 4 + 2], b3 = boxes[c * 4 + 3];
        if (tiled) {
          if (!hitsTiled(b0, b1, b2, b3, x0, x1, y0, y1, W, H, offset)) continue;
        } else {
          const outsideWalls = walls && (b0 < -hw || b1 > hw || b2 < -hh || b3 > hh);
          if (!outsideWalls && (b0 > x1 || b1 < x0 || b2 > y1 || b3 < y0)) continue;
        }
        for (let i = c * CHUNK * 2, end = Math.min(n, (c + 1) * CHUNK) * 2; i < end; i += 2) {
          apply(xy[i], xy[i + 1]);
          xy[i] = out[0];
          xy[i + 1] = out[1];
        }
        this._box(poly, boxes, c);
      }
    }
    for (const op of this.sources) {
      if (op.poly?.frozen) continue;
      apply(op.x, op.y);
      op.x = out[0];
      op.y = out[1];
    }
    return undefined;
  }

  _advanceTimed(op, dt) {
    this._feeding = FEEDS_FLOW.has(op.kind);
    const done = super._advanceTimed(op, dt);
    this._feeding = false;
    return done;
  }

  _feedFlow(w, g, dt, solidMask = null) {
    const { tiled, nx, ny, hx, hy, moveX, moveY } = g;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (solidMask && solidMask[i]) continue;
        const east = x < nx - 1 ? i + 1 : tiled ? i + 1 - nx : i;
        const west = x > 0 ? i - 1 : tiled ? i - 1 + nx : i;
        const north = y < ny - 1 ? i + nx : tiled ? x : i;
        const south = y > 0 ? i - nx : tiled ? i + nx * (ny - 1) : i;
        const dVy = (moveY[east] - moveY[west]) / (2 * hx);
        const dVx = (moveX[north] - moveX[south]) / (2 * hy);
        // Displacement over the tick is velocity x dt, so the grip's dt cancels it.
        w[i] += TOOL_GRIP * (dVy - dVx);
      }
    }
    moveX.fill(0);
    moveY.fill(0);
    this._fed = false;
  }

  get busy() { return super.busy || this.flowing === true; }

  // A bath still moving keeps stretching ink after the tools have finished; only trim during coasting when vertex count gets high.
  _wantsCut() {
    if (this.active.some((op) => op.kind === 'drop')) return false;
    if (this.active.length > 0) return true;
    return Boolean(this.flowing && this.vertexCount > 0.7 * this.detailBudget);
  }

  _releaseGates() { if (!this.flowing) super._releaseGates(); }

  step() {
    super.step();
    // A stretching bath needs ever more points. Once the limit is reached, outlines can't follow
    // the flow any more and would tear into long chords, so the bath stops instead.
    if (this.capped && this.flowing) {
      this._stopFlow();
      this.stoppedAtLimit = true;
    } else if (!this.capped && (this._push?.length || this._fed)) this.stoppedAtLimit = false;
    if (this.stoppedAtLimit) this._dropPushes();
    else if (this._push?.length || this._fed || this.flowing) this._stepFlow(this.dt);
  }

  _stopFlow() {
    this._vortFull?.fill(0);
    this._vortCoarse?.fill(0);
    this._coarseFlow = false;
    this._lowHighModeTicks = 0;
    this._maxVort = undefined;
    this._dropPushes();
    this.flowing = false;
    this.flowAge = 0;
  }

  _dropPushes() {
    this._push = [];
    if (this._fed) {
      this._fg?.moveX?.fill(0);
      this._fg?.moveY?.fill(0);
      this._fed = false;
    }
  }

  _decayTable(holder, lambda, size, friction, dt, invSize = 1) {
    const key = `${this.viscosity}|${friction}|${dt}`;
    if (holder.decayKey === key) return holder.decay;
    const decay = holder.decay ?? (holder.decay = new Float64Array(size));
    for (let i = 0; i < size; i++) {
      decay[i] = lambda[i] === 0 ? 0 : Math.exp(-(this.viscosity * lambda[i] + friction) * dt) * invSize;
    }
    holder.decayKey = key;
    return decay;
  }

  // The same solve on a tile: vorticity and stream function come back from one inverse transform,
  // the real part and the imaginary part. Whole-tank spin has no periodic flow, so it's dropped.
  _solveTiled(g, w, friction, dt, trackHi = false) {
    if (g.offset) return this._solveOffset(g, w, friction, dt, trackHi);
    const { nx, ny, lambda, psi, a, b } = g;
    const size = nx * ny;
    const decay = this._decayTable(g, lambda, size, friction, dt, 1 / size);
    b.set(w);
    a.fill(0);
    fft2(b, a, nx, ny);
    let tot = 0, hi = 0;
    const kxCut = nx >> 2, kxEnd = nx - kxCut;
    const kyCut = ny >> 2, kyEnd = ny - kyCut;
    for (let l = 0; l < ny; l++) {
      const hiY = trackHi && l >= kyCut && l <= kyEnd;
      const row = l * nx;
      for (let k = 0; k < nx; k++) {
        const i = row + k;
        const lam = lambda[i];
        if (lam === 0) { b[i] = 0; a[i] = 0; continue; }
        const keep = decay[i];
        const re = b[i] * keep;
        const im = a[i] * keep;
        if (trackHi) {
          const e = re * re + im * im;
          tot += e;
          if (hiY || (k >= kxCut && k <= kxEnd)) hi += e;
        }
        b[i] = re - im / lam;
        a[i] = im + re / lam;
      }
    }
    fft2(b, a, nx, ny, true);
    w.set(b);
    psi.set(a);
    return trackHi && tot > 0 ? hi / tot : 1;
  }

  // An offset tile is solved on the rectangle of two tiles, which repeats normally. Whatever's in the
  // second tile is the first shifted by half, so the answer has the same symmetry, and the first is kept.
  _solveOffset(g, w, friction, dt, trackHi = false) {
    const { nx, ny, psi, offset } = g;
    const [wide, tall] = doubled(offset);
    const fx = nx * wide;
    const fy = ny * tall;
    const size = fx * fy;
    if (!g.big) {
      const lambda = new Float64Array(size);
      for (let l = 0; l < fy; l++) {
        for (let k = 0; k < fx; k++) {
          lambda[l * fx + k] = (2 * Math.PI * (k < fx / 2 ? k : k - fx) / (this.width * wide)) ** 2
            + (2 * Math.PI * (l < fy / 2 ? l : l - fy) / (this.height * tall)) ** 2;
        }
      }
      g.big = { lambda, re: new Float64Array(size), im: new Float64Array(size) };
    }
    const { lambda, re, im } = g.big;
    const decay = this._decayTable(g.big, lambda, size, friction, dt, 1 / size);
    for (let l = 0; l < fy; l++) for (let k = 0; k < fx; k++) re[l * fx + k] = w[tileCell(l, k, nx, ny, offset)];
    im.fill(0);
    fft2(re, im, fx, fy);
    let tot = 0, hi = 0;
    const kxCut = fx >> 2, kxEnd = fx - kxCut;
    const kyCut = fy >> 2, kyEnd = fy - kyCut;
    for (let l = 0; l < fy; l++) {
      const hiY = trackHi && l >= kyCut && l <= kyEnd;
      const row = l * fx;
      for (let k = 0; k < fx; k++) {
        const i = row + k;
        const lam = lambda[i];
        if (lam === 0) { re[i] = 0; im[i] = 0; continue; }
        const keep = decay[i];
        const a = re[i] * keep;
        const b = im[i] * keep;
        if (trackHi) {
          const e = a * a + b * b;
          tot += e;
          if (hiY || (k >= kxCut && k <= kxEnd)) hi += e;
        }
        re[i] = a - b / lam;
        im[i] = b + a / lam;
      }
    }
    fft2(re, im, fx, fy, true);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        w[y * nx + x] = re[y * fx + x];
        psi[y * nx + x] = im[y * fx + x];
      }
    }
    return trackHi && tot > 0 ? hi / tot : 1;
  }

  _stepFlow(dt) {
    const fullG = this._flowGrid;
    const hasInput = Boolean(this._push?.length || this._fed);
    if (!hasInput && this._maxVort !== undefined && this._maxVort * Math.max(fullG.W, fullG.H) * 0.45 < CALM) {
      this._stopFlow();
      return;
    }
    const hasFrozen = this._frozenEntries().length > 0;
    if ((hasInput || hasFrozen) && this._coarseFlow) this._promoteToFull();
    if (this._vortFull?.length !== fullG.nx * fullG.ny) this._vortFull = new Float64Array(fullG.nx * fullG.ny);
    const g = this._coarseFlow ? fullG.half : fullG;
    const { tiled, offset, nx, ny, hx, hy, x0, y0, lambda, psi, ux, uy, next, b } = g;
    let w = this._coarseFlow ? this._vortCoarse : this._vortFull;
    const obsCtx = hasFrozen ? this._ensureFlowObstacles(g) : null;
    const obs = obsCtx?.obs;
    const hasObs = Boolean(obs && obs.m > 0);
    const solidMask = hasObs ? obs.analysis.solidMask : null;
    const rimIndex = hasObs ? obs.analysis.rimIndex : null;
    // Tools push.
    if (!this.flowTuning?.jet && this._push?.length) {
      const sigmaMin = Math.max(hx, hy);
      const pushObjs = this._push.map((p) => {
        const [px, py, fx, fy, dWake, pDt, U, L, a, tx, ty] = p;
        const fMag = Math.hypot(fx, fy) || 1;
        return {
          px, py, fx, fy,
          sigma: Math.max(dWake, sigmaMin),
          dtPiece: pDt ?? dt,
          U: U ?? 0,
          L: L ?? 0,
          a: a ?? 0,
          tx: tx ?? fx / fMag,
          ty: ty ?? fy / fMag,
        };
      });
      const geom = { tiled, offset, walls: this.wallsOn, width: this.width, height: this.height };
      computePinBetas(pushObjs, (x, y, out) => this._sampleFlowVel(x, y, out), geom, PIN_CAP_EPS);
      for (let i = 0; i < pushObjs.length; i++) {
        this._push[i][2] = pushObjs[i].fx;
        this._push[i][3] = pushObjs[i].fy;
      }
    }
    for (const p of this._push ?? []) {
      const [px, py, fx, fy, dWake, pDt] = p;
      const sigma = Math.max(dWake, 1.0 * Math.max(hx, hy));
      const reach = 4 * sigma;
      const c = (pDt ?? dt) / (2 * Math.PI * sigma ** 4);
      const fromY = Math.floor((py - reach - y0) / hy), toY = (py + reach - y0) / hy;
      const fromX = Math.floor((px - reach - x0) / hx), toX = (px + reach - x0) / hx;
      for (let y = tiled ? fromY : Math.max(0, fromY); y <= (tiled ? toY : Math.min(ny - 1, toY)); y++) {
        const dy = y0 + (y + 0.5) * hy - py;
        for (let x = tiled ? fromX : Math.max(0, fromX); x <= (tiled ? toX : Math.min(nx - 1, toX)); x++) {
          const dx = x0 + (x + 0.5) * hx - px;
          const q = tileCell(y, x, nx, ny, offset);
          if (!solidMask || !solidMask[q]) {
            w[q] += c * (fx * dy - fy * dx) * Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
          }
        }
      }
    }
    this._push = [];
    if (this._fed) this._feedFlow(w, g, dt, solidMask);
    if (hasInput) {
      this._lowHighModeTicks = 0;
      this._maxVort = undefined;
    }
    // Viscosity, friction, and the flow they leave.
    const trackHi = !hasFrozen && !this._coarseFlow && !hasInput && !this.active.length && fullG.nx >= 48 && fullG.ny >= 48;
    const friction = Math.max(this.flowTuning?.friction ?? LEAST_FRICTION, (2.5 * this.viscosity) / DEPTH ** 2);
    let hiRatio = 1;
    if (tiled) hiRatio = this._solveTiled(g, w, friction, dt, trackHi);
    else {
      const decay = this._decayTable(g, lambda, nx * ny, friction, dt, 1);
      this._forward(g, w, b);
      if (trackHi) {
        let tot = 0, hi = 0;
        const hx2 = nx >> 1, hy2 = ny >> 1;
        for (let l = 0; l < ny; l++) {
          const hiY = l >= hy2;
          const row = l * nx;
          for (let k = 0; k < nx; k++) {
            const i = row + k;
            const v = (b[i] *= decay[i]);
            psi[i] = v / lambda[i];
            const e = v * v;
            tot += e;
            if (hiY || k >= hx2) hi += e;
          }
        }
        hiRatio = tot > 0 ? hi / tot : 1;
      } else {
        for (let i = 0; i < nx * ny; i++) {
          b[i] *= decay[i];
          psi[i] = b[i] / lambda[i];
        }
      }
      this._inverse(g, b, w);
      this._inverse(g, psi, psi);
    }
    if (hasObs) {
      const { interiorCells, rimCells } = obs.analysis;
      const deltaGamma = this._wakeObsGamma?.length === obs.m ? this._wakeObsGamma : (this._wakeObsGamma = new Float64Array(obs.m));
      if (obs.mode === 'dense') {
        obs.solveDeltaGamma(psi, deltaGamma);
      } else if (obs.mode === 'cg') {
        obs.solveDeltaGammaCG(psi, (rc, vec) => {
          const src = new Float64Array(nx * ny);
          for (let r = 0; r < obs.m; r++) src[rc[r]] = vec[r];
          return this._solvePoisson(g, src);
        }, deltaGamma, null, 12);
      }
      for (let r = 0; r < obs.m; r++) w[rimCells[r]] += deltaGamma[r];
      psi.set(this._solvePoisson(g, w));
      for (let k = 0; k < interiorCells.length; k++) w[interiorCells[k]] = 0;
    }
    // Branch-free interior velocity recovery + 4-edge boundary loop, single sqrt for top speed.
    const inv2Hx = 0.5 / hx;
    const inv2Hy = 0.5 / hy;
    let top2 = 0;
    for (let y = 1; y < ny - 1; y++) {
      const row = y * nx;
      for (let x = 1; x < nx - 1; x++) {
        const i = row + x;
        if (solidMask && solidMask[i]) { ux[i] = 0; uy[i] = 0; continue; }
        const vx = (psi[i + nx] - psi[i - nx]) * inv2Hy;
        const vy = -(psi[i + 1] - psi[i - 1]) * inv2Hx;
        ux[i] = vx;
        uy[i] = vy;
        const s2 = vx * vx + vy * vy;
        if (s2 > top2) top2 = s2;
      }
    }
    const edgeVel = (x, y) => {
      const i = y * nx + x;
      if (solidMask && solidMask[i]) { ux[i] = 0; uy[i] = 0; return; }
      const left = x > 0 ? psi[i - 1] : tiled ? psi[tileCell(y, x - 1, nx, ny, offset)] : -psi[i];
      const right = x < nx - 1 ? psi[i + 1] : tiled ? psi[tileCell(y, x + 1, nx, ny, offset)] : -psi[i];
      const down = y > 0 ? psi[i - nx] : tiled ? psi[tileCell(y - 1, x, nx, ny, offset)] : -psi[i];
      const up = y < ny - 1 ? psi[i + nx] : tiled ? psi[tileCell(y + 1, x, nx, ny, offset)] : -psi[i];
      const vx = (up - down) * inv2Hy;
      const vy = -(right - left) * inv2Hx;
      ux[i] = vx;
      uy[i] = vy;
      const s2 = vx * vx + vy * vy;
      if (s2 > top2) top2 = s2;
    };
    for (let x = 0; x < nx; x++) { edgeVel(x, 0); if (ny > 1) edgeVel(x, ny - 1); }
    for (let y = 1; y < ny - 1; y++) { edgeVel(0, y); if (nx > 1) edgeVel(nx - 1, y); }
    const top = Math.sqrt(top2);
    this.flowAge = (this.flowAge ?? 0) + dt;
    if (top < CALM || this.flowAge > (this.flowTuning?.coast ?? LONGEST_COAST)) {
      this._stopFlow();
      return;
    }
    if (!this.flowing) this.flowAge = 0;
    this.flowing = true;
    // The flow carries its own vorticity, tracing back along a smooth interpolation so swirls stay sharp.
    // Flat allocation-free bicubic interpolation with branch-free interior fast path.
    const invHx = 1 / hx;
    const invHy = 1 / hy;
    const maxFx = nx - 1.000001;
    const maxFy = ny - 1.000001;
    const nx1 = nx - 1;
    const ny1 = ny - 1;
    const nx3 = nx - 3;
    const ny3 = ny - 3;
    let maxVort = 0;
    for (let y = 0; y < ny; y++) {
      const pyBase = y0 + (y + 0.5) * hy;
      const rowOff = y * nx;
      for (let x = 0; x < nx; x++) {
        const i = rowOff + x;
        if (solidMask && solidMask[i]) {
          const val = rimIndex[i] >= 0 ? w[i] : 0;
          next[i] = val;
          const absV = val < 0 ? -val : val;
          if (absV > maxVort) maxVort = absV;
          continue;
        }
        const px = x0 + (x + 0.5) * hx - ux[i] * dt;
        const py = pyBase - uy[i] * dt;
        const rx = (px - x0) * invHx - 0.5;
        const ry = (py - y0) * invHy - 0.5;
        const fx = tiled ? rx : (rx < 0 ? 0 : rx > maxFx ? maxFx : rx);
        const fy = tiled ? ry : (ry < 0 ? 0 : ry > maxFy ? maxFy : ry);
        const ix = Math.floor(fx);
        const iy = Math.floor(fy);
        const tx = fx - ix;
        const ty = fy - iy;
        let lo, hi, r0, r1, r2, r3;
        if (ix >= 1 && ix <= nx3 && iy >= 1 && iy <= ny3) {
          let base = (iy - 1) * nx + ix;
          let a = w[base - 1], c = w[base], d = w[base + 1], e = w[base + 2];
          r0 = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
          base += nx;
          a = w[base - 1]; c = w[base]; d = w[base + 1]; e = w[base + 2];
          lo = c < d ? c : d; hi = c > d ? c : d;
          r1 = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
          base += nx;
          a = w[base - 1]; c = w[base]; d = w[base + 1]; e = w[base + 2];
          if (c < lo) lo = c; if (d < lo) lo = d;
          if (c > hi) hi = c; if (d > hi) hi = d;
          r2 = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
          base += nx;
          a = w[base - 1]; c = w[base]; d = w[base + 1]; e = w[base + 2];
          r3 = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
        } else {
          lo = Infinity;
          hi = -Infinity;
          r0 = 0; r1 = 0; r2 = 0; r3 = 0;
          if (!tiled) {
            const x0i = ix - 1 < 0 ? 0 : ix - 1 > nx1 ? nx1 : ix - 1;
            const x1i = ix < 0 ? 0 : ix > nx1 ? nx1 : ix;
            const x2i = ix + 1 < 0 ? 0 : ix + 1 > nx1 ? nx1 : ix + 1;
            const x3i = ix + 2 < 0 ? 0 : ix + 2 > nx1 ? nx1 : ix + 2;
            for (let r = -1; r <= 2; r++) {
              const yr = iy + r;
              const yc = yr < 0 ? 0 : yr > ny1 ? ny1 : yr;
              const base = yc * nx;
              const a = w[base + x0i], c = w[base + x1i], d = w[base + x2i], e = w[base + x3i];
              if (r === 0 || r === 1) {
                if (c < lo) lo = c; if (d < lo) lo = d;
                if (c > hi) hi = c; if (d > hi) hi = d;
              }
              const v = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
              if (r === -1) r0 = v; else if (r === 0) r1 = v; else if (r === 1) r2 = v; else r3 = v;
            }
          } else if (!offset) {
            const x0i = mod(ix - 1, nx), x1i = mod(ix, nx), x2i = mod(ix + 1, nx), x3i = mod(ix + 2, nx);
            for (let r = -1; r <= 2; r++) {
              const base = mod(iy + r, ny) * nx;
              const a = w[base + x0i], c = w[base + x1i], d = w[base + x2i], e = w[base + x3i];
              if (r === 0 || r === 1) {
                if (c < lo) lo = c; if (d < lo) lo = d;
                if (c > hi) hi = c; if (d > hi) hi = d;
              }
              const v = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
              if (r === -1) r0 = v; else if (r === 0) r1 = v; else if (r === 1) r2 = v; else r3 = v;
            }
          } else {
            for (let r = -1; r <= 2; r++) {
              const yr = iy + r;
              const a = w[tileCell(yr, ix - 1, nx, ny, offset)];
              const c = w[tileCell(yr, ix, nx, ny, offset)];
              const d = w[tileCell(yr, ix + 1, nx, ny, offset)];
              const e = w[tileCell(yr, ix + 2, nx, ny, offset)];
              if (r === 0 || r === 1) {
                if (c < lo) lo = c; if (d < lo) lo = d;
                if (c > hi) hi = c; if (d > hi) hi = d;
              }
              const v = c + 0.5 * tx * (d - a + tx * (2 * a - 5 * c + 4 * d - e + tx * (3 * (c - d) + e - a)));
              if (r === -1) r0 = v; else if (r === 0) r1 = v; else if (r === 1) r2 = v; else r3 = v;
            }
          }
        }
        const raw = r1 + 0.5 * ty * (r2 - r0 + ty * (2 * r0 - 5 * r1 + 4 * r2 - r3 + ty * (3 * (r1 - r2) + r3 - r0)));
        const val = raw < lo ? lo : raw > hi ? hi : raw;
        next[i] = val;
        const absV = val < 0 ? -val : val;
        if (absV > maxVort) maxVort = absV;
      }
    }
    w.set(next);
    this._maxVort = maxVort;

    // Specialized RK2 advection over ink points (computes grid cell index/weights once per vertex step for both ux & uy).
    // Fast direct loops avoid per-vertex closure + out[] allocation when no obstacle deflection is active.
    const directAdvect = !hasObs && !this._inObstacleCorr && !this._frozenEntries().length;
    const wallClamp = directAdvect && this.wallsOn;
    const hwW = this.width / 2, hhW = this.height / 2;
    const halfX = nx >> 1, halfY = ny >> 1;
    const brickShift = offset === 'brick' && !(nx & 1);
    const hdShift = offset === 'halfDrop' && !(ny & 1);

    const advectOffsetPoint = (x, y, out) => {
      let fx = (x - x0) * invHx - 0.5, fy = (y - y0) * invHy - 0.5;
      let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
      let ix0 = i0 % nx; if (ix0 < 0) ix0 += nx;
      let iy0 = j0 % ny; if (iy0 < 0) iy0 += ny;
      let i1 = i0 + 1, j1 = j0 + 1;
      let ix1 = i1 % nx; if (ix1 < 0) ix1 += nx;
      let iy1 = j1 % ny; if (iy1 < 0) iy1 += ny;
      let sx0 = ix0, sx1 = ix1, sy0 = iy0, sy1 = iy1;
      if (brickShift) {
        if (Math.floor(j0 / ny) & 1) { sx0 = (ix0 + halfX) % nx; sx1 = (ix1 + halfX) % nx; }
        let s0y = iy1, sx0y = ix0, sx1y = ix1;
        if (Math.floor(j1 / ny) & 1) { sx0y = (ix0 + halfX) % nx; sx1y = (ix1 + halfX) % nx; }
        const r0 = sy0 * nx, r1 = s0y * nx;
        const w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
        const mx = x + 0.5 * dt * (ux[r0 + sx0] * w00 + ux[r0 + sx1] * w10 + ux[r1 + sx0y] * w01 + ux[r1 + sx1y] * w11);
        const my = y + 0.5 * dt * (uy[r0 + sx0] * w00 + uy[r0 + sx1] * w10 + uy[r1 + sx0y] * w01 + uy[r1 + sx1y] * w11);
        fx = (mx - x0) * invHx - 0.5; fy = (my - y0) * invHy - 0.5;
        i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
        ix0 = i0 % nx; if (ix0 < 0) ix0 += nx;
        iy0 = j0 % ny; if (iy0 < 0) iy0 += ny;
        ix1 = (i0 + 1) % nx; if (ix1 < 0) ix1 += nx;
        iy1 = (j0 + 1) % ny; if (iy1 < 0) iy1 += ny;
        sx0 = ix0; sx1 = ix1;
        if (Math.floor(j0 / ny) & 1) { sx0 = (ix0 + halfX) % nx; sx1 = (ix1 + halfX) % nx; }
        sx0y = ix0; sx1y = ix1;
        if (Math.floor((j0 + 1) / ny) & 1) { sx0y = (ix0 + halfX) % nx; sx1y = (ix1 + halfX) % nx; }
        const rr0 = iy0 * nx, rr1 = iy1 * nx;
        const ww00 = (1 - a) * (1 - c), ww10 = a * (1 - c), ww01 = (1 - a) * c, ww11 = a * c;
        out[0] = x + dt * (ux[rr0 + sx0] * ww00 + ux[rr0 + sx1] * ww10 + ux[rr1 + sx0y] * ww01 + ux[rr1 + sx1y] * ww11);
        out[1] = y + dt * (uy[rr0 + sx0] * ww00 + uy[rr0 + sx1] * ww10 + uy[rr1 + sx0y] * ww01 + uy[rr1 + sx1y] * ww11);
        return;
      }
      if (hdShift) {
        let sy0x = iy0, sy1x = iy1, sy0x1 = iy0, sy1x1 = iy1;
        if (Math.floor(i0 / nx) & 1) { sy0x = (iy0 + halfY) % ny; sy1x = (iy1 + halfY) % ny; }
        if (Math.floor(i1 / nx) & 1) { sy0x1 = (iy0 + halfY) % ny; sy1x1 = (iy1 + halfY) % ny; }
        const q00 = sy0x * nx + ix0, q10 = sy0x1 * nx + ix1, q01 = sy1x * nx + ix0, q11 = sy1x1 * nx + ix1;
        const w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
        const mx = x + 0.5 * dt * (ux[q00] * w00 + ux[q10] * w10 + ux[q01] * w01 + ux[q11] * w11);
        const my = y + 0.5 * dt * (uy[q00] * w00 + uy[q10] * w10 + uy[q01] * w01 + uy[q11] * w11);
        fx = (mx - x0) * invHx - 0.5; fy = (my - y0) * invHy - 0.5;
        i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
        ix0 = i0 % nx; if (ix0 < 0) ix0 += nx;
        iy0 = j0 % ny; if (iy0 < 0) iy0 += ny;
        ix1 = (i0 + 1) % nx; if (ix1 < 0) ix1 += nx;
        iy1 = (j0 + 1) % ny; if (iy1 < 0) iy1 += ny;
        sy0x = iy0; sy1x = iy1; sy0x1 = iy0; sy1x1 = iy1;
        if (Math.floor(i0 / nx) & 1) { sy0x = (iy0 + halfY) % ny; sy1x = (iy1 + halfY) % ny; }
        if (Math.floor((i0 + 1) / nx) & 1) { sy0x1 = (iy0 + halfY) % ny; sy1x1 = (iy1 + halfY) % ny; }
        const qq00 = sy0x * nx + ix0, qq10 = sy0x1 * nx + ix1, qq01 = sy1x * nx + ix0, qq11 = sy1x1 * nx + ix1;
        const ww00 = (1 - a) * (1 - c), ww10 = a * (1 - c), ww01 = (1 - a) * c, ww11 = a * c;
        out[0] = x + dt * (ux[qq00] * ww00 + ux[qq10] * ww10 + ux[qq01] * ww01 + ux[qq11] * ww11);
        out[1] = y + dt * (uy[qq00] * ww00 + uy[qq10] * ww10 + uy[qq01] * ww01 + uy[qq11] * ww11);
        return;
      }
      void sy1;
      const q00 = tileCell(j0, i0, nx, ny, offset), q10 = tileCell(j0, i0 + 1, nx, ny, offset);
      const q01 = tileCell(j0 + 1, i0, nx, ny, offset), q11 = tileCell(j0 + 1, i0 + 1, nx, ny, offset);
      const w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
      const mx = x + 0.5 * dt * (ux[q00] * w00 + ux[q10] * w10 + ux[q01] * w01 + ux[q11] * w11);
      const my = y + 0.5 * dt * (uy[q00] * w00 + uy[q10] * w10 + uy[q01] * w01 + uy[q11] * w11);
      fx = (mx - x0) * invHx - 0.5; fy = (my - y0) * invHy - 0.5;
      i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
      const qq00 = tileCell(j0, i0, nx, ny, offset), qq10 = tileCell(j0, i0 + 1, nx, ny, offset);
      const qq01 = tileCell(j0 + 1, i0, nx, ny, offset), qq11 = tileCell(j0 + 1, i0 + 1, nx, ny, offset);
      const ww00 = (1 - a) * (1 - c), ww10 = a * (1 - c), ww01 = (1 - a) * c, ww11 = a * c;
      out[0] = x + dt * (ux[qq00] * ww00 + ux[qq10] * ww10 + ux[qq01] * ww01 + ux[qq11] * ww11);
      out[1] = y + dt * (uy[qq00] * ww00 + uy[qq10] * ww10 + uy[qq01] * ww01 + uy[qq11] * ww11);
    };

    if (offset) {
      if (directAdvect) {
        const out = [0, 0];
        for (const poly of this.polys) {
          if (poly.frozen) continue;
          const xy = poly.xy, n2 = poly.n * 2;
          for (let i = 0; i < n2; i += 2) {
            advectOffsetPoint(xy[i], xy[i + 1], out);
            xy[i] = out[0];
            xy[i + 1] = out[1];
          }
        }
        for (const op of this.sources) {
          if (op.poly?.frozen) continue;
          advectOffsetPoint(op.x, op.y, out);
          op.x = out[0];
          op.y = out[1];
        }
        this._moved = (this._moved ?? 0) + 1;
      } else {
        this._map(advectOffsetPoint, { slowNearWalls: false });
      }
    } else if (tiled) {
      if (directAdvect) {
        const stepTiled = (x, y, out) => {
          let fx = (x - x0) * invHx - 0.5, fy = (y - y0) * invHy - 0.5;
          let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
          let ix = i0 % nx; if (ix < 0) ix += nx;
          let iy = j0 % ny; if (iy < 0) iy += ny;
          let ix1 = ix + 1 < nx ? ix + 1 : 0, iy1 = iy + 1 < ny ? iy + 1 : 0;
          let r0 = iy * nx, r1 = iy1 * nx;
          let w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
          const mx = x + 0.5 * dt * (ux[r0 + ix] * w00 + ux[r0 + ix1] * w10 + ux[r1 + ix] * w01 + ux[r1 + ix1] * w11);
          const my = y + 0.5 * dt * (uy[r0 + ix] * w00 + uy[r0 + ix1] * w10 + uy[r1 + ix] * w01 + uy[r1 + ix1] * w11);
          fx = (mx - x0) * invHx - 0.5; fy = (my - y0) * invHy - 0.5;
          i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
          ix = i0 % nx; if (ix < 0) ix += nx;
          iy = j0 % ny; if (iy < 0) iy += ny;
          ix1 = ix + 1 < nx ? ix + 1 : 0; iy1 = iy + 1 < ny ? iy + 1 : 0;
          r0 = iy * nx; r1 = iy1 * nx;
          w00 = (1 - a) * (1 - c); w10 = a * (1 - c); w01 = (1 - a) * c; w11 = a * c;
          out[0] = x + dt * (ux[r0 + ix] * w00 + ux[r0 + ix1] * w10 + ux[r1 + ix] * w01 + ux[r1 + ix1] * w11);
          out[1] = y + dt * (uy[r0 + ix] * w00 + uy[r0 + ix1] * w10 + uy[r1 + ix] * w01 + uy[r1 + ix1] * w11);
        };
        for (const poly of this.polys) {
          if (poly.frozen) continue;
          const xy = poly.xy, n2 = poly.n * 2;
          for (let i = 0; i < n2; i += 2) {
            const x = xy[i], y = xy[i + 1];
            let fx = (x - x0) * invHx - 0.5, fy = (y - y0) * invHy - 0.5;
            let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
            let ix = i0 % nx; if (ix < 0) ix += nx;
            let iy = j0 % ny; if (iy < 0) iy += ny;
            let ix1 = ix + 1 < nx ? ix + 1 : 0, iy1 = iy + 1 < ny ? iy + 1 : 0;
            let r0 = iy * nx, r1 = iy1 * nx;
            let w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
            const mx = x + 0.5 * dt * (ux[r0 + ix] * w00 + ux[r0 + ix1] * w10 + ux[r1 + ix] * w01 + ux[r1 + ix1] * w11);
            const my = y + 0.5 * dt * (uy[r0 + ix] * w00 + uy[r0 + ix1] * w10 + uy[r1 + ix] * w01 + uy[r1 + ix1] * w11);
            fx = (mx - x0) * invHx - 0.5; fy = (my - y0) * invHy - 0.5;
            i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
            ix = i0 % nx; if (ix < 0) ix += nx;
            iy = j0 % ny; if (iy < 0) iy += ny;
            ix1 = ix + 1 < nx ? ix + 1 : 0; iy1 = iy + 1 < ny ? iy + 1 : 0;
            r0 = iy * nx; r1 = iy1 * nx;
            w00 = (1 - a) * (1 - c); w10 = a * (1 - c); w01 = (1 - a) * c; w11 = a * c;
            xy[i] = x + dt * (ux[r0 + ix] * w00 + ux[r0 + ix1] * w10 + ux[r1 + ix] * w01 + ux[r1 + ix1] * w11);
            xy[i + 1] = y + dt * (uy[r0 + ix] * w00 + uy[r0 + ix1] * w10 + uy[r1 + ix] * w01 + uy[r1 + ix1] * w11);
          }
        }
        const out = [0, 0];
        for (const op of this.sources) {
          if (op.poly?.frozen) continue;
          stepTiled(op.x, op.y, out);
          op.x = out[0]; op.y = out[1];
        }
        this._moved = (this._moved ?? 0) + 1;
      } else {
        this._map((x, y, out) => {
          let fx = (x - x0) * invHx - 0.5, fy = (y - y0) * invHy - 0.5;
          let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
          let ix = ((i0 % nx) + nx) % nx, iy = ((j0 % ny) + ny) % ny;
          let ix1 = ix + 1 < nx ? ix + 1 : 0, iy1 = iy + 1 < ny ? iy + 1 : 0;
          let r0 = iy * nx, r1 = iy1 * nx;
          let w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
          const mx = x + 0.5 * dt * (ux[r0 + ix] * w00 + ux[r0 + ix1] * w10 + ux[r1 + ix] * w01 + ux[r1 + ix1] * w11);
          const my = y + 0.5 * dt * (uy[r0 + ix] * w00 + uy[r0 + ix1] * w10 + uy[r1 + ix] * w01 + uy[r1 + ix1] * w11);
          fx = (mx - x0) * invHx - 0.5; fy = (my - y0) * invHy - 0.5;
          i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
          ix = ((i0 % nx) + nx) % nx; iy = ((j0 % ny) + ny) % ny;
          ix1 = ix + 1 < nx ? ix + 1 : 0; iy1 = iy + 1 < ny ? iy + 1 : 0;
          r0 = iy * nx; r1 = iy1 * nx;
          w00 = (1 - a) * (1 - c); w10 = a * (1 - c); w01 = (1 - a) * c; w11 = a * c;
          out[0] = x + dt * (ux[r0 + ix] * w00 + ux[r0 + ix1] * w10 + ux[r1 + ix] * w01 + ux[r1 + ix1] * w11);
          out[1] = y + dt * (uy[r0 + ix] * w00 + uy[r0 + ix1] * w10 + uy[r1 + ix] * w01 + uy[r1 + ix1] * w11);
        }, { slowNearWalls: false });
      }
    } else if (directAdvect) {
      for (const poly of this.polys) {
        if (poly.frozen) continue;
        const xy = poly.xy, n2 = poly.n * 2;
        for (let i = 0; i < n2; i += 2) {
          const x = xy[i], y = xy[i + 1];
          let fx = (x - x0) * invHx - 0.5; fx = fx < 0 ? 0 : fx > maxFx ? maxFx : fx;
          let fy = (y - y0) * invHy - 0.5; fy = fy < 0 ? 0 : fy > maxFy ? maxFy : fy;
          let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
          let k = j0 * nx + i0;
          let w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
          const mx = x + 0.5 * dt * (ux[k] * w00 + ux[k + 1] * w10 + ux[k + nx] * w01 + ux[k + nx + 1] * w11);
          const my = y + 0.5 * dt * (uy[k] * w00 + uy[k + 1] * w10 + uy[k + nx] * w01 + uy[k + nx + 1] * w11);
          fx = (mx - x0) * invHx - 0.5; fx = fx < 0 ? 0 : fx > maxFx ? maxFx : fx;
          fy = (my - y0) * invHy - 0.5; fy = fy < 0 ? 0 : fy > maxFy ? maxFy : fy;
          i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
          k = j0 * nx + i0;
          w00 = (1 - a) * (1 - c); w10 = a * (1 - c); w01 = (1 - a) * c; w11 = a * c;
          let nxP = x + dt * (ux[k] * w00 + ux[k + 1] * w10 + ux[k + nx] * w01 + ux[k + nx + 1] * w11);
          let nyP = y + dt * (uy[k] * w00 + uy[k + 1] * w10 + uy[k + nx] * w01 + uy[k + nx + 1] * w11);
          if (wallClamp) {
            if (nxP < -hwW) nxP = -hwW; else if (nxP > hwW) nxP = hwW;
            if (nyP < -hhW) nyP = -hhW; else if (nyP > hhW) nyP = hhW;
          }
          xy[i] = nxP;
          xy[i + 1] = nyP;
        }
      }
      for (const op of this.sources) {
        if (op.poly?.frozen) continue;
        const x = op.x, y = op.y;
        let fx = (x - x0) * invHx - 0.5; fx = fx < 0 ? 0 : fx > maxFx ? maxFx : fx;
        let fy = (y - y0) * invHy - 0.5; fy = fy < 0 ? 0 : fy > maxFy ? maxFy : fy;
        let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
        let k = j0 * nx + i0;
        let w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
        const mx = x + 0.5 * dt * (ux[k] * w00 + ux[k + 1] * w10 + ux[k + nx] * w01 + ux[k + nx + 1] * w11);
        const my = y + 0.5 * dt * (uy[k] * w00 + uy[k + 1] * w10 + uy[k + nx] * w01 + uy[k + nx + 1] * w11);
        fx = (mx - x0) * invHx - 0.5; fx = fx < 0 ? 0 : fx > maxFx ? maxFx : fx;
        fy = (my - y0) * invHy - 0.5; fy = fy < 0 ? 0 : fy > maxFy ? maxFy : fy;
        i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
        k = j0 * nx + i0;
        w00 = (1 - a) * (1 - c); w10 = a * (1 - c); w01 = (1 - a) * c; w11 = a * c;
        let nxP = x + dt * (ux[k] * w00 + ux[k + 1] * w10 + ux[k + nx] * w01 + ux[k + nx + 1] * w11);
        let nyP = y + dt * (uy[k] * w00 + uy[k + 1] * w10 + uy[k + nx] * w01 + uy[k + nx + 1] * w11);
        if (wallClamp) {
          if (nxP < -hwW) nxP = -hwW; else if (nxP > hwW) nxP = hwW;
          if (nyP < -hhW) nyP = -hhW; else if (nyP > hhW) nyP = hhW;
        }
        op.x = nxP;
        op.y = nyP;
      }
      this._moved = (this._moved ?? 0) + 1;
    } else {
      this._map((x, y, out) => {
        let fx = (x - x0) * invHx - 0.5; fx = fx < 0 ? 0 : fx > maxFx ? maxFx : fx;
        let fy = (y - y0) * invHy - 0.5; fy = fy < 0 ? 0 : fy > maxFy ? maxFy : fy;
        let i0 = Math.floor(fx), j0 = Math.floor(fy), a = fx - i0, c = fy - j0;
        let k = j0 * nx + i0;
        let w00 = (1 - a) * (1 - c), w10 = a * (1 - c), w01 = (1 - a) * c, w11 = a * c;
        const mx = x + 0.5 * dt * (ux[k] * w00 + ux[k + 1] * w10 + ux[k + nx] * w01 + ux[k + nx + 1] * w11);
        const my = y + 0.5 * dt * (uy[k] * w00 + uy[k + 1] * w10 + uy[k + nx] * w01 + uy[k + nx + 1] * w11);
        fx = (mx - x0) * invHx - 0.5; fx = fx < 0 ? 0 : fx > maxFx ? maxFx : fx;
        fy = (my - y0) * invHy - 0.5; fy = fy < 0 ? 0 : fy > maxFy ? maxFy : fy;
        i0 = Math.floor(fx); j0 = Math.floor(fy); a = fx - i0; c = fy - j0;
        k = j0 * nx + i0;
        w00 = (1 - a) * (1 - c); w10 = a * (1 - c); w01 = (1 - a) * c; w11 = a * c;
        out[0] = x + dt * (ux[k] * w00 + ux[k + 1] * w10 + ux[k + nx] * w01 + ux[k + nx + 1] * w11);
        out[1] = y + dt * (uy[k] * w00 + uy[k + 1] * w10 + uy[k + nx] * w01 + uy[k + nx + 1] * w11);
      }, { slowNearWalls: false });
    }
    if (hasObs && obsCtx.entries?.length) pushOutOfFrozenPolys(this.polys, obsCtx.entries);
    this.lastFlowSpeed = top;

    // Switch to half-resolution coasting grid once high-frequency spectral energy is negligible (< 1e-6).
    if (trackHi) {
      if (hiRatio < 1e-6) {
        this._lowHighModeTicks = (this._lowHighModeTicks ?? 0) + 1;
        if (this._lowHighModeTicks >= 2) {
          const halfG = this._halfGridFor(fullG);
          if (halfG) {
            if (this._vortCoarse?.length !== halfG.nx * halfG.ny) this._vortCoarse = new Float64Array(halfG.nx * halfG.ny);
            this._resampleGrid(w, fullG, halfG, this._vortCoarse);
            this._coarseFlow = true;
          }
        }
      } else {
        this._lowHighModeTicks = 0;
      }
    }
  }

  // Sends this tank to be drawn in a worker when vertexCount > WORKER_VERTICES and a worker is free.
  // Returns false to fall back to synchronous draw() (small tanks, Node, exports, or shimmer at rest).
  drawLive(ctx, pxPerMm, shown) {
    if (this.vertexCount <= WORKER_VERTICES) return false;
    const w = start();
    if (!w) return false;
    if (!this.busy && this.polys.some((p) => p.shimmer > 0)) return false;
    if (inFlight) return 'busy';
    if (!this.seamsDrawn) this._ensureEdgeContacts();
    let total = 0;
    for (const p of this.polys) total += p.n;
    const xy = new Float64Array(total * 2);
    const edgeTau = new Float32Array(total).fill(1);
    const edgeFaces = new Uint8Array(total);
    const edgeGap = new Float32Array(total);
    const edgeThick = new Float32Array(total);
    let off = 0;
    const polys = this.polys.map((poly) => {
      const { xy: from, n, group, cell } = poly;
      xy.set(from.subarray(0, n * 2), off * 2);
      if (poly.edgeTau?.length === n) edgeTau.set(poly.edgeTau, off);
      if (poly.edgeFaces?.length === n) edgeFaces.set(poly.edgeFaces, off);
      if (poly.edgeGap?.length === n) edgeGap.set(poly.edgeGap, off);
      if (poly.edgeThick?.length === n) edgeThick.set(poly.edgeThick, off);
      const p = { off, n, color: squeezedColour(poly.color, thickness(poly)), base: poly.color, tau: thickness(poly), group, cell, clear: Boolean(poly.clear) };
      off += n;
      return p;
    });
    onFrame = ({ bitmap, ms, kept, points }) => {
      if (shown({ ms, kept, points })) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.drawImage(bitmap, 0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.restore();
      }
      bitmap.close();
    };
    inFlight = true;
    w.postMessage({
      width: ctx.canvas.width, height: ctx.canvas.height, px: pxPerMm, W: this.width, H: this.height, bath: this.bath ?? 'transparent',
      tile: this.tileOn, offset: this.tileOffset, closeGaps: this.closeGaps, polys, xy, total,
      seam: this.seamsDrawn ? this.seam : 0, share: this.seamShare ?? 0, touch: this.touchReach, edgeTau, edgeFaces, edgeGap, edgeThick,
      tolPx: this.busy ? WHILE_MOVING_PX : AT_REST_PX, join: this.busy ? 'bevel' : 'round', busy: this.busy,
    }, [xy.buffer, edgeTau.buffer, edgeFaces.buffer, edgeGap.buffer, edgeThick.buffer]);
    return true;
  }
}
