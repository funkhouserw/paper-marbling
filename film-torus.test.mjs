import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Film } from './film.js';
import { Wake } from './wake.js';

const areaOf = ({ xy, n }) => {
  let s = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) s += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return Math.abs(s) / 2;
};

const snap = (m) => m.polys.map((p) => [p, p.n, p.xy, Float64Array.from(p.xy.subarray(0, p.n * 2))]);
const stepDelta = (before) => {
  let most = 0;
  for (const [p, n, ref, xy] of before) {
    if (p.n !== n || p.xy !== ref) continue;
    for (let i = 0; i < n * 2; i += 2) {
      const d = Math.hypot(p.xy[i] - xy[i], p.xy[i + 1] - xy[i + 1]);
      if (d > most) most = d;
    }
  }
  return most;
};
const maxGridStep = (m) => {
  const g = m._grid;
  if (!g) return 0;
  let most = 0;
  for (let i = 0; i < g.nx * g.ny; i++) {
    const s = Math.hypot(g.ex[i], g.ey[i]) * m.dt;
    if (s > most) most = s;
  }
  return most;
};

for (const [name, Engine] of [['Film', Film], ['Wake', Wake]]) {
  for (const offset of [null, 'brick', 'halfDrop']) {
    const label = offset ?? 'straight';

    test(`${name} (${label}): heavy high-cell-count broom + spray (100 drops) settles cleanly with no NaN or pressure blowup`, () => {
      const m = new Engine({ width: 500, height: 350, seed: 17, viscosity: 80 });
      m.tile({ on: true, offset, at: 0 });
      // Two heavy broom throws (60 drops) + dense spray (40 drops) = 100 drops at high spreading.
      m.broom({ n: 30, size: 0.22, spread: 0.8, spreading: 25, dispersion: 2.5, color: '#2c4f86', at: 0 });
      m.broom({ n: 30, size: 0.20, spread: 0.8, spreading: 25, dispersion: 2.5, color: '#a8322d', at: 0.5 });
      m.spray({ n: 40, radius: 170, min: 10, max: 22, spreading: 6, dispersion: 4, colors: ['#1f2f5c', '#2f6b4f'], at: 1.0 });

      let ticks = 0;
      let maxPressure = 0;
      const tailSteps = [];
      let prev = snap(m);
      while (m.busy && ticks < 2000) {
        m.step();
        ticks++;
        const d = m.tick % 15 === 0 ? 0 : stepDelta(prev);
        prev = snap(m);
        if (m.time > 2.5) tailSteps.push(d);
        const p = m._grid?.levels?.[0]?.p;
        if (p) {
          for (let i = 0; i < p.length; i++) {
            assert.ok(Number.isFinite(p[i]), `${name} ${label}: non-finite pressure at tick ${ticks}`);
            if (Math.abs(p[i]) > maxPressure) maxPressure = Math.abs(p[i]);
          }
        }
      }
      assert.equal(m.busy, false, `${name} ${label}: failed to settle after ${ticks} ticks`);
      assert.ok(m.polys.length >= 60, `${name} ${label}: expected >= 60 polys, got ${m.polys.length}`);
      assert.ok(maxPressure < 5e4, `${name} ${label}: pressure blew up to ${maxPressure}`);
      for (const poly of m.polys) {
        for (let i = 0; i < poly.n * 2; i++) {
          assert.ok(Number.isFinite(poly.xy[i]), `${name} ${label}: NaN coordinate in poly`);
        }
      }
      if (tailSteps.length) {
        const tailMax = Math.max(...tailSteps);
        assert.ok(tailMax <= 2.0 + 1e-6, `${name} ${label}: tail step ${tailMax.toFixed(3)} mm/tick exceeded 2 mm/tick`);
        assert.ok(tailSteps.at(-1) < 0.5, `${name} ${label}: final busy step ${tailSteps.at(-1).toFixed(4)} did not decay`);
      }
      const atRest = snap(m);
      for (let i = 0; i < 10; i++) m.step();
      assert.equal(stepDelta(atRest), 0, `${name} ${label}: moved after settling`);
    });
  }
}

test('Film (brick): 350-drop high-cell-count session settles cleanly without NaN or blowup', () => {
  const m = new Film({ width: 700, height: 500, seed: 23 });
  m.tile({ on: true, offset: 'brick', at: 0 });
  for (let k = 0; k < 5; k++) {
    m.broom({ n: 70, size: 0.16, spread: 0.8, spreading: 20, dispersion: 2.5, color: k % 2 ? '#2c4f86' : '#a8322d', at: k * 0.5 });
  }
  let ticks = 0;
  let prev = snap(m);
  let maxTailStep = 0;
  while (m.busy && ticks < 2000) {
    m.step();
    ticks++;
    const d = m.tick % 15 === 0 ? 0 : stepDelta(prev);
    prev = snap(m);
    if (m.time > 3.5) maxTailStep = Math.max(maxTailStep, d);
  }
  assert.equal(m.busy, false, `350-drop brick failed to settle after ${ticks} ticks`);
  assert.ok(m.polys.length >= 250, `expected >= 250 polys, got ${m.polys.length}`);
  assert.ok(maxTailStep <= 2.0 + 1e-6, `350-drop brick step ${maxTailStep.toFixed(3)} > 2 mm/tick`);
  for (const poly of m.polys) {
    for (let i = 0; i < poly.n * 2; i++) assert.ok(Number.isFinite(poly.xy[i]));
  }
  const atRest = snap(m);
  for (let i = 0; i < 5; i++) m.step();
  assert.equal(stepDelta(atRest), 0);
});

test('Film (straight): overfilled capacity-capped 100-drop spray stops feeding without ragdolling', () => {
  // Low spreading (tauMax = 2) with high total ink > tank capacity * tauMax so R_room -> 0.
  const m = new Film({ width: 500, height: 350, seed: 9 });
  m.tile({ on: true, offset: null, at: 0 });
  for (let i = 0; i < 100; i++) {
    m.drop({
      x: (m.random() - 0.5) * 500,
      y: (m.random() - 0.5) * 350,
      quantity: 0.6,
      spreading: 2,
      dispersion: 4,
      color: i % 2 ? '#2c4f86' : '#a8322d',
      at: (i % 10) * 0.15,
    });
  }
  let ticks = 0;
  let prev = snap(m);
  let maxLateStep = 0;
  let maxLateGrid = 0;
  let maxP = 0;
  while (m.busy && ticks < 1500) {
    m.step();
    ticks++;
    const d = m.tick % 15 === 0 ? 0 : stepDelta(prev);
    prev = snap(m);
    if (ticks > 45) {
      maxLateStep = Math.max(maxLateStep, d);
      maxLateGrid = Math.max(maxLateGrid, maxGridStep(m));
    }
    const p = m._grid?.levels?.[0]?.p;
    if (p) for (let i = 0; i < p.length; i++) maxP = Math.max(maxP, Math.abs(p[i]));
  }
  assert.equal(m.busy, false, `overfilled torus failed to settle in ${ticks} ticks`);
  assert.ok(maxLateStep <= 2.0 + 1e-6, `overfilled step velocity ${maxLateStep.toFixed(3)} > 2 mm/tick`);
  assert.ok(maxLateGrid <= 2.0 + 1e-6, `overfilled grid step ${maxLateGrid.toFixed(3)} > 2 mm/tick`);
  assert.ok(maxP < 1e4, `overfilled pressure blew up to ${maxP}`);
  const after = snap(m);
  for (let i = 0; i < 10; i++) m.step();
  assert.equal(stepDelta(after), 0);
});

test('Film (bounded): a drop landing on a 100%-jammed torus stops feeding without blowing up', () => {
  const m = new Film({ width: 200, height: 140, seed: 3 });
  m.tile({ on: true, offset: null, at: 0 });
  // Fill tank past incompressible capacity (200 * 140 = 28000 mm^2; tauMax = 1.15 -> A_min >= 28000).
  for (const [x, y] of [[-50, -35], [50, -35], [-50, 35], [50, 35]]) {
    m.drop({ x, y, quantity: 0.85, spreading: 1.15, dispersion: 4, color: '#2c4f86', at: 0 });
  }
  m.runUntilIdle();
  for (const [x, y] of [[-50, 0], [50, 0], [0, -35], [0, 35]]) {
    m.drop({ x, y, quantity: 0.5, spreading: 1.15, dispersion: 4, color: '#a8322d' });
  }
  m.runUntilIdle();
  // Commit 207c07a removed the permanent squeezedOut death-latch in favour of soft-yielding p=1/2
  // equilibrium, while a jammed-torus drop still stalls with feed = 0 and area = 0 without blowing up.
  const extra = m.drop({ x: 0, y: 0, quantity: 0.5, spreading: 2, dispersion: 4, color: '#2c4f86', at: m.time });
  m.step();
  m.step();
  assert.equal(extra.feed, 0);
  assert.equal(extra.area, 0);
  m.runUntilIdle();
  assert.equal(m.busy, false);
});

test('Film multigrid stops coarsening before odd brick / halfDrop dimensions', () => {
  const brick = new Film({ width: 1000, height: 800, seed: 1 });
  brick.tile({ on: true, offset: 'brick', at: 0 });
  brick.step();
  const bg = brick._getGrid();
  for (const L of bg.levels) {
    assert.equal(L.nx % 2, 0, `brick level had odd nx=${L.nx}`);
  }

  const hd = new Film({ width: 1120, height: 700, seed: 1 });
  hd.tile({ on: true, offset: 'halfDrop', at: 0 });
  hd.step();
  const hg = hd._getGrid();
  for (const L of hg.levels) {
    assert.equal(L.ny % 2, 0, `halfDrop level had odd ny=${L.ny}`);
  }
});

for (const [offset, hostPt, childPt] of [
  [null, [495, 0], [-495, 0]],
  ['brick', [245, 345], [-255, -345]],
  ['halfDrop', [495, 170], [-495, -180]],
]) {
  test(`Film._inkArea wraps across ${offset ?? 'straight'} seams`, () => {
    const m = new Film({ width: 1000, height: 700, seed: 1 });
    m.tile({ on: true, offset, at: 0 });
    m.drop({ x: hostPt[0], y: hostPt[1], quantity: 1.5, spreading: 1, color: '#2c4f86' });
    m.settle();
    m.drop({ x: childPt[0], y: childPt[1], quantity: 0.2, spreading: 1, color: '#e2b23a' });
    m.runUntilIdle();
    const [host, child] = m.polys;
    const expected = areaOf(host) - areaOf(child);
    assert.ok(Math.abs(m._inkArea(host) - expected) < 1e-6, `inkArea ${m._inkArea(host)} vs ${expected}`);
  });
}
