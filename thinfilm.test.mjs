// Run with: node --test thinfilm.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { ThinFilm } from './thinfilm.js';

const totalInkArea = (m, step = 4) => {
  let sum = 0;
  for (const a of m.cellAreas(step).values()) sum += a;
  return sum;
};
const finite = (m) => m.fvm.gammaInk.every(Number.isFinite) && m.fvm.gWeighted.every(Number.isFinite) && m.fvm.gammaClear.every(Number.isFinite);
const settle = (m, limit = 2000) => {
  for (let i = 0; m.busy && i < limit; i++) m.step();
  assert.equal(m.busy, false, 'still busy');
};

test('films far apart do not move each other', () => {
  const m = new ThinFilm();
  const a = m.drop({ x: -400, quantity: 0.3 });
  m.drop({ x: 350, quantity: 0.3 });
  settle(m);
  assert.ok(Math.abs(a.x + 400) < 1e-6, `moved to ${a.x}`);
});

test('a stack pushes the first ring out every time', () => {
  const m = new ThinFilm();
  const first = m.drop({ quantity: 0.3 });
  m.settle();
  settle(m);
  const outerR = () => {
    let r = 0;
    for (let x = 0; x < m.width / 2; x += 1) {
      if (m.shapeAt(x, 0)?.[0]?.id === first.cellId) r = x;
    }
    return r;
  };
  let last = outerR();
  for (let i = 0; i < 4; i++) {
    m.drop({ quantity: 0.3 });
    m.settle();
    settle(m);
    const now = outerR();
    assert.ok(now > last, `drop ${i}: outer radius ${now} from ${last}`);
    last = now;
  }
});

test('a stronger ink claims more of the surface', () => {
  const m = new ThinFilm();
  const a = m.drop({ x: -150, quantity: 1, spreading: 12 });
  const b = m.drop({ x: 150, quantity: 1, spreading: 4 });
  settle(m);
  const aa = m.cellArea(a.cellId, 4);
  const ab = m.cellArea(b.cellId, 4);
  assert.ok(aa > ab * 1.5, `${aa} vs ${ab}`);
});

test('extreme drops stay finite and bounded, with or without walls', () => {
  for (const walled of [true, false]) {
    const m = new ThinFilm();
    if (walled) m.walls();
    m.drop({ quantity: 0.05 });
    m.drop({ x: -300, y: -200, quantity: 30 });
    m.drop({ x: 300, y: 200, quantity: 0.2, spreading: 40 });
    m.drop({ x: 495, y: 345, quantity: 20 });
    settle(m);
    assert.ok(finite(m), 'species concentrations went to NaN');
    assert.ok(m.fvm.gammaInk.every((v) => v >= 0) && m.fvm.gammaClear.every((v) => v >= 0), 'species stayed non-negative');
    assert.ok(m.vertexCount < 30000, `${m.vertexCount} points`);
    assert.ok(totalInkArea(m, 8) > 5000, `expected substantial ink spread, got ${totalInkArea(m, 8)}`);
  }
});

test('a saved state comes back', () => {
  const m = new ThinFilm();
  const d = m.drop({ quantity: 2 });
  for (let i = 0; i < 20; i++) m.step();
  const state = m.saveState();
  settle(m);
  const finished = m.cellArea(d.cellId, 4);
  const back = new ThinFilm().loadState(state);
  settle(back);
  assert.ok(Math.abs(back.cellArea(d.cellId, 4) - finished) < 1e-6);
});

test('a small drop lands about as large as in Classic, not as a tiny dot (#11)', async () => {
  const { Marble } = await import('./engine.js');
  const { ThinFilm } = await import('./thinfilm.js');
  const classic = (() => {
    const m = new Marble({ width: 200, height: 140, seed: 1 });
    m.drop({ x: 0, y: 0, quantity: 0.002, color: '#123456', at: 0 });
    for (let t = 0; t < 2000 && m.busy; t++) m.step();
    const p = m.polys[0];
    let a = 0; for (let i = 0, k = p.n - 1; i < p.n; k = i++) a += p.xy[k * 2] * p.xy[i * 2 + 1] - p.xy[i * 2] * p.xy[k * 2 + 1];
    return Math.sqrt(Math.abs(a / 2) / Math.PI);
  })();
  const m = new ThinFilm({ width: 200, height: 140, seed: 1 });
  m.drop({ x: 3.3, y: -1.7, quantity: 0.002, color: '#123456', at: 0 });
  for (let t = 0; t < 2000 && m.busy; t++) m.step();
  const thin = Math.sqrt(m.cellArea(m.polys[0].id, 0.5) / Math.PI);
  assert.ok(thin > 0.6 * classic, `Thin film ${thin.toFixed(2)} mm vs Classic ${classic.toFixed(2)} mm`);
  const radii = [];
  for (let a = 0; a < 36; a++) {
    const th = (a / 36) * 2 * Math.PI;
    let r = 0;
    while (r < 20 && m.shapeAt(3.3 + r * Math.cos(th), -1.7 + r * Math.sin(th))) r += 0.02;
    radii.push(r);
  }
  // On 200x140 the atlas mask cell is ahx = 0.833 mm, so a 3.20..3.52 mm drop spans ~0.32 mm (< 0.5 cell)
  // purely from mask quantization; measure roundness in atlas cell units rather than 10% of radius.
  const ahx = m._ensureDomains().ahx;
  assert.ok(Math.max(...radii) - Math.min(...radii) < ahx, `round: radius ${Math.min(...radii).toFixed(2)} to ${Math.max(...radii).toFixed(2)} mm (cell ${ahx.toFixed(2)} mm)`);
});
