// Film: ink as a film that carries pressure, on water that doesn't.
//
// Each tick with a growing drop solves one equation on a coarse grid and moves every outline
// point with the single velocity it gives:
//     -div grad p + k^2 p = s,   velocity = -grad p
// s is where drops are feeding ink in. k is large on water, so pressure dies within millimetres
// and films don't feel each other until they touch. On ink k is zero, so the push carries through
// and rings keep their area, as long as the film still reaches water. A film with no water left
// gets a small k, which lets old ink thicken rather than having nowhere to go.
//
// Pressure depends only on what's feeding right now, so when feeding stops all motion stops.
// Close to a drop, the exact radial map from pst-marble (see NOTICE) takes over, so rings stay round below
// grid size. Tools are unchanged. This is one-phase Hele-Shaw flow with a screened outer region.
import { Marble, isTranslucent, filmPressure, thickness } from './engine.js';
import { isClearPoly } from './seam.js';
import { wrapX, wrapY, tileCell, latticeShifts } from './tile.js';
import { underpaintWidth, contactGapPolys } from './thin.js';
import { prepareFrozenPolys, isPointInFrozenEntries, segmentCrossesPoly, pushOutOfFrozenPolys } from './obstacles.js';

const CELL = 5; // mm. Every setting here was tested together at this size.
const MARGIN = 250; // mm of surface beyond the tank, for when there are no walls
const WATER_REACH = 3.5; // mm; how far pressure carries past the ink's edge
const INK_GIVE = 500; // mm; how far a push reaches through ink that has no water left
const EDGE_COVERAGE = 0.2; // share of a cell covered by ink at which it counts as ink
const SOURCE_WIDTH = 6; // mm. Narrower sources make drops wander away from where they landed.
const SELF_DRIFT = 0.5; // most a source can read at its own centre from its own push, × Q/2πσ (lone ones read ≤ 0.33)
const EDGE_STEP = 2; // mm; the most a film's edge moves in one tick, so nothing folds
const STOPS_FACING = 0.02; // share of a film's edge facing water at which spreading stops
const FULL_FACING = 0.2; // above this much further, spreading is unaffected
const GIVE_BELOW = 0.05; // ink only gives when less than this much of its edge faces water
const GROWTH_DONE = 0.015; // a drop rests when this share of its plain area remains
const SPREAD_TIME_LIMIT = 3; // spreading ends after this many times a drop's growth time
const FEED_TIME_LIMIT = 6; // and every drop ends after this many, whatever else is happening
const SOLVER_CYCLES = 3;
const VELOCITY_BLUR = 1; // passes
const ROUND_WITHIN = 2; // cells; how far a film's edge can vary and still count as round
const SUB_ROWS = 4; // scanlines per grid row when measuring coverage
const NEARLY_ZERO = 1e-9; // keeps the solver well behaved where k would be exactly zero
// Painted under every drop, so a gap thinner than twice this shows ink instead of the bath.
// Gaps stop closing at about one cell. This also grows edges facing real water by this much.
const CLOSE_GAPS = 3.5; // mm
// The compression limit. A film's cap on thickness is its own spreading (poly.tauMax), or this.
const FILM_TAU_MAX = 4;
// Edge contacts (#33): measured on a grid this fine (mm), every this many ticks while ink moves.
const EDGE_CELL = 1.5;
const EDGE_EVERY = 4;
// The least squeeze where two fronts press on each other.
const CONTACT_SQUEEZE = 0.5;
// A drop whose gall beats the ink it lands in by this share of its pressure opens to its full spread
// (gall 1.5 over gall 1 is 0.17).
const GALL_OPENS = 0.15;
// Smoothly damp drop feed as remaining compressible room in a bounded tank drops below this share of tank area.
const SLACK_BAND = 0.02;
const PRESSURE_KNEE = 0.98;
const invFilmPressure = (pi, tauMax) => {
  if (!(pi > 0)) return 1;
  const m = Math.max(1.01, tauMax);
  const knee = 1 + (m - 1) * PRESSURE_KNEE;
  const piKnee = filmPressure(knee, m);
  if (pi <= piKnee) {
    const c = pi + m / (m - 1);
    return Math.max(1, (m * c) / (m + c));
  }
  return knee + (pi - piKnee) * (1 - knee / m) ** 2;
};

const polygonArea = ({ xy, n }) => {
  let sum = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) sum += xy[j * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[j * 2 + 1];
  return Math.abs(sum) / 2;
};

// Each cell's neighbours in the four directions, or -1 at an edge that isn't joined to anything.
const linksFor = (nx, ny, joined, offset = null) => {
  const size = nx * ny;
  const west = new Int32Array(size), east = new Int32Array(size), south = new Int32Array(size), north = new Int32Array(size);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      west[i] = x > 0 ? i - 1 : joined ? tileCell(y, x - 1, nx, ny, offset) : -1;
      east[i] = x < nx - 1 ? i + 1 : joined ? tileCell(y, x + 1, nx, ny, offset) : -1;
      south[i] = y > 0 ? i - nx : joined ? tileCell(y - 1, x, nx, ny, offset) : -1;
      north[i] = y < ny - 1 ? i + nx : joined ? tileCell(y + 1, x, nx, ny, offset) : -1;
    }
  }
  return { west, east, south, north };
};
const mod = (i, n) => ((i % n) + n) % n;

export class Film extends Marble {
  // The pressure grid joins up at the seams, so films meet and push across them.
  get tileSupported() { return true; }

  step() {
    super.step();
    this._edgeStep();
  }

  // Film's fronts stop up to about a grid cell apart when they meet (what its gap-closing underpaint
  // covered), so outlines that close count as touching.
  get touchReach() { return Math.max(2 * this.seam, 1.5 * CLOSE_GAPS); }

  // What each outline's edge touches, and how squeezed its ink is there (#33, Ilse's soap-bubble
  // seams): poly.edgeFaces[i] is 0 where point i faces bare bath (a stop-short gap, drawn as a white
  // seam), 1 where it presses on a film of its own colour, 2 on another colour (contact: a darkened
  // band, a Plateau border, instead of white); poly.edgeTau[i] is the squeeze τ ≥ 1 there, which
  // sets that band's width and darkness. Refreshed every few ticks while ink moves and once at rest;
  // arrays whose length isn't the outline's point count are stale and should be ignored.
  _edgeStep() {
    if (!this.busy) {
      if (this._edgesAtRest) return;
      this._edgesAtRest = true;
      this._updateEdges();
      return;
    }
    this._edgesAtRest = false;
    // On heavy Wake/Film tanks (>20k verts) with seams ON while moving, drawworker uses its
    // fastMoving path and skips edge marks until rest. Relax cadence to every 12 ticks (at
    // tick % 12 === 4, which never collides with _simplify/_cutFilaments at tick % 15 === 0)
    // and use this.tick so cadence stays aligned across saveState/loadState.
    // Small tanks and seams-off tanks keep exact HEAD cadence.
    const heavySeamed = this.seamsDrawn && (this.vertexCount ?? 0) > 20000;
    if (heavySeamed) {
      if (this.tick % 12 !== 4) return;
    } else if (this.tick % EDGE_EVERY !== 0) {
      return;
    }
    this._updateEdges();
  }

  _ensureEdgeContacts() {
    for (const poly of this.polys) {
      if (poly.group || poly.cell || isClearPoly(poly) || isTranslucent(poly.color)) continue;
      if (poly.n >= 3 && (poly.edgeFaces?.length !== poly.n || poly.edgeGap?.length !== poly.n || poly.edgeThick?.length !== poly.n)) {
        this._updateEdges();
        return;
      }
    }
  }

  _inkArea(poly, excludeSameColor = true) {
    if (isClearPoly(poly)) return 0;
    if (!this.tileOn && excludeSameColor) return super._inkArea(poly);
    const at = this.polys.indexOf(poly);
    const area = polygonArea(poly);
    if (at < 0 || poly.group) return area;
    const box = (q) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < q.n; i++) {
        const x = q.xy[i * 2], y = q.xy[i * 2 + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      return [x0, y0, x1, y1];
    };
    const holds = (q, x, y) => {
      let w = false;
      for (let i = 0, k = q.n - 1; i < q.n; k = i++) {
        const ay = q.xy[k * 2 + 1], by = q.xy[i * 2 + 1];
        if ((ay > y) !== (by > y) && x < q.xy[k * 2] + ((y - ay) * (q.xy[i * 2] - q.xy[k * 2])) / (by - ay)) w = !w;
      }
      return w;
    };
    const W = this.width, H = this.height, off = this.tileOffset;
    const b = box(poly);
    const inside = [];
    for (let k = at + 1; k < this.polys.length; k++) {
      const q = this.polys[k];
      if (q.group || !q.n || (excludeSameColor && q.color === poly.color)) continue;
      const c = box(q);
      if (this.tileOn) {
        for (const [sx, sy] of latticeShifts(b[0] - c[0] - 1e-6, b[2] - c[2] + 1e-6, b[1] - c[1] - 1e-6, b[3] - c[3] + 1e-6, W, H, off)) {
          if (c[0] + sx < b[0] - 1e-6 || c[2] + sx > b[2] + 1e-6 || c[1] + sy < b[1] - 1e-6 || c[3] + sy > b[3] + 1e-6) continue;
          if (holds(poly, q.xy[0] + sx, q.xy[1] + sy)) {
            inside.push({ q, sx, sy, c: [c[0] + sx, c[1] + sy, c[2] + sx, c[3] + sy] });
            break;
          }
        }
      } else {
        if (c[0] < b[0] || c[2] > b[2] || c[1] < b[1] || c[3] > b[3]) continue;
        if (holds(poly, q.xy[0], q.xy[1])) inside.push({ q, sx: 0, sy: 0, c });
      }
    }
    let covered = 0;
    for (const item of inside) {
      const px = item.q.xy[0] + item.sx, py = item.q.xy[1] + item.sy;
      if (!inside.some((r) => r !== item && px >= r.c[0] && px <= r.c[2] && py >= r.c[1] && py <= r.c[3] && holds(r.q, px - r.sx, py - r.sy))) {
        covered += polygonArea(item.q);
      }
    }
    return Math.max(0, area - covered);
  }

  _updateEdges() {
    const { polys } = this;
    const torus = this.tileOn;
    const off = torus ? this.tileOffset : null;
    const W = this.width, H = this.height;
    let x0 = -W / 2, x1 = W / 2, y0 = -H / 2, y1 = H / 2;
    let nx, ny, hx, hy;
    if (torus) {
      nx = Math.max(2, Math.round(W / EDGE_CELL));
      ny = Math.max(2, Math.round(H / EDGE_CELL));
      if (off === 'brick') nx = 2 * Math.round(nx / 2);
      if (off === 'halfDrop') ny = 2 * Math.round(ny / 2);
      hx = W / nx;
      hy = H / ny;
    } else {
      for (const { xy, n } of polys) {
        for (let i = 0; i < n; i++) {
          const x = xy[i * 2], y = xy[i * 2 + 1];
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
      const pad = this.touchReach + EDGE_CELL;
      x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
      hx = EDGE_CELL;
      hy = EDGE_CELL;
      nx = Math.ceil((x1 - x0) / hx);
      ny = Math.ceil((y1 - y0) / hy);
    }
    const label = this._edgeLabels?.length === nx * ny ? this._edgeLabels.fill(0) : (this._edgeLabels = new Int32Array(nx * ny));
    const toCol = (x) => (x - x0) / hx - 0.5, toRow = (y) => (y - y0) / hy - 0.5;
    const rows = Array.from({ length: ny }, () => []);
    // Which shape is on top in each cell, painted in drawing order; a hole (a later loop of a group)
    // paints the bath back.
    for (let p = 0; p < polys.length; p++) {
      const poly = polys[p];
      const { xy, n, group } = poly;
      const hole = (group && polys[p - 1]?.group === group) || isClearPoly(poly);
      for (const [sx, sy] of this.tileShifts([poly])) {
        let lo = ny, hi = -1;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const ry0 = toRow(xy[j * 2 + 1] + sy), ry1 = toRow(xy[i * 2 + 1] + sy);
          const from = Math.max(0, Math.ceil(Math.min(ry0, ry1))), to = Math.min(ny - 1, Math.ceil(Math.max(ry0, ry1)) - 1);
          const rx0 = toCol(xy[j * 2] + sx), rx1 = toCol(xy[i * 2] + sx);
          for (let r = from; r <= to; r++) rows[r].push(rx0 + ((rx1 - rx0) * (r - ry0)) / (ry1 - ry0));
          if (from <= to) { lo = Math.min(lo, from); hi = Math.max(hi, to); }
        }
        for (let r = lo; r <= hi; r++) {
          const c = rows[r].sort((a, b) => a - b);
          for (let k = 0; k + 1 < c.length; k += 2) {
            for (let col = Math.max(0, Math.ceil(c[k])); col <= Math.min(nx - 1, Math.floor(c[k + 1])); col++) label[r * nx + col] = hole ? 0 : p + 1;
          }
          c.length = 0;
        }
      }
    }
    const reach = this.seamsDrawn ? this.touchReach : 5.5;
    const stepDist = Math.min(hx, hy) / 2;
    for (let p = 0; p < polys.length; p++) {
      const poly = polys[p];
      const { xy, n } = poly;
      if (n < 3 || isClearPoly(poly)) continue;
      let twice = 0;
      for (let i = 0, k = n - 1; i < n; k = i++) twice += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
      const out = twice > 0 ? 1 : -1; // counter-clockwise: outside is to the right of each edge
      const tau = thickness(poly);
      const faces = poly.edgeFaces?.length === n ? poly.edgeFaces : (poly.edgeFaces = new Uint8Array(n));
      const taus = poly.edgeTau?.length === n ? poly.edgeTau : (poly.edgeTau = new Float32Array(n));
      const gaps = poly.edgeGap?.length === n ? poly.edgeGap : (poly.edgeGap = new Float32Array(n));
      const thicks = poly.edgeThick?.length === n ? poly.edgeThick : (poly.edgeThick = new Float32Array(n));
      for (let i = 0; i < n; i++) {
        const a = i === 0 ? n - 1 : i - 1, b = i === n - 1 ? 0 : i + 1;
        const tx = xy[b * 2] - xy[a * 2], ty = xy[b * 2 + 1] - xy[a * 2 + 1];
        const len = Math.hypot(tx, ty) || 1;
        const onx = (out * ty) / len, ony = (-out * tx) / len;
        // Out along the normal, a cell at a time, as far as reach: the first other film met is
        // what this point touches (fronts that met can be a millimetre or so apart, and curve away
        // from each other towards the ends of the contact).
        let q = null;
        let hitDist = 0;
        for (let dist = Math.min(hx, hy); dist <= reach + 1e-9 && !q; dist += stepDist) {
          const sx = xy[i * 2] + onx * dist, sy = xy[i * 2 + 1] + ony * dist;
          const col = Math.round(toCol(sx)), row = Math.round(toRow(sy));
          const other = torus
            ? label[tileCell(row, col, nx, ny, off)] - 1
            : col >= 0 && row >= 0 && col < nx && row < ny ? label[row * nx + col] - 1 : -1;
          if (other >= 0 && other !== p) { q = polys[other]; hitDist = dist; }
        }
        faces[i] = !q ? 0 : q.color === poly.color ? 1 : 2;
        gaps[i] = q ? hitDist : 0;
        let th = 0;
        if (!this.seamsDrawn && q) {
          th = 6.0;
          for (let dist = stepDist; dist <= 6.0 + 1e-9; dist += stepDist) {
            const sx = xy[i * 2] - onx * dist, sy = xy[i * 2 + 1] - ony * dist;
            const col = Math.round(toCol(sx)), row = Math.round(toRow(sy));
            const other = torus
              ? label[tileCell(row, col, nx, ny, off)] - 1
              : col >= 0 && row >= 0 && col < nx && row < ny ? label[row * nx + col] - 1 : -1;
            if (other !== p) { th = dist; break; }
          }
        }
        thicks[i] = th;
        // Where fronts press on each other the ink there is squeezed at least a little, even when the
        // films as a whole aren't: the darkened line where two films meet.
        taus[i] = faces[i] ? Math.max(tau, 1 + CONTACT_SQUEEZE) : 1;
      }
    }
  }

  get spreadFactor() { return 4; }
  get evenWalls() { return true; }
  get _shouldDeflectDrops() { return false; }

  get closeGaps() { return CLOSE_GAPS; }

  // Rebuilt when the walls change, because without walls the grid extends past the tank.
  _getGrid() {
    const torus = this.tileOn;
    const pad = this.wallsOn || torus ? 0 : MARGIN;
    const offset = torus ? this.tileOffset : null;
    let nx = Math.round((this.width + 2 * pad) / CELL);
    let ny = Math.round((this.height + 2 * pad) / CELL);
    // A half-tile shift has to land on whole cells.
    if (offset === 'brick') nx = 2 * Math.round(nx / 2);
    if (offset === 'halfDrop') ny = 2 * Math.round(ny / 2);
    const key = `${nx}x${ny}${torus ? `torus${offset}` : ''}`;
    if (this._grid?.key === key) return this._grid;
    const levels = [];
    for (let a = nx, b = ny, h = CELL; ; a /= 2, b /= 2, h *= 2) {
      const size = a * b;
      levels.push({ nx: a, ny: b, h, p: new Float64Array(size), f: new Float64Array(size),
                    k: new Float64Array(size), r: new Float64Array(size), t: new Float64Array(size), ...linksFor(a, b, torus, offset) });
      if (a % 2 || b % 2 || Math.min(a, b) < 12) break;
      if (offset === 'brick' && (a / 2) % 2) break;
      if (offset === 'halfDrop' && (b / 2) % 2) break;
    }
    const size = nx * ny;
    this._grid = {
      key, nx, ny, x0: -this.width / 2 - pad, y0: -this.height / 2 - pad, open: pad > 0, torus, offset, levels,
      coverage: new Float64Array(size), label: new Int32Array(size), ink: new Uint8Array(size), seam: new Uint8Array(size),
      ux: new Float64Array(size), uy: new Float64Array(size), ex: new Float64Array(size), ey: new Float64Array(size),
      crossings: Array.from({ length: ny * SUB_ROWS }, () => []), spans: Array.from({ length: ny * SUB_ROWS }, () => []),
    };
    return this._grid;
  }

  // How much of each cell holds ink. Overlapping outlines count once; clear cutouts reopen bare water in painter's order.
  _measureCoverage(g) {
    const { nx, ny, x0, y0, coverage, crossings, spans } = g;
    const rowHeight = CELL / SUB_ROWS;
    const rows = ny * SUB_ROWS;
    coverage.fill(0);
    for (const s of spans) s.length = 0;
    const mergeIntervals = (list) => {
      if (list.length < 2) return list;
      list.sort((p, q) => p[0] - q[0]);
      let w = 0;
      for (let i = 1; i < list.length; i++) {
        if (list[i][0] <= list[w][1]) list[w][1] = Math.max(list[w][1], list[i][1]);
        else list[++w] = list[i];
      }
      list.length = w + 1;
      return list;
    };
    const subtractInterval = (list, a, b) => {
      if (!list.length || !(b > a)) return;
      mergeIntervals(list);
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const [s, e] = list[i];
        if (e <= a || s >= b) { out.push([s, e]); continue; }
        if (s < a) out.push([s, a]);
        if (b < e) out.push([b, e]);
      }
      list.length = 0;
      for (const iv of out) list.push(iv);
    };
    for (const poly of this.polys) {
      const { xy, n } = poly;
      const clear = isClearPoly(poly);
      // On a repeating tank an outline can run past the tile, so every copy that shows counts.
      for (const [sx, sy] of this.tileShifts([poly])) {
        let lo = rows;
        let hi = -1;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const a = (xy[j * 2 + 1] + sy - y0) / rowHeight - 0.5;
          const b = (xy[i * 2 + 1] + sy - y0) / rowHeight - 0.5;
          const from = Math.max(0, Math.ceil(Math.min(a, b)));
          const to = Math.min(rows - 1, Math.ceil(Math.max(a, b)) - 1);
          for (let r = from; r <= to; r++) {
            crossings[r].push((xy[j * 2] + sx + (xy[i * 2] - xy[j * 2]) * (r - a) / (b - a) - x0) / CELL);
          }
          if (from <= to) { lo = Math.min(lo, from); hi = Math.max(hi, to); }
        }
        for (let r = lo; r <= hi; r++) {
          const c = crossings[r].sort((p, q) => p - q);
          for (let k = 0; k + 1 < c.length; k += 2) {
            if (clear) subtractInterval(spans[r], c[k], c[k + 1]);
            else spans[r].push([c[k], c[k + 1]]);
          }
          c.length = 0;
        }
      }
    }
    const fill = (row, from, to) => {
      const a = Math.max(0, from);
      const b = Math.min(nx, to);
      for (let i = Math.floor(a), end = Math.min(nx - 1, Math.ceil(b) - 1); i <= end && b > a; i++) {
        coverage[row + i] += (Math.min(i + 1, b) - Math.max(i, a)) / SUB_ROWS;
      }
    };
    for (let r = 0; r < rows; r++) {
      if (!spans[r].length) continue;
      const row = Math.floor(r / SUB_ROWS) * nx;
      const list = mergeIntervals(spans[r]);
      for (let i = 0; i < list.length; i++) fill(row, list[i][0], list[i][1]);
    }
  }

  // Finds separate films and how much of each one's edge still faces water.
  _findFilms(g, feeding, sourceWidth) {
    const { nx, ny, x0, y0, coverage, label, ink, seam, open, torus } = g;
    const { west, east, south, north } = g.levels[0];
    label.fill(0);
    seam.fill(0);
    // A landing drop brings its own ink, even before its outline shows on the grid.
    // Clear gall water drops are holes, not ink, so they must not fake ink coverage.
    // Clamp the pre-birth coverage disc to each drop's actual radius so small Fill dots
    // don't weld to neighbours across bare water before their outlines touch.
    for (const op of feeding) {
      if (op.clear) continue;
      const cx = (op.x - x0) / CELL - 0.5;
      const cy = (op.y - y0) / CELL - 0.5;
      const rDrop = Math.sqrt(Math.max(op.area || 0, op.plain || 0) / Math.PI);
      const reach = Math.min(2.5 * sourceWidth, Math.max(CELL * 0.55, rDrop)) / CELL;
      const fromY = Math.floor(cy - reach - 1), toY = cy + reach + 1;
      const fromX = Math.floor(cx - reach - 1), toX = cx + reach + 1;
      for (let y = torus ? fromY : Math.max(0, fromY); y <= (torus ? toY : Math.min(ny - 1, toY)); y++) {
        for (let x = torus ? fromX : Math.max(0, fromX); x <= (torus ? toX : Math.min(nx - 1, toX)); x++) {
          // Fractional, because a stepped set of cells stamps its shape on the growing drop.
          const share = Math.max(0, Math.min(1, reach + 0.5 - Math.hypot(x - cx, y - cy)));
          const i = tileCell(y, x, nx, ny, g.offset);
          if (share > coverage[i]) coverage[i] = share;
        }
      }
    }
    for (let i = 0; i < nx * ny; i++) ink[i] = coverage[i] >= EDGE_COVERAGE ? 1 : 0;
    const parent = [0];
    const stack = [];
    for (let s = 0; s < nx * ny; s++) {
      if (!ink[s] || label[s]) continue;
      const id = parent.length;
      parent.push(id);
      label[s] = id;
      stack.push(s);
      while (stack.length) {
        const i = stack.pop();
        for (const j of [west[i], east[i], south[i], north[i]]) {
          if (j >= 0 && ink[j] && !label[j]) { label[j] = id; stack.push(j); }
        }
      }
    }
    const find = (a) => {
      while (parent[a] !== a) a = parent[a] = parent[parent[a]];
      return a;
    };
    // A water cell with ink on opposite sides is a closing seam: its films have touched.
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (ink[i]) continue;
        const left = west[i] >= 0 && ink[west[i]];
        const right = east[i] >= 0 && ink[east[i]];
        const down = south[i] >= 0 && ink[south[i]];
        const up = north[i] >= 0 && ink[north[i]];
        if (!((left && right) || (down && up))) continue;
        seam[i] = 1;
        const sides = [left && label[west[i]], right && label[east[i]], down && label[south[i]], up && label[north[i]]].filter(Boolean);
        for (const side of sides) parent[find(side)] = find(sides[0]);
      }
    }
    const area = new Float64Array(parent.length);
    const edge = new Float64Array(parent.length);
    const faces = (j) => !ink[j] && !seam[j];
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (!ink[i]) continue;
        const film = find(label[i]);
        area[film] += CELL * CELL;
        // Walls aren't water. The grid's far edge, with no walls, counts as open water.
        for (const j of [west[i], east[i], south[i], north[i]]) if (j >= 0 ? faces(j) : open) edge[film] += CELL;
      }
    }
    // Compared with a circle of the same area. A stepped outline measures 4/pi too long.
    const facing = area.map((a, film) => (a ? Math.min(1, (edge[film] * Math.PI) / 4 / (2 * Math.sqrt(Math.PI * a))) : 0));
    return { facingAt: (i) => (label[i] ? facing[find(label[i])] : 1), filmAt: (i) => (label[i] ? find(label[i]) : 0) };
  }

  // Builds per-face Neumann conductance (cW/cE/cS/cN) and cell solid masks on all multigrid levels.
  _syncGridObstacles(g) {
    const entries = this._frozenEntries();
    if (!entries.length) {
      g.hasObs = false;
      g.obsEntries = null;
      g.obsEpoch = this._freezeEpoch;
      return;
    }
    if (g.hasObs && g.obsEpoch === this._freezeEpoch) return;
    const { nx, ny, x0, y0, open, torus, offset, levels } = g;
    const W = this.width, H = this.height;
    const L0 = levels[0];
    const size = nx * ny;
    L0.solid ??= new Uint8Array(size);
    L0.cW ??= new Float64Array(size);
    L0.cE ??= new Float64Array(size);
    L0.cS ??= new Float64Array(size);
    L0.cN ??= new Float64Array(size);
    const { west, east, south, north, solid, cW, cE, cS, cN } = L0;
    const opts = { tiled: torus, offset, W, H };
    for (let y = 0; y < ny; y++) {
      const cy = y0 + (y + 0.5) * CELL;
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        const cx = x0 + (x + 0.5) * CELL;
        solid[i] = isPointInFrozenEntries(cx, cy, entries, opts) ? 1 : 0;
      }
    }
    const crossesAny = (ax, ay, bx, by) => {
      for (const { poly, b, shifts } of entries) {
        for (const [sx, sy] of shifts) {
          if (segmentCrossesPoly(ax - sx, ay - sy, bx - sx, by - sy, poly, b)) return true;
        }
      }
      return false;
    };
    for (let y = 0; y < ny; y++) {
      const cy = y0 + (y + 0.5) * CELL;
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        const cx = x0 + (x + 0.5) * CELL;
        const w = west[i];
        if (w < 0) {
          cW[i] = open && !solid[i] ? 1 : 0;
        } else {
          let blocked = solid[i] || solid[w];
          if (!blocked) {
            blocked = crossesAny(cx, cy, cx - CELL, cy);
            if (!blocked && torus && x === 0) {
              const wx = x0 + ((w % nx) + 0.5) * CELL;
              const wy = y0 + (Math.floor(w / nx) + 0.5) * CELL;
              blocked = crossesAny(wx, wy, wx + CELL, wy);
            }
          }
          cW[i] = blocked ? 0 : 1;
          cE[w] = cW[i];
        }
        if (east[i] < 0) cE[i] = open && !solid[i] ? 1 : 0;

        const s = south[i];
        if (s < 0) {
          cS[i] = open && !solid[i] ? 1 : 0;
        } else {
          let blocked = solid[i] || solid[s];
          if (!blocked) {
            blocked = crossesAny(cx, cy, cx, cy - CELL);
            if (!blocked && torus && y === 0) {
              const sx2 = x0 + ((s % nx) + 0.5) * CELL;
              const sy2 = y0 + (Math.floor(s / nx) + 0.5) * CELL;
              blocked = crossesAny(sx2, sy2, sx2, sy2 + CELL);
            }
          }
          cS[i] = blocked ? 0 : 1;
          cN[s] = cS[i];
        }
        if (north[i] < 0) cN[i] = open && !solid[i] ? 1 : 0;
      }
    }
    for (let lvl = 1; lvl < levels.length; lvl++) {
      const F = levels[lvl - 1], C = levels[lvl];
      const csz = C.nx * C.ny;
      C.solid ??= new Uint8Array(csz);
      C.cW ??= new Float64Array(csz);
      C.cE ??= new Float64Array(csz);
      C.cS ??= new Float64Array(csz);
      C.cN ??= new Float64Array(csz);
      for (let cy = 0; cy < C.ny; cy++) {
        const fy = cy * 2;
        for (let cx = 0; cx < C.nx; cx++) {
          const fx = cx * 2;
          const ci = cy * C.nx + cx;
          const i00 = fy * F.nx + fx, i01 = i00 + 1;
          const i10 = i00 + F.nx, i11 = i10 + 1;
          C.solid[ci] = (F.solid[i00] && F.solid[i01] && F.solid[i10] && F.solid[i11]) ? 1 : 0;
          C.cW[ci] = 0.5 * (F.cW[i00] + F.cW[i10]);
          if (C.west[ci] >= 0) C.cE[C.west[ci]] = C.cW[ci];
          if (C.east[ci] < 0) C.cE[ci] = 0.5 * (F.cE[i01] + F.cE[i11]);
          C.cS[ci] = 0.5 * (F.cS[i00] + F.cS[i01]);
          if (C.south[ci] >= 0) C.cN[C.south[ci]] = C.cS[ci];
          if (C.north[ci] < 0) C.cN[ci] = 0.5 * (F.cN[i10] + F.cN[i11]);
        }
      }
    }
    g.hasObs = true;
    g.obsEntries = entries;
    g.obsEpoch = this._freezeEpoch;
  }

  // A round film with one drop feeding it needs no grid: the exact radial map from pst-marble is
  // right for it, and a grid would imprint its own shape. Returns those drops and how far they reach.
  _roundFilms(g, feeding, filmAt) {
    const { nx, ny, x0, y0, ink, open, torus } = g;
    const { west, east, south, north } = g.levels[0];
    const owners = new Map();
    const atCell = (op) => this._cellAt(g, op.x, op.y);
    for (const op of feeding) {
      if (!(op.feed > 0) || op.clear) continue;
      const film = filmAt(atCell(op));
      owners.set(film, owners.has(film) ? null : op);
    }
    const ranges = new Map();
    for (const [film, op] of owners) if (op && film) ranges.set(film, { op, near: Infinity, far: 0, ok: true });
    if (!ranges.size) return new Map();
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (!ink[i]) continue;
        const range = ranges.get(filmAt(i));
        if (!range) continue;
        const onGridEdge = !torus && (x === 0 || y === 0 || x === nx - 1 || y === ny - 1);
        if (onGridEdge && !open) range.ok = false;
        if (!onGridEdge && ink[west[i]] && ink[east[i]] && ink[south[i]] && ink[north[i]]) continue;
        let dx = x0 + (x + 0.5) * CELL - range.op.x;
        let dy = y0 + (y + 0.5) * CELL - range.op.y;
        if (torus) { const ax = dx; dx = wrapX(ax, dy, this.width, this.height, g.offset); dy = wrapY(ax, dy, this.width, this.height, g.offset); }
        const d = Math.hypot(dx, dy);
        range.near = Math.min(range.near, d);
        range.far = Math.max(range.far, d);
      }
    }
    if (g.hasObs && g.obsEntries?.length) {
      for (const range of ranges.values()) {
        if (!range.ok) continue;
        const pad = range.far + 4 * CELL;
        for (const { b, shifts } of g.obsEntries) {
          for (const [sx, sy] of shifts) {
            if (range.op.x >= b[0] + sx - pad && range.op.x <= b[1] + sx + pad
              && range.op.y >= b[2] + sy - pad && range.op.y <= b[3] + sy + pad) {
              range.ok = false;
              break;
            }
          }
          if (!range.ok) break;
        }
      }
    }
    const exact = new Map();
    for (const { op, near, far, ok } of ranges.values()) {
      if (ok && far - near <= ROUND_WITHIN * CELL + 0.04 * far) exact.set(op, far + 2 * CELL);
    }
    return exact;
  }

  // The cell holding a point: clamped to the grid, or wrapped into it on a repeating tank.
  _cellAt(g, x, y) {
    const { nx, ny, x0, y0, torus } = g;
    const col = Math.round((x - x0) / CELL - 0.5);
    const row = Math.round((y - y0) / CELL - 0.5);
    if (torus) return tileCell(row, col, nx, ny, g.offset);
    return Math.max(0, Math.min(ny - 1, row)) * nx + Math.max(0, Math.min(nx - 1, col));
  }

  // The share of a drop's own outline with water just outside it.
  _ownEdgeFacing(op, g) {
    if (!op.poly) return 1;
    const { nx, ny, x0, y0, coverage, open, torus } = g;
    const { xy, n } = op.poly;
    const step = Math.max(1, Math.floor(n / 64));
    let water = 0;
    let samples = 0;
    for (let i = 0; i < n; i += step) {
      const dx = xy[i * 2] - op.x;
      const dy = xy[i * 2 + 1] - op.y;
      const d = Math.hypot(dx, dy) || 1;
      const col = Math.round((xy[i * 2] + (dx / d) * 1.5 * CELL - x0) / CELL - 0.5);
      const row = Math.round((xy[i * 2 + 1] + (dy / d) * 1.5 * CELL - y0) / CELL - 0.5);
      samples++;
      if (!torus && (col < 0 || col >= nx || row < 0 || row >= ny)) { if (open) water++; continue; }
      if (coverage[tileCell(row, col, nx, ny, g.offset)] < EDGE_COVERAGE) water++;
    }
    return water / samples;
  }

  // Damped Jacobi, which treats mirrored cells alike, so symmetric input gives symmetric output.
  _smooth(L, sweeps) {
    const { nx, ny, h, f, k, west, east, south, north } = L;
    const open = this._grid.open;
    const hasObs = this._grid.hasObs;
    const solid = hasObs ? L.solid : null;
    const cW = hasObs ? L.cW : null, cE = hasObs ? L.cE : null;
    const cS = hasObs ? L.cS : null, cN = hasObs ? L.cN : null;
    const inv = 1 / (h * h);
    const weight = 0.8;
    let { p, t } = L;
    for (let s = 0; s < sweeps; s++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const i = y * nx + x;
          if (solid && solid[i]) { t[i] = 0; continue; }
          let sum = 0;
          let d = 0;
          if (hasObs) {
            const cw = cW[i], ce = cE[i], cs = cS[i], cn = cN[i];
            if (west[i] >= 0) { sum += cw * p[west[i]]; d += cw; } else if (open) d += cw;
            if (east[i] >= 0) { sum += ce * p[east[i]]; d += ce; } else if (open) d += ce;
            if (south[i] >= 0) { sum += cs * p[south[i]]; d += cs; } else if (open) d += cs;
            if (north[i] >= 0) { sum += cn * p[north[i]]; d += cn; } else if (open) d += cn;
          } else {
            if (west[i] >= 0) { sum += p[west[i]]; d++; } else if (open) d++;
            if (east[i] >= 0) { sum += p[east[i]]; d++; } else if (open) d++;
            if (south[i] >= 0) { sum += p[south[i]]; d++; } else if (open) d++;
            if (north[i] >= 0) { sum += p[north[i]]; d++; } else if (open) d++;
          }
          const denom = d * inv + k[i];
          t[i] = denom > 0 ? (1 - weight) * p[i] + (weight * (f[i] + sum * inv)) / denom : 0;
        }
      }
      [p, t] = [t, p];
    }
    L.p = p;
    L.t = t;
  }

  _residual(L) {
    const { nx, ny, h, p, f, k, r, west, east, south, north } = L;
    const open = this._grid.open;
    const hasObs = this._grid.hasObs;
    const solid = hasObs ? L.solid : null;
    const cW = hasObs ? L.cW : null, cE = hasObs ? L.cE : null;
    const cS = hasObs ? L.cS : null, cN = hasObs ? L.cN : null;
    const inv = 1 / (h * h);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (solid && solid[i]) { r[i] = 0; continue; }
        let sum = 0;
        let d = 0;
        if (hasObs) {
          const cw = cW[i], ce = cE[i], cs = cS[i], cn = cN[i];
          if (west[i] >= 0) { sum += cw * p[west[i]]; d += cw; } else if (open) d += cw;
          if (east[i] >= 0) { sum += ce * p[east[i]]; d += ce; } else if (open) d += ce;
          if (south[i] >= 0) { sum += cs * p[south[i]]; d += cs; } else if (open) d += cs;
          if (north[i] >= 0) { sum += cn * p[north[i]]; d += cn; } else if (open) d += cn;
        } else {
          if (west[i] >= 0) { sum += p[west[i]]; d++; } else if (open) d++;
          if (east[i] >= 0) { sum += p[east[i]]; d++; } else if (open) d++;
          if (south[i] >= 0) { sum += p[south[i]]; d++; } else if (open) d++;
          if (north[i] >= 0) { sum += p[north[i]]; d++; } else if (open) d++;
        }
        r[i] = f[i] - ((d * p[i] - sum) * inv + k[i] * p[i]);
      }
    }
  }

  _vCycle(level) {
    const { levels } = this._grid;
    const L = levels[level];
    if (level === levels.length - 1) {
      if (level > 0) L.p.fill(0);
      this._smooth(L, 80);
      return;
    }
    this._smooth(L, 3);
    this._residual(L);
    const C = levels[level + 1];
    C.f.fill(0);
    C.k.fill(0);
    for (let y = 0; y < L.ny; y++) {
      for (let x = 0; x < L.nx; x++) {
        const c = (y >> 1) * C.nx + (x >> 1);
        const i = y * L.nx + x;
        C.f[c] += L.r[i] / 4;
        C.k[c] += L.k[i] / 4;
      }
    }
    C.p.fill(0);
    this._vCycle(level + 1);
    for (let y = 0; y < L.ny; y++) {
      for (let x = 0; x < L.nx; x++) L.p[y * L.nx + x] += C.p[(y >> 1) * C.nx + (x >> 1)];
    }
    this._smooth(L, 3);
  }

  get calmSupported() { return true; }

  // Every drop that has landed accepts the size it has now as its final one, so it asks for nothing
  // more and every pressure source goes to zero. A drop that hasn't landed yet is left to land.
  _calmInk() {
    for (const op of this.active) {
      if (op.kind !== 'drop' || !op.poly) continue;
      op.area = polygonArea(op.poly);
      op.plain = op.limit = op.area;
      op.fed = op.area;
      op.open = 0;
      op.head = 1;
      op.feed = 0;
    }
  }

  // Bounded-domain capacity & equal-pressure equilibrium target (tileOn || wallsOn).
  // Uses actual settled poly.a0 / poly.tauMax + active op.area / tauMax (never op.plain / tauMax).
  _boundedRoom() {
    if (!this.tileOn && !this.wallsOn) return null;
    if (this._roomCache?.tick === this.tick && this._roomCache.polyCount === this.polys.length && this._roomCache.activeCount === this.active.length) {
      return this._roomCache;
    }
    const A_tank = this.width * this.height;
    const polys = this.polys;
    const nPolys = polys.length;
    const boxes = new Array(nPolys);
    const areas = new Float64Array(nPolys);
    for (let i = 0; i < nPolys; i++) {
      const q = polys[i];
      areas[i] = q.n ? polygonArea(q) : 0;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < q.n; k++) {
        const x = q.xy[k * 2], y = q.xy[k * 2 + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      boxes[i] = [x0, y0, x1, y1];
    }
    const holds = (q, x, y) => {
      let w = false;
      for (let i = 0, k = q.n - 1; i < q.n; k = i++) {
        const ay = q.xy[k * 2 + 1], by = q.xy[i * 2 + 1];
        if ((ay > y) !== (by > y) && x < q.xy[k * 2] + ((y - ay) * (q.xy[i * 2] - q.xy[k * 2])) / (by - ay)) w = !w;
      }
      return w;
    };
    const W = this.width, H = this.height, off = this.tileOffset, tiled = this.tileOn;
    const disjointArea = (at) => {
      const poly = polys[at];
      const raw = areas[at];
      if (poly.group) {
        let a = raw;
        for (let k = at + 1; k < nPolys && polys[k].group === poly.group; k++) a = Math.max(0, a - areas[k]);
        return a;
      }
      const b = boxes[at];
      const inside = [];
      for (let k = at + 1; k < nPolys; k++) {
        const q = polys[k];
        if (q.group || !q.n) continue;
        const c = boxes[k];
        if (tiled) {
          if (c[2] - c[0] > b[2] - b[0] + 1e-6 || c[3] - c[1] > b[3] - b[1] + 1e-6) continue;
          for (const [sx, sy] of latticeShifts(b[0] - c[0] - 1e-6, b[2] - c[2] + 1e-6, b[1] - c[1] - 1e-6, b[3] - c[3] + 1e-6, W, H, off)) {
            if (c[0] + sx < b[0] - 1e-6 || c[2] + sx > b[2] + 1e-6 || c[1] + sy < b[1] - 1e-6 || c[3] + sy > b[3] + 1e-6) continue;
            if (holds(poly, q.xy[0] + sx, q.xy[1] + sy)) {
              inside.push({ q, area: areas[k], sx, sy, c: [c[0] + sx, c[1] + sy, c[2] + sx, c[3] + sy] });
              break;
            }
          }
        } else {
          if (c[0] < b[0] || c[2] > b[2] || c[1] < b[1] || c[3] > b[3]) continue;
          if (holds(poly, q.xy[0], q.xy[1])) inside.push({ q, area: areas[k], sx: 0, sy: 0, c });
        }
      }
      let covered = 0;
      for (const item of inside) {
        const px = item.q.xy[0] + item.sx, py = item.q.xy[1] + item.sy;
        if (!inside.some((r) => r !== item && px >= r.c[0] && px <= r.c[2] && py >= r.c[1] && py <= r.c[3] && holds(r.q, px - r.sx, py - r.sy))) {
          covered += item.area;
        }
      }
      return Math.max(0, raw - covered);
    };
    const indexOfPoly = new Map();
    for (let p = 0; p < nPolys; p++) indexOfPoly.set(polys[p], p);
    const films = [];
    let A_min = 0;
    let A_rest = 0;
    for (let p = 0; p < nPolys; p++) {
      const poly = polys[p];
      if (!poly.a0 || isClearPoly(poly)) continue;
      if (poly.group && p > 0 && polys[p - 1]?.group === poly.group) continue;
      const raw = areas[p];
      const ownArea = disjointArea(p);
      const ownA0 = raw > 1e-9 ? poly.a0 * (ownArea / raw) : poly.a0;
      const tauMax = Math.max(1.01, poly.tauMax ?? FILM_TAU_MAX);
      films.push({ a0: ownA0, tauMax });
      A_min += ownA0 / tauMax;
      A_rest += ownA0;
    }
    for (const op of this.active) {
      if (op.kind !== 'drop' || op.poly?.a0) continue;
      const area = op.area ?? 0;
      if (!(area > 0)) continue;
      const idx = op.poly ? indexOfPoly.get(op.poly) : undefined;
      const ownArea = idx !== undefined && !op.poly.group ? disjointArea(idx) : area;
      const tauMax = Math.max(1.01, op.spreading ?? FILM_TAU_MAX);
      const restArea = Math.max(ownArea, op.fed ?? 0);
      films.push({ a0: restArea, tauMax });
      A_min += ownArea / tauMax;
      A_rest += restArea;
    }
    // Unjammed soft-yielding p = 1/2 closed-form equilibrium on a bounded/repeating tank:
    //   Pi(tau) = max(0, sqrt(tau) - 1)  =>  sum(a0_i / (1 + Pi_eq)^2) = A_tank
    //   => Pi_eq = max(0, sqrt(A_rest / A_tank) - 1), with no hard jamming wall.
    const R_room = Math.max(0, A_tank - A_min);
    const Pi_eq = A_rest > A_tank ? Math.max(0, Math.sqrt(A_rest / A_tank) - 1) : 0;
    this._roomCache = { tick: this.tick, polyCount: nPolys, activeCount: this.active.length, A_tank, A_min, R_room, Pi_eq };
    return this._roomCache;
  }

  _advanceDrop(op, dt) {
    op.elapsed += dt;
    op.plain ??= op.maxArea * Math.PI;
    op.limit ??= op.dispersion === Infinity ? op.plain : op.plain * op.spreading;
    op.head ??= 1;
    op.area ??= 0;
    const rate = op.dispersion === Infinity ? 1 : 1 - Math.exp(-op.dispersion * dt);
    // A drop always reaches its plain size. With gall it opens further over weaker ink, from plain
    // towards its full spread as its pressure beats the ink under it by more, fully once by
    // GALL_OPENS (one step of Rising gall), so a stronger colour pushes the last into veins (as in
    // Classic, where any margin opens it fully). Past that, only an edge facing water draws it on.
    const floor = op.stormontHole ? op.limit : op.open > 0 ? op.plain + (op.limit - op.plain) * Math.min(1, op.open / GALL_OPENS) : op.plain;
    const toPlain = Math.max(0, floor - op.area) * rate;
    const toLimit = Math.max(0, op.limit - op.area) * rate * op.head;
    // Unjammed soft-yielding p = 1/2 pressure balance: Π(τ) = max(0, √τ − 1).
    // No hard jamming wall, no R_room slack brake choking late drops/Stormont holes, and no
    // permanent squeezedOut latch: every drop opens to its exact proportional share even on a full
    // repeating or walled tank.
    const softPi = (tau) => (tau > 1 ? Math.sqrt(tau) - 1 : 0);
    let give = 1;
    const room = this._boundedRoom();
    if (!op.stormontHole) {
      op.under ??= this.shapeAt(op.x, op.y)?.[0] ?? false;
      const under = op.under;
      // A drop landing in its own colour merges into it rather than squeezing it.
      const host = (under && under.a0 && under.color !== op.color && this.polys.includes(under))
        ? softPi(thickness(under))
        : 0;
      const target = Math.max(floor, op.area + (op.limit - op.area) * op.head);
      const own = softPi(target / Math.max(1e-9, op.area, op.plain * 0.01));
      const back = room ? Math.max(host, room.Pi_eq) : host;
      if (back > 0) {
        give = own > back && own > 0 ? Math.max(0, 1 - back / own) : 0;
      }
    }
    op.feed = (Math.max(toPlain, toLimit) * give) / dt;
    const stalled = give <= 1e-4;
    if (stalled) op.feed = 0;
    this.growth.push(op);
    const small = GROWTH_DONE * (op.stormontHole ? op.limit : op.plain);
    const reachedPlain = floor - op.area < small || stalled;
    const spreadDone = toLimit < small * rate || stalled || op.elapsed > op.growTime * SPREAD_TIME_LIMIT;
    return (reachedPlain && spreadDone) || op.elapsed > op.growTime * (op.stormontHole ? 25 : FEED_TIME_LIMIT);
  }

  // Active clear drops (gall water / Stormont holes) push outward through their bare-water cavity
  // to the surrounding ink rim; conduct pressure inside active cavities without altering ink coverage.
  _conductActiveClears(g, feeding, sourceWidth, k) {
    const clears = feeding.filter((op) => op.clear && op.feed > 0);
    if (!clears.length) return;
    const { nx, ny, x0, y0, torus, offset } = g;
    const rows = Array.from({ length: ny }, () => []);
    const fillPoly = (poly) => {
      if (!poly || poly.n < 3) return;
      const { xy, n } = poly;
      for (const [sx, sy] of this.tileShifts([poly])) {
        let lo = ny, hi = -1;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const ry0 = (xy[j * 2 + 1] + sy - y0) / CELL - 0.5;
          const ry1 = (xy[i * 2 + 1] + sy - y0) / CELL - 0.5;
          const from = Math.max(0, Math.ceil(Math.min(ry0, ry1)));
          const to = Math.min(ny - 1, Math.ceil(Math.max(ry0, ry1)) - 1);
          const rx0 = (xy[j * 2] + sx - x0) / CELL - 0.5;
          const rx1 = (xy[i * 2] + sx - x0) / CELL - 0.5;
          for (let r = from; r <= to; r++) rows[r].push(rx0 + ((rx1 - rx0) * (r - ry0)) / (ry1 - ry0));
          if (from <= to) { lo = Math.min(lo, from); hi = Math.max(hi, to); }
        }
        for (let r = lo; r <= hi; r++) {
          const c = rows[r].sort((a, b) => a - b);
          for (let m = 0; m + 1 < c.length; m += 2) {
            for (let col = Math.max(0, Math.ceil(c[m])); col <= Math.min(nx - 1, Math.floor(c[m + 1])); col++) {
              k[r * nx + col] = NEARLY_ZERO;
            }
          }
          c.length = 0;
        }
      }
    };
    const holds = (poly, px, py) => {
      const { xy, n } = poly;
      for (const [sx, sy] of this.tileShifts([poly])) {
        let w = false;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const ay = xy[j * 2 + 1] + sy, by = xy[i * 2 + 1] + sy;
          if ((ay > py) !== (by > py) && px < xy[j * 2] + sx + ((py - ay) * (xy[i * 2] - xy[j * 2])) / (by - ay)) w = !w;
        }
        if (w) return true;
      }
      return false;
    };
    const reach = (2 * sourceWidth) / CELL;
    const filled = new Set();
    for (const op of clears) {
      const cx = (op.x - x0) / CELL - 0.5;
      const cy = (op.y - y0) / CELL - 0.5;
      const fromY = Math.floor(cy - reach - 1), toY = cy + reach + 1;
      const fromX = Math.floor(cx - reach - 1), toX = cx + reach + 1;
      for (let y = torus ? fromY : Math.max(0, fromY); y <= (torus ? toY : Math.min(ny - 1, toY)); y++) {
        for (let x = torus ? fromX : Math.max(0, fromX); x <= (torus ? toX : Math.min(nx - 1, toX)); x++) {
          if (Math.hypot(x - cx, y - cy) <= reach + 0.5) k[tileCell(y, x, nx, ny, offset)] = NEARLY_ZERO;
        }
      }
      if (op.poly && !filled.has(op.poly)) { filled.add(op.poly); fillPoly(op.poly); }
      if (!op.stormontHole) {
        for (const p of this.polys) {
          if (isClearPoly(p) && p !== op.poly && !filled.has(p) && holds(p, op.x, op.y)) {
            filled.add(p);
            fillPoly(p);
          }
        }
      }
    }
  }

  _flushGrowth() {
    const feeding = this.growth;
    this.growth = [];
    if (!feeding.length) return;
    const dt = this.dt;
    const room = this._boundedRoom();
    if (room) {
      let capNeed = 0;
      for (const op of feeding) {
        if (op.feed > 0) capNeed += (op.feed * dt) / Math.max(1.01, op.spreading ?? FILM_TAU_MAX);
      }
      if (capNeed > room.R_room) {
        const capScale = room.R_room > 0 ? room.R_room / capNeed : 0;
        for (const op of feeding) op.feed *= capScale;
      }
    }
    const g = this._getGrid();
    this._syncGridObstacles(g);
    this._measureCoverage(g);
    const { nx, ny, x0, y0, coverage, ink, seam, ux, uy, ex, ey, levels, torus } = g;
    const L = levels[0];
    const { west, east, south, north } = L;
    const W = this.width, H = this.height;
    const sourceWidth = Math.max(SOURCE_WIDTH, CELL * 1.2);
    const { facingAt, filmAt } = this._findFilms(g, feeding, sourceWidth);
    const exact = this._roundFilms(g, feeding, filmAt);

    const onWater = 1 / WATER_REACH ** 2;
    const onInk = 1 / INK_GIVE ** 2;
    for (let i = 0; i < nx * ny; i++) {
      if (ink[i]) {
        L.k[i] = NEARLY_ZERO + onInk * Math.max(0, 1 - facingAt(i) / GIVE_BELOW);
      } else if (seam[i]) {
        L.k[i] = NEARLY_ZERO;
      } else {
        const s = Math.max(0, 1 - coverage[i] / EDGE_COVERAGE);
        L.k[i] = NEARLY_ZERO + onWater * s * s * (3 - 2 * s);
      }
    }
    this._conductActiveClears(g, feeding, sourceWidth, L.k);

    L.f.fill(0);
    const solid = g.hasObs ? L.solid : null;
    const sourceCells = Math.ceil((4 * sourceWidth) / CELL);
    for (const op of feeding) {
      if (!(op.feed > 0) || exact.has(op)) continue;
      const cx = (op.x - x0) / CELL - 0.5;
      const cy = (op.y - y0) / CELL - 0.5;
      const fx = Math.round(cx);
      const fy = Math.round(cy);
      let total = 0;
      for (let pass = 0; pass < 2; pass++) {
        for (let y = torus ? fy - sourceCells : Math.max(0, fy - sourceCells); y <= (torus ? fy + sourceCells : Math.min(ny - 1, fy + sourceCells)); y++) {
          for (let x = torus ? fx - sourceCells : Math.max(0, fx - sourceCells); x <= (torus ? fx + sourceCells : Math.min(nx - 1, fx + sourceCells)); x++) {
            const cell = tileCell(y, x, nx, ny, g.offset);
            const w = Math.exp(-(((x - cx) ** 2 + (y - cy) ** 2) * CELL * CELL) / (2 * sourceWidth * sourceWidth));
            if (pass === 0) { if (!solid || !solid[cell]) total += w; }
            else if (total > 0 && (!solid || !solid[cell])) L.f[cell] += (op.feed * w) / total / (CELL * CELL);
          }
        }
      }
    }
    // Starts from last tick's answer, which three cycles alone wouldn't reach. A restored tank
    // starts cold, so it lands a fraction of a millimetre from where the original would have.
    const gridded = feeding.some((op) => op.feed > 0 && !exact.has(op));
    const cycles = g.hasObs ? Math.max(SOLVER_CYCLES, 6) : SOLVER_CYCLES;
    if (gridded) for (let v = 0; v < cycles; v++) this._vCycle(0);
    else L.p.fill(0);

    // Pressure is linear in the sources, so a too-fast edge slows everything by the same factor.
    let squeeze = 0;
    let maxK = 0;
    for (let i = 0; i < nx * ny; i++) {
      squeeze = Math.max(squeeze, L.k[i] * L.p[i] - L.f[i]);
      if (L.k[i] > maxK) maxK = L.k[i];
    }
    let maxGrad = 0;
    if (torus && maxK < 0.01) {
      const p = L.p;
      for (let i = 0; i < nx * ny; i++) {
        const gx = (east[i] >= 0 && west[i] >= 0) ? (p[east[i]] - p[west[i]]) / (2 * CELL) : 0;
        const gy = (north[i] >= 0 && south[i] >= 0) ? (p[north[i]] - p[south[i]]) / (2 * CELL) : 0;
        const grad = Math.hypot(gx, gy);
        if (grad > maxGrad) maxGrad = grad;
      }
    }
    const stepLim = Math.max(squeeze * CELL * dt, maxGrad * dt);
    const slow = stepLim > EDGE_STEP ? EDGE_STEP / stepLim : 1;
    const p = L.p;
    if (slow < 1) {
      for (let i = 0; i < nx * ny; i++) p[i] *= slow;
      for (const op of feeding) if (!exact.has(op)) op.feed *= slow;
    }
    // A ring holding a drop counts it in its rest area: what the drop really took this tick, after
    // any slowing, not what it asked for (asked, a Stormont's holes fed their ring ~2.5× their area).
    for (const op of feeding) {
      if (op.feed > 0) op.fed = (op.fed ?? 0) + op.feed * dt;
      if (!op.stormontHole) this._feedHosts(op, op.feed * dt);
    }

    // Velocity. At a film's last cell a central difference straddles the water and reads half
    // the true flow, which crushes outer rings, so it reads across the water face instead.
    const open = g.open;
    const hasObs = g.hasObs;
    const cW = hasObs ? L.cW : null, cE = hasObs ? L.cE : null;
    const cS = hasObs ? L.cS : null, cN = hasObs ? L.cN : null;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (solid && solid[i]) { ux[i] = 0; uy[i] = 0; continue; }
        const here = p[i];
        const left = (cW && cW[i] === 0) ? here : west[i] >= 0 ? p[west[i]] : open ? 0 : here;
        const right = (cE && cE[i] === 0) ? here : east[i] >= 0 ? p[east[i]] : open ? 0 : here;
        const down = (cS && cS[i] === 0) ? here : south[i] >= 0 ? p[south[i]] : open ? 0 : here;
        const up = (cN && cN[i] === 0) ? here : north[i] >= 0 ? p[north[i]] : open ? 0 : here;
        let gx = (right - left) / (2 * CELL);
        let gy = (up - down) / (2 * CELL);
        if (ink[i]) {
          // Eased by how watery the neighbour is, so the reading doesn't jump as an edge crosses a cell.
          const wet = (j) => Math.max(0, 1 - coverage[j] / EDGE_COVERAGE);
          const waterLeft = (!cW || cW[i] > 0) && west[i] >= 0 ? wet(west[i]) : 0;
          const waterRight = (!cE || cE[i] > 0) && east[i] >= 0 ? wet(east[i]) : 0;
          const waterDown = (!cS || cS[i] > 0) && south[i] >= 0 ? wet(south[i]) : 0;
          const waterUp = (!cN || cN[i] > 0) && north[i] >= 0 ? wet(north[i]) : 0;
          gx += (waterRight * (right - here) - waterLeft * (left - here)) / (2 * CELL);
          gy += (waterUp * (up - here) - waterDown * (down - here)) / (2 * CELL);
        }
        ux[i] = -gx;
        uy[i] = -gy;
      }
    }
    // Water beside ink moves with that ink, so an outline on the edge doesn't lag behind.
    ex.set(ux);
    ey.set(uy);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const i = y * nx + x;
        if (ink[i] || (solid && solid[i])) continue;
        let sx = 0;
        let sy = 0;
        let c = 0;
        const nbs = hasObs
          ? [[west[i], cW[i]], [east[i], cE[i]], [south[i], cS[i]], [north[i], cN[i]]]
          : [[west[i], 1], [east[i], 1], [south[i], 1], [north[i], 1]];
        for (const [j, cond] of nbs) {
          if (cond > 0 && j >= 0 && ink[j]) { sx += ux[j]; sy += uy[j]; c++; }
        }
        if (c) { ex[i] = sx / c; ey[i] = sy / c; }
      }
    }

    // A light blur: the ink map is in whole cells, and without this its steps print on film edges.
    for (let pass = 0; pass < VELOCITY_BLUR; pass++) {
      for (const f of [ex, ey]) {
        const t = g.blur ??= new Float64Array(nx * ny);
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const i = y * nx + x;
            if (solid && solid[i]) { t[i] = 0; continue; }
            const fw = west[i] >= 0 && (!cW || cW[i] > 0) ? f[west[i]] : f[i];
            const fe = east[i] >= 0 && (!cE || cE[i] > 0) ? f[east[i]] : f[i];
            t[i] = (2 * f[i] + fw + fe) / 4;
          }
        }
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const i = y * nx + x;
            if (solid && solid[i]) { f[i] = 0; continue; }
            const fs = south[i] >= 0 && (!cS || cS[i] > 0) ? t[south[i]] : t[i];
            const fn = north[i] >= 0 && (!cN || cN[i] > 0) ? t[north[i]] : t[i];
            f[i] = (2 * t[i] + fs + fn) / 4;
          }
        }
      }
    }

    const off = g.offset;
    const sample = off ? (x, y, out) => {
      const fx = (x - x0) / CELL - 0.5;
      const fy = (y - y0) / CELL - 0.5;
      const i0 = Math.floor(fx);
      const j0 = Math.floor(fy);
      const a = fx - i0;
      const b = fy - j0;
      const p = tileCell(j0, i0, nx, ny, off), q = tileCell(j0, i0 + 1, nx, ny, off);
      const r = tileCell(j0 + 1, i0, nx, ny, off), t = tileCell(j0 + 1, i0 + 1, nx, ny, off);
      out[0] = (ex[p] * (1 - a) + ex[q] * a) * (1 - b) + (ex[r] * (1 - a) + ex[t] * a) * b;
      out[1] = (ey[p] * (1 - a) + ey[q] * a) * (1 - b) + (ey[r] * (1 - a) + ey[t] * a) * b;
    } : torus ? (x, y, out) => {
      const fx = (x - x0) / CELL - 0.5;
      const fy = (y - y0) / CELL - 0.5;
      const i0 = Math.floor(fx);
      const j0 = Math.floor(fy);
      const a = fx - i0;
      const b = fy - j0;
      const i = mod(i0, nx);
      const j = mod(j0, ny);
      const i1 = (i + 1) % nx;
      const j1 = (j + 1) % ny;
      out[0] = (ex[j * nx + i] * (1 - a) + ex[j * nx + i1] * a) * (1 - b) + (ex[j1 * nx + i] * (1 - a) + ex[j1 * nx + i1] * a) * b;
      out[1] = (ey[j * nx + i] * (1 - a) + ey[j * nx + i1] * a) * (1 - b) + (ey[j1 * nx + i] * (1 - a) + ey[j1 * nx + i1] * a) * b;
    } : (x, y, out) => {
      const fx = Math.max(0, Math.min(nx - 1.000001, (x - x0) / CELL - 0.5));
      const fy = Math.max(0, Math.min(ny - 1.000001, (y - y0) / CELL - 0.5));
      const i = Math.floor(fx);
      const j = Math.floor(fy);
      const a = fx - i;
      const b = fy - j;
      const c = j * nx + i;
      out[0] = (ex[c] * (1 - a) + ex[c + 1] * a) * (1 - b) + (ex[c + nx] * (1 - a) + ex[c + nx + 1] * a) * b;
      out[1] = (ey[c] * (1 - a) + ey[c + 1] * a) * (1 - b) + (ey[c + nx] * (1 - a) + ey[c + nx + 1] * a) * b;
    };

    // How far each drop's film is from having no water left decides whether it keeps spreading.
    const u = [0, 0];
    const live = [];
    for (const op of feeding) {
      // Its film has to reach water, and so does the drop itself: one landing on ink only gets its
      // plain size, however much water the film around it can still reach further off.
      const facing = Math.min(facingAt(this._cellAt(g, op.x, op.y)), this._ownEdgeFacing(op, g));
      const wanted = Math.max(0, Math.min(1, (facing - STOPS_FACING) / FULL_FACING));
      op.head += (wanted - op.head) * 0.25;
      if (op.feed > 0 && !exact.has(op)) {
        // On a grid a source reads a little velocity at its own centre and would push itself along.
        sample(op.x, op.y, u);
        op.driftX = u[0];
        op.driftY = u[1];
        live.push(op);
      }
    }
    // A gall-water drop (a hole) pins only its own drift. What it reads is mostly its neighbours'
    // push, which is real flow: the ink between them moves, and pinning that away (summed over every
    // overlapping pin) pulled a Stormont's ring in on itself as its few hundred holes opened together
    // (#44). So the neighbours' push, as free-space sources of the same width, comes off first, and
    // what's left is capped at what a lone source on this grid reads at its own centre. Coloured
    // drops keep the whole pin, as every scene was tuned with: they stay where they landed.
    if (live.length > 1 && live.some((op) => op.clear)) {
      const s2 = 2 * sourceWidth * sourceWidth;
      const own = live.map((a) => {
        if (!a.clear) return [a.driftX, a.driftY];
        let vx = 0, vy = 0;
        for (const b of live) {
          if (b === a) continue;
          const dx = torus ? wrapX(a.x - b.x, a.y - b.y, W, H, off) : a.x - b.x;
          const dy = torus ? wrapY(a.x - b.x, a.y - b.y, W, H, off) : a.y - b.y;
          const r2 = dx * dx + dy * dy;
          if (r2 < 1e-12) continue;
          const f = (b.feed / (2 * Math.PI * r2)) * (1 - Math.exp(-r2 / s2));
          vx += f * dx;
          vy += f * dy;
        }
        let sx = a.driftX - vx, sy = a.driftY - vy;
        const most = (SELF_DRIFT * a.feed) / (2 * Math.PI * sourceWidth);
        const size = Math.hypot(sx, sy);
        if (size > most) { sx *= most / size; sy *= most / size; }
        return [sx, sy];
      });
      live.forEach((op, k) => { [op.driftX, op.driftY] = own[k]; });
    }
    const nearReach = (5 * sourceWidth) ** 2;
    const pinWidth = 2 * sourceWidth;
    const pinReach = (3 * pinWidth) ** 2;
    const exactOps = [...exact.entries()];
    this._map((x, y, out) => {
      for (const [op, reach] of exactOps) {
        const dx = torus ? wrapX(x - op.x, y - op.y, W, H, off) : x - op.x;
        const dy = torus ? wrapY(x - op.x, y - op.y, W, H, off) : y - op.y;
        const r2 = dx * dx + dy * dy;
        if (r2 > reach * reach || r2 < 1e-12) continue;
        const a = Math.sqrt(1 + (op.feed * dt) / Math.PI / r2);
        out[0] = (torus ? x - dx : op.x) + dx * a;
        out[1] = (torus ? y - dy : op.y) + dy * a;
        return;
      }
      if (!gridded) { out[0] = x; out[1] = y; return; }
      sample(x, y, u);
      sample(x + (u[0] * dt) / 2, y + (u[1] * dt) / 2, u);
      let nx2 = x + u[0] * dt;
      let ny2 = y + u[1] * dt;
      for (const op of live) {
        const dx = torus ? wrapX(x - op.x, y - op.y, W, H, off) : x - op.x;
        const dy = torus ? wrapY(x - op.x, y - op.y, W, H, off) : y - op.y;
        const r2 = dx * dx + dy * dy;
        if (r2 < pinReach) {
          const w = Math.exp(-r2 / (2 * pinWidth * pinWidth)) * dt;
          nx2 -= op.driftX * w;
          ny2 -= op.driftY * w;
        }
        if (r2 > nearReach || r2 < 1e-12) continue;
        const a = Math.sqrt(1 + ((op.feed * dt) / Math.PI) * Math.exp(-r2 / (2 * sourceWidth * sourceWidth)) / r2) - 1;
        nx2 += dx * a;
        ny2 += dy * a;
      }
      if (torus) {
        const step = Math.hypot(nx2 - x, ny2 - y);
        if (step > EDGE_STEP) {
          const cap = EDGE_STEP / step;
          nx2 = x + (nx2 - x) * cap;
          ny2 = y + (ny2 - y) * cap;
        }
      }
      out[0] = nx2;
      out[1] = ny2;
    }, { slowNearWalls: false });

    if (g.hasObs && g.obsEntries?.length) pushOutOfFrozenPolys(this.polys, g.obsEntries);

    for (const op of feeding) {
      if (!op.poly && op.feed > 0) {
        const r = Math.max(1, Math.sqrt((op.feed * dt) / Math.PI));
        const n = 48;
        const xy = new Float64Array(n * 4);
        for (let i = 0; i < n; i++) {
          xy[i * 2] = op.x + r * Math.cos((i / n) * 2 * Math.PI);
          xy[i * 2 + 1] = op.y + r * Math.sin((i / n) * 2 * Math.PI);
        }
        op.poly = { xy, n, color: op.color, shimmer: op.shimmer };
        if (op.clear) {
          op.poly.clear = true;
          op.poly.hole = true;
          if (op.stormontHole) op.poly.stormont = true;
        } else if (op.pressure !== undefined) {
          op.poly.gall = op.pressure;
        }
        this._insertPoly(op);
      }
      if (op.poly) {
        const prev = op.area ?? 0;
        op.area = polygonArea(op.poly);
        if (op.stormontHole && op.area > prev) this._feedHosts(op, op.area - prev);
      }
    }
  }

  // Under everything, so it only ever shows over bare bath.
  // Contact-only outward strips close stop-short cracks between touching films without bloating
  // free edges or turning hairline tails into blunt bars.
  // With Keep cells separate there's none: gaps between films stay bare, as seams.
  _beforeInk(ctx) {
    if (this.seamsDrawn) return;
    this._ensureEdgeContacts();
    for (const poly of this.polys) {
      const { xy, n, color, group, cell } = poly;
      if (group || cell || isClearPoly(poly) || isTranslucent(color)) continue; // a broom cell keeps its seam of bare bath
      const strips = contactGapPolys(xy, 0, n, poly.edgeFaces, poly.edgeGap, poly.edgeThick, CLOSE_GAPS);
      if (!strips.length) continue;
      ctx.fillStyle = color;
      for (const [sx, sy] of this.tileShifts([poly])) {
        ctx.beginPath();
        for (const s of strips) {
          ctx.moveTo(s[0] + sx, s[1] + sy);
          for (let i = 2; i < s.length; i += 2) ctx.lineTo(s[i] + sx, s[i + 1] + sy);
          ctx.closePath();
        }
        ctx.fill('nonzero');
      }
    }
  }

  _svgBeforeInk() {
    if (this.seamsDrawn) return '';
    this._ensureEdgeContacts();
    const out = [];
    for (const poly of this.polys) {
      const { xy, n, color, group, cell } = poly;
      if (group || cell || isClearPoly(poly) || isTranslucent(color)) continue;
      const strips = contactGapPolys(xy, 0, n, poly.edgeFaces, poly.edgeGap, poly.edgeThick, CLOSE_GAPS);
      if (!strips.length) continue;
      let d = '';
      for (const [sx, sy] of this.tileShifts([poly])) {
        for (const s of strips) {
          const pts = [];
          for (let i = 0; i < s.length; i += 2) pts.push(`${(s[i] + sx).toFixed(2)} ${(-(s[i + 1] + sy)).toFixed(2)}`);
          d += `M${pts.join('L')}Z`;
        }
      }
      if (d) out.push(`<path data-gap="1" fill="${color}" d="${d}"/>`);
    }
    return out.join('');
  }
}
