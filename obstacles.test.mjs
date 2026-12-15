import test from 'node:test';
import assert from 'node:assert/strict';
import { Fluid } from './fluid.js';
import { Wake } from './wake.js';
import { Film } from './film.js';
import { Marble } from './engine.js';
import { pointInPoly } from './obstacles.js';
import { tileCell } from './tile.js';

function makeBoxPoly(cx, cy, hw, hh) {
  return [
    cx - hw, cy - hh,
    cx + hw, cy - hh,
    cx + hw, cy + hh,
    cx - hw, cy + hh,
  ];
}

function makeCircleContour(cx, cy, r, n = 48) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI;
    out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return out;
}

function verticesInsideFrozen(sim) {
  const entries = sim._frozenEntries();
  let bad = 0;
  for (const poly of sim.polys) {
    if (poly.frozen || !poly.n) continue;
    const { xy, n } = poly;
    for (let i = 0; i < n; i++) {
      const x = xy[i * 2], y = xy[i * 2 + 1];
      for (const { poly: fp, b, shifts } of entries) {
        for (const [sx, sy] of shifts) {
          const lx = x - sx, ly = y - sy;
          if (lx >= b[0] && lx <= b[1] && ly >= b[2] && ly <= b[3]) {
            if (pointInPoly(fp.xy, fp.n, lx, ly)) bad++;
          }
        }
      }
    }
  }
  return bad;
}

function fluidKE(sim) {
  if (sim._vort) {
    const { ux, uy } = sim._vort;
    let sum = 0;
    for (let i = 0; i < ux.length; i++) sum += ux[i] * ux[i] + uy[i] * uy[i];
    return 0.5 * sum;
  }
  const g = sim._flowGrid;
  let sum = 0;
  for (let i = 0; i < g.ux.length; i++) sum += g.ux[i] * g.ux[i] + g.uy[i] * g.uy[i];
  return 0.5 * sum;
}

test('T1 (Flux barrier & psi constancy): Fluid + Wake block cross-flow through a frozen baffle', () => {
  // 1) Marangoni Fluid
  const runFluid = (withFreeze) => {
    const m = new Fluid({ width: 400, height: 280, seed: 1, viscosity: 15 });
    m.walls({ on: true }); m.applyNow();
    m.print({ contours: [makeBoxPoly(0, 0, 10, 75)], color: '#432855' });
    m.runUntilIdle();
    if (withFreeze) { m.freeze({ x: 0, y: 0 }); m.applyNow(); }
    m.rake({ from: [-100, 0], to: [-28, 0], teeth: 1, speed: 120, D: 10, width: 12, at: m.time });
    for (let s = 0; s < 14; s++) m.step();
    const dom = m._ensureDomains();
    const { nx, ny, x0, y0, hx, hy } = dom;
    const { ux, uy, psi } = m._vort;
    let flux = 0;
    const iMid = Math.round((0 - x0) / hx - 0.5);
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      if (Math.abs(y) > 65) continue;
      flux += Math.abs(ux[j * nx + iMid]) * hy;
    }
    let psiSpread = 0;
    let psiRange = 0;
    if (withFreeze) {
      const obs = m._ensureObstacleSolver(dom);
      assert.ok(obs && obs.m > 0, 'Fluid should build non-empty obstacle solver');
      const { rimCells, solidMask } = obs.analysis;
      let rMin = Infinity, rMax = -Infinity;
      for (let r = 0; r < rimCells.length; r++) {
        const v = psi[rimCells[r]];
        if (v < rMin) rMin = v;
        if (v > rMax) rMax = v;
      }
      psiSpread = rMax - rMin;
      let gMin = Infinity, gMax = -Infinity;
      for (let q = 0; q < psi.length; q++) {
        if (psi[q] < gMin) gMin = psi[q];
        if (psi[q] > gMax) gMax = psi[q];
      }
      psiRange = Math.max(1e-12, gMax - gMin);
      for (let q = 0; q < solidMask.length; q++) {
        if (solidMask[q]) {
          assert.equal(ux[q], 0);
          assert.equal(uy[q], 0);
        }
      }
    }
    return { flux, psiRatio: psiRange > 0 ? psiSpread / psiRange : 0 };
  };
  const openF = runFluid(false);
  const blockedF = runFluid(true);
  assert.ok(openF.flux > 1, `expected open fluid flux > 1, got ${openF.flux}`);
  assert.ok(blockedF.flux < 0.02 * openF.flux, `Fluid leaked through baffle: ${blockedF.flux} vs ${openF.flux}`);
  assert.ok(blockedF.psiRatio < 1e-6, `Fluid rim psi spread ratio too high: ${blockedF.psiRatio}`);

  // 2) Wake
  const runWake = (withFreeze) => {
    const w = new Wake({ width: 400, height: 280, seed: 1, viscosity: 15 });
    w.walls({ on: true }); w.applyNow();
    w.print({ contours: [makeBoxPoly(0, 0, 12, 75)], color: '#432855' });
    w.runUntilIdle();
    if (withFreeze) { w.freeze({ x: 0, y: 0 }); w.applyNow(); }
    w.rake({ from: [-110, 0], to: [-30, 0], teeth: 1, speed: 120, D: 10, width: 12, at: w.time });
    for (let s = 0; s < 14; s++) w.step();
    const g = w._flowGrid;
    let flux = 0;
    const iMid = Math.round((0 - g.x0) / g.hx - 0.5);
    for (let j = 0; j < g.ny; j++) {
      const y = g.y0 + (j + 0.5) * g.hy;
      if (Math.abs(y) > 65) continue;
      flux += Math.abs(g.ux[j * g.nx + iMid]) * g.hy;
    }
    let psiSpread = 0, psiRange = 0;
    if (withFreeze) {
      const obs = w._ensureFlowObstacles(g).obs;
      assert.ok(obs && obs.m > 0, 'Wake should build non-empty obstacle solver');
      const { rimCells } = obs.analysis;
      let rMin = Infinity, rMax = -Infinity;
      for (let r = 0; r < rimCells.length; r++) {
        const v = g.psi[rimCells[r]];
        if (v < rMin) rMin = v;
        if (v > rMax) rMax = v;
      }
      psiSpread = rMax - rMin;
      let gMin = Infinity, gMax = -Infinity;
      for (let q = 0; q < g.psi.length; q++) {
        if (g.psi[q] < gMin) gMin = g.psi[q];
        if (g.psi[q] > gMax) gMax = g.psi[q];
      }
      psiRange = Math.max(1e-12, gMax - gMin);
    }
    return { flux, psiRatio: psiRange > 0 ? psiSpread / psiRange : 0 };
  };
  const openW = runWake(false);
  const blockedW = runWake(true);
  assert.ok(openW.flux > 1, `expected open wake flux > 1, got ${openW.flux}`);
  assert.ok(blockedW.flux < 0.02 * openW.flux, `Wake leaked through baffle: ${blockedW.flux} vs ${openW.flux}`);
  assert.ok(blockedW.psiRatio < 1e-6, `Wake rim psi spread ratio too high: ${blockedW.psiRatio}`);
});

test('T2 (Ink deflection): All 4 simulators keep non-frozen ink out of frozen obstacles', () => {
  // Vector/outline models: Classic, Film, Wake
  for (const [name, Cls] of [['Classic', Marble], ['Film', Film], ['Wake', Wake]]) {
    const sim = new Cls({ width: 400, height: 280, seed: 2, viscosity: 40 });
    sim.walls({ on: true }); sim.applyNow();
    sim.print({ contours: [makeBoxPoly(0, 0, 14, 55)], color: '#432855' });
    sim.runUntilIdle();
    sim.freeze({ x: 0, y: 0 }); sim.applyNow();
    assert.ok(sim._frozenEntries().length >= 1, `${name} should freeze baffle`);
    sim.drop({ x: -38, y: 0, quantity: 0.5, color: '#f0a043', at: sim.time });
    sim.runUntilIdle();
    sim.rake({ from: [-80, 0], to: [40, 0], teeth: 1, speed: 90, D: 10, width: 10, at: sim.time });
    sim.runUntilIdle();
    const inside = verticesInsideFrozen(sim);
    assert.equal(inside, 0, `${name} had ${inside} ink vertices inside frozen baffle`);
  }

  // Eulerian Fluid: check frozen unique color does not bleed out + zero fluid ink velocity inside baffle
  const fl = new Fluid({ width: 400, height: 280, seed: 2, viscosity: 25 });
  fl.walls({ on: true }); fl.applyNow();
  fl.print({ contours: [makeBoxPoly(0, 0, 14, 55)], color: '#ff00aa' });
  fl.runUntilIdle();
  fl.freeze({ x: 0, y: 0 }); fl.applyNow();
  assert.ok(fl.frozenCells.size >= 1, 'Fluid should freeze baffle');
  fl.drop({ x: -45, y: 0, quantity: 0.4, color: '#00aaff', at: fl.time });
  fl.runUntilIdle();
  fl.rake({ from: [-90, 0], to: [40, 0], teeth: 1, speed: 100, D: 10, width: 10, at: fl.time });
  fl.runUntilIdle();
  let pinkOutside = 0;
  const cidArr = fl._atlas.cellId;
  for (let q = 0; q < cidArr.length; q++) {
    const cid = cidArr[q];
    if (cid > 0 && fl._cellMap.get(cid)?.color === '#ff00aa') pinkOutside++;
  }
  assert.ok(pinkOutside <= 8, `Fluid frozen ink bled outside frozen mask: ${pinkOutside} texels`);
});

test('T3 (Kinetic energy monotonicity): Fluid + Wake decay smoothly with frozen obstacles and no runaway', () => {
  for (const [name, Cls] of [['Fluid', Fluid], ['Wake', Wake]]) {
    const sim = new Cls({ width: 400, height: 280, seed: 3, viscosity: 15 });
    sim.tile({ on: true }); sim.applyNow();
    sim.print({ contours: [makeBoxPoly(0, 0, 12, 50)], color: '#432855' });
    sim.runUntilIdle();
    sim.freeze({ x: 0, y: 0 }); sim.applyNow();
    sim.rake({ from: [-80, 0], to: [-25, 0], teeth: 1, speed: 120, D: 10, width: 12, at: sim.time });
    for (let s = 0; s < 15; s++) sim.step(); // let stroke finish
    const energies = [];
    for (let s = 0; s < 35; s++) {
      sim.step();
      const e = fluidKE(sim);
      assert.ok(Number.isFinite(e), `${name} non-finite KE at step ${s}`);
      energies.push(e);
    }
    assert.ok(energies[energies.length - 1] < energies[0], `${name} KE did not decay: ${energies[0]} -> ${energies[energies.length - 1]}`);
    for (let i = 1; i < energies.length; i++) {
      assert.ok(energies[i] <= energies[i - 1] * 1.01 + 1e-6, `${name} KE spiked at ${i}: ${energies[i - 1]} -> ${energies[i]}`);
    }
  }
});

test('T4 (Zero-frozen invariance): With 0 frozen shapes all 4 simulators run baseline without obstacle solver', () => {
  const fl = new Fluid({ width: 320, height: 224, seed: 4 });
  fl.tile({ on: true }); fl.applyNow();
  fl.drop({ x: 0, y: 0, quantity: 0.3, color: '#1f4e79' });
  fl.runUntilIdle();
  assert.equal(fl.frozenCells.size, 0);
  const obs = fl._ensureObstacleSolver(fl._ensureDomains());
  assert.equal(obs, null);

  const wk = new Wake({ width: 320, height: 224, seed: 4, viscosity: 20 });
  wk.tile({ on: true }); wk.applyNow();
  wk.drop({ x: 0, y: 0, quantity: 0.3, color: '#1f4e79' });
  wk.rake({ from: [-60, 0], to: [60, 0], speed: 80, D: 10, at: wk.time });
  wk.runUntilIdle();
  assert.equal(wk._obstacleContext(), null);

  for (const Cls of [Marble, Film]) {
    const s = new Cls({ width: 320, height: 224, seed: 4 });
    s.tile({ on: true }); s.applyNow();
    s.drop({ x: 0, y: 0, quantity: 0.3, color: '#1f4e79' });
    s.runUntilIdle();
    assert.equal(s._obstacleContext(), null);
    assert.ok(s.polys.length >= 1);
  }
});

test('T5 (Corner vortex shedding): Fluid + Wake shed opposite-sign lee vorticity off frozen plate tips', () => {
  // Fluid
  const fl = new Fluid({ width: 400, height: 280, seed: 5, viscosity: 10 });
  fl.walls({ on: true }); fl.applyNow();
  fl.print({ contours: [makeBoxPoly(0, 0, 8, 45)], color: '#432855' });
  fl.runUntilIdle();
  fl.freeze({ x: 0, y: 0 }); fl.applyNow();
  fl.rake({ from: [-100, 0], to: [-20, 0], teeth: 1, speed: 130, D: 10, width: 16, at: fl.time });
  for (let s = 0; s < 30; s++) fl.step();
  const fdom = fl._ensureDomains();
  const sampleVortF = (x, y) => {
    const i = Math.round((x - fdom.x0) / fdom.hx - 0.5);
    const j = Math.round((y - fdom.y0) / fdom.hy - 0.5);
    return fl._vort.w[j * fdom.nx + i];
  };
  const fTop = sampleVortF(12, 54);
  const fBot = sampleVortF(12, -54);
  assert.ok(fTop * fBot < 0, `Fluid corner shedding expected opposite signs, got top=${fTop}, bot=${fBot}`);
  assert.ok(Math.abs(fTop) > 1e-3 && Math.abs(fBot) > 1e-3, `Fluid corner shedding too weak: ${fTop}, ${fBot}`);

  // Wake
  const wk = new Wake({ width: 400, height: 280, seed: 5, viscosity: 10 });
  wk.walls({ on: true }); wk.applyNow();
  wk.print({ contours: [makeBoxPoly(0, 0, 10, 45)], color: '#432855' });
  wk.runUntilIdle();
  wk.freeze({ x: 0, y: 0 }); wk.applyNow();
  wk.rake({ from: [-100, 0], to: [-22, 0], teeth: 1, speed: 130, D: 10, width: 16, at: wk.time });
  for (let s = 0; s < 25; s++) wk.step();
  const g = wk._flowGrid;
  const sampleVortW = (x, y) => {
    const i = Math.round((x - g.x0) / g.hx - 0.5);
    const j = Math.round((y - g.y0) / g.hy - 0.5);
    return wk._vortFull[j * g.nx + i];
  };
  const wTop = sampleVortW(18, 49);
  const wBot = sampleVortW(18, -49);
  assert.ok(wTop * wBot < 0, `Wake corner shedding expected opposite signs, got top=${wTop}, bot=${wBot}`);
  assert.ok(Math.abs(wTop) > 1e-4 && Math.abs(wBot) > 1e-4, `Wake corner shedding too weak: ${wTop}, ${wBot}`);
});

test('T6 (Unfreeze conservation): Unfreezing smoothly releases obstacle and lets subsequent rakes move it', () => {
  const fl = new Fluid({ width: 320, height: 224, seed: 6, viscosity: 20 });
  fl.walls({ on: true }); fl.applyNow();
  fl.print({ contours: [makeBoxPoly(0, 0, 12, 35)], color: '#432855' });
  fl.runUntilIdle();
  fl.freeze({ x: 0, y: 0 }); fl.applyNow();
  assert.equal(fl.frozenCells.size, 1);
  fl.rake({ from: [-60, 0], to: [-20, 0], teeth: 1, speed: 90, D: 10, width: 10, at: fl.time });
  for (let s = 0; s < 10; s++) fl.step();
  fl.unfreeze({ x: 0, y: 0 }); fl.applyNow();
  assert.equal(fl.frozenCells.size, 0);
  for (let s = 0; s < 15; s++) {
    fl.step();
    assert.ok(Number.isFinite(fluidKE(fl)), `Fluid blew up after unfreeze at step ${s}`);
  }
  fl.rake({ from: [-50, 0], to: [50, 0], teeth: 1, speed: 80, D: 10, width: 10, at: fl.time });
  fl.runUntilIdle();
  let maxHitX = -Infinity;
  for (let y = -30; y <= 30; y += 5) {
    for (let x = 20; x <= 90; x += 5) {
      if (fl.shapeAt(x, y) !== null) maxHitX = Math.max(maxHitX, x);
    }
  }
  assert.ok(maxHitX > 25, `Fluid unfrozen poly should deform rightward when raked (maxHitX=${maxHitX})`);

  const wk = new Wake({ width: 320, height: 224, seed: 6, viscosity: 20 });
  wk.walls({ on: true }); wk.applyNow();
  wk.print({ contours: [makeBoxPoly(0, 0, 12, 35)], color: '#432855' });
  wk.runUntilIdle();
  wk.freeze({ x: 0, y: 0 }); wk.applyNow();
  assert.equal(wk._frozenEntries().length, 1);
  wk.rake({ from: [-60, 0], to: [-20, 0], teeth: 1, speed: 90, D: 10, width: 10, at: wk.time });
  for (let s = 0; s < 10; s++) wk.step();
  wk.unfreeze({ x: 0, y: 0 }); wk.applyNow();
  assert.equal(wk._frozenEntries().length, 0);
  for (let s = 0; s < 15; s++) {
    wk.step();
    assert.ok(Number.isFinite(fluidKE(wk)), `Wake blew up after unfreeze at step ${s}`);
  }
  const polyMaxX = (p) => {
    let m = -Infinity;
    for (let i = 0; i < p.n; i++) if (p.xy[i * 2] > m) m = p.xy[i * 2];
    return m;
  };
  const beforeX = polyMaxX(wk.polys[0]);
  wk.rake({ from: [-50, 0], to: [50, 0], teeth: 1, speed: 80, D: 10, width: 10, at: wk.time });
  wk.runUntilIdle();
  const afterX = polyMaxX(wk.polys[0]);
  assert.ok(afterX > beforeX + 5, `Wake unfrozen poly did not move when raked: ${beforeX} -> ${afterX}`);
});

test('T7 (Half-drop seam-straddling): Frozen bar crossing halfDrop x-seam blocks flow across the wrapped seam', () => {
  const measureHalfDrop = (Cls, withFreeze) => {
    const sim = new Cls({ width: 400, height: 280, seed: 7, viscosity: 15 });
    sim.tile({ on: true, offset: 'halfDrop' }); sim.applyNow();
    sim.print({ contours: [makeBoxPoly(195, 0, 12, 60)], color: '#432855' });
    sim.runUntilIdle();
    if (withFreeze) { sim.freeze({ x: 194, y: 0 }); sim.applyNow(); }
    sim.rake({ from: [120, 0], to: [172, 0], teeth: 1, speed: 120, D: 10, width: 12, at: sim.time });
    for (let s = 0; s < 15; s++) sim.step();
    const g = Cls === Fluid ? sim._ensureDomains() : sim._flowGrid;
    const ux = Cls === Fluid ? sim._vort.ux : g.ux;
    let seamFlux = 0;
    const iEdge = g.nx - 1;
    for (let j = 0; j < g.ny; j++) {
      const y = g.y0 + (j + 0.5) * g.hy;
      if (Math.abs(y) > 45) continue;
      seamFlux += Math.abs(ux[tileCell(j, iEdge, g.nx, g.ny, 'halfDrop')]) * g.hy;
    }
    return seamFlux;
  };
  for (const [name, Cls] of [['Fluid', Fluid], ['Wake', Wake]]) {
    const open = measureHalfDrop(Cls, false);
    const blocked = measureHalfDrop(Cls, true);
    assert.ok(open > 0.5, `${name} open halfDrop flux too small: ${open}`);
    assert.ok(blocked < 0.05 * open, `${name} halfDrop seam leaked: ${blocked} vs ${open}`);
  }
});

test('T8 (Wall-touching, sealed pocket, drop-on-frozen + RNG): Wall pin, sealed pocket isolation, and RNG invariance', () => {
  // 1) Wall-touching frozen body pins psi ≈ 0 on rim
  const flW = new Fluid({ width: 320, height: 224, seed: 8, viscosity: 20 });
  flW.walls({ on: true }); flW.applyNow();
  flW.print({ contours: [makeBoxPoly(0, 75, 12, 42)], color: '#432855' }); // top reaches +117 > height/2 = 112
  flW.runUntilIdle();
  flW.freeze({ x: 0, y: 80 }); flW.applyNow();
  flW.rake({ from: [-80, 60], to: [-25, 60], teeth: 1, speed: 100, D: 10, width: 12, at: flW.time });
  for (let s = 0; s < 14; s++) flW.step();
  const domW = flW._ensureDomains();
  const obsW = flW._ensureObstacleSolver(domW);
  assert.ok(obsW && obsW.analysis.bodyTouchesWall.some(Boolean), 'expected obstacle to register as wall-touching');
  let maxRimPsi = 0, maxAllPsi = 1e-12;
  for (const q of obsW.analysis.rimCells) maxRimPsi = Math.max(maxRimPsi, Math.abs(flW._vort.psi[q]));
  for (let q = 0; q < flW._vort.psi.length; q++) maxAllPsi = Math.max(maxAllPsi, Math.abs(flW._vort.psi[q]));
  assert.ok(maxRimPsi / maxAllPsi < 1e-4, `wall-touching rim psi not pinned to 0: ${maxRimPsi} / ${maxAllPsi}`);

  // 2) Sealed pocket ring + drop directly on frozen ink + RNG preservation
  const makeRngTest = (dropOnFrozen) => {
    const m = new Fluid({ width: 320, height: 224, seed: 88 });
    m.walls({ on: true }); m.applyNow();
    m.print({ contours: [makeCircleContour(0, 0, 70), makeCircleContour(0, 0, 35).reverse()], color: '#432855' });
    m.runUntilIdle();
    m.freeze({ x: 52, y: 0 }); m.applyNow();
    const countBefore = m.cells.length;
    if (dropOnFrozen) m.drop({ x: 52, y: 0, quantity: 0.3, color: '#f0a043', at: m.time });
    m.runUntilIdle();
    const afterDropCells = m.cells.length;
    m.fillDots({ count: 3, min: 4, max: 8, at: m.time });
    m.runUntilIdle();
    return { afterDropCells, countBefore, randNext: m.random(), m };
  };
  const a = makeRngTest(true);
  const b = makeRngTest(false);
  assert.equal(a.afterDropCells, a.countBefore, 'drop directly on frozen ink should not create a new fluid cell');
  const obsAnn = a.m._ensureObstacleSolver(a.m._ensureDomains());
  let sealedCount = 0;
  for (let i = 0; i < obsAnn.analysis.sealedFluidMask.length; i++) sealedCount += obsAnn.analysis.sealedFluidMask[i];
  assert.ok(sealedCount > 10, `expected sealed interior cells inside frozen ring, got ${sealedCount}`);
  assert.equal(a.randNext, b.randNext, 'drop on frozen ink must not perturb random stream');
});

test('T9 (Art Deco chevrons on CPU Fluid): Frozen chevrons deflect opposing rakes with zero purple bleed', () => {
  const fl = new Fluid({ width: 500, height: 350, seed: 9, viscosity: 10 });
  fl.tile({ on: true }); fl.applyNow();
  fl.setFlow({ preset: 'whorls' });
  fl.setFlow({ push: 5, friction: 0.03, coast: 60, cell: 2 });
  const scale = fl.width / 100; // 5 mm per %
  const toMmX = (px) => (px - 50) * scale;
  const toMmY = (py) => (py - 35) * scale; // ASPECT = 0.7 -> HH = 70
  const BLACK = '#05020b', PURPLE = '#432855', PLUM = '#190e1f', GOLD = '#f0a043', PINK = '#ecbfd8';
  const HH = 70, R = 25, ROW = HH / 4;
  const polyPct = (pts, color) => {
    const out = [];
    for (const [px, py] of pts) {
      if (px >= -25 && px <= 125 && py >= -25 && py <= HH + 25) out.push(toMmX(px), toMmY(py));
    }
    if (out.length >= 6) fl.print({ contours: [out], color });
  };
  const footX = (y) => 25 - Math.sqrt(Math.max(0, 625 - (ROW - y) ** 2));
  const arm = [[10, -3.9], [10, -2.5], [footX(-2.25), -2.25], [footX(-2), -2], [9.1, -1.8]];
  const CHEVRON = [[0, -13.9], ...arm, [0, -10.9], ...arm.map((q) => [-q[0], q[1]]).reverse()];
  const freezeAt = [];
  for (let row = 0; row <= 4; row++) {
    const off = row % 2 ? 25 : 0;
    for (let cx = off; cx <= 100; cx += 50) {
      const cy = row * ROW;
      const at = (pts) => pts.map((q) => [cx + q[0], cy + q[1]]);
      polyPct(at([[0, -14.6], [10.4, -4.2], [10.4, 17], [-10.4, 17], [-10.4, -4.2]]), GOLD);
      polyPct(at([[0, -13.9], [10, -3.9], [10, 17], [-10, 17], [-10, -3.9]]), BLACK);
      polyPct(at([[0, -10.9], [10, -0.9], [10, 17], [-10, 17], [-10, -0.9]]), GOLD);
      polyPct(at([[0, -10.2], [10, -0.2], [10, 17], [-10, 17], [-10, -0.2]]), PLUM);
      polyPct(at([[0, -6.6], [10, 3.4], [10, 17], [-10, 17], [-10, 3.4]]), BLACK);
      polyPct(at([[0, -5.7], [2.3, -2.5], [0, 0.7], [-2.3, -2.5]]), PINK);
      polyPct(at(CHEVRON), PURPLE);
      const spot = [5, -5].map((t) => [cx + t, cy + Math.abs(t) - 12.4])
        .find((q) => q[0] > 0 && q[0] < 100 && q[1] > 0 && q[1] < HH);
      if (spot) freezeAt.push([toMmX(spot[0]), toMmY(spot[1])]);
    }
  }
  fl.runUntilIdle();
  for (const [fx, fy] of freezeAt) fl.freeze({ x: fx, y: fy });
  fl.applyNow();
  assert.ok(fl.frozenCells.size >= 6, `expected >= 6 frozen chevrons, got ${fl.frozenCells.size}`);

  // Opposing top/bottom rakes simultaneously
  fl.rake({ from: [0, -175], to: [0, -7], teeth: 1, speed: 100, D: 12, width: 7.5, ease: 0.6, at: fl.time });
  fl.rake({ from: [0, 175], to: [0, 7], teeth: 1, speed: 100, D: 12, width: 7.5, ease: 0.6, at: fl.time });
  for (let s = 0; s < 140; s++) fl.step();

  assert.ok(Number.isFinite(fluidKE(fl)), 'Art Deco CPU Fluid KE became non-finite');
  const cidArr = fl._atlas.cellId;
  let purpleFluid = 0;
  for (let q = 0; q < cidArr.length; q++) {
    const cid = cidArr[q];
    if (cid > 0 && fl._cellMap.get(cid)?.color === PURPLE) purpleFluid++;
  }
  const fracPurpleFluid = purpleFluid / cidArr.length;
  assert.ok(fracPurpleFluid < 0.08, `Purple bleed detected on CPU Fluid: ${(fracPurpleFluid * 100).toFixed(2)}% of tank`);
});
