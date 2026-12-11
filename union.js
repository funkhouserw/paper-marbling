// Outline union for two simple closed outlines (flat x, y pairs), used to make gall holes that meet
// one hole. No DOM, no dependency.
//
// unionLoops(a, na, b, nb, tol) returns one of
//   { kind: 'apart' }                 the outlines neither cross nor nest
//   { kind: 'a-in-b' } / { kind: 'b-in-a' }   one lies wholly inside the other
//   { kind: 'joined', xy, n }         they cross: the single outline round both
//   { kind: 'pocket' }                they cross so that the union would enclose a pocket (or the
//                                     crossing is degenerate): the caller leaves both alone, since a
//                                     pocket is ink caught between holes and must not be filled in.

const inside = (px, py, xy, n) => {
  let c = false;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ay = xy[k * 2 + 1], by = xy[i * 2 + 1];
    if ((ay > py) !== (by > py) && px < xy[k * 2] + ((xy[i * 2] - xy[k * 2]) * (py - ay)) / (by - ay)) c = !c;
  }
  return c;
};

const signed = (xy, n) => {
  let s = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) s += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return s;
};

const bounds = (xy, n) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[i * 2], y = xy[i * 2 + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
};

function core(axy, na, bxy, nb) {
  if (na < 3 || nb < 3) return { kind: 'apart' };
  const A = [], B = [];
  for (let i = 0; i < na; i++) A.push([axy[i * 2], axy[i * 2 + 1]]);
  for (let i = 0; i < nb; i++) B.push([bxy[i * 2], bxy[i * 2 + 1]]);
  const areaA = signed(axy, na), areaB = signed(bxy, nb);
  const flipA = areaA < 0, flipB = areaB < 0;
  if (flipA) A.reverse();
  if (flipB) B.reverse();
  // Crossings: edge i of A (A[i] to A[i+1]) with edge j of B.
  const hits = [];
  for (let i = 0; i < na; i++) {
    const p = A[i], q = A[(i + 1) % na];
    const ax0 = Math.min(p[0], q[0]), ax1 = Math.max(p[0], q[0]);
    const ay0 = Math.min(p[1], q[1]), ay1 = Math.max(p[1], q[1]);
    for (let j = 0; j < nb; j++) {
      const r = B[j], s = B[(j + 1) % nb];
      if (Math.max(r[0], s[0]) < ax0 || Math.min(r[0], s[0]) > ax1 || Math.max(r[1], s[1]) < ay0 || Math.min(r[1], s[1]) > ay1) continue;
      const d = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0]);
      if (d === 0) continue;
      const t = ((r[0] - p[0]) * (s[1] - r[1]) - (r[1] - p[1]) * (s[0] - r[0])) / d;
      const u = ((r[0] - p[0]) * (q[1] - p[1]) - (r[1] - p[1]) * (q[0] - p[0])) / d;
      if (t > 0 && t < 1 && u > 0 && u < 1) hits.push({ i, j, t, u, x: p[0] + t * (q[0] - p[0]), y: p[1] + t * (q[1] - p[1]) });
    }
  }
  if (!hits.length) {
    if (inside(A[0][0], A[0][1], bxy, nb)) return { kind: 'a-in-b' };
    if (inside(B[0][0], B[0][1], axy, na)) return { kind: 'b-in-a' };
    // Coincident loops have vertices on top of each other so strict point-in-polygon may miss.
    if (A.every(([x, y]) => nearest(x, y, bxy, nb)[0] < 1e-6)) {
      return Math.abs(areaA) <= Math.abs(areaB) ? { kind: 'a-in-b' } : { kind: 'b-in-a' };
    }
    return { kind: 'apart' };
  }
  if (hits.length % 2) return { kind: 'pocket' };
  // Each outline as a ring of nodes: its own points and the crossings, in order along it.
  const ring = (pts, key, other) => {
    const nodes = [];
    pts.forEach((p, i) => {
      nodes.push({ x: p[0], y: p[1], hit: null });
      hits.filter((h) => h[key] === i).sort((h, g) => h[other] - g[other]).forEach((h) => nodes.push({ x: h.x, y: h.y, hit: h }));
    });
    return nodes;
  };
  const ra = ring(A, 'i', 't'), rb = ring(B, 'j', 'u');
  const rings = [ra, rb];
  // Start at a point of A outside B and walk on, changing outline at every crossing.
  const start = ra.findIndex((v) => !v.hit && !inside(v.x, v.y, bxy, nb));
  if (start < 0) return { kind: 'pocket' };
  const out = [];
  let r = 0, at = start, used = 0;
  for (let guard = 0; guard < 4 * (na + nb + hits.length); guard++) {
    const v = rings[r][at];
    out.push(v.x, v.y);
    if (v.hit) {
      used++;
      r = 1 - r;
      at = rings[r].findIndex((w) => w.hit === v.hit);
    }
    at = (at + 1) % rings[r].length;
    if (r === 0 && at === start) {
      if (used !== hits.length) return { kind: 'pocket' };
      const n = out.length / 2;
      const xy = new Float64Array(n * 4);
      xy.set(out);
      if (flipA) { // keep a's winding
        for (let i = 0, k = n - 1; i < k; i++, k--) for (let c = 0; c < 2; c++) { const t = xy[i * 2 + c]; xy[i * 2 + c] = xy[k * 2 + c]; xy[k * 2 + c] = t; }
      }
      return { kind: 'joined', xy, n };
    }
  }
  return { kind: 'pocket' };
}

// The point of the outline nearest (px, py), and how far.
const nearest = (px, py, xy, n) => {
  let best = Infinity, bx = 0, by = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ax = xy[k * 2], ay = xy[k * 2 + 1], ex = xy[i * 2] - ax, ey = xy[i * 2 + 1] - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / (ex * ex + ey * ey || 1)));
    const d = Math.hypot(px - ax - t * ex, py - ay - t * ey);
    if (d < best) { best = d; bx = ax + t * ex; by = ay + t * ey; }
  }
  return [best, bx, by];
};

// As core, but outlines that merely touch (come within tol of each other along a run, with no ink
// between them worth the name) are joined too: the points of each within tol of the other are
// pressed half a tol into it, so the two cross and the union closes over the contact.
export function unionLoops(axy, na, bxy, nb, tol = 0) {
  if (na < 3 || nb < 3) return { kind: 'apart' };
  const [ax0, ay0, ax1, ay1] = bounds(axy, na);
  const [bx0, by0, bx1, by1] = bounds(bxy, nb);
  if (ax1 + tol < bx0 || bx1 + tol < ax0 || ay1 + tol < by0 || by1 + tol < ay0) return { kind: 'apart' };
  const r = core(axy, na, bxy, nb);
  if (r.kind !== 'apart' || !(tol > 0)) return r;
  const press = (xy, n, other, no) => {
    const out = Float64Array.from(xy.subarray(0, Math.min(xy.length, n * 4)));
    let moved = 0;
    for (let i = 0; i < n; i++) {
      const [d, qx, qy] = nearest(xy[i * 2], xy[i * 2 + 1], other, no);
      if (d >= tol || d === 0) continue;
      out[i * 2] = qx + ((qx - xy[i * 2]) / d) * tol * 0.5;
      out[i * 2 + 1] = qy + ((qy - xy[i * 2 + 1]) / d) * tol * 0.5;
      moved++;
    }
    return [out, moved];
  };
  const [a2, ma] = press(axy, na, bxy, nb), [b2, mb] = press(bxy, nb, axy, na);
  if (!ma && !mb) return r;
  const j = core(a2, na, b2, nb);
  return j.kind === 'joined' ? j : r;
}
