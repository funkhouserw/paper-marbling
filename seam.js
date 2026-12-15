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

// Reusable flat typed-array scratch buffers for seamed()'s local self-intersection edge grid.
let sCounts = new Int32Array(0);
let sOffsets = new Int32Array(0);
let sCursor = new Int32Array(0);
let sEdges = new Int32Array(0);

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
      const minGx = Math.floor((x0 - reach) / G), maxGx = Math.floor((x1 + reach) / G);
      const minGy = Math.floor((y0 - reach) / G), maxGy = Math.floor((y1 + reach) / G);
      const gw = maxGx - minGx + 1, gh = maxGy - minGy + 1;
      const totalCells = gw * gh;

      if (totalCells > 0 && totalCells <= 4096) {
        if (sCounts.length < totalCells) {
          sCounts = new Int32Array(totalCells);
          sOffsets = new Int32Array(totalCells + 1);
          sCursor = new Int32Array(totalCells);
        } else {
          sCounts.fill(0, 0, totalCells);
        }
        let totalRefs = 0;
        for (let j = 0; j < n; j++) {
          const nxt = j === n - 1 ? 0 : j + 1;
          const ax = xy[j * 2], ay = xy[j * 2 + 1], bx = xy[nxt * 2], by = xy[nxt * 2 + 1];
          const gx0 = Math.max(minGx, Math.floor(Math.min(ax, bx) / G));
          const gx1 = Math.min(maxGx, Math.floor(Math.max(ax, bx) / G));
          const gy0 = Math.max(minGy, Math.floor(Math.min(ay, by) / G));
          const gy1 = Math.min(maxGy, Math.floor(Math.max(ay, by) / G));
          if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096) continue;
          for (let gy = gy0; gy <= gy1; gy++) {
            const rowBase = (gy - minGy) * gw - minGx;
            for (let gx = gx0; gx <= gx1; gx++) {
              sCounts[rowBase + gx]++;
              totalRefs++;
            }
          }
        }
        if (sEdges.length < totalRefs) sEdges = new Int32Array(Math.max(totalRefs, 256));
        sOffsets[0] = 0;
        for (let c = 0; c < totalCells; c++) sOffsets[c + 1] = sOffsets[c] + sCounts[c];
        sCursor.set(sOffsets.subarray(0, totalCells));
        for (let j = 0; j < n; j++) {
          const nxt = j === n - 1 ? 0 : j + 1;
          const ax = xy[j * 2], ay = xy[j * 2 + 1], bx = xy[nxt * 2], by = xy[nxt * 2 + 1];
          const gx0 = Math.max(minGx, Math.floor(Math.min(ax, bx) / G));
          const gx1 = Math.min(maxGx, Math.floor(Math.max(ax, bx) / G));
          const gy0 = Math.max(minGy, Math.floor(Math.min(ay, by) / G));
          const gy1 = Math.min(maxGy, Math.floor(Math.max(ay, by) / G));
          if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096) continue;
          for (let gy = gy0; gy <= gy1; gy++) {
            const rowBase = (gy - minGy) * gw - minGx;
            for (let gx = gx0; gx <= gx1; gx++) {
              sEdges[sCursor[rowBase + gx]++] = j;
            }
          }
        }
        for (let i = 0; i < n; i++) {
          const ki = kArr[i];
          if (!(ki > 0)) continue;
          const ix = xy[i * 2], iy = xy[i * 2 + 1], vx = vxArr[i], vy = vyArr[i];
          const prev = i === 0 ? n - 1 : i - 1;
          const gx0 = Math.max(minGx, Math.floor(Math.min(ix, ix + vx * 2.2 * ki) / G));
          const gx1 = Math.min(maxGx, Math.floor(Math.max(ix, ix + vx * 2.2 * ki) / G));
          const gy0 = Math.max(minGy, Math.floor(Math.min(iy, iy + vy * 2.2 * ki) / G));
          const gy1 = Math.min(maxGy, Math.floor(Math.max(iy, iy + vy * 2.2 * ki) / G));
          let bestT = 2.2 * ki;
          for (let gy = gy0; gy <= gy1; gy++) {
            const rowBase = (gy - minGy) * gw - minGx;
            for (let gx = gx0; gx <= gx1; gx++) {
              const cell = rowBase + gx;
              for (let m = sOffsets[cell], end = sOffsets[cell + 1]; m < end; m++) {
                const j = sEdges[m];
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
          if (bestT < 2.2 * ki) kArr[i] = Math.min(ki, 0.35 * bestT);
        }
      } else {
        const edgeGrid = new Map();
        for (let j = 0; j < n; j++) {
          const nxt = j === n - 1 ? 0 : j + 1;
          const ax = xy[j * 2], ay = xy[j * 2 + 1], bx = xy[nxt * 2], by = xy[nxt * 2 + 1];
          const gx0 = Math.floor(Math.min(ax, bx) / G), gx1 = Math.floor(Math.max(ax, bx) / G);
          const gy0 = Math.floor(Math.min(ay, by) / G), gy1 = Math.floor(Math.max(ay, by) / G);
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
          if (bestT < 2.2 * ki) kArr[i] = Math.min(ki, 0.35 * bestT);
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

// Shared Simulation-of-Symmetry (SoS) side predicate for point Q' = (qx + eps_x, qy + eps_y), 0 < eps_y << eps_x.
// Returns +1 or -1 (never 0), identical across S1, S2, and the corner sweep.
const pSign = (o, dx, dy) => (o > 0 ? 1 : o < 0 ? -1 : dy !== 0 ? (dy < 0 ? 1 : -1) : (dx > 0 ? 1 : -1));

// Apply mark 3 (within reach mm of any other outline) to vertices currently marked 0 using a flat CSR 2D grid.
function applyReachCSR(outlines, boxes, marksOut, reach, tile) {
  if (!(reach > 0)) return;
  const tiled = Boolean(tile?.on && tile.width > 0 && tile.height > 0);
  const W = tiled ? tile.width : 0;
  const H = tiled ? tile.height : 0;
  const offset = tiled ? (tile.offset ?? null) : null;

  let x0G = Infinity, y0G = Infinity, x1G = -Infinity, y1G = -Infinity;
  let totalSegsEst = 0;
  if (tiled) {
    x0G = -W / 2 - reach; x1G = W / 2 + reach;
    y0G = -H / 2 - reach; y1G = H / 2 + reach;
    for (let b = 0; b < outlines.length; b++) {
      const o = outlines[b];
      if (!o.group && !o.clear && o.n >= 2) totalSegsEst += o.n;
    }
  } else {
    for (let b = 0; b < outlines.length; b++) {
      const o = outlines[b];
      if (o.group || o.clear || o.n < 2) continue;
      const e = boxes[b];
      if (e[0] < x0G) x0G = e[0]; if (e[2] > x1G) x1G = e[2];
      if (e[1] < y0G) y0G = e[1]; if (e[3] > y1G) y1G = e[3];
      totalSegsEst += o.n;
    }
  }
  if (!totalSegsEst || !(x1G >= x0G && y1G >= y0G)) return;

  const spanX = Math.max(x1G - x0G, 1e-6);
  const spanY = Math.max(y1G - y0G, 1e-6);
  // Keep grid <= ~256x256 while ensuring G >= reach so a 3x3 neighborhood search always suffices.
  const G = Math.max(reach, spanX / 240, spanY / 240);
  const invG = 1 / G;
  const minGx = Math.floor((x0G - reach) * invG);
  const maxGx = Math.floor((x1G + reach) * invG);
  const minGy = Math.floor((y0G - reach) * invG);
  const maxGy = Math.floor((y1G + reach) * invG);
  const gw = maxGx - minGx + 1;
  const gh = maxGy - minGy + 1;
  const nCells = gw * gh;

  let cap = tiled ? totalSegsEst * 4 + 64 : totalSegsEst + 16;
  let segB = new Int32Array(cap);
  let segAx = new Float64Array(cap);
  let segAy = new Float64Array(cap);
  let segEx = new Float64Array(cap);
  let segEy = new Float64Array(cap);
  let segInv = new Float64Array(cap);
  let segSx = tiled ? new Float64Array(cap) : null;
  let segSy = tiled ? new Float64Array(cap) : null;
  let segGx0 = new Int32Array(cap);
  let segGx1 = new Int32Array(cap);
  let segGy0 = new Int32Array(cap);
  let segGy1 = new Int32Array(cap);
  const counts = new Int32Array(nCells);
  const grow = () => {
    const nextCap = cap * 2;
    const growI = (a) => { const b = new Int32Array(nextCap); b.set(a); return b; };
    const growF = (a) => { const b = new Float64Array(nextCap); b.set(a); return b; };
    segB = growI(segB); segGx0 = growI(segGx0); segGx1 = growI(segGx1); segGy0 = growI(segGy0); segGy1 = growI(segGy1);
    segAx = growF(segAx); segAy = growF(segAy); segEx = growF(segEx); segEy = growF(segEy); segInv = growF(segInv);
    if (tiled) { segSx = growF(segSx); segSy = growF(segSy); }
    cap = nextCap;
  };

  let ns = 0;
  let totalRefs = 0;
  const pushSeg = (b, ax, ay, bx, by, sx, sy) => {
    const gx0 = Math.max(minGx, Math.floor(Math.min(ax, bx) * invG));
    const gx1 = Math.min(maxGx, Math.floor(Math.max(ax, bx) * invG));
    const gy0 = Math.max(minGy, Math.floor(Math.min(ay, by) * invG));
    const gy1 = Math.min(maxGy, Math.floor(Math.max(ay, by) * invG));
    if (gx1 < gx0 || gy1 < gy0 || (gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4096) return;
    if (ns >= cap) grow();
    const ex = bx - ax, ey = by - ay;
    segB[ns] = b;
    segAx[ns] = ax;
    segAy[ns] = ay;
    segEx[ns] = ex;
    segEy[ns] = ey;
    const len2 = ex * ex + ey * ey;
    segInv[ns] = len2 > 0 ? 1 / len2 : 0;
    if (tiled) { segSx[ns] = sx; segSy[ns] = sy; }
    segGx0[ns] = gx0; segGx1[ns] = gx1;
    segGy0[ns] = gy0; segGy1[ns] = gy1;
    for (let gy = gy0; gy <= gy1; gy++) {
      const rowBase = (gy - minGy) * gw - minGx;
      for (let gx = gx0; gx <= gx1; gx++) {
        counts[rowBase + gx]++;
        totalRefs++;
      }
    }
    ns++;
  };

  for (let b = 0; b < outlines.length; b++) {
    const o = outlines[b];
    if (o.group || o.clear || o.n < 2) continue;
    const xy = o.xy, n = o.n;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = xy[j * 2], ay = xy[j * 2 + 1], bx = xy[i * 2], by = xy[i * 2 + 1];
      if (!tiled) {
        pushSeg(b, ax, ay, bx, by, 0, 0);
      } else {
        const shifts = latticeShifts(
          -W / 2 - reach - Math.max(ax, bx), W / 2 + reach - Math.min(ax, bx),
          -H / 2 - reach - Math.max(ay, by), H / 2 + reach - Math.min(ay, by),
          W, H, offset,
        );
        for (const [sx, sy] of shifts) pushSeg(b, ax + sx, ay + sy, bx + sx, by + sy, sx, sy);
      }
    }
  }

  const off = new Int32Array(nCells + 1);
  for (let c = 0; c < nCells; c++) off[c + 1] = off[c] + counts[c];
  const cellSegs = new Int32Array(totalRefs);
  const cursor = Int32Array.from(off.subarray(0, nCells));
  for (let s = 0; s < ns; s++) {
    const gx0 = segGx0[s], gx1 = segGx1[s], gy0 = segGy0[s], gy1 = segGy1[s];
    for (let gy = gy0; gy <= gy1; gy++) {
      const rowBase = (gy - minGy) * gw - minGx;
      for (let gx = gx0; gx <= gx1; gx++) {
        cellSegs[cursor[rowBase + gx]++] = s;
      }
    }
  }

  const r2 = reach * reach;
  for (let a = 0; a < outlines.length; a++) {
    const marks = marksOut[a];
    if (!marks) continue;
    const o = outlines[a];
    const xy = o.xy;
    for (let i = 0; i < o.n; i++) {
      if (marks[i]) continue;
      const x = xy[i * 2], y = xy[i * 2 + 1];
      const qx = tiled ? wrapX(x, y, W, H, offset) : x;
      const qy = tiled ? wrapY(x, y, W, H, offset) : y;
      const qsx = qx - x, qsy = qy - y;
      const gx = Math.floor(qx * invG);
      const gy = Math.floor(qy * invG);
      const u0 = Math.max(minGx, gx - 1), u1 = Math.min(maxGx, gx + 1);
      const v0 = Math.max(minGy, gy - 1), v1 = Math.min(maxGy, gy + 1);
      let hit = false;
      for (let cy = v0; cy <= v1 && !hit; cy++) {
        const rowBase = (cy - minGy) * gw - minGx;
        for (let cx = u0; cx <= u1 && !hit; cx++) {
          const cell = rowBase + cx;
          for (let p = off[cell], end = off[cell + 1]; p < end; p++) {
            const s = cellSegs[p];
            if (segB[s] === a && (!tiled || (Math.abs(segSx[s] - qsx) < 1e-6 && Math.abs(segSy[s] - qsy) < 1e-6))) continue;
            const ax = segAx[s], ay = segAy[s], ex = segEx[s], ey = segEy[s];
            const inv = segInv[s];
            let t = inv > 0 ? ((qx - ax) * ex + (qy - ay) * ey) * inv : 0;
            if (t < 0) t = 0; else if (t > 1) t = 1;
            const dx = ax + ex * t - qx, dy = ay + ey * t - qy;
            if (dx * dx + dy * dy < r2) { hit = true; break; }
          }
        }
      }
      if (hit) marks[i] = 3;
    }
  }
}

// Recompute only mark 3 (near) over existing parity marks (1, 2), clearing stale 3s back to 0 first.
// Used on busy/moving frames since containment parity is invariant under smooth flow advection.
export function nearPoints(outlines, prevMarks, reach = 0, tile = null) {
  const boxes = outlines.map((o) => box(o.xy, o.n));
  const out = outlines.map((o, a) => {
    if (o.group || o.clear) return null;
    const prev = prevMarks?.[a];
    if (!prev || prev.length !== o.n) return new Uint8Array(o.n);
    const m = new Uint8Array(o.n);
    for (let i = 0; i < o.n; i++) m[i] = prev[i] === 3 ? 0 : prev[i];
    return m;
  });
  applyReachCSR(outlines, boxes, out, reach, tile);
  return out;
}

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

  let qxMin = Infinity, qyMin = Infinity, qxMax = -Infinity, qyMax = -Infinity;
  let totalVerts = 0;
  let activeCount = 0;
  for (let c = 0; c < outlines.length; c++) {
    const q = outlines[c];
    if (q.group || q.clear || q.n < 1) continue;
    const e = boxes[c];
    if (e[0] < qxMin) qxMin = e[0]; if (e[2] > qxMax) qxMax = e[2];
    if (e[1] < qyMin) qyMin = e[1]; if (e[3] > qyMax) qyMax = e[3];
    totalVerts += q.n;
    if (q.n >= 3) activeCount++;
  }

  const marksOut = outlines.map((o) => (o.group || o.clear ? null : new Uint8Array(o.n)));

  if (activeCount >= 1 && totalVerts >= 12 && outlines.length >= 2) {
    // Expand virtual outlines (identity for untiled; overlapping lattice images for tiled).
    const colorMap = new Map();
    const colorIds = new Int32Array(outlines.length);
    let nextColorId = 0;
    for (let c = 0; c < outlines.length; c++) {
      const q = outlines[c];
      if (q.group || q.clear || q.n < 1) continue;
      let cid = colorMap.get(q.color);
      if (cid === undefined) { cid = nextColorId++; colorMap.set(q.color, cid); }
      colorIds[c] = cid;
    }

    const vOrig = [];
    const vSx = [];
    const vSy = [];
    const vCol = [];
    const vBox = [];
    const selfVirtual = new Int32Array(outlines.length).fill(-1);
    let totalEdges = 0;
    let exMinAll = qxMin, exMaxAll = qxMax, eyMinAll = qyMin, eyMaxAll = qyMax;

    for (let c = 0; c < outlines.length; c++) {
      const q = outlines[c];
      if (q.group || q.clear || q.n < 3) continue;
      const e = boxes[c];
      if (!tiled) {
        const vid = vOrig.length;
        selfVirtual[c] = vid;
        vOrig.push(c); vSx.push(0); vSy.push(0); vCol.push(colorIds[c]); vBox.push(e);
        totalEdges += q.n;
      } else {
        const shifts = latticeShifts(qxMin - e[2], qxMax - e[0], qyMin - e[3], qyMax - e[1], W, H, offset);
        for (const [sx, sy] of shifts) {
          const bx0 = e[0] + sx, by0 = e[1] + sy, bx1 = e[2] + sx, by1 = e[3] + sy;
          if (bx1 < qxMin || bx0 > qxMax || by1 < qyMin || by0 > qyMax) continue;
          const vid = vOrig.length;
          if (sx === 0 && sy === 0) selfVirtual[c] = vid;
          vOrig.push(c); vSx.push(sx); vSy.push(sy); vCol.push(colorIds[c]);
          vBox.push([bx0, by0, bx1, by1]);
          if (bx0 < exMinAll) exMinAll = bx0; if (bx1 > exMaxAll) exMaxAll = bx1;
          if (by0 < eyMinAll) eyMinAll = by0; if (by1 > eyMaxAll) eyMaxAll = by1;
          totalEdges += q.n;
        }
      }
    }

    const nVirt = vOrig.length;
    const qSpanX = Math.max(qxMax - qxMin, 1);
    const qSpanY = Math.max(qyMax - qyMin, 1);
    // Use irrational offsets from round mm / wall coordinates so corners never align with scripted vertices.
    const xMinG = qxMin - 0.137192837465;
    const yMinG = qyMin - 0.271828182845;
    const xMaxBound = (exMaxAll - qxMin <= 3 * qSpanX ? exMaxAll : qxMax) + 0.193847291;
    const yMaxBound = qyMax + 0.314159265;
    const spanX = Math.max(xMaxBound - xMinG, 1);
    const spanY = Math.max(yMaxBound - yMinG, 1);

    // Predict crowding cost sum(V_cell * E_cell) across 3 candidate cell sizes and pick the cheapest.
    const cBase = Math.max(1.5, Math.sqrt((spanX * spanY) / Math.max(1, totalEdges)));
    const candidates = [cBase * 0.65, cBase, cBase * 1.75];
    let bestNx = 4, bestNy = 4, bestCost = Infinity;
    for (const cSize of candidates) {
      let nx = Math.min(512, Math.max(4, Math.ceil(spanX / cSize)));
      let ny = Math.min(512, Math.max(4, Math.ceil(spanY / cSize)));
      while (nx * ny > 65536) {
        if (nx >= ny) nx = Math.max(4, nx >> 1);
        else ny = Math.max(4, ny >> 1);
      }
      const cw = spanX / nx, ch = spanY / ny;
      const invW = 1 / cw, invH = 1 / ch;
      const nCells = nx * ny;
      const vCnt = new Int32Array(nCells);
      const eCnt = new Int32Array(nCells);
      for (let c = 0; c < outlines.length; c++) {
        const o = outlines[c];
        if (o.group || o.clear || o.n < 1) continue;
        const xy = o.xy;
        for (let i = 0; i < o.n; i += 2) {
          let gx = Math.floor((xy[i * 2] - xMinG) * invW);
          let gy = Math.floor((xy[i * 2 + 1] - yMinG) * invH);
          if (gx < 0) gx = 0; else if (gx >= nx) gx = nx - 1;
          if (gy < 0) gy = 0; else if (gy >= ny) gy = ny - 1;
          vCnt[gy * nx + gx]++;
        }
      }
      for (let v = 0; v < nVirt; v++) {
        const o = outlines[vOrig[v]];
        const sx = vSx[v], sy = vSy[v];
        const xy = o.xy, n = o.n;
        for (let i = 0; i < n; i += 2) {
          const k = i === 0 ? n - 1 : i - 1;
          const ax = xy[k * 2] + sx, ay = xy[k * 2 + 1] + sy;
          const bx = xy[i * 2] + sx, by = xy[i * 2 + 1] + sy;
          const loY = ay < by ? ay : by, hiY = ay > by ? ay : by;
          if (hiY < yMinG || loY > yMaxBound) continue;
          const loX = ax < bx ? ax : bx, hiX = ax > bx ? ax : bx;
          if (loX > xMaxBound) continue;
          let gx0 = Math.floor((loX - xMinG) * invW), gx1 = Math.floor((hiX - xMinG) * invW);
          let gy0 = Math.floor((loY - yMinG) * invH), gy1 = Math.floor((hiY - yMinG) * invH);
          if (gx0 < 0) gx0 = 0; else if (gx0 >= nx) gx0 = nx - 1;
          if (gx1 < 0) gx1 = 0; else if (gx1 >= nx) gx1 = nx - 1;
          if (gy0 < 0) gy0 = 0; else if (gy0 >= ny) gy0 = ny - 1;
          if (gy1 < 0) gy1 = 0; else if (gy1 >= ny) gy1 = ny - 1;
          if (gx1 - gx0 <= 1 && gy1 - gy0 <= 1) {
            for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) eCnt[gy * nx + gx]++;
          } else {
            const steps = Math.min(32, (gx1 - gx0 + 1) + (gy1 - gy0 + 1));
            for (let s = 0; s <= steps; s++) {
              const t = steps > 0 ? s / steps : 0;
              let gx = Math.floor((ax + (bx - ax) * t - xMinG) * invW);
              let gy = Math.floor((ay + (by - ay) * t - yMinG) * invH);
              if (gx < 0) gx = 0; else if (gx >= nx) gx = nx - 1;
              if (gy < 0) gy = 0; else if (gy >= ny) gy = ny - 1;
              eCnt[gy * nx + gx]++;
            }
          }
        }
      }
      let est = 0;
      for (let q = 0; q < nCells; q++) est += vCnt[q] * eCnt[q];
      const cost = est + nCells * 0.25;
      if (cost < bestCost) { bestCost = cost; bestNx = nx; bestNy = ny; }
    }

    const nx = bestNx, ny = bestNy;
    const cellW = spanX / nx, cellH = spanY / ny;
    const invW = 1 / cellW, invH = 1 / cellH;
    const xMaxGrid = xMinG + nx * cellW;
    const yMaxGrid = yMinG + ny * cellH;
    const nCells = nx * ny;

    const edgeOwner = new Int32Array(totalEdges);
    const edgeAx = new Float64Array(totalEdges);
    const edgeAy = new Float64Array(totalEdges);
    const edgeBx = new Float64Array(totalEdges);
    const edgeBy = new Float64Array(totalEdges);
    const edgeDx = new Float64Array(totalEdges);
    const edgeDy = new Float64Array(totalEdges);
    const cellCounts = new Int32Array(nCells);
    const rightEdges = [];

    let ne = 0;
    let totalCellEdgeRefs = 0;
    // Pass 1: record edges and count exact row-slice DDA cell occurrences.
    for (let v = 0; v < nVirt; v++) {
      const o = outlines[vOrig[v]];
      const sx = vSx[v], sy = vSy[v];
      const xy = o.xy, n = o.n;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const ax = xy[k * 2] + sx, ay = xy[k * 2 + 1] + sy;
        const bx = xy[i * 2] + sx, by = xy[i * 2 + 1] + sy;
        const dx = bx - ax, dy = by - ay;
        if (dx === 0 && dy === 0) continue;
        const loY = ay < by ? ay : by, hiY = ay > by ? ay : by;
        if (hiY < yMinG || loY > yMaxGrid) continue;
        const loX = ax < bx ? ax : bx, hiX = ax > bx ? ax : bx;
        if (hiX <= xMinG) continue; // strictly left of entire query grid (never crossed by +x ray, S1, or S2)
        const ei = ne++;
        edgeOwner[ei] = v;
        edgeAx[ei] = ax; edgeAy[ei] = ay;
        edgeBx[ei] = bx; edgeBy[ei] = by;
        edgeDx[ei] = dx; edgeDy[ei] = dy;
        if (hiX >= xMaxGrid && dy !== 0) rightEdges.push(ei);
        if (loX >= xMaxGrid) continue;

        let gy0 = Math.floor((loY - yMinG) * invH - 1e-9);
        let gy1 = Math.floor((hiY - yMinG) * invH + 1e-9);
        if (gy0 < 0) gy0 = 0; else if (gy0 >= ny) gy0 = ny - 1;
        if (gy1 < 0) gy1 = 0; else if (gy1 >= ny) gy1 = ny - 1;

        if (dy === 0 || gy0 === gy1) {
          let gx0 = Math.floor((loX - xMinG) * invW - 1e-9);
          let gx1 = Math.floor((hiX - xMinG) * invW + 1e-9);
          if (gx0 < 0) gx0 = 0; else if (gx0 >= nx) gx0 = nx - 1;
          if (gx1 < 0) gx1 = 0; else if (gx1 >= nx) gx1 = nx - 1;
          const row = gy0 * nx;
          for (let gx = gx0; gx <= gx1; gx++) { cellCounts[row + gx]++; totalCellEdgeRefs++; }
        } else {
          const slope = dx / dy;
          for (let gy = gy0; gy <= gy1; gy++) {
            const rLo = yMinG + gy * cellH;
            const rHi = rLo + cellH;
            const yA = loY > rLo ? loY : rLo;
            const yB = hiY < rHi ? hiY : rHi;
            const xa = ax + (yA - ay) * slope;
            const xb = ax + (yB - ay) * slope;
            const minX = xa < xb ? xa : xb, maxX = xa > xb ? xa : xb;
            if (minX >= xMaxGrid) continue;
            let gx0 = Math.floor((minX - xMinG) * invW - 1e-9);
            let gx1 = Math.floor((maxX - xMinG) * invW + 1e-9);
            if (gx0 < 0) gx0 = 0; else if (gx0 >= nx) gx0 = nx - 1;
            if (gx1 < 0) gx1 = 0; else if (gx1 >= nx) gx1 = nx - 1;
            const row = gy * nx;
            for (let gx = gx0; gx <= gx1; gx++) { cellCounts[row + gx]++; totalCellEdgeRefs++; }
          }
        }
      }
    }

    const cellOff = new Int32Array(nCells + 1);
    for (let c = 0; c < nCells; c++) cellOff[c + 1] = cellOff[c] + cellCounts[c];
    const cellEdges = new Int32Array(totalCellEdgeRefs);
    const eCursor = Int32Array.from(cellOff.subarray(0, nCells));

    // Pass 2: fill flat CSR cellEdges via identical row-slice DDA.
    for (let ei = 0; ei < ne; ei++) {
      const ax = edgeAx[ei], ay = edgeAy[ei], bx = edgeBx[ei], by = edgeBy[ei];
      const dx = edgeDx[ei], dy = edgeDy[ei];
      const loX = ax < bx ? ax : bx, hiX = ax > bx ? ax : bx;
      if (loX >= xMaxGrid) continue;
      const loY = ay < by ? ay : by, hiY = ay > by ? ay : by;
      let gy0 = Math.floor((loY - yMinG) * invH - 1e-9);
      let gy1 = Math.floor((hiY - yMinG) * invH + 1e-9);
      if (gy0 < 0) gy0 = 0; else if (gy0 >= ny) gy0 = ny - 1;
      if (gy1 < 0) gy1 = 0; else if (gy1 >= ny) gy1 = ny - 1;
      if (dy === 0 || gy0 === gy1) {
        let gx0 = Math.floor((loX - xMinG) * invW - 1e-9);
        let gx1 = Math.floor((hiX - xMinG) * invW + 1e-9);
        if (gx0 < 0) gx0 = 0; else if (gx0 >= nx) gx0 = nx - 1;
        if (gx1 < 0) gx1 = 0; else if (gx1 >= nx) gx1 = nx - 1;
        const row = gy0 * nx;
        for (let gx = gx0; gx <= gx1; gx++) cellEdges[eCursor[row + gx]++] = ei;
      } else {
        const slope = dx / dy;
        for (let gy = gy0; gy <= gy1; gy++) {
          const rLo = yMinG + gy * cellH;
          const rHi = rLo + cellH;
          const yA = loY > rLo ? loY : rLo;
          const yB = hiY < rHi ? hiY : rHi;
          const xa = ax + (yA - ay) * slope;
          const xb = ax + (yB - ay) * slope;
          const minX = xa < xb ? xa : xb, maxX = xa > xb ? xa : xb;
          if (minX >= xMaxGrid) continue;
          let gx0 = Math.floor((minX - xMinG) * invW - 1e-9);
          let gx1 = Math.floor((maxX - xMinG) * invW + 1e-9);
          if (gx0 < 0) gx0 = 0; else if (gx0 >= nx) gx0 = nx - 1;
          if (gx1 < 0) gx1 = 0; else if (gx1 >= nx) gx1 = nx - 1;
          const row = gy * nx;
          for (let gx = gx0; gx <= gx1; gx++) cellEdges[eCursor[row + gx]++] = ei;
        }
      }
    }

    // Bucket query vertices into flat CSR arrays.
    const vCounts = new Int32Array(nCells);
    for (let a = 0; a < outlines.length; a++) {
      const o = outlines[a];
      if (o.group || o.clear || o.n < 1) continue;
      const xy = o.xy;
      for (let i = 0; i < o.n; i++) {
        let gx = Math.floor((xy[i * 2] - xMinG) * invW);
        let gy = Math.floor((xy[i * 2 + 1] - yMinG) * invH);
        if (gx < 0) gx = 0; else if (gx >= nx) gx = nx - 1;
        if (gy < 0) gy = 0; else if (gy >= ny) gy = ny - 1;
        vCounts[gy * nx + gx]++;
      }
    }
    const vOff = new Int32Array(nCells + 1);
    for (let c = 0; c < nCells; c++) vOff[c + 1] = vOff[c] + vCounts[c];
    const cellVertA = new Int32Array(totalVerts);
    const cellVertI = new Int32Array(totalVerts);
    const vCursor = Int32Array.from(vOff.subarray(0, nCells));
    for (let a = 0; a < outlines.length; a++) {
      const o = outlines[a];
      if (o.group || o.clear || o.n < 1) continue;
      const xy = o.xy;
      for (let i = 0; i < o.n; i++) {
        let gx = Math.floor((xy[i * 2] - xMinG) * invW);
        let gy = Math.floor((xy[i * 2 + 1] - yMinG) * invH);
        if (gx < 0) gx = 0; else if (gx >= nx) gx = nx - 1;
        if (gy < 0) gy = 0; else if (gy >= ny) gy = ny - 1;
        const pos = vCursor[gy * nx + gx]++;
        cellVertA[pos] = a;
        cellVertI[pos] = i;
      }
    }

    // Sweep each row gy from right (gx = nx - 1) to left (gx = 0) along y = y0_row.
    const parity = new Uint8Array(nVirt);
    const colorInside = new Int32Array(nextColorId);
    const delta = new Uint8Array(nVirt);
    const dStamp = new Int32Array(nVirt);
    const touched = new Int32Array(nVirt);
    const vColArr = Int32Array.from(vCol);
    let curStamp = 0;

    // Direct L-path leaf evaluation for a cell [cX0, cY0] given exact corner parity at (cX0, cY0).
    const evalLeafCell = (cX0, cY0, edgesArr, eStart, eEnd, vertsA, vertsI, vStart, vEnd) => {
      for (let vp = vStart; vp < vEnd; vp++) {
        const a = vertsA[vp], i = vertsI[vp];
        const selfV = selfVirtual[a];
        const colA = colorIds[a];
        const xy = outlines[a].xy;
        const x = xy[i * 2], y = xy[i * 2 + 1];
        curStamp++;
        let nt = 0;
        for (let p = eStart; p < eEnd; p++) {
          const ei = edgesArr[p];
          const v = edgeOwner[ei];
          if (v === selfV) continue;
          const ay = edgeAy[ei], by = edgeBy[ei];
          const ax = edgeAx[ei], bx = edgeBx[ei];
          const spanY = (ay > cY0) !== (by > cY0);
          const spanX = (ax > x) !== (bx > x);
          if (!spanY && !spanX) continue;
          const dx = edgeDx[ei], dy = edgeDy[ei];
          const dy0 = cY0 - ay, dxM = x - ax;
          const sM = pSign(dx * dy0 - dy * dxM, dx, dy);
          let flip = 0;
          if (spanY && pSign(dx * dy0 - dy * (cX0 - ax), dx, dy) !== sM) flip ^= 1;
          if (spanX && pSign(dx * (y - ay) - dy * dxM, dx, dy) !== sM) flip ^= 1;
          if (flip) {
            if (dStamp[v] !== curStamp) {
              dStamp[v] = curStamp;
              delta[v] = 1;
              touched[nt++] = v;
            } else {
              delta[v] ^= 1;
            }
          }
        }
        let curTot = totalInside;
        let curSame = colorInside[colA];
        if (selfV >= 0 && parity[selfV]) { curTot--; curSame--; }
        for (let k = 0; k < nt; k++) {
          const v = touched[k];
          if (delta[v]) {
            const diff = (parity[v] ^ 1) ? 1 : -1;
            curTot += diff;
            if (vColArr[v] === colA) curSame += diff;
          }
        }
        marksOut[a][i] = curSame > 0 ? 1 : curTot > 0 ? 2 : 0;
      }
    };

    let totalInside = 0;
    const toggleCorner = (v) => {
      const now = parity[v] ^ 1;
      parity[v] = now;
      const d = now ? 1 : -1;
      totalInside += d;
      colorInside[vColArr[v]] += d;
    };

    // Recursive KxK local sub-grid homotopy for crowded cells (e.g. tight spiral cores),
    // preserving exact parity at (cX0, cY0) on return.
    const solveCrowdedCell = (cX0, cY0, cW, cH, edgesArr, eStart, eEnd, vertsA, vertsI, vStart, vEnd, depth) => {
      const nV = vEnd - vStart, nE = eEnd - eStart;
      if (nV * nE <= 8000 || depth >= 3 || nV < 8 || nE < 16) {
        evalLeafCell(cX0, cY0, edgesArr, eStart, eEnd, vertsA, vertsI, vStart, vEnd);
        return;
      }
      const K = 8;
      const subW = cW / K, subH = cH / K;
      const invSW = 1 / subW, invSH = 1 / subH;
      const subN = K * K;

      const sECounts = new Int32Array(subN);
      const sVCounts = new Int32Array(subN);
      let sERefs = 0;
      for (let p = eStart; p < eEnd; p++) {
        const ei = edgesArr[p];
        const ax = edgeAx[ei], ay = edgeAy[ei], bx = edgeBx[ei], by = edgeBy[ei];
        const dx = edgeDx[ei], dy = edgeDy[ei];
        const loY = ay < by ? ay : by, hiY = ay > by ? ay : by;
        const loX = ax < bx ? ax : bx, hiX = ax > bx ? ax : bx;
        let gy0 = Math.floor((loY - cY0) * invSH - 1e-9);
        let gy1 = Math.floor((hiY - cY0) * invSH + 1e-9);
        if (gy0 < 0) gy0 = 0; else if (gy0 >= K) gy0 = K - 1;
        if (gy1 < 0) gy1 = 0; else if (gy1 >= K) gy1 = K - 1;
        if (dy === 0 || gy0 === gy1) {
          let gx0 = Math.floor((loX - cX0) * invSW - 1e-9);
          let gx1 = Math.floor((hiX - cX0) * invSW + 1e-9);
          if (gx0 < 0) gx0 = 0; else if (gx0 >= K) gx0 = K - 1;
          if (gx1 < 0) gx1 = 0; else if (gx1 >= K) gx1 = K - 1;
          const row = gy0 * K;
          for (let gx = gx0; gx <= gx1; gx++) { sECounts[row + gx]++; sERefs++; }
        } else {
          const slope = dx / dy;
          for (let gy = gy0; gy <= gy1; gy++) {
            const rLo = cY0 + gy * subH, rHi = rLo + subH;
            const yA = loY > rLo ? loY : rLo, yB = hiY < rHi ? hiY : rHi;
            const xa = ax + (yA - ay) * slope, xb = ax + (yB - ay) * slope;
            const minX = xa < xb ? xa : xb, maxX = xa > xb ? xa : xb;
            let gx0 = Math.floor((minX - cX0) * invSW - 1e-9);
            let gx1 = Math.floor((maxX - cX0) * invSW + 1e-9);
            if (gx0 < 0) gx0 = 0; else if (gx0 >= K) gx0 = K - 1;
            if (gx1 < 0) gx1 = 0; else if (gx1 >= K) gx1 = K - 1;
            const row = gy * K;
            for (let gx = gx0; gx <= gx1; gx++) { sECounts[row + gx]++; sERefs++; }
          }
        }
      }
      const sEOff = new Int32Array(subN + 1);
      for (let c = 0; c < subN; c++) sEOff[c + 1] = sEOff[c] + sECounts[c];
      const sEdges = new Int32Array(sERefs);
      const sECur = Int32Array.from(sEOff.subarray(0, subN));
      for (let p = eStart; p < eEnd; p++) {
        const ei = edgesArr[p];
        const ax = edgeAx[ei], ay = edgeAy[ei], bx = edgeBx[ei], by = edgeBy[ei];
        const dx = edgeDx[ei], dy = edgeDy[ei];
        const loY = ay < by ? ay : by, hiY = ay > by ? ay : by;
        const loX = ax < bx ? ax : bx, hiX = ax > bx ? ax : bx;
        let gy0 = Math.floor((loY - cY0) * invSH - 1e-9);
        let gy1 = Math.floor((hiY - cY0) * invSH + 1e-9);
        if (gy0 < 0) gy0 = 0; else if (gy0 >= K) gy0 = K - 1;
        if (gy1 < 0) gy1 = 0; else if (gy1 >= K) gy1 = K - 1;
        if (dy === 0 || gy0 === gy1) {
          let gx0 = Math.floor((loX - cX0) * invSW - 1e-9);
          let gx1 = Math.floor((hiX - cX0) * invSW + 1e-9);
          if (gx0 < 0) gx0 = 0; else if (gx0 >= K) gx0 = K - 1;
          if (gx1 < 0) gx1 = 0; else if (gx1 >= K) gx1 = K - 1;
          const row = gy0 * K;
          for (let gx = gx0; gx <= gx1; gx++) sEdges[sECur[row + gx]++] = ei;
        } else {
          const slope = dx / dy;
          for (let gy = gy0; gy <= gy1; gy++) {
            const rLo = cY0 + gy * subH, rHi = rLo + subH;
            const yA = loY > rLo ? loY : rLo, yB = hiY < rHi ? hiY : rHi;
            const xa = ax + (yA - ay) * slope, xb = ax + (yB - ay) * slope;
            const minX = xa < xb ? xa : xb, maxX = xa > xb ? xa : xb;
            let gx0 = Math.floor((minX - cX0) * invSW - 1e-9);
            let gx1 = Math.floor((maxX - cX0) * invSW + 1e-9);
            if (gx0 < 0) gx0 = 0; else if (gx0 >= K) gx0 = K - 1;
            if (gx1 < 0) gx1 = 0; else if (gx1 >= K) gx1 = K - 1;
            const row = gy * K;
            for (let gx = gx0; gx <= gx1; gx++) sEdges[sECur[row + gx]++] = ei;
          }
        }
      }

      for (let vp = vStart; vp < vEnd; vp++) {
        const xy = outlines[vertsA[vp]].xy;
        const i2 = vertsI[vp] * 2;
        let gx = Math.floor((xy[i2] - cX0) * invSW);
        let gy = Math.floor((xy[i2 + 1] - cY0) * invSH);
        if (gx < 0) gx = 0; else if (gx >= K) gx = K - 1;
        if (gy < 0) gy = 0; else if (gy >= K) gy = K - 1;
        sVCounts[gy * K + gx]++;
      }
      const sVOff = new Int32Array(subN + 1);
      for (let c = 0; c < subN; c++) sVOff[c + 1] = sVOff[c] + sVCounts[c];
      const sVA = new Int32Array(nV);
      const sVI = new Int32Array(nV);
      const sVCur = Int32Array.from(sVOff.subarray(0, subN));
      for (let vp = vStart; vp < vEnd; vp++) {
        const a = vertsA[vp], i = vertsI[vp];
        const xy = outlines[a].xy;
        let gx = Math.floor((xy[i * 2] - cX0) * invSW);
        let gy = Math.floor((xy[i * 2 + 1] - cY0) * invSH);
        if (gx < 0) gx = 0; else if (gx >= K) gx = K - 1;
        if (gy < 0) gy = 0; else if (gy >= K) gy = K - 1;
        const pos = sVCur[gy * K + gx]++;
        sVA[pos] = a;
        sVI[pos] = i;
      }

      // Edges crossing the left vertical wall x = cX0 (used to step UP from sy to sy + 1).
      const leftEdges = [];
      for (let p = eStart; p < eEnd; p++) {
        const ei = edgesArr[p];
        if ((edgeAx[ei] > cX0) !== (edgeBx[ei] > cX0)) leftEdges.push(ei);
      }

      const colFlips = [];
      const rowFlips = [];
      for (let sy = 0; sy < K; sy++) {
        const subY0 = cY0 + sy * subH;
        rowFlips.length = 0;
        for (let sx = 0; sx < K; sx++) {
          const sc = sy * K + sx;
          const subX0 = cX0 + sx * subW;
          const subX1 = subX0 + subW;
          const se0 = sEOff[sc], se1 = sEOff[sc + 1];
          const sv0 = sVOff[sc], sv1 = sVOff[sc + 1];
          if (sv1 > sv0) {
            solveCrowdedCell(subX0, subY0, subW, subH, sEdges, se0, se1, sVA, sVI, sv0, sv1, depth + 1);
          }
          if (sx < K - 1) {
            for (let p = se0; p < se1; p++) {
              const ei = sEdges[p];
              const dy = edgeDy[ei];
              if (dy === 0) continue;
              const ay = edgeAy[ei], by = edgeBy[ei];
              if ((ay > subY0) === (by > subY0)) continue;
              const ax = edgeAx[ei], dx = edgeDx[ei];
              const dy0 = subY0 - ay;
              if (pSign(dx * dy0 - dy * (subX0 - ax), dx, dy) !== pSign(dx * dy0 - dy * (subX1 - ax), dx, dy)) {
                const v = edgeOwner[ei];
                toggleCorner(v);
                rowFlips.push(v);
              }
            }
          }
        }
        // Restore parity back to left wall (cX0, subY0).
        for (let k = rowFlips.length - 1; k >= 0; k--) toggleCorner(rowFlips[k]);
        // Step UP along x = cX0 from subY0 to subY0 + subH for next sub-row.
        if (sy < K - 1) {
          const subY1 = subY0 + subH;
          for (let r = 0; r < leftEdges.length; r++) {
            const ei = leftEdges[r];
            const ax = edgeAx[ei], ay = edgeAy[ei], dx = edgeDx[ei], dy = edgeDy[ei];
            if (pSign(dx * (subY0 - ay) - dy * (cX0 - ax), dx, dy) !== pSign(dx * (subY1 - ay) - dy * (cX0 - ax), dx, dy)) {
              const v = edgeOwner[ei];
              toggleCorner(v);
              colFlips.push(v);
            }
          }
        }
      }
      // Restore parity back to parent corner (cX0, cY0).
      for (let k = colFlips.length - 1; k >= 0; k--) toggleCorner(colFlips[k]);
    };

    for (let gy = 0; gy < ny; gy++) {
      const y0 = yMinG + gy * cellH;
      parity.fill(0);
      colorInside.fill(0);
      totalInside = 0;

      if (rightEdges.length > 0) {
        for (let r = 0; r < rightEdges.length; r++) {
          const ei = rightEdges[r];
          const ay = edgeAy[ei], by = edgeBy[ei];
          if ((ay > y0) === (by > y0)) continue;
          const ax = edgeAx[ei], dx = edgeDx[ei], dy = edgeDy[ei];
          if (pSign(dx * (y0 - ay) - dy * (xMaxGrid - ax), dx, dy) === (dy > 0 ? 1 : -1)) {
            toggleCorner(edgeOwner[ei]);
          }
        }
      }

      const rowCellBase = gy * nx;
      for (let gx = nx - 1; gx >= 0; gx--) {
        const cell = rowCellBase + gx;
        const x0 = xMinG + gx * cellW;
        const x1 = x0 + cellW;
        const eStart = cellOff[cell], eEnd = cellOff[cell + 1];

        // Step corner parity along bottom edge (x1, y0) -> (x0, y0).
        for (let p = eStart; p < eEnd; p++) {
          const ei = cellEdges[p];
          const dy = edgeDy[ei];
          if (dy === 0) continue;
          const ay = edgeAy[ei], by = edgeBy[ei];
          if ((ay > y0) === (by > y0)) continue;
          const ax = edgeAx[ei], dx = edgeDx[ei];
          const dy0 = y0 - ay;
          const s0 = pSign(dx * dy0 - dy * (x0 - ax), dx, dy);
          const s1 = pSign(dx * dy0 - dy * (x1 - ax), dx, dy);
          if (s0 !== s1) toggleCorner(edgeOwner[ei]);
        }

        const vStart = vOff[cell], vEnd = vOff[cell + 1];
        if (vStart === vEnd) continue;
        solveCrowdedCell(x0, y0, cellW, cellH, cellEdges, eStart, eEnd, cellVertA, cellVertI, vStart, vEnd, 0);
      }
    }
  } else {
    for (let a = 0; a < outlines.length; a++) {
      const o = outlines[a];
      const marks = marksOut[a];
      if (!marks) continue;
      const b = boxes[a];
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
  }

  applyReachCSR(outlines, boxes, marksOut, reach, tile);
  return marksOut;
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
