// Row 82: with no walls (and no tile) Wake's bath goes on past the page, so a vortex pair driven up to the
// top edge carries on off it, keeping its shape; with walls it flattens against the edge and spreads.
// Also verifies merged Wake chunk bounding-box skipping (_within) across open, wallsOn, and tileOn
// (straight, brick, halfDrop) matches full-scan Wake physics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wake } from './wake.js';

// The vortex pair a stylus leaves, tracked by its strongest positive and negative vorticity.
const pairAfter = (walls, seconds = 10, jet = false) => {
  const m = new Wake({ width: 1000, height: 700, seed: 1, viscosity: 10 });
  if (walls) m.walls({ on: true, at: 0 });
  if (jet) m.setFlow({ jet: true });
  m.stylus({ path: [[0, -200], [0, 340]], speed: 300, D: 10 });
  while (m.time < seconds && m.busy) m.step();
  const g = m._flowGrid, w = m.vorticity;
  let pi = 0, ni = 0;
  for (let i = 0; i < w.length; i++) { if (w[i] > w[pi]) pi = i; if (w[i] < w[ni]) ni = i; }
  const at = (i) => [g.x0 + ((i % g.nx) + 0.5) * g.hx, g.y0 + (Math.floor(i / g.nx) + 0.5) * g.hy];
  const [p, n] = [at(pi), at(ni)];
  return { m, y: Math.min(p[1], n[1]), apart: Math.hypot(p[0] - n[0], p[1] - n[1]) };
};

test('without walls a vortex pair runs off the top of the page and keeps its shape', () => {
  const { m, y, apart } = pairAfter(false);
  assert.ok(m._flowGrid.padded);
  assert.ok(y > 360, `the pair stopped at ${y} mm; the page ends at 350`);
  assert.ok(apart < 70, `the pair spread to ${apart} mm apart`);
});

test('with walls the same pair flattens against the edge and spreads along it', () => {
  const { m, y, apart } = pairAfter(true);
  assert.ok(!m._flowGrid.padded);
  assert.ok(y < 350, `the pair went through the wall to ${y} mm`);
  assert.ok(apart > 65, `the pair stayed ${apart} mm apart`);
  assert.ok(pairAfter(true, 10, true).apart > 100, 'jet mode preserves classic wall spread > 100 mm');
});

test('the padded grid has cheap transform lengths and holds the page in its middle', () => {
  const m = new Wake({ width: 1000, height: 700, seed: 1 });
  const g = m._flowGrid;
  for (const n of [g.nx, g.ny]) { let k = n; for (const p of [2, 3, 5, 7]) while (k % p === 0) k /= p; assert.equal(k, 1, `${n} has a large prime factor`); }
  assert.ok(Math.abs(g.x0 + g.nx * g.hx / 2) < 1e-9 && Math.abs(g.y0 + g.ny * g.hy / 2) < 1e-9);
  assert.ok(g.x0 <= -500 - 250 + 1e-9 && g.y0 <= -350 - 250 + 1e-9);
  m.tile({ on: true, at: 0 });
  m.step();
  assert.ok(!m._flowGrid.padded, 'a repeating tank keeps its own grid');
});

class FullScanWake extends Wake {
  _within(bx, by, ex, ey, reach, run) {
    return run();
  }
}

const maxVertexDiff = (a, b) => {
  assert.equal(a.polys.length, b.polys.length);
  let worst = 0;
  for (let p = 0; p < a.polys.length; p++) {
    assert.equal(a.polys[p].n, b.polys[p].n);
    for (let i = 0; i < a.polys[p].n * 2; i++) {
      worst = Math.max(worst, Math.abs(a.polys[p].xy[i] - b.polys[p].xy[i]));
    }
  }
  return worst;
};

for (const [label, setup] of [
  ['wallsOn', (m) => m.walls({ on: true, at: 0 })],
  ['tile straight', (m) => m.tile({ on: true, offset: null, at: 0 })],
  ['tile brick', (m) => m.tile({ on: true, offset: 'brick', at: 0 })],
  ['tile halfDrop', (m) => m.tile({ on: true, offset: 'halfDrop', at: 0 })],
]) {
  test(`Wake chunk skipping matches full-scan Wake physics on ${label}`, () => {
    const build = (Engine) => {
      const m = new Engine({ width: 800, height: 560, seed: 5, viscosity: 15 });
      setup(m);
      m.stripes({ count: 6, colors: ['#a03040', '#3040a0', '#30a040'] });
      m.drop({ x: -380, y: -260, quantity: 1.5, color: '#e0b030' });
      m.drop({ x: 380, y: 260, quantity: 1.5, color: '#20a0a0' });
      m.settle();
      m.fullRake({ angle: 0, teeth: 4, speed: 120, D: 12, width: 10, waveAmp: 40, waveLength: 160, waveShape: 'sine' });
      m.settle();
      m.rake({ from: [-350, -250], to: [350, 250], teeth: 1, speed: 180, D: 10 });
      for (let s = 0; s < 140 && m.busy; s++) m.step();
      return m;
    };
    const fast = build(Wake);
    const full = build(FullScanWake);
    const diff = maxVertexDiff(fast, full);
    assert.ok(diff < 1e-9, `${label}: vertex diff ${diff} mm`);
    assert.equal(fast.toSVG(), full.toSVG());
  });
}

test('Wake.drawLive falls back to synchronous draw() in Node and below vertex threshold', () => {
  const m = new Wake({ width: 400, height: 300, seed: 1 });
  m.drop({ x: 0, y: 0, quantity: 1, color: '#112233' });
  m.runUntilIdle();
  assert.ok(m.vertexCount < 4000);
  assert.equal(m.drawLive(null, 1, () => true), false);
});
