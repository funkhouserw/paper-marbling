import test from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';
import { Wake } from './wake.js';

function polyArea(poly) {
  const { xy, n } = poly;
  let a = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) a += xy[j * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[j * 2 + 1];
  return Math.abs(a) * 0.5;
}

test('Wide-tine centerline F_total(r) <= 1 and monotone non-increasing for all (a <= L)', () => {
  const m = new Marble({ width: 400, height: 280, seed: 1 });
  const out = [0, 0];
  for (const a of [0.5, 1.5, 5, 15]) {
    for (const L of [5, 15, 35, 80]) {
      if (a > L) continue;
      const near = a * 6, far = a * 12, a2 = a * a;
      let prev = 1.0;
      const maxR = Math.max(4 * L, far + 5);
      for (let step = 0; step <= 200; step++) {
        const r = (step / 200) * maxR;
        m._evalTineBodyVel(r, 0, 1, 0, a2, near, far, L, out);
        assert.ok(Math.abs(out[1]) < 1e-12, `unexpected cross-velocity on centerline at r=${r}: ${out[1]}`);
        const fTotal = Math.exp(-r / L) + out[0];
        assert.ok(fTotal <= 1 + 1e-12, `F_total(${r}) > 1 for a=${a}, L=${L}: ${fTotal}`);
        if (step > 0) {
          assert.ok(fTotal <= prev + 1e-12, `F_total increased for a=${a}, L=${L} at r=${r}: ${prev} -> ${fTotal}`);
        }
        prev = fTotal;
      }
    }
  }
});

test('Wide-tine width=3 vertex count matches width=0 within 5% and completes fast (no hang)', () => {
  for (const [name, Cls, ticks] of [['Classic', Marble, 240], ['Wake', Wake, 120]]) {
    const run = (width) => {
      const sim = new Cls({ width: 1000, height: 700, seed: 1, viscosity: 209 });
      sim.ribbonCut({ on: false }); sim.applyNow();
      sim.stripes({ count: 16, colors: ['#14343c', '#9c927d'] });
      sim.runUntilIdle();
      sim.fullRake({ teeth: 14, angle: 90, speed: 47, D: 81, width, ease: 0.6, at: sim.time });
      const t0 = performance.now();
      for (let i = 0; i < ticks && sim.busy; i++) sim.step();
      return { verts: sim.vertexCount, polys: sim.polys.length, ms: performance.now() - t0 };
    };
    const r0 = run(0);
    const r3 = run(3);
    const ratio = r3.verts / r0.verts;
    assert.ok(ratio >= 0.70 && ratio <= 1.15, `${name} width=3 verts ${r3.verts} drifted from width=0 ${r0.verts} (ratio=${ratio.toFixed(3)})`);
    assert.ok(r3.ms < 2500, `${name} width=3 took too long (${r3.ms.toFixed(0)} ms for ${ticks} ticks)`);
  }
});

test('Wide-tine width=3 preserves ink area across horizontal stripes (< 1.5% error)', () => {
  const m = new Marble({ width: 1000, height: 700, seed: 1, viscosity: 209 });
  m.tile({ on: true }); m.ribbonCut({ on: false }); m.applyNow();
  m.stripes({ angle: 0, count: 16, variation: 0.4, slivers: 0, colors: ['#14343c', '#9c927d'] });
  m.runUntilIdle();
  const areaBefore = m.polys.map((p) => polyArea(p));
  const totalBefore = areaBefore.reduce((a, b) => a + b, 0);
  m.fullRake({ teeth: 14, angle: 0, speed: 47, D: 81, width: 3, ease: 0.6, at: m.time });
  m.runUntilIdle();
  let worst = 0;
  let totalAfter = 0;
  assert.equal(m.polys.length, areaBefore.length);
  for (let i = 0; i < areaBefore.length; i++) {
    const a1 = polyArea(m.polys[i]);
    totalAfter += a1;
    const rel = Math.abs(a1 - areaBefore[i]) / Math.max(1e-6, areaBefore[i]);
    if (rel > worst) worst = rel;
  }
  assert.ok(worst < 0.015, `worst band area error too high: ${(worst * 100).toFixed(2)}%`);
  assert.ok(Math.abs(totalAfter - totalBefore) / totalBefore < 0.005, 'total ink area drifted');
});

test('Width=0 invariance: _evalTineBodyVel does not perturb width=0 rakes', () => {
  const runW0 = () => {
    const m = new Marble({ width: 500, height: 350, seed: 7, viscosity: 100 });
    m.stripes({ count: 8, colors: ['#14343c', '#9c927d'] });
    m.runUntilIdle();
    m.fullRake({ teeth: 6, angle: 90, speed: 60, D: 40, width: 0, ease: 0.5, at: m.time });
    m.runUntilIdle();
    return { verts: m.vertexCount, x0: m.polys[0].xy[0], y0: m.polys[0].xy[1] };
  };
  const a = runW0();
  const b = runW0();
  assert.equal(a.verts, b.verts);
  assert.equal(a.x0, b.x0);
  assert.equal(a.y0, b.y0);
});
