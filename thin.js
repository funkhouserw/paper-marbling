const SMALL_SPAN = 8; // tolerances; below this, a circle's outline would thin to a square or an octagon
const SMALL_ANCHORS = 12;

function spanOf(xy, off, n) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = off * 2, end = (off + n) * 2; i < end; i += 2) {
    if (xy[i] < x0) x0 = xy[i];
    if (xy[i] > x1) x1 = xy[i];
    if (xy[i + 1] < y0) y0 = xy[i + 1];
    if (xy[i + 1] > y1) y1 = xy[i + 1];
  }
  return Math.max(x1 - x0, y1 - y0);
}

// How wide an outline's gap-closing underpaint should be. Most outlines get all of it. But a spray dot
// dragged into a hair would print as a bar, so a small amount of ink narrows towards its own width as it
// gets long and thin: twice area over perimeter is a ribbon's width. A big raked film is long and thin
// too, but that is what underpaint is for: its ribbons have cracks between them to close.
const LANKY = 0.1; // roundness (1 for a circle) at and below which small ink gets only its own width
const ROUND = 0.5; // roundness at and above which it gets the full width
const SMALL = 150; // mm²; up to about the largest spray dot, a radius of 7 mm
const LARGE = 600; // mm²; from here on, outlines always get the full width

const smooth = (u) => {
  const v = Math.max(0, Math.min(1, u));
  return v * v * (3 - 2 * v);
};

export function underpaintWidth(xy, off, n, full) {
  let area = 0, length = 0;
  let px = xy[(off + n - 1) * 2], py = xy[(off + n - 1) * 2 + 1];
  for (let i = off * 2, end = (off + n) * 2; i < end; i += 2) {
    const x = xy[i], y = xy[i + 1];
    area += px * y - x * py;
    length += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  if (length <= 0) return 0;
  area = Math.abs(area) / 2;
  const own = Math.min(full, (2 * area) / length);
  const round = smooth(((4 * Math.PI * area) / (length * length) - LANKY) / (ROUND - LANKY));
  const big = smooth((area - SMALL) / (LARGE - SMALL));
  return own + (full - own) * Math.max(round, big);
}

// Contact-only outward gap-closing polygons for Film/Wake when Keep cells separate is off.
// Extends strictly outward from thick film vertices facing another film within 5.5 mm, tapering
// smoothly to zero with both distance and local thickness so thin ribbons never sprout bars or cliffs.
export function contactGapPolys(xy, off, n, faces, gaps, thicks, maxExt) {
  if (n < 3 || !(maxExt > 0) || !faces || faces.length !== n) return [];
  let anyContact = false;
  for (let i = 0; i < n; i++) {
    if (faces[i]) { anyContact = true; break; }
  }
  if (!anyContact) return [];

  const base = off * 2;
  let twice = 0;
  let px = xy[base + (n - 1) * 2], py = xy[base + (n - 1) * 2 + 1];
  for (let i = 0; i < n; i++) {
    const x = xy[base + i * 2], y = xy[base + i * 2 + 1];
    twice += px * y - x * py;
    px = x; py = y;
  }
  if (Math.abs(twice) <= 1e-12) return [];
  const out = twice > 0 ? 1 : -1; // CCW: outward is right of edge (dy, -dx)

  const hasGaps = gaps && gaps.length === n;
  const hasThicks = thicks && thicks.length === n;
  const R = 5.5;
  const gFull = 3.5;
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!faces[i]) continue;
    const g = hasGaps && gaps[i] > 0 ? gaps[i] : maxExt;
    const taper = smooth((R - g) / (R - gFull));
    if (taper <= 0) continue;
    const th = hasThicks ? thicks[i] : 6.0;
    const tGate = hasThicks ? smooth((th - 2.0) / 3.0) : 1.0;
    if (tGate <= 0) continue;
    const cap = hasThicks ? 0.5 * th : maxExt;
    raw[i] = Math.min(maxExt, 0.55 * g + 0.35, cap) * taper * tGate;
  }

  // Three [0.25, 0.5, 0.25] smoothing passes so thickness never jumps across adjacent vertices.
  const ext = Float64Array.from(raw);
  const tmp = new Float64Array(n);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < n; i++) {
      if (raw[i] <= 0) { tmp[i] = 0; continue; }
      const prev = i === 0 ? n - 1 : i - 1;
      const next = i === n - 1 ? 0 : i + 1;
      tmp[i] = 0.25 * ext[prev] + 0.5 * ext[i] + 0.25 * ext[next];
    }
    ext.set(tmp);
  }

  let anyPositive = false;
  let allPositive = true;
  for (let i = 0; i < n; i++) {
    if (ext[i] > 0.05) anyPositive = true;
    else { ext[i] = 0; allPositive = false; }
  }
  if (!anyPositive) return [];

  const edgeOut = (i, j) => {
    const dx = xy[base + j * 2] - xy[base + i * 2];
    const dy = xy[base + j * 2 + 1] - xy[base + i * 2 + 1];
    const len = Math.hypot(dx, dy);
    if (len <= 1e-9) return [0, 0];
    return [(out * dy) / len, (-out * dx) / len];
  };

  const vertexNormal = (i, usePrev, useNext) => {
    const prev = i === 0 ? n - 1 : i - 1;
    const next = i === n - 1 ? 0 : i + 1;
    if (usePrev && !useNext) return edgeOut(prev, i);
    if (!usePrev && useNext) return edgeOut(i, next);
    const [n0x, n0y] = edgeOut(prev, i);
    const [n1x, n1y] = edgeOut(i, next);
    const bx = n0x + n1x, by = n0y + n1y;
    const bl = Math.hypot(bx, by);
    if (bl <= 1e-9) return n1x || n1y ? [n1x, n1y] : [n0x, n0y];
    const ux = bx / bl, uy = by / bl;
    const cos = Math.abs(ux * n0x + uy * n0y);
    const miter = Math.min(1.5, 1 / Math.max(0.67, cos));
    return [ux * miter, uy * miter];
  };

  const rampPoint = (fromIdx, toIdx) => {
    const fx = xy[base + fromIdx * 2], fy = xy[base + fromIdx * 2 + 1];
    const tx = xy[base + toIdx * 2], ty = xy[base + toIdx * 2 + 1];
    const d = Math.hypot(tx - fx, ty - fy);
    const u = d > 3 ? 3 / d : 1;
    return [fx + (tx - fx) * u, fy + (ty - fy) * u];
  };

  if (allPositive) {
    const loop = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
      const [nx, ny] = vertexNormal(i, true, true);
      const e = ext[i];
      loop[i * 2] = xy[base + i * 2] + nx * e;
      loop[i * 2 + 1] = xy[base + i * 2 + 1] + ny * e;
    }
    return [loop];
  }

  // Split contiguous positive runs and taper both ends smoothly to ext=0 along adjacent edges.
  let startGap = 0;
  while (startGap < n && ext[startGap] > 0) startGap++;
  const polys = [];
  let scanned = 0;
  while (scanned < n) {
    const idx0 = (startGap + scanned) % n;
    if (ext[idx0] <= 0) { scanned++; continue; }
    let len = 0;
    while (scanned + len < n && ext[(startGap + scanned + len) % n] > 0) len++;
    const first = (startGap + scanned) % n;
    const last = (startGap + scanned + len - 1) % n;
    const prevFirst = first === 0 ? n - 1 : first - 1;
    const nextLast = last === n - 1 ? 0 : last + 1;
    const [r0x, r0y] = rampPoint(first, prevFirst);
    const [r1x, r1y] = rampPoint(last, nextLast);

    const pts = [r0x, r0y];
    for (let k = 0; k < len; k++) {
      const i = (startGap + scanned + k) % n;
      pts.push(xy[base + i * 2], xy[base + i * 2 + 1]);
    }
    pts.push(r1x, r1y);
    for (let k = len - 1; k >= 0; k--) {
      const i = (startGap + scanned + k) % n;
      const [nx, ny] = vertexNormal(i, k > 0 || len === 1, k < len - 1 || len === 1);
      const e = ext[i];
      pts.push(xy[base + i * 2] + nx * e, xy[base + i * 2 + 1] + ny * e);
    }
    polys.push(Float64Array.from(pts));
    scanned += len;
  }
  return polys;
}

// Thins one closed outline to what a given tolerance can show, by Douglas-Peucker: no dropped point
// is further than tol from the outline that's left. Reads n points of xy from offset off (in points).
// thin's kept points as indices into the outline (0..n-1), for arrays that run alongside it.
export function thinKept(xy, off, n, tol) {
  const pts = thinMask(xy, off, n, tol);
  const out = [];
  for (let i = 0; i < n; i++) if (!pts || pts[i]) out.push(i);
  return out;
}

export function thin(xy, off, n, tol) {
  if (n < 16) return xy.slice(off * 2, (off + n) * 2);
  const keep = thinMask(xy, off, n, tol);
  let count = 0;
  for (let i = 0; i < n; i++) count += keep[i];
  const out = new Float64Array(count * 2);
  for (let i = 0, w = 0; i < n; i++) {
    if (!keep[i]) continue;
    out[w++] = xy[(off + i) * 2];
    out[w++] = xy[(off + i) * 2 + 1];
  }
  return out;
}

function thinMask(xy, off, n, tol) {
  if (n < 16) return null;
  const keep = new Uint8Array(n);
  const stack = [];
  // A dot that's only a few tolerances across would otherwise come out as a square, since all of it
  // lies close to the chords between four of its points. So small shapes start from a ring of anchors.
  const anchors = spanOf(xy, off, n) < SMALL_SPAN * tol ? SMALL_ANCHORS : 2;
  for (let a = 0; a < anchors; a++) {
    const from = Math.floor((a * n) / anchors);
    keep[from] = 1;
    stack.push(from, Math.floor(((a + 1) * n) / anchors));
  }
  const tol2 = tol * tol;
  while (stack.length) {
    const to = stack.pop();
    const from = stack.pop();
    if (to - from < 2) continue;
    const ax = xy[(off + from) * 2];
    const ay = xy[(off + from) * 2 + 1];
    const end = off + (to % n);
    const dx = xy[end * 2] - ax;
    const dy = xy[end * 2 + 1] - ay;
    const len2 = dx * dx + dy * dy;
    let worst = -1;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const px = xy[(off + i) * 2] - ax;
      const py = xy[(off + i) * 2 + 1] - ay;
      // Distance to the segment, not its line: outlines fold back on themselves.
      const u = len2 > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const ex = px - dx * u;
      const ey = py - dy * u;
      const d = ex * ex + ey * ey;
      if (d > worst) { worst = d; at = i; }
    }
    if (worst > tol2) {
      keep[at] = 1;
      stack.push(from, at, at, to);
    }
  }
  return keep;
}
