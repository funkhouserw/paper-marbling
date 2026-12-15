// Exhaustive differential tests comparing the O(V+E) 2D cell-corner homotopy in seam.js
// against the naive O(N^2) pair-loop ray-cast reference on every vertex across all 8 stress cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergedPoints, nearPoints } from './seam.js';
import { Wake } from './wake.js';
import { Film } from './film.js';
import { latticeShifts } from './tile.js';

function boxOf(xy, n) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[i * 2], y = xy[i * 2 + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
}

function insideRef(xy, n, x, y) {
  let w = false;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ay = xy[k * 2 + 1], by = xy[i * 2 + 1];
    if ((ay > y) !== (by > y) && x < xy[k * 2] + ((y - ay) * (xy[i * 2] - xy[k * 2])) / (by - ay)) w = !w;
  }
  return w;
}

// Distance from point (px, py) to the interior/boundary of any edge of another outline.
function minDistToOtherEdge(outlines, selfIdx, px, py, tile) {
  const tiled = Boolean(tile?.on && tile.width > 0 && tile.height > 0);
  const W = tiled ? tile.width : 0, H = tiled ? tile.height : 0, offset = tiled ? (tile.offset ?? null) : null;
  let best2 = Infinity;
  for (let c = 0; c < outlines.length; c++) {
    const q = outlines[c];
    if (q.group || q.clear) continue;
    const shifts = tiled
      ? latticeShifts(px - 1e-3 - W, px + 1e-3 + W, py - 1e-3 - H, py + 1e-3 + H, W, H, offset)
      : [[0, 0]];
    for (const [sx, sy] of shifts) {
      if (c === selfIdx && sx === 0 && sy === 0) continue;
      for (let i = 0, k = q.n - 1; i < q.n; k = i++) {
        const ax = q.xy[k * 2] + sx, ay = q.xy[k * 2 + 1] + sy;
        const ex = q.xy[i * 2] + sx - ax, ey = q.xy[i * 2 + 1] + sy - ay;
        const len2 = ex * ex + ey * ey;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / len2)) : 0;
        const d2 = (ax + ex * t - px) ** 2 + (ay + ey * t - py) ** 2;
        if (d2 < best2) best2 = d2;
      }
    }
  }
  return Math.sqrt(best2);
}

function naiveMarks(outlines, tile = null) {
  const boxes = outlines.map((o) => boxOf(o.xy, o.n));
  const tiled = Boolean(tile?.on && tile.width > 0 && tile.height > 0);
  const W = tiled ? tile.width : 0, H = tiled ? tile.height : 0, offset = tiled ? (tile.offset ?? null) : null;
  return outlines.map((o, a) => {
    if (o.group || o.clear) return null;
    const b = boxes[a];
    const marks = new Uint8Array(o.n);
    for (let c = 0; c < outlines.length; c++) {
      const q = outlines[c], e = boxes[c];
      if (q.group || q.clear) continue;
      const same = q.color === o.color;
      if (!tiled) {
        if (c === a || e[0] > b[2] || e[2] < b[0] || e[1] > b[3] || e[3] < b[1]) continue;
        for (let i = 0; i < o.n; i++) {
          if (marks[i] === 1 || (marks[i] === 2 && !same)) continue;
          const x = o.xy[i * 2], y = o.xy[i * 2 + 1];
          if (x < e[0] || x > e[2] || y < e[1] || y > e[3]) continue;
          if (insideRef(q.xy, q.n, x, y)) marks[i] = same ? 1 : 2;
        }
      } else {
        const shifts = latticeShifts(b[0] - e[2], b[2] - e[0], b[1] - e[3], b[3] - e[1], W, H, offset);
        for (const [sx, sy] of shifts) {
          if (c === a && sx === 0 && sy === 0) continue;
          for (let i = 0; i < o.n; i++) {
            if (marks[i] === 1 || (marks[i] === 2 && !same)) continue;
            const x = o.xy[i * 2] - sx, y = o.xy[i * 2 + 1] - sy;
            if (x < e[0] || x > e[2] || y < e[1] || y > e[3]) continue;
            if (insideRef(q.xy, q.n, x, y)) marks[i] = same ? 1 : 2;
          }
        }
      }
    }
    return marks;
  });
}

function assertParityMatches(outlines, label, tile = null, allowBoundaryTol = 1e-8) {
  const fast = mergedPoints(outlines, 0, tile);
  const ref = naiveMarks(outlines, tile);
  let awayDiffs = 0;
  let edgeDiffs = 0;
  let totalVerts = 0;
  for (let a = 0; a < outlines.length; a++) {
    const o = outlines[a];
    if (o.group || o.clear) {
      assert.equal(fast[a], null, `${label}: hole/clear null`);
      continue;
    }
    for (let i = 0; i < o.n; i++) {
      totalVerts++;
      if (fast[a][i] !== ref[a][i]) {
        const d = minDistToOtherEdge(outlines, a, o.xy[i * 2], o.xy[i * 2 + 1], tile);
        if (d <= allowBoundaryTol) edgeDiffs++;
        else awayDiffs++;
      }
    }
  }
  assert.equal(awayDiffs, 0, `${label}: ${awayDiffs} diffs away from edges out of ${totalVerts} verts (edgeDiffs=${edgeDiffs})`);
  return { totalVerts, edgeDiffs, awayDiffs };
}

function seeded(seed) {
  let s = seed >>> 0 || 1;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function makeBlob(cx, cy, r, n, color, rnd) {
  const xy = new Float64Array(n * 2);
  const p1 = rnd() * 6.28, p2 = rnd() * 6.28;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const rad = r * (1 + 0.25 * Math.sin(3 * a + p1) + 0.15 * Math.cos(5 * a + p2));
    xy[i * 2] = cx + rad * Math.cos(a);
    xy[i * 2 + 1] = cy + rad * Math.sin(a);
  }
  return { xy, n, color };
}

test('1. Dense swirled Wake spiral (250+ nested shapes) matches naive inside() on every vertex', () => {
  const w = new Wake({ width: 400, height: 300, pointBudget: 12000 });
  w.setViscosity(200);
  const cols = ['#1b4d3e', '#d62828', '#f77f00', '#fcbf49', '#264653'];
  for (let i = 0; i < 260; i++) {
    const t = i / 259;
    const ang = (i * 137.5) * Math.PI / 180;
    const rad = 110 * Math.sqrt(t);
    w.drop({ x: rad * Math.cos(ang), y: rad * Math.sin(ang) * 0.75, quantity: 0.03 + 0.05 * (1 - t), color: cols[i % cols.length], at: (i % 5) * 0.02 });
  }
  for (let k = 0; k < 25; k++) w.step();
  w.vortex({ x: 0, y: 0, circulation: 280, duration: 0.5, at: w.time });
  for (let k = 0; k < 25; k++) w.step();
  assert.ok(w.polys.length >= 250, `expected >= 250 polys, got ${w.polys.length}`);
  assertParityMatches(w.polys, 'dense Wake spiral');
});

test('2. 200 random overlapping concave blob scenes match naive inside() on every vertex', () => {
  const cols = ['#a11', '#1a1', '#11a', '#aa1'];
  for (let scene = 0; scene < 200; scene++) {
    const rnd = seeded(1000 + scene);
    const count = 4 + Math.floor(rnd() * 16);
    const polys = [];
    for (let k = 0; k < count; k++) {
      polys.push(makeBlob((rnd() - 0.5) * 200, (rnd() - 0.5) * 140, 10 + rnd() * 45, 16 + Math.floor(rnd() * 24), cols[Math.floor(rnd() * cols.length)], rnd));
    }
    assertParityMatches(polys, `random blob scene ${scene}`);
  }
});

test('3. Walled tank with outlines flattened on all four walls', () => {
  const m = new Film({ width: 200, height: 140, seed: 7 });
  m.walls({ on: true, at: 0 });
  for (const [x, y, c] of [[-95, 0, '#c00'], [95, 0, '#06c'], [0, -65, '#c00'], [0, 65, '#0a4'], [-95, -65, '#06c'], [95, 65, '#c00'], [0, 0, '#c00']]) {
    m.drop({ x, y, quantity: 0.6, color: c, at: 0 });
  }
  m.runUntilIdle();
  assertParityMatches(m.polys, 'walled tank flattened edges');
});

test('4. Axis-aligned rectangles on exact whole-mm coordinates (including shared edges and corners)', () => {
  const rect = (x0, y0, x1, y1, color) => ({
    xy: Float64Array.from([x0, y0, x1, y0, x1, y1, x0, y1]),
    n: 4,
    color,
  });
  const polys = [
    rect(-100, -100, 100, 100, '#111'),
    rect(-50, -50, 50, 50, '#c00'),
    rect(-50, -50, 0, 50, '#111'),
    rect(0, -50, 50, 50, '#06c'),
    rect(-25, -25, 25, 25, '#c00'),
    rect(100, -50, 150, 50, '#06c'),
  ];
  assertParityMatches(polys, 'whole-mm rectangles');
});

test('5. Nested same-color outlines, 3 deep + alternating colors', () => {
  const rnd = seeded(42);
  const polys = [
    makeBlob(0, 0, 120, 48, '#c00', rnd),
    makeBlob(5, -3, 85, 48, '#c00', rnd),
    makeBlob(-4, 2, 48, 48, '#c00', rnd),
    makeBlob(2, 1, 20, 48, '#06c', rnd),
    makeBlob(2, 1, 9, 48, '#c00', rnd),
  ];
  assertParityMatches(polys, 'nested 3-deep same color');
});

test('6. Film weld scene with shared vertices', () => {
  const m = new Film({ width: 240, height: 180, seed: 3 });
  m.separate({ on: false, at: 0 });
  for (let i = 0; i < 12; i++) {
    m.drop({ x: (i % 4 - 1.5) * 35, y: (Math.floor(i / 4) - 1) * 35, quantity: 0.35, color: i % 3 ? '#c00' : '#06c', at: i * 0.05 });
  }
  m.runUntilIdle();
  assertParityMatches(m.polys, 'Film shared vertices');
});

test('7. Repeating halfDrop and brick tiles match naive latticeShifts inside()', () => {
  for (const offset of ['straight', 'brick', 'halfDrop']) {
    const rnd = seeded(offset === 'brick' ? 11 : offset === 'halfDrop' ? 22 : 33);
    const W = 200, H = 140;
    const cols = ['#c00', '#06c', '#ea0'];
    const polys = [];
    for (let k = 0; k < 18; k++) {
      polys.push(makeBlob((rnd() - 0.5) * W, (rnd() - 0.5) * H, 14 + rnd() * 32, 24, cols[k % cols.length], rnd));
    }
    const tile = { on: true, offset: offset === 'straight' ? null : offset, width: W, height: H };
    assertParityMatches(polys, `tiled ${offset}`, tile);
  }
});

test('8. nearPoints() produces identical marks to mergedPoints() when only vertex coords shift slightly', () => {
  const rnd = seeded(99);
  const cols = ['#c00', '#06c', '#1a1'];
  const polys = Array.from({ length: 14 }, (_, k) =>
    makeBlob((rnd() - 0.5) * 180, (rnd() - 0.5) * 120, 18 + rnd() * 25, 32, cols[k % cols.length], rnd));
  const m0 = mergedPoints(polys, 5.25, null);
  const nearOnly = nearPoints(polys, m0, 5.25, null);
  for (let a = 0; a < polys.length; a++) {
    assert.deepEqual(nearOnly[a], m0[a], `nearPoints matches mergedPoints on poly ${a}`);
  }
});

test('9. Negative controls: exact edge-interior vertices and n=2 sliver colorIds', () => {
  // Edge-interior vertex: tolerated only within 1e-8 (no diffs away from edges),
  // and 2-vertex slivers (non-zero colorId) match naiveMarks for both same & different colors.
  const sq = (cx, cy, r, color) => ({
    xy: new Float64Array([cx - r, cy - r, cx + r, cy - r, cx + r, cy + r, cx - r, cy + r]),
    n: 4,
    color,
  });
  const polys = [
    sq(0, 0, 50, '#c00'), // colorId 0
    sq(0, 0, 30, '#06c'), // colorId 1
    // Diamond with two vertices lying strictly on the edge interiors of sq(0,0,30): (-30, 0) and (30, 0)
    { xy: new Float64Array([-30, 0, 0, -10, 30, 0, 0, 10]), n: 4, color: '#ea0' },
    // 2-vertex sliver strictly inside '#06c' (and '#c00') with DIFFERENT color '#1a1' -> must be mark 2
    { xy: new Float64Array([-5, 0, 5, 0]), n: 2, color: '#1a1' },
    // 2-vertex sliver strictly inside '#06c' with SAME color '#06c' -> must be mark 1
    { xy: new Float64Array([0, -5, 0, 5]), n: 2, color: '#06c' },
  ];
  const res = assertParityMatches(polys, 'edge-interior + n=2 slivers');
  assert.equal(res.awayDiffs, 0);
  const fast = mergedPoints(polys, 0, null);
  assert.deepEqual(Array.from(fast[3]), [2, 2], 'n=2 diff-color sliver inside #06c');
  assert.deepEqual(Array.from(fast[4]), [1, 1], 'n=2 same-color sliver inside #06c');
});
