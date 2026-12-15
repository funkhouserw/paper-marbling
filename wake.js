// Wake: Film, plus a bath that keeps moving. Tools push momentum into a 2D flow on a coarse grid:
//     w_t + u.grad w = nu lap w - friction w + curl(force),   u from w by a streamfunction
// Viscosity sets how long the flow lasts, so a thick bath loses it almost at once and a thin one
// coasts on after the tool stops. Past a Reynolds number of about 40, each tine also pushes from
// side to side at the rate a cylinder sheds vortices, which leaves a wobbling wake.
import { Film } from './film.js';
import { fft2, sinePlan } from './dst.js';
import { doubled, tileCell } from './tile.js';
import { thickness, squeezedColour } from './engine.js';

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
    return this;
  }

  // The vorticity of one grid read at the cell centres of another, so a change of grid keeps the flow.
  _resampled(w, old) {
    const g = this._gridFor(this.flowCell);
    const out = new Float64Array(g.nx * g.ny);
    for (let y = 0; y < g.ny; y++) {
      const ry = (g.y0 + (y + 0.5) * g.hy - old.y0) / old.hy - 0.5;
      const fy = this.tileOn ? ry : Math.max(0, Math.min(old.ny - 1.000001, ry));
      const j = Math.floor(fy);
      const c = fy - j;
      const off = this.tileOn ? this.tileOffset : null;
      for (let x = 0; x < g.nx; x++) {
        const rx = (g.x0 + (x + 0.5) * g.hx - old.x0) / old.hx - 0.5;
        const fx = this.tileOn ? rx : Math.max(0, Math.min(old.nx - 1.000001, rx));
        const i = Math.floor(fx);
        const a = fx - i;
        const p = tileCell(j, i, old.nx, old.ny, off), q = tileCell(j, i + 1, old.nx, old.ny, off);
        const r = tileCell(j + 1, i, old.nx, old.ny, off), t = tileCell(j + 1, i + 1, old.nx, old.ny, off);
        out[y * g.nx + x] = (w[p] * (1 - a) + w[q] * a) * (1 - c) + (w[r] * (1 - a) + w[t] * a) * c;
      }
    }
    return out;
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
    // A half-tile shift has to land on whole cells.
    if (this.tileOn && this.tileOffset === 'brick') nx = 2 * Math.round(nx / 2);
    if (this.tileOn && this.tileOffset === 'halfDrop') ny = 2 * Math.round(ny / 2);
    return { nx, ny, hx: this.width / nx, hy: this.height / ny, x0: -this.width / 2, y0: -this.height / 2, W: this.width, H: this.height };
  }

  get _flowGrid() {
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const padded = this._flowPadded;
    if (this._fg?.tiled === tiled && this._fg.offset === offset && this._fg.padded === padded) return this._fg;
    const { nx, ny, hx, hy, x0, y0, W, H } = this._gridFor(this.flowCell);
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
    this._fg = { tiled, offset, padded, nx, ny, hx, hy, x0, y0, lambda, px: sinePlan(nx), py: sinePlan(ny), a: new Float64Array(size), b: new Float64Array(size),
                 psi: new Float64Array(size), ux: new Float64Array(size), uy: new Float64Array(size), next: new Float64Array(size) };
    return this._fg;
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

  _advanceRake(op, dt) {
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
        (this._push ??= []).push([bx, by, tx * push - ty * side, ty * push + tx * side, dWake]);
      });
    }
    return done;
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

  _tineBody(bx, by, ex, ey, a) {
    return this._within(bx, by, ex, ey, BODY_REACH * a + 1, () => super._tineBody(bx, by, ex, ey, a));
  }

  // A tool's own motion, read at every point of the flow grid, sets the bath turning with it.
  _map(f, options) {
    if (this._feeding) {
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

  _feedFlow(w, g, dt) {
    const { tiled, nx, ny, hx, hy, moveX, moveY } = g;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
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
    this.vorticity?.fill(0);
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
  _solveTiled(g, w, friction, dt) {
    if (g.offset) return this._solveOffset(g, w, friction, dt);
    const { nx, ny, lambda, psi, a, b } = g;
    const size = nx * ny;
    const decay = this._decayTable(g, lambda, size, friction, dt, 1 / size);
    b.set(w);
    a.fill(0);
    fft2(b, a, nx, ny);
    for (let i = 0; i < size; i++) {
      if (lambda[i] === 0) { b[i] = 0; a[i] = 0; continue; }
      const keep = decay[i];
      const re = b[i] * keep;
      const im = a[i] * keep;
      b[i] = re - im / lambda[i];
      a[i] = im + re / lambda[i];
    }
    fft2(b, a, nx, ny, true);
    w.set(b);
    psi.set(a);
  }

  // An offset tile is solved on the rectangle of two tiles, which repeats normally. Whatever's in the
  // second tile is the first shifted by half, so the answer has the same symmetry, and the first is kept.
  _solveOffset(g, w, friction, dt) {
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
    for (let i = 0; i < size; i++) {
      if (lambda[i] === 0) { re[i] = 0; im[i] = 0; continue; }
      const keep = decay[i];
      const a = re[i] * keep;
      const b = im[i] * keep;
      re[i] = a - b / lambda[i];
      im[i] = b + a / lambda[i];
    }
    fft2(re, im, fx, fy, true);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        w[y * nx + x] = re[y * fx + x];
        psi[y * nx + x] = im[y * fx + x];
      }
    }
  }

  _stepFlow(dt) {
    const g = this._flowGrid;
    const { tiled, offset, nx, ny, hx, hy, x0, y0, lambda, psi, ux, uy, next, b } = g;
    if (this.vorticity?.length !== nx * ny) this.vorticity = new Float64Array(nx * ny);
    let w = this.vorticity;
    // Tools push.
    for (const [px, py, fx, fy, dWake] of this._push ?? []) {
      const sigma = Math.max(dWake, 1.0 * Math.max(hx, hy));
      const reach = 4 * sigma;
      const c = dt / (2 * Math.PI * sigma ** 4);
      const fromY = Math.floor((py - reach - y0) / hy), toY = (py + reach - y0) / hy;
      const fromX = Math.floor((px - reach - x0) / hx), toX = (px + reach - x0) / hx;
      for (let y = tiled ? fromY : Math.max(0, fromY); y <= (tiled ? toY : Math.min(ny - 1, toY)); y++) {
        const dy = y0 + (y + 0.5) * hy - py;
        for (let x = tiled ? fromX : Math.max(0, fromX); x <= (tiled ? toX : Math.min(nx - 1, toX)); x++) {
          const dx = x0 + (x + 0.5) * hx - px;
          w[tileCell(y, x, nx, ny, offset)] += c * (fx * dy - fy * dx) * Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
        }
      }
    }
    this._push = [];
    if (this._fed) this._feedFlow(w, g, dt);
    // Viscosity, friction, and the flow they leave.
    const friction = Math.max(this.flowTuning?.friction ?? LEAST_FRICTION, (2.5 * this.viscosity) / DEPTH ** 2);
    if (tiled) this._solveTiled(g, w, friction, dt);
    else {
      const decay = this._decayTable(g, lambda, nx * ny, friction, dt, 1);
      this._forward(g, w, b);
      for (let i = 0; i < nx * ny; i++) {
        b[i] *= decay[i];
        psi[i] = b[i] / lambda[i];
      }
      this._inverse(g, b, w);
      this._inverse(g, psi, psi);
    }
    let top = 0;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        // Psi is zero at the walls, so flow runs along them and never through.
        // On a tile the row beyond the edge is the far edge's row.
        const left = x > 0 ? psi[i - 1] : tiled ? psi[tileCell(y, x - 1, nx, ny, offset)] : -psi[i];
        const right = x < nx - 1 ? psi[i + 1] : tiled ? psi[tileCell(y, x + 1, nx, ny, offset)] : -psi[i];
        const down = y > 0 ? psi[i - nx] : tiled ? psi[tileCell(y - 1, x, nx, ny, offset)] : -psi[i];
        const up = y < ny - 1 ? psi[i + nx] : tiled ? psi[tileCell(y + 1, x, nx, ny, offset)] : -psi[i];
        ux[i] = (up - down) / (2 * hy);
        uy[i] = -(right - left) / (2 * hx);
        top = Math.max(top, Math.hypot(ux[i], uy[i]));
      }
    }
    this.flowAge = (this.flowAge ?? 0) + dt;
    if (top < CALM || this.flowAge > (this.flowTuning?.coast ?? LONGEST_COAST)) {
      this._stopFlow();
      return;
    }
    if (!this.flowing) this.flowAge = 0;
    this.flowing = true;
    const sample = offset ? (arr, x, y) => {
      const fx = (x - x0) / hx - 0.5;
      const fy = (y - y0) / hy - 0.5;
      const i0 = Math.floor(fx);
      const j0 = Math.floor(fy);
      const a = fx - i0;
      const c = fy - j0;
      return (arr[tileCell(j0, i0, nx, ny, offset)] * (1 - a) + arr[tileCell(j0, i0 + 1, nx, ny, offset)] * a) * (1 - c)
        + (arr[tileCell(j0 + 1, i0, nx, ny, offset)] * (1 - a) + arr[tileCell(j0 + 1, i0 + 1, nx, ny, offset)] * a) * c;
    } : tiled ? (arr, x, y) => {
      const fx = (x - x0) / hx - 0.5;
      const fy = (y - y0) / hy - 0.5;
      const i0 = Math.floor(fx);
      const j0 = Math.floor(fy);
      const a = fx - i0;
      const c = fy - j0;
      const i = mod(i0, nx);
      const j = mod(j0, ny);
      const i1 = (i + 1) % nx;
      const j1 = (j + 1) % ny;
      return (arr[j * nx + i] * (1 - a) + arr[j * nx + i1] * a) * (1 - c) + (arr[j1 * nx + i] * (1 - a) + arr[j1 * nx + i1] * a) * c;
    } : (arr, x, y) => {
      const fx = Math.max(0, Math.min(nx - 1.000001, (x - x0) / hx - 0.5));
      const fy = Math.max(0, Math.min(ny - 1.000001, (y - y0) / hy - 0.5));
      const i = Math.floor(fx);
      const j = Math.floor(fy);
      const a = fx - i;
      const c = fy - j;
      const k = j * nx + i;
      return (arr[k] * (1 - a) + arr[k + 1] * a) * (1 - c) + (arr[k + nx] * (1 - a) + arr[k + nx + 1] * a) * c;
    };
    // The flow carries its own vorticity, tracing back along a smooth interpolation so swirls stay sharp.
    // Flat allocation-free bicubic interpolation (avoids ~150k closure/array allocations per tick).
    const invHx = 1 / hx;
    const invHy = 1 / hy;
    const maxFx = nx - 1.000001;
    const maxFy = ny - 1.000001;
    const nx1 = nx - 1;
    const ny1 = ny - 1;
    for (let y = 0; y < ny; y++) {
      const pyBase = y0 + (y + 0.5) * hy;
      const rowOff = y * nx;
      for (let x = 0; x < nx; x++) {
        const i = rowOff + x;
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
        let lo = Infinity;
        let hi = -Infinity;
        let r0 = 0, r1 = 0, r2 = 0, r3 = 0;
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
        const val = r1 + 0.5 * ty * (r2 - r0 + ty * (2 * r0 - 5 * r1 + 4 * r2 - r3 + ty * (3 * (r1 - r2) + r3 - r0)));
        next[i] = val < lo ? lo : val > hi ? hi : val;
      }
    }
    w.set(next);
    this._map((x, y, out) => {
      const mx = x + (sample(ux, x, y) * dt) / 2;
      const my = y + (sample(uy, x, y) * dt) / 2;
      out[0] = x + sample(ux, mx, my) * dt;
      out[1] = y + sample(uy, mx, my) * dt;
    }, { slowNearWalls: false });
    this.lastFlowSpeed = top;
  }

  // Sends this tank to be drawn in a worker when vertexCount > WORKER_VERTICES and a worker is free.
  // Returns false to fall back to synchronous draw() (small tanks, Node, exports, or shimmer at rest).
  drawLive(ctx, pxPerMm, shown) {
    if (this.vertexCount <= WORKER_VERTICES) return false;
    const w = start();
    if (!w) return false;
    if (!this.busy && this.polys.some((p) => p.shimmer > 0)) return false;
    if (inFlight) return 'busy';
    let total = 0;
    for (const p of this.polys) total += p.n;
    const xy = new Float64Array(total * 2);
    const edgeTau = new Float32Array(total).fill(1);
    const edgeFaces = new Uint8Array(total);
    let off = 0;
    const polys = this.polys.map((poly) => {
      const { xy: from, n, group, cell } = poly;
      xy.set(from.subarray(0, n * 2), off * 2);
      if (poly.edgeTau?.length === n) edgeTau.set(poly.edgeTau, off);
      if (poly.edgeFaces?.length === n) edgeFaces.set(poly.edgeFaces, off);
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
      seam: this.seamsDrawn ? this.seam : 0, share: this.seamShare ?? 0, touch: this.touchReach, edgeTau, edgeFaces,
      tolPx: this.busy ? WHILE_MOVING_PX : AT_REST_PX, join: this.busy ? 'bevel' : 'round', busy: this.busy,
    }, [xy.buffer, edgeTau.buffer, edgeFaces.buffer]);
    return true;
  }
}
