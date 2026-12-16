import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript } from './engine.js';
import { Wake } from './wake.js';

const start = (viscosity) => {
  const m = new Wake({ width: 1000, height: 700, viscosity });
  m.walls();
  m.drop({ x: 0, y: 0, quantity: 7, spreading: 1, color: '#112233' });
  m.runUntilIdle();
  return m;
};
const rakeUntilStopped = (m, speed) => {
  m.fullRake({ angle: 0, teeth: 4, speed });
  m.step();
  while (m.active.some((op) => op.kind === 'rake')) m.step();
  const stopped = m.time;
  const before = Float64Array.from(m.polys[0].xy.subarray(0, m.polys[0].n * 2));
  return { stopped, before };
};

test('a thin bath coasts on after the rake stops, and a thick one barely does', () => {
  const thick = start(1000);
  const a = rakeUntilStopped(thick, 400);
  thick.runUntilIdle(60);
  const thin = start(10);
  const b = rakeUntilStopped(thin, 400);
  thin.runUntilIdle(60);
  assert.ok(thick.time - a.stopped < 1, `thick coasted ${thick.time - a.stopped}s`);
  assert.ok(thin.time - b.stopped > 5, `thin coasted ${thin.time - b.stopped}s`);
});

test('settle() finishes and later actions wait for the flow to stop', () => {
  const m = start(10);
  m.fullRake({ angle: 0, teeth: 4, speed: 400 });
  m.settle();
  m.drop({ x: 0, y: 0, quantity: 1, color: '#aa0000' });
  const polysAtStart = m.polys.length;
  let sawFlowWithoutDrop = false;
  let n = 0;
  while (m.busy && n++ < 6000) {
    m.step();
    if (m.flowing && m.polys.length === polysAtStart) sawFlowWithoutDrop = true;
    if (m.flowing) assert.equal(m.polys.length, polysAtStart);
  }
  assert.equal(m.busy, false);
  assert.ok(sawFlowWithoutDrop);
  assert.equal(m.polys.length, polysAtStart + 1);
});

test('at rest nothing moves', () => {
  const m = start(10);
  rakeUntilStopped(m, 400);
  m.runUntilIdle(60);
  const { xy, n } = m.polys[0];
  const before = new Set();
  for (let i = 0; i < n; i++) before.add(`${xy[i * 2]},${xy[i * 2 + 1]}`);
  for (let i = 0; i < 60; i++) m.step();
  // Tidying can drop points that add nothing, but every point left is exactly where it was.
  const after = m.polys[0];
  for (let i = 0; i < after.n; i++) assert.ok(before.has(`${after.xy[i * 2]},${after.xy[i * 2 + 1]}`));
});

test('saved states keep the flow going', () => {
  const m = start(10);
  rakeUntilStopped(m, 400);
  assert.equal(m.flowing, true);
  const copy = new Wake({ width: 1000, height: 700, viscosity: 10 }).loadState(m.saveState());
  assert.equal(copy.flowing, true);
  copy.runUntilIdle(60);
  assert.equal(copy.busy, false);
});

test('ink stays inside the walls', () => {
  const m = start(5);
  rakeUntilStopped(m, 400);
  m.runUntilIdle(60);
  for (const { xy, n } of m.polys) {
    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(xy[i * 2]) <= 500 && Math.abs(xy[i * 2 + 1]) <= 350);
    }
  }
});

for (const [name, use] of [
  ['stir', (m) => m.stir({ x: 0, y: 0, radii: [100, 200], degrees: 90, rate: 90 })],
  ['vortex', (m) => m.vortex({ x: 0, y: 0, duration: 1 })],
  ['jiggle', (m) => m.jiggle({ angle: 45, duration: 1 })],
  ['wriggle', (m) => m.wriggle({ x: 0, y: 0, duration: 1 })],
  ['stylus', (m) => m.stylus({ path: [[-300, 0], [300, 0]], speed: 400 })],
  ['air', (m) => m.air({ scale: 150, speed: 80, duration: 1, seed: 2 })],
]) {
  test(`${name} keeps the bath moving in a thin bath, and hardly at all in a thick one`, () => {
    const coast = (viscosity) => {
      const m = start(viscosity);
      use(m);
      m.step();
      while (m.active.length || m.pending.length) m.step();
      const stopped = m.time;
      m.runUntilIdle(60);
      assert.equal(m.busy, false);
      return m.time - stopped;
    };
    const thick = coast(1000);
    const thin = coast(10);
    assert.ok(thick < 1.5, `thick coasted ${thick}s`);
    assert.ok(thin > 2, `thin coasted ${thin}s`);
  });
}

test('a ribbon of ink thinner than Wake\'s 0.15 mm cut is trimmed while 0.25 mm ribbons survive (Bug 11)', () => {
  const makeShape = (halfW) => {
    const xy = [];
    for (let x = -100; x < 0; x += 2) xy.push(x, -50);
    for (let x = 0; x < 200; x += 2) xy.push(x, -halfW);
    for (let x = 200; x > 0; x -= 2) xy.push(x, halfW);
    for (let x = 0; x > -100; x -= 2) xy.push(x, 50);
    for (let y = 50; y > -50; y -= 2) xy.push(-100, y);
    return { xy: Float64Array.from(xy), n: xy.length / 2, color: '#112233' };
  };
  const m = new Wake({ width: 1000, height: 700 });
  assert.equal(m.thinnestCut, 0.15);
  assert.equal(m.detailBudget, 60000);
  m.polys.push(makeShape(0.05)); // 0.10 mm ribbon < 0.15 mm threshold
  const before = m.polys[0].n;
  m._cutFilaments();
  const { xy: left, n } = m.polys[0];
  assert.ok(n < before - 150, `${before} points, then ${n}`);
  let farthest = -Infinity;
  for (let i = 0; i < n; i++) farthest = Math.max(farthest, left[i * 2]);
  assert.ok(farthest < 20, `the 0.10 mm ribbon still reaches ${farthest}`);

  const fine = new Wake({ width: 1000, height: 700 });
  fine.polys.push(makeShape(0.125)); // 0.25 mm ribbon >= 0.15 mm threshold
  const fineBefore = fine.polys[0].n;
  fine._cutFilaments();
  assert.equal(fine.polys[0].n, fineBefore, '0.25 mm ribbon survives in Wake');
});

test('a thick shape keeps every point', () => {
  const m = new Wake({ width: 1000, height: 700 });
  const xy = [];
  for (let i = 0; i < 400; i++) xy.push(100 * Math.cos(i * 0.0157), 100 * Math.sin(i * 0.0157));
  m.polys.push({ xy: Float64Array.from(xy), n: 400, color: '#112233' });
  m._cutFilaments();
  assert.equal(m.polys[0].n, 400);
  assert.equal(m.polys.length, 1);
});

test('a script can set the viscosity, and it comes back in the script it writes', () => {
  const m = new Wake({ width: 1000, height: 700 });
  runScript(m, 'viscosity({ value: 10 });');
  assert.equal(m.viscosity, 10);
  assert.ok(m.toScript().includes('viscosity({"value":10});'));
  const again = new Wake({ width: 1000, height: 700 });
  again.replay(m.log);
  assert.equal(again.viscosity, 10);
  runScript(m, 'viscosity({ value: 1 });');
  assert.equal(m.viscosity, 5);
});

test('a script can tune the flow, the flow survives a change of grid, and it comes back in the script', () => {
  const m = start(10);
  runScript(m, 'flow({ cell: 3.5 });');
  assert.equal(m._flowGrid.nx, Math.round(1000 / 3.5));
  assert.ok(m.toScript().includes('flow({"cell":3.5,"friction":0.25,"coast":25,"push":1});'));
  rakeUntilStopped(m, 400);
  assert.equal(m.flowing, true);
  const speedBefore = m.lastFlowSpeed;
  m.setFlow({ cell: 7 });
  assert.equal(m._flowGrid.nx, 143);
  m.step();
  assert.equal(m.flowing, true);
  assert.ok(Math.abs(m.lastFlowSpeed - speedBefore) < speedBefore * 0.3, `${m.lastFlowSpeed} vs ${speedBefore}`);
  const again = new Wake({ width: 1000, height: 700, viscosity: 10 });
  again.replay(m.log);
  assert.equal(again.flowCell, 7);
  const copy = new Wake({ width: 1000, height: 700 }).loadState(m.saveState());
  assert.equal(copy._flowGrid.nx, 143);
  copy.runUntilIdle(60);
  assert.equal(copy.busy, false);
  runScript(m, 'flow({ cell: 0.1 });');
  assert.equal(m.flowCell, 1.5);
});

test('less floor friction coasts longer, and more push moves the bath faster, while the defaults change nothing', () => {
  const coast = (options) => {
    const m = start(10);
    if (options) m.setFlow(options);
    const { stopped } = rakeUntilStopped(m, 400);
    let peak = 0;
    while (m.busy && m.time < 400) { m.step(); peak = Math.max(peak, m.lastFlowSpeed ?? 0); }
    return { coasted: m.time - stopped, peak, points: m.polys[0].n };
  };
  const plain = coast(null);
  const defaults = coast({});
  assert.deepEqual(defaults, plain);
  const slippery = coast({ friction: 0.05, coast: 120 });
  assert.ok(slippery.coasted > plain.coasted * 1.5, `${slippery.coasted} vs ${plain.coasted}`);
  const pushy = coast({ push: 3 });
  assert.ok(pushy.peak > plain.peak * 2, `${pushy.peak} vs ${plain.peak}`);
});

test('when the point limit is reached the bath stops, rather than tearing outlines into chords', () => {
  const m = new Wake({ width: 1000, height: 700, viscosity: 10, maxVertices: 6000, pointBudget: 6000 });
  m.setFlow({ friction: 0.05, coast: 120, push: 3 });
  m.walls();
  for (let i = 0; i < 12; i++) m.drop({ x: -400 + (i % 4) * 260, y: -200 + Math.floor(i / 4) * 200, quantity: 6, spreading: 1, color: '#123' });
  m.runUntilIdle();
  m.fullRake({ angle: 0, teeth: 4, speed: 400 });
  let cappedAt = null;
  let n = 0;
  while (m.busy && n++ < 6000) {
    m.step();
    if (m.capped && cappedAt === null) cappedAt = m.time;
    // A weak flow that needs no new points may carry on; a capped tick always ends with the bath stopped.
    if (m.capped) assert.equal(m.flowing, false, `still flowing at ${m.time} on a capped tick`);
  }
  assert.ok(cappedAt !== null, 'the limit was never reached, so this test checks nothing');
  assert.equal(m.stoppedAtLimit, true);
  assert.ok(m.vertexCount <= 6000 * 1.05, `${m.vertexCount} points`);
  // The flow can be set going again by the next tool.
  m.fullRake({ angle: 180, teeth: 4, speed: 400 });
  m.step();
  m.step();
  assert.ok(m._push.length || m.flowing || m.active.length);
});

test('Wake tine width = 0 injects a much narrower, gentler wake than width = 20 (Bug 9)', () => {
  const probe = (width) => {
    const m = new Wake({ width: 600, height: 420, viscosity: 10 });
    m.drop({ x: 0, y: 0, quantity: 3, color: '#224466' });
    m.runUntilIdle();
    m.rake({ from: [-200, 0], to: [200, 0], offsets: [0], speed: 400, D: 10, width, at: m.time });
    let maxPush = 0;
    let dWakeSeen = 0;
    const origStepFlow = m._stepFlow.bind(m);
    m._stepFlow = (dt) => {
      for (const [, , fx, fy, dw] of m._push ?? []) {
        maxPush = Math.max(maxPush, Math.hypot(fx, fy));
        dWakeSeen = dw;
      }
      return origStepFlow(dt);
    };
    m.step();
    while (m.active.some((o) => o.kind === 'rake')) m.step();
    const g = m._flowGrid;
    const sampleW = (yMm) => {
      const col = Math.round((0 - g.x0) / g.hx - 0.5);
      const row = Math.round((yMm - g.y0) / g.hy - 0.5);
      return Math.abs(m.vorticity[row * g.nx + col]);
    };
    return { maxPush, dWakeSeen, wingVort: sampleW(18) };
  };
  const zero = probe(0);
  const tiny = probe(0.1);
  const wide = probe(20);
  assert.ok(zero.dWakeSeen <= 7.0, `width=0 uses needle dWake=${zero.dWakeSeen}`);
  assert.equal(wide.dWakeSeen, 20);
  assert.ok(Math.abs(tiny.maxPush - zero.maxPush) < zero.maxPush * 0.05, 'width=0 and width=0.1 are continuous (A-2)');
  assert.ok(zero.maxPush < wide.maxPush * 0.45, `width=0 push ${zero.maxPush.toFixed(0)} < 0.45x wide ${wide.maxPush.toFixed(0)}`);
  assert.ok(zero.wingVort < wide.wingVort * 0.8, `width=0 off-axis vorticity ${zero.wingVort.toFixed(3)} < wide ${wide.wingVort.toFixed(3)}`);
});

test('Wake skips coasting filament cuts below 0.7 * detailBudget and preserves continuous swirl ribbons (Bug 11)', () => {
  const m = new Wake({ width: 600, height: 420, viscosity: 10 });
  m.setFlow({ push: 3, friction: 0.05 });
  m.stripes({ count: 6, colors: ['#112233', '#aa3322'], variation: 0, wobble: 0, slivers: 0 });
  m.runUntilIdle();
  m.fullRake({ angle: 0, teeth: 4, speed: 400, D: 10 });
  m.step();
  while (m.active.some((o) => o.kind === 'rake')) m.step();
  assert.equal(m.flowing, true);
  assert.ok(m.vertexCount < 0.7 * m.detailBudget);
  assert.equal(m._wantsCut(), false, 'coasting below 0.7 * detailBudget skips ribbon cutting');
  for (let i = 0; i < 60 && m.busy; i++) m.step();
  assert.equal(m.polys.length, 6, `continuous swirl ribbons stay unshredded (${m.polys.length} polys)`);
});

test('Wake pin-blob limiter bounds bath speed below U while flow({ jet: true }) keeps classic un-capped push', () => {
  const probe = (jet) => {
    const m = new Wake({ width: 1000, height: 700, viscosity: 30 });
    m.tile({ on: true, offset: 'halfDrop' });
    m.setFlow({ push: 10, cell: 7, friction: 0.05, coast: 40, jet });
    m.drop({ x: -180, y: 0, quantity: 6, color: '#ee5522' });
    m.runUntilIdle(15);
    m.rake({ path: [[-260, 0], [220, 0]], teeth: 1, speed: 55, D: 3.6, at: m.time });
    let maxU = 0;
    m.step();
    while (m.active.some((o) => o.kind === 'rake')) {
      m.step();
      maxU = Math.max(maxU, m.lastFlowSpeed ?? 0);
    }
    return maxU / 55;
  };
  const fixedRatio = probe(false);
  const jetRatio = probe(true);
  assert.ok(fixedRatio <= 0.90, `fixed maxU/U=${fixedRatio.toFixed(3)} must stay <= 0.90`);
  assert.ok(jetRatio > fixedRatio * 1.3, `jet maxU/U=${jetRatio.toFixed(3)} should exceed fixed=${fixedRatio.toFixed(3)}`);
});
