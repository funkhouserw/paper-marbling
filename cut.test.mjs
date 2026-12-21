// The thin-ink cut: ribbons under THINNEST (0.5 mm) of ink go; wider ribbons and thin water inlets stay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';

// A strip w mm wide with a fat end, as in tau.test.mjs.
const strip = (w) => {
  const pts = [];
  for (let a = 0; a <= 32; a++) { const t = -Math.PI / 2 + (a / 32) * Math.PI; pts.push([60 + 20 * Math.cos(t), 20 * Math.sin(t)]); }
  for (let i = 60; i >= 0; i--) pts.push([-60 + i * 2, w / 2]);
  for (let i = 0; i <= 60; i++) pts.push([-60 + i * 2, -w / 2]);
  const xy = new Float64Array(pts.length * 4);
  pts.forEach(([x, y], i) => { xy[i * 2] = x; xy[i * 2 + 1] = y; });
  return { xy, n: pts.length, color: '#2c4f86' };
};
const cut = (poly) => {
  const m = new Marble({ width: 600, height: 420, seed: 1 });
  m.polys = [poly];
  m._cutFilaments();
  return m.polys.reduce((s, q) => s + q.n, 0);
};

test('a squeezed ribbon thick enough (width x tau over half a millimetre) is kept', () => {
  // 0.3 mm wide but squeezed to tau 2: width x tau is 0.6 mm, so it's kept. (The old test used its
  // area over its length, half its width, so it kept only ribbons wider than 1/tau mm.)
  const p = strip(0.3);
  const area = (q) => { let a = 0; for (let i = 0, k = q.n - 1; i < q.n; k = i++) a += q.xy[k * 2] * q.xy[i * 2 + 1] - q.xy[i * 2] * q.xy[k * 2 + 1]; return Math.abs(a / 2); };
  p.a0 = 2 * area(p);
  p.tauMax = 4;
  assert.equal(cut(p), strip(0.3).n);
});

test('a ribbon narrower than half a millimetre is cut', () => {
  assert.ok(cut(strip(0.3)) < strip(0.3).n);
});

test('a thin inlet of water cut into ink stays open', () => {
  // A 40 x 40 mm square with a 0.3 mm slot of water from its right side 35 mm in, its outline starting
  // at the bottom-left corner so the slot lies in the middle of the list.
  const g = 0.15, pts = [];
  for (let i = 0; i < 20; i++) pts.push([i * 2, -20]);
  for (let i = 0; i < 10; i++) pts.push([40, -20 + i * ((20 - g) / 10)]);
  for (let i = 0; i <= 35; i++) pts.push([40 - i, -g]);
  for (let i = 0; i <= 35; i++) pts.push([5 + i, g]);
  for (let i = 1; i <= 10; i++) pts.push([40, g + i * ((20 - g) / 10)]);
  for (let i = 1; i < 20; i++) pts.push([40 - i * 2, 20]);
  for (let i = 0; i < 20; i++) pts.push([0, 20 - i * 2]);
  const xy = new Float64Array(pts.length * 4);
  pts.forEach(([x, y], i) => { xy[i * 2] = x; xy[i * 2 + 1] = y; });
  assert.equal(cut({ xy, n: pts.length, color: '#2c4f86' }), pts.length, 'the slot of water is not pinched shut');
});

test('a squeezed ribbon thick enough (width x tau over half a millimetre) stays a single polygon', () => {
  const p = strip(0.3);
  const area = (q) => { let a = 0; for (let i = 0, k = q.n - 1; i < q.n; k = i++) a += q.xy[k * 2] * q.xy[i * 2 + 1] - q.xy[i * 2] * q.xy[k * 2 + 1]; return Math.abs(a / 2); };
  p.a0 = 2 * area(p);
  p.tauMax = 4;
  const m = new Marble({ width: 600, height: 420, seed: 1 });
  m.polys = [p];
  m._cutFilaments();
  assert.equal(m.polys.length, 1, 'squeezed ribbon must not be falsely split into 2 pieces');
  assert.equal(m.polys[0].n, strip(0.3).n);
});

test('a cut hairline tail tapers to an erosion-proof needle apex across _refine, _simplify, and _cutFilaments', () => {
  const m = new Marble({ width: 1000, height: 700, seed: 1 });
  const p = strip(0.3);
  m.polys = [p];
  m._cutFilaments();
  assert.equal(m.polys.length, 1);
  const poly = m.polys[0];

  // Find the leftmost vertex (the needle tip apex).
  const tipInfo = (q) => {
    let minX = Infinity, idx = 0;
    for (let i = 0; i < q.n; i++) if (q.xy[i * 2] < minX) { minX = q.xy[i * 2]; idx = i; }
    const a = (idx - 1 + q.n) % q.n, b = (idx + 1) % q.n;
    const vx1 = q.xy[a * 2] - q.xy[idx * 2], vy1 = q.xy[a * 2 + 1] - q.xy[idx * 2 + 1];
    const vx2 = q.xy[b * 2] - q.xy[idx * 2], vy2 = q.xy[b * 2 + 1] - q.xy[idx * 2 + 1];
    const l1 = Math.hypot(vx1, vy1), l2 = Math.hypot(vx2, vy2);
    const cos = (vx1 * vx2 + vy1 * vy2) / Math.max(1e-12, l1 * l2);
    const angleDeg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    return { minX, angleDeg, l1, l2 };
  };

  const t0 = tipInfo(poly);
  assert.ok(t0.angleDeg < 45, `expected sharp needle tip (< 45 deg), got ${t0.angleDeg.toFixed(1)} deg`);

  // Run 5 cycles of _refine -> _simplify -> _cutFilaments and verify the tip does not erode.
  for (let c = 0; c < 5; c++) {
    m._refine();
    m._simplify();
    m._cutFilaments();
  }
  const t5 = tipInfo(m.polys[0]);
  assert.ok(Math.abs(t5.minX - t0.minX) < 1e-6, `tip eroded from x=${t0.minX.toFixed(4)} to x=${t5.minX.toFixed(4)}`);
  assert.ok(t5.angleDeg < 45, `tip blunted to ${t5.angleDeg.toFixed(1)} deg after 5 refine/simplify/cut cycles`);
});

test('_simplify preserves sharp natural cusps using segment distance', () => {
  const m = new Marble({ width: 1000, height: 700, seed: 1 });
  // Circle of radius 20 with a 1.5 mm long, 0.06 mm wide spike pointing right at angle 0.
  const pts = [];
  for (let i = 1; i < 32; i++) {
    const a = (i / 32) * Math.PI * 2;
    pts.push([20 * Math.cos(a), 20 * Math.sin(a)]);
  }
  pts.push([20, -0.03]);
  pts.push([21.5, 0]);
  pts.push([20, 0.03]);
  const xy = new Float64Array(pts.length * 4);
  pts.forEach(([x, y], i) => { xy[i * 2] = x; xy[i * 2 + 1] = y; });
  m.polys = [{ xy, n: pts.length, color: '#2c4f86' }];
  m._simplify();
  let maxX = -Infinity;
  const q = m.polys[0];
  for (let i = 0; i < q.n; i++) if (q.xy[i * 2] > maxX) maxX = q.xy[i * 2];
  assert.ok(maxX > 21.4, `expected sharp cusp apex at x=21.5 to survive _simplify, got maxX=${maxX.toFixed(3)}`);
});

test('exact cut projection P prevents multi-mm flat bevels on long-edge necks', () => {
  // Strip whose lower side has coarse 6 mm edges while upper side has 2 mm edges.
  const pts = [];
  for (let a = 0; a <= 32; a++) { const t = -Math.PI / 2 + (a / 32) * Math.PI; pts.push([60 + 20 * Math.cos(t), 20 * Math.sin(t)]); }
  for (let i = 60; i >= 0; i--) pts.push([-60 + i * 2, 0.15]);
  for (let i = 0; i <= 20; i++) pts.push([-60 + i * 6, -0.15]);
  const xy = new Float64Array(pts.length * 4);
  pts.forEach(([x, y], i) => { xy[i * 2] = x; xy[i * 2 + 1] = y; });
  const m = new Marble({ width: 1000, height: 700, seed: 1 });
  m.polys = [{ xy, n: pts.length, color: '#2c4f86' }];
  m._cutFilaments();
  const q = m.polys[0];
  let maxCutEdge = 0;
  for (let i = 0; i < q.n; i++) {
    const j = (i + 1) % q.n;
    const ax = q.xy[i * 2], ay = q.xy[i * 2 + 1], bx = q.xy[j * 2], by = q.xy[j * 2 + 1];
    // Edges crossing vertically across the narrow neck (x near 60, y changing sign)
    if (ax < 62 && bx < 62 && ay * by < 0) {
      maxCutEdge = Math.max(maxCutEdge, Math.hypot(bx - ax, by - ay));
    }
  }
  assert.ok(maxCutEdge < 1.0, `expected exact cut neck edge < 1.0 mm (not coarse bevel), got ${maxCutEdge.toFixed(2)} mm`);
});
