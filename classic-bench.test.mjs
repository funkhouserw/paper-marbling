// Deterministic Classic speedup benchmarks against v1.x-origin baselines (SPEC.md §2, §5 M2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble, runScript } from './engine.js';
import { benchmark } from './bench.js';

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

const noopCtx = new Proxy({}, {
  get: (_, k) => (k === 'createPattern' || k === 'createLinearGradient'
    ? () => ({ addColorStop() {}, setTransform() {} })
    : () => {}),
  set: () => true,
});

const cpuNow = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

function measureScene(setup, maxSteps = 180) {
  const m = new Marble({ width: 1000, height: 700, seed: 1, viscosity: 100 });
  setup(m);
  const steps = [];
  for (let i = 0; i < maxSteps && m.busy; i++) {
    const t = cpuNow();
    m.step();
    steps.push(cpuNow() - t);
  }
  // Warm once (idle/pan/hover frame cache) then measure 10 cached draw() calls:
  m.draw(noopCtx, 1);
  const d0 = cpuNow();
  for (let i = 0; i < 10; i++) m.draw(noopCtx, 1);
  const medianDrawMs = Math.max(0.01, (cpuNow() - d0) / 10);
  return {
    steps: steps.length,
    points: m.vertexCount,
    medianStepMs: median(steps),
    totalStepMs: steps.reduce((a, b) => a + b, 0),
    medianDrawMs,
  };
}

// v1.x-origin baselines measured on same workload definitions:
// - bench.js (SPEC.md / prompt): stepMs 13.77 ms, 42 steps, 26234 pts, realTime 2.42x
// - broom_rakes (180 steps): medianStepMs 14.17 ms, totalStepMs 3259.1 ms, medianDrawMs 1068.14 ms
// - shell_stacked (180 steps): medianStepMs 0.54 ms, totalStepMs 133.8 ms, medianDrawMs 41.06 ms
// - tiled_brick_nonpareil (180 steps): medianStepMs 157.22 ms, totalStepMs 30566.3 ms, medianDrawMs 4435.82 ms
// - stormont_evap (runUntilIdle): 7011 ms

test('bench.js completes with fewer points and low per-step latency vs v1.x-origin', () => {
  const r = benchmark({ budgetMs: 1000 });
  assert.ok(r.steps > 0, `expected > 0 steps in 1 s budget, got ${r.steps}`);
  assert.ok(r.points < 26234, `curvature _refine trimmed points (${r.points} vs 26234)`);
  assert.ok(r.realTime > 0 && Number.isFinite(r.stepMs), `realTime ${r.realTime}x, stepMs ${r.stepMs}`);

  // Fixed 42-step comparison against v1.x-origin's 42-step 13.77 ms / 26234 pts:
  const m = new Marble();
  m.seed = 1;
  runScript(m, `broom({ x: 50, y: 50, color: '#2c3a5a' });
broom({ x: 50, y: 50, color: '#7a2e24', at: 0.2 });
fullRake({ angle: 0, teeth: 12, speed: 20, at: 1 });`);
  const times = [];
  for (let i = 0; i < 42 && m.busy; i++) {
    const t = cpuNow();
    m.step();
    times.push(cpuNow() - t);
  }
  const med42 = median(times);
  assert.ok(m.vertexCount < 26234, `42-step vertices ${m.vertexCount} < 26234`);
  assert.ok(med42 < 12, `42-step median CPU ${med42.toFixed(2)} ms (v1.x-origin 13.77 ms)`);
});

test('heavy Broom + Rakes cached draw and step performance', () => {
  const res = measureScene((m) => {
    runScript(m, `
      broom({ x: 35, y: 50, count: 80, quantity: 3, color: '#2c3a5a' });
      broom({ x: 65, y: 50, count: 80, quantity: 3, color: '#7a2e24', at: 0.2 });
      settle();
      fullRake({ angle: 0, teeth: 14, speed: 20, at: 0 });
      settle();
      fullRake({ angle: 90, teeth: 18, speed: 20, at: 0 });
    `);
  }, 180);
  const drawSpeedup = 1068.14 / res.medianDrawMs;
  assert.ok(drawSpeedup >= 20, `Broom + Rakes draw speedup ${drawSpeedup.toFixed(1)}x (${res.medianDrawMs.toFixed(2)} ms vs 1068.14 ms)`);
  assert.ok(res.medianStepMs < 14.17, `medianStepMs ${res.medianStepMs.toFixed(2)} ms vs 14.17 ms`);
});

test('ring-stacked Shell (oil > 0) + weaving rake benchmark', () => {
  const res = measureScene((m) => {
    runScript(m, `
      for (let i = 0; i < 6; i++) {
        drop({ x: 25 + (i % 3) * 25, y: 35 + Math.floor(i / 3) * 30, quantity: 1.5, oil: 0.6, bands: 6, color: i % 2 ? '#2c4f86' : '#8a322d', at: i * 0.1 });
      }
      settle();
      fullRake({ angle: 0, teeth: 16, speed: 20, waveAmp: 3, waveLength: 10, at: 0 });
    `);
  }, 300);
  assert.ok(res.medianDrawMs < 10, `Shell draw ${res.medianDrawMs.toFixed(2)} ms`);
  assert.ok(res.medianStepMs < 2, `Shell medianStepMs ${res.medianStepMs.toFixed(2)} ms`);
});

test('tiled (brick) multi-pass Nonpareil comb achieves >= 2.5x speedup over v1.x-origin', () => {
  const res = measureScene((m) => {
    runScript(m, `
      tile({ on: true, offset: 'brick' });
      stripes({ count: 16, colors: ['#1f4e79', '#8a322d', '#e2b23a', '#2b593f'] });
      broom({ x: 50, y: 50, count: 60, quantity: 2, color: '#1f4e79', at: 0 });
      settle();
      fullRake({ angle: 0, teeth: 20, speed: 20, at: 0 });
      settle();
      fullRake({ angle: 90, teeth: 24, speed: 30, D: 3, at: 0 });
    `);
  }, 180);
  const stepSpeedup = 157.22 / res.medianStepMs;
  const totalSpeedup = 30566.3 / res.totalStepMs;
  const drawSpeedup = 4435.82 / res.medianDrawMs;
  assert.ok(stepSpeedup >= 2.5, `medianStep speedup ${stepSpeedup.toFixed(2)}x (${res.medianStepMs.toFixed(2)} ms vs 157.22 ms)`);
  assert.ok(totalSpeedup >= 2.5, `totalStep speedup ${totalSpeedup.toFixed(2)}x (${res.totalStepMs.toFixed(1)} ms vs 30566.3 ms)`);
  assert.ok(drawSpeedup >= 2.5, `draw speedup ${drawSpeedup.toFixed(2)}x (${res.medianDrawMs.toFixed(2)} ms vs 4435.82 ms)`);
});

test('Stormont batched evaporation achieves >= 2.5x speedup over v1.x-origin', () => {
  const m = new Marble({ width: 1000, height: 700, seed: 1 });
  m.drop({ quantity: 0.8, turpentine: 0.5, evaporation: 2, color: '#e2b23a' });
  const t0 = cpuNow();
  m.runUntilIdle();
  const ms = Math.max(0.1, cpuNow() - t0);
  const speedup = 7011 / ms;
  assert.ok(speedup >= 2.5, `Stormont evaporation speedup ${speedup.toFixed(2)}x (${ms.toFixed(1)} ms vs 7011 ms)`);
});
