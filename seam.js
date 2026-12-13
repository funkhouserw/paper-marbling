// Keep cells separate: each outline is drawn pulled in by half a seam, so two drops whose fronts met
// show a hairline of whatever lies under them: bare bath between neighbours, the older colour round a
// drop that landed inside it. A drop of the same colour inside another shows nothing, so it reads as
// merged. The ink itself isn't moved; only its drawing. No DOM.
import { wrapX, wrapY, latticeShifts } from './tile.js';

export const SEAM = 0.6; // mm, the default width of the seam between two cells
// Where cells face bare bath the channel is wider for bigger cells: this share of √area, at least
// SEAM (photo 26's channels are 5-15 mm between cells of 10-30 cm). 0 keeps every seam SEAM wide.
export const SEAM_SHARE = 0.03;

export const isClearPoly = (poly) => Boolean(poly?.clear);

export const isTranslucentColor = (color) => !color || color === 'transparent'
  || (/^#(.{4}|.{8})$|^(rgba|hsla)\(/.test(color) && !/^#.{3}f$|^#.{6}ff$/i.test(color));

// Draws a standalone clear gall-water cutout polygon: fills with opaque bath colour, or punches
// through underlying ink with destination-out when bath is transparent (including pullPrint).
export function drawClearPoly(ctx, bath, traceShifts) {
  ctx.save();
  if (isTranslucentColor(bath)) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000';
  } else {
    ctx.fillStyle = bath;
  }
  ctx.beginPath();
  traceShifts();
  ctx.fill('nonzero');
  ctx.restore();
}

// Integer spatial-hash key for 2D grid buckets (collision-free up to ±33M cells, no string allocs).
const HASH_SHIFT = 0x2000000;
const HASH_SPAN = 0x4000000;
const cellKey = (gx, gy) => (
  gx >= -HASH_SHIFT && gx < HASH_SHIFT && gy >= -HASH_SHIFT && gy < HASH_SHIFT
    ? (gx + HASH_SHIFT) * HASH_SPAN + (gy + HASH_SHIFT)
    : (Math.imul(gx, 73856093) ^ Math.imul(gy, 19349663)) - 0x4000000000000
);

// The outline (flat x, y pairs, n points) moved d inward at every point, along the bisector of its two
// edges. inward false moves it outward instead (for a hole, whose ink lies outside it). Sharp corners
// move at most 2d, and per-vertex displacement is capped against local chord/half-thickness so pinched
// outlines never invert into -1 winding bowties.
// keep, if given, marks each point: 1, inside another drop of the same colour, which has merged with
// this one, so it stays where it is and no seam runs through the merged ink; 2, inside a drop of
// another colour, moved d (a hairline of that colour shows round it); 0, facing bare bath, moved
// bare (at least d), so channels between cells can be wider for bigger cells.
export function seamed(xy, n, d, inward = true, keep = null, bare = d) {
  const out = new Float64Array(n * 2);
  if (n < 3 || !(d > 0)) { out.set(xy.subarray(0, n * 2)); return out; }
  let twice = 0;
  let perim = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const x = xy[i * 2], y = xy[i * 2 + 1];
    const px = xy[k * 2], py = xy[k * 2 + 1];
    twice += px * y - x * py;
    perim += Math.hypot(x - px, y - py);
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  // Counter-clockwise outlines have their inside to the left of each edge.
  const side = (twice > 0 ? 1 : -1) * (inward ? 1 : -1);
  const longSpan = Math.max(x1 - x0, y1 - y0);
  const shortSpan = Math.min(x1 - x0, y1 - y0);
  const halfThick = perim > 0 ? Math.abs(twice) / (2 * perim) : 0;
  // Full-bleed periodic paint/stripe bands and thin stretched ribbons shouldn't get oversized bareSeam channels.
  const effBare = bare > d
    ? (longSpan >= 250 && longSpan >= 4 * Math.max(shortSpan, 1e-6)
      ? d
      : d + (bare - d) * Math.max(0, Math.min(1, (halfThick - 2 * d) / (4 * d))))
    : bare;

  const vxArr = new Float64Array(n);
  const vyArr = new Float64Array(n);
  const kArr = new Float64Array(n);
  const aArr = new Int32Array(n);
  const bArr = new Int32Array(n);
  const sharp = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    let a = i === 0 ? n - 1 : i - 1;
    for (let s = 1; s < n && Math.hypot(xy[i * 2] - xy[a * 2], xy[i * 2 + 1] - xy[a * 2 + 1]) <= 1e-9; s++) {
      a = a === 0 ? n - 1 : a - 1;
    }
    let b = i === n - 1 ? 0 : i + 1;
    for (let s = 1; s < n && Math.hypot(xy[b * 2] - xy[i * 2], xy[b * 2 + 1] - xy[i * 2 + 1]) <= 1e-9; s++) {
      b = b === n - 1 ? 0 : b + 1;
    }
    aArr[i] = a;
    bArr[i] = b;
    let ex = xy[i * 2] - xy[a * 2], ey = xy[i * 2 + 1] - xy[a * 2 + 1];
    let fx = xy[b * 2] - xy[i * 2], fy = xy[b * 2 + 1] - xy[i * 2 + 1];
    const le = Math.hypot(ex, ey);
    const lf = Math.hypot(fx, fy);
    if (le <= 1e-9 || lf <= 1e-9) { out.set(xy.subarray(0, n * 2)); return out; }
    ex /= le; ey /= le; fx /= lf; fy /= lf;
    // Left normals of the two edges, averaged: the bisector.
    let nx = -ey - fy, ny = ex + fx;
    const len = Math.hypot(nx, ny);
    const want = !keep ? effBare : keep[i] === 1 ? 0 : keep[i] === 2 || keep[i] === 3 ? d : effBare;
    let k = want;
    if (len > 1e-9) {
      nx /= len; ny /= len;
      // So that each edge moves its distance, the corner moves it / cos(half its turn), at most 2x.
      const cos = nx * -ey + ny * ex;
      k = want * Math.min(2, 1 / Math.max(0.5, cos));
    } else { nx = -ey; ny = ex; }

    const vx = side * nx, vy = side * ny;
    if (inward) k = Math.min(k, 0.9 * halfThick);
    const turn = side * (ex * fy - ey * fx);
    const dot = ex * fx + ey * fy;
    const chord = Math.hypot(xy[b * 2] - xy[a * 2], xy[b * 2 + 1] - xy[a * 2 + 1]);
    if (turn >= 0) {
      if (dot <= 0) {
        sharp[i] = 1;
        const pa = (xy[a * 2] - xy[i * 2]) * vx + (xy[a * 2 + 1] - xy[i * 2 + 1]) * vy;
        const pb = (xy[b * 2] - xy[i * 2]) * vx + (xy[b * 2 + 1] - xy[i * 2 + 1]) * vy;
        const proj = Math.min(pa > 0 ? pa : chord, pb > 0 ? pb : chord);
        k = Math.min(k, 0.45 * Math.min(chord, proj > 0 ? proj * 2 : chord));
      } else if (turn > 1e-6) {
        k = Math.min(k, 0.9 * (chord / (2 * turn)));
      }
    }
    vxArr[i] = vx;
    vyArr[i] = vy;
    kArr[i] = k;
  }

  // Cap inward displacement against opposite edges of the same polygon so thin necks/slivers never invert.
  if (inward) {
    let maxK = 0;
    for (let i = 0; i < n; i++) if (kArr[i] > maxK) maxK = kArr[i];
    if (maxK > 0) {
      const reach = 2.2 * maxK;
      const G = Math.max(reach, 1);
      const edgeGrid = new Map();
      for (let j = 0; j < n; j++) {
        const nxt = j === n - 1 ? 0 : j + 1;
        const ax = xy[j * 2], ay = xy[j * 2 + 1], bx = xy[nxt * 2], by = xy[nxt * 2 + 1];
        const gx0 = Math.floor(Math.min(ax, bx) / G), gx1 = Math.floor(Math.max(ax, bx) / G);
        const gy0 = Math.floor(Math.min(ay, by) / G), gy1 = Math.floor(Math.max(ay, by) / G);
        // Guard against extreme off-screen stretched edges blowing up Map capacity.
        if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096) continue;
        for (let gx = gx0; gx <= gx1; gx++) {
          for (let gy = gy0; gy <= gy1; gy++) {
            const key = cellKey(gx, gy);
            let list = edgeGrid.get(key);
            if (!list) edgeGrid.set(key, (list = []));
            list.push(j);
          }
        }
      }
      for (let i = 0; i < n; i++) {
        const ki = kArr[i];
        if (!(ki > 0)) continue;
        const ix = xy[i * 2], iy = xy[i * 2 + 1], vx = vxArr[i], vy = vyArr[i];
        const prev = i === 0 ? n - 1 : i - 1;
        const gx0 = Math.floor(Math.min(ix, ix + vx * 2.2 * ki) / G);
        const gx1 = Math.floor(Math.max(ix, ix + vx * 2.2 * ki) / G);
        const gy0 = Math.floor(Math.min(iy, iy + vy * 2.2 * ki) / G);
        const gy1 = Math.floor(Math.max(iy, iy + vy * 2.2 * ki) / G);
        let bestT = 2.2 * ki;
        for (let gx = gx0; gx <= gx1; gx++) {
          for (let gy = gy0; gy <= gy1; gy++) {
            const list = edgeGrid.get(cellKey(gx, gy));
            if (!list) continue;
            for (let m = 0; m < list.length; m++) {
              const j = list[m];
              if (j === i || j === prev) continue;
              const nxt = j === n - 1 ? 0 : j + 1;
              const ax = xy[j * 2], ay = xy[j * 2 + 1];
              const ex = xy[nxt * 2] - ax, ey = xy[nxt * 2 + 1] - ay;
              const det = ex * vy - ey * vx;
              if (Math.abs(det) <= 1e-12) continue;
              const dx = ax - ix, dy = ay - iy;
              const t = (ex * dy - ey * dx) / det;
              if (t <= 1e-9 || t >= bestT) continue;
              const u = (vx * dy - vy * dx) / det;
              if (u >= -1e-6 && u <= 1 + 1e-6) bestT = t;
            }
          }
        }
        if (bestT < 2.2 * ki) {
          kArr[i] = Math.min(ki, 0.35 * bestT);
        }
      }
    }
    if (n >= 3) {
      const cap = Float64Array.from(kArr);
      const tmp = new Float64Array(n);
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < n; i++) {
          const prev = i === 0 ? n - 1 : i - 1;
          const next = i === n - 1 ? 0 : i + 1;
          tmp[i] = Math.min(cap[i], 0.25 * kArr[prev] + 0.5 * kArr[i] + 0.25 * kArr[next]);
        }
        kArr.set(tmp);
      }
    }
  }
  for (let i = 0; i < n; i++) {
    out[i * 2] = xy[i * 2] + vxArr[i] * kArr[i];
    out[i * 2 + 1] = xy[i * 2 + 1] + vyArr[i] * kArr[i];
  }

  // Verify no sharp tip triangle inverted into a -1 winding bowtie.
  for (let i = 0; i < n; i++) {
    if (!sharp[i]) continue;
    const a = aArr[i], b = bArr[i];
    const orig = (xy[i * 2] - xy[a * 2]) * (xy[b * 2 + 1] - xy[i * 2 + 1]) - (xy[i * 2 + 1] - xy[a * 2 + 1]) * (xy[b * 2] - xy[i * 2]);
    if (Math.abs(orig) <= 1e-9) continue;
    for (let t = 0; t < 4; t++) {
      const cur = (out[i * 2] - out[a * 2]) * (out[b * 2 + 1] - out[i * 2 + 1]) - (out[i * 2 + 1] - out[a * 2 + 1]) * (out[b * 2] - out[i * 2]);
      if (cur * orig >= 0) break;
      const mul = t === 3 ? 0 : 0.5;
      for (const idx of [a, i, b]) {
        kArr[idx] *= mul;
        out[idx * 2] = xy[idx * 2] + vxArr[idx] * kArr[idx];
        out[idx * 2 + 1] = xy[idx * 2 + 1] + vyArr[idx] * kArr[idx];
      }
    }
  }
  return out;
}

const box = (xy, n) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[i * 2], y = xy[i * 2 + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
};

const inside = (xy, n, x, y) => {
  let w = false;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ay = xy[k * 2 + 1], by = xy[i * 2 + 1];
    if ((ay > y) !== (by > y) && x < xy[k * 2] + ((y - ay) * (xy[i * 2] - xy[k * 2])) / (by - ay)) w = !w;
  }
  return w;
};

// For outlines [{ xy, n, color, group }], where each point lies: 1 inside another outline of the same
// colour, 2 inside one of another colour, 3 outside every other outline but within reach (mm) of one
// (touching: fronts that met, which get a hairline, not a bare channel), 0 facing bare bath (see
// seamed). When tile = { on, offset, width, height } is active, evaluates periodic lattice images.
// An array of Uint8Array marks per outline (null for a hole loop).
export function mergedPoints(outlines, reach = 0, tile = null) {
  const boxes = outlines.map((o) => box(o.xy, o.n));
  const tiled = Boolean(tile?.on && tile.width > 0 && tile.height > 0);
  const W = tiled ? tile.width : 0;
  const H = tiled ? tile.height : 0;
  const offset = tiled ? (tile.offset ?? null) : null;
  // Every outline's edges bucketed on a grid as wide as reach, to find what's within reach.
  const G = Math.max(reach, 1e-6);
  const grid = reach > 0 ? new Map() : null;
  const minGx = tiled ? Math.floor((-W / 2 - reach) / G) - 1 : -Infinity;
  const maxGx = tiled ? Math.floor((W / 2 + reach) / G) + 1 : Infinity;
  const minGy = tiled ? Math.floor((-H / 2 - reach) / G) - 1 : -Infinity;
  const maxGy = tiled ? Math.floor((H / 2 + reach) / G) + 1 : Infinity;
  const addSeg = (b, j, i, ax, ay, bx, by, sx, sy) => {
    const gx0 = Math.max(minGx, Math.floor((Math.min(ax, bx) - reach) / G));
    const gx1 = Math.min(maxGx, Math.floor((Math.max(ax, bx) + reach) / G));
    const gy0 = Math.max(minGy, Math.floor((Math.min(ay, by) - reach) / G));
    const gy1 = Math.min(maxGy, Math.floor((Math.max(ay, by) + reach) / G));
    // Guard against huge off-screen stretched edges overflowing Map max size.
    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096) return;
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const key = cellKey(gx, gy);
        let list = grid.get(key);
        if (!list) grid.set(key, (list = []));
        if (tiled) list.push(b, j, i, sx, sy);
        else list.push(b, j, i);
      }
    }
  };
  if (grid) {
    // Each edge in every square its bounding box (plus reach) touches: bucketed by its midpoint only,
    // a long edge was missed by points near its ends (8 of 31 touching points found in one probe).
    outlines.forEach((o, b) => {
      if (o.group || o.clear) return;
      for (let i = 0, j = o.n - 1; i < o.n; j = i++) {
        const ax = o.xy[j * 2], ay = o.xy[j * 2 + 1], bx = o.xy[i * 2], by = o.xy[i * 2 + 1];
        if (!tiled) {
          addSeg(b, j, i, ax, ay, bx, by, 0, 0);
        } else {
          const shifts = latticeShifts(
            -W / 2 - reach - Math.max(ax, bx), W / 2 + reach - Math.min(ax, bx),
            -H / 2 - reach - Math.max(ay, by), H / 2 + reach - Math.min(ay, by),
            W, H, offset,
          );
          for (const [sx, sy] of shifts) addSeg(b, j, i, ax + sx, ay + sy, bx + sx, by + sy, sx, sy);
        }
      }
    });
  }
  const stride = tiled ? 5 : 3;
  const r2 = reach * reach;
  const near = (a, x, y) => {
    const qx = tiled ? wrapX(x, y, W, H, offset) : x;
    const qy = tiled ? wrapY(x, y, W, H, offset) : y;
    const qsx = qx - x, qsy = qy - y;
    const gx = Math.floor(qx / G), gy = Math.floor(qy / G);
    for (let u = -1; u <= 1; u++) for (let v = -1; v <= 1; v++) {
      const list = grid.get(cellKey(gx + u, gy + v));
      if (!list) continue;
      for (let k = 0; k < list.length; k += stride) {
        const b = list[k];
        const sx = tiled ? list[k + 3] : 0;
        const sy = tiled ? list[k + 4] : 0;
        if (b === a && (!tiled || (Math.abs(sx - qsx) < 1e-6 && Math.abs(sy - qsy) < 1e-6))) continue;
        const q = outlines[b].xy, j = list[k + 1], i = list[k + 2];
        const ax = q[j * 2] + sx, ay = q[j * 2 + 1] + sy;
        const ex = q[i * 2] + sx - ax, ey = q[i * 2 + 1] + sy - ay;
        const t = Math.max(0, Math.min(1, ((qx - ax) * ex + (qy - ay) * ey) / (ex * ex + ey * ey || 1)));
        if ((ax + ex * t - qx) ** 2 + (ay + ey * t - qy) ** 2 < r2) return true;
      }
    }
    return false;
  };
  // Global horizontal-row parity sweep for untiled scenes with many outlines:
  // casts ONE horizontal ray per vertex against all outlines at once, avoiding O(N^2) AABB pairs
  // when spirals or combed bands have overlapping tank-wide bounding boxes.
  let useRowSweep = false;
  let rowOff = null, rowEdges = null, edgeOwner = null;
  let edgeAx = null, edgeAy = null, edgeBy = null, edgeSlope = null, edgeXMax = null;
  let yMinG = Infinity, invRowH = 0, nRows = 0;
  if (!tiled && outlines.length >= 12) {
    let yMaxG = -Infinity, totalEdges = 0;
    for (let c = 0; c < outlines.length; c++) {
      const q = outlines[c];
      if (q.group || q.clear || q.n < 3) continue;
      const e = boxes[c];
      if (e[1] < yMinG) yMinG = e[1];
      if (e[3] > yMaxG) yMaxG = e[3];
      totalEdges += q.n;
    }
    const span = yMaxG - yMinG;
    if (totalEdges > 0 && span > 1e-6) {
      useRowSweep = true;
      nRows = Math.min(2048, Math.max(64, Math.ceil(span / 0.75)));
      invRowH = nRows / span;
      edgeOwner = new Int32Array(totalEdges);
      edgeAx = new Float64Array(totalEdges);
      edgeAy = new Float64Array(totalEdges);
      edgeBy = new Float64Array(totalEdges);
      edgeSlope = new Float64Array(totalEdges);
      edgeXMax = new Float64Array(totalEdges);
      const edgeR0 = new Int32Array(totalEdges);
      const edgeR1 = new Int32Array(totalEdges);
      const rowCounts = new Int32Array(nRows);
      let ne = 0;
      for (let c = 0; c < outlines.length; c++) {
        const q = outlines[c];
        if (q.group || q.clear || q.n < 3) continue;
        const xy = q.xy, n = q.n;
        for (let i = 0, k = n - 1; i < n; k = i++) {
          const ay = xy[k * 2 + 1], by = xy[i * 2 + 1];
          if (ay === by) continue;
          const ax = xy[k * 2], bx = xy[i * 2];
          const loY = ay < by ? ay : by;
          const hiY = ay > by ? ay : by;
          let r0 = Math.floor((loY - yMinG) * invRowH);
          let r1 = Math.floor((hiY - yMinG) * invRowH);
          if (r0 < 0) r0 = 0; else if (r0 >= nRows) r0 = nRows - 1;
          if (r1 < 0) r1 = 0; else if (r1 >= nRows) r1 = nRows - 1;
          edgeOwner[ne] = c;
          edgeAx[ne] = ax;
          edgeAy[ne] = ay;
          edgeBy[ne] = by;
          edgeSlope[ne] = (bx - ax) / (by - ay);
          edgeXMax[ne] = ax > bx ? ax : bx;
          edgeR0[ne] = r0;
          edgeR1[ne] = r1;
          for (let r = r0; r <= r1; r++) rowCounts[r]++;
          ne++;
        }
      }
      rowOff = new Int32Array(nRows + 1);
      for (let r = 0; r < nRows; r++) rowOff[r + 1] = rowOff[r] + rowCounts[r];
      rowEdges = new Int32Array(rowOff[nRows]);
      const cursor = Int32Array.from(rowOff);
      for (let ei = 0; ei < ne; ei++) {
        for (let r = edgeR0[ei], end = edgeR1[ei]; r <= end; r++) rowEdges[cursor[r]++] = ei;
      }
      // Sort each row's edges by edgeXMax descending so the ray loop can `break` as soon as
      // edgeXMax[ei] <= x (every remaining edge lies strictly to the left of the +x ray).
      for (let r = 0; r < nRows; r++) {
        const start = rowOff[r], end = rowOff[r + 1];
        if (end - start > 1) rowEdges.subarray(start, end).sort((a, b) => edgeXMax[b] - edgeXMax[a]);
      }
    }
  }
  const parity = useRowSweep ? new Uint8Array(outlines.length) : null;
  const pStamp = useRowSweep ? new Int32Array(outlines.length) : null;
  const touched = useRowSweep ? new Int32Array(outlines.length) : null;
  let curStamp = 0;

  return outlines.map((o, a) => {
    if (o.group || o.clear) return null;
    const b = boxes[a];
    const marks = new Uint8Array(o.n);
    if (useRowSweep) {
      const colA = o.color;
      const xy = o.xy;
      for (let i = 0; i < o.n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        let r = Math.floor((y - yMinG) * invRowH);
        if (r < 0) r = 0; else if (r >= nRows) r = nRows - 1;
        curStamp++;
        let nt = 0;
        for (let p = rowOff[r], end = rowOff[r + 1]; p < end; p++) {
          const ei = rowEdges[p];
          if (x >= edgeXMax[ei]) break;
          const c = edgeOwner[ei];
          if (c === a) continue;
          const ay = edgeAy[ei], by = edgeBy[ei];
          if ((ay > y) !== (by > y) && x < edgeAx[ei] + (y - ay) * edgeSlope[ei]) {
            if (pStamp[c] !== curStamp) {
              pStamp[c] = curStamp;
              parity[c] = 1;
              touched[nt++] = c;
            } else {
              parity[c] ^= 1;
            }
          }
        }
        let m = 0;
        for (let k = 0; k < nt; k++) {
          const c = touched[k];
          if (parity[c]) {
            if (outlines[c].color === colA) { m = 1; break; }
            m = 2;
          }
        }
        marks[i] = m;
      }
    } else {
      for (let c = 0; c < outlines.length; c++) {
        const q = outlines[c], e = boxes[c];
        if (q.group || q.clear) continue;
        if (!tiled) {
          if (c === a || e[0] > b[2] || e[2] < b[0] || e[1] > b[3] || e[3] < b[1]) continue;
          const same = q.color === o.color;
          for (let i = 0; i < o.n; i++) {
            if (marks[i] === 1 || (marks[i] === 2 && !same)) continue;
            const x = o.xy[i * 2], y = o.xy[i * 2 + 1];
            if (x < e[0] || x > e[2] || y < e[1] || y > e[3]) continue;
            if (inside(q.xy, q.n, x, y)) marks[i] = same ? 1 : 2;
          }
        } else {
          const same = q.color === o.color;
          const shifts = latticeShifts(b[0] - e[2], b[2] - e[0], b[1] - e[3], b[3] - e[1], W, H, offset);
          for (const [sx, sy] of shifts) {
            if (c === a && sx === 0 && sy === 0) continue;
            for (let i = 0; i < o.n; i++) {
              if (marks[i] === 1 || (marks[i] === 2 && !same)) continue;
              const x = o.xy[i * 2] - sx, y = o.xy[i * 2 + 1] - sy;
              if (x < e[0] || x > e[2] || y < e[1] || y > e[3]) continue;
              if (inside(q.xy, q.n, x, y)) marks[i] = same ? 1 : 2;
            }
          }
        }
      }
    }
    if (grid) for (let i = 0; i < o.n; i++) if (!marks[i] && near(a, o.xy[i * 2], o.xy[i * 2 + 1])) marks[i] = 3;
    return marks;
  });
}

// The seam where a cell faces bare bath: share of the square root of its area, at least seam.
export function bareSeam(xy, n, seam, share) {
  if (!(share > 0)) return seam;
  let twice = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) twice += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return Math.max(seam, share * Math.sqrt(Math.abs(twice) / 2));
}

// Plateau borders (#33): where a film presses against another (the simulator marks each point of
// its outline in poly.edgeFaces: 0 bare bath, 1 a film of its colour, 2 a film of another colour, and
// its local squeeze in poly.edgeTau), the outline isn't pulled in, so no white shows; instead a band
// inside the edge darkens with the squeeze, as a soap film's border thickens where films meet. Bare
// bath keeps its seam. Arrays whose length isn't n are stale (the outline was refined) and ignored.
export const BAND = 1; // mm of band per unit of τ above 1
export const BAND_MAX = 3; // mm, the widest band
export const bandWidth = (tau) => Math.min(BAND_MAX, BAND * (tau - 1));
const marks = (a, n) => (a && a.length === n ? a : null);

// keep (see seamed) with every contact point held where it is.
export function contactKeep(keep, faces, n) {
  const f = marks(faces, n);
  if (!f) return keep;
  const out = keep ? Uint8Array.from(keep) : new Uint8Array(n);
  for (let i = 0; i < n; i++) if (f[i]) out[i] = 1;
  return out;
}

// The band's edge segments, grouped by τ rounded to a quarter: [{ tau, seg: [x0, y0, x1, y1, ...] }],
// or null when there's nothing to draw.
export function contactRuns(xy, n, faces, tau) {
  const f = marks(faces, n), t = marks(tau, n);
  if (!f || !t) return null;
  const runs = new Map();
  for (let i = 0; i < n; i++) {
    const j = i === n - 1 ? 0 : i + 1;
    if (!f[i] || !f[j]) continue;
    const q = Math.round(((t[i] + t[j]) / 2) * 4) / 4;
    if (q < 1.25) continue;
    let seg = runs.get(q);
    if (!seg) runs.set(q, (seg = []));
    seg.push(xy[i * 2], xy[i * 2 + 1], xy[j * 2], xy[j * 2 + 1]);
  }
  return runs.size ? [...runs].map(([q, seg]) => ({ tau: q, seg })) : null;
}
