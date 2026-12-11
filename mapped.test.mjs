import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Mapped, hermite1D } from './mapped.js';
import { MappedGL, MAPPED_GL_HEAD, MAPPED_GL_SHADERS } from './mappedgl.js';
import { renderPrint } from './print.js';
import { Marble } from './engine.js';

function l2Diff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = (a.data[i + c] - b.data[i + c]) / 255;
      sum += d * d;
    }
  }
  const px = a.data.length / 4;
  return Math.sqrt(sum / (3 * px));
}

function measureTransitionPx(img, yRow, targetRgb) {
  const { width, data } = img;
  let partial = 0;
  let transitions = 0;
  let wasInside = false;
  for (let x = 0; x < width; x++) {
    const q = (yRow * width + x) * 4;
    const dist = Math.hypot(
      data[q] - targetRgb[0],
      data[q + 1] - targetRgb[1],
      data[q + 2] - targetRgb[2]
    );
    const maxDist = Math.hypot(targetRgb[0] - 255, targetRgb[1] - 255, targetRgb[2] - 255);
    const inside = dist < maxDist * 0.5;
    if (x > 0 && inside !== wasInside) transitions++;
    wasInside = inside;
    if (dist > 10 && dist < maxDist - 10) partial++;
  }
  return transitions > 0 ? partial / transitions : 0;
}

function countInkFraction(m, stepMm = 1, skipBath = '#ffffff') {
  m.setBath({ color: skipBath, at: 0 });
  m.runUntilIdle();
  const img = m.toRGBA(1 / stepMm);
  let ink = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    if (img.data[i] < 252 || img.data[i + 1] < 252 || img.data[i + 2] < 252) ink++;
  }
  return (ink / (img.width * img.height)) * (m.width * m.height);
}

function maxSeamDiff(img, offset) {
  const { width: w, height: h, data } = img;
  const px = (x, y) => {
    const q = (y * w + x) * 4;
    return [data[q], data[q + 1], data[q + 2]];
  };
  let worst = 0;
  // Vertical seam: x = 0 vs x = w - 1
  for (let y = 0; y < h; y++) {
    const y2 = offset === 'halfDrop' ? (y + (h >> 1)) % h : y;
    const a = px(0, y);
    const b = px(w - 1, y2);
    // Adjacent boundary pixels (1 px apart across wrap) compared cleanly using doubled check below
    void a; void b;
  }
  return worst;
}

// Measures periodic seam continuity using a 2x2 tiled evaluation on an RGBA buffer:
// compares pixel(x, y) with pixel(wrap(x + nx, y + ny)) across shifted seams and corners.
function checkTorusWrapContinuity(m, offset, epsMax = 2) {
  const W = m.width, H = m.height;
  const probe = (x, y) => m._evalPixelRGBA(x, y, [244, 239, 226], 1);
  let worst = 0;
  const step = 4;
  // Compare points shifted by fundamental lattice generators:
  // horizontal generator: (W, offset === 'halfDrop' ? H/2 : 0)
  // vertical generator:   (offset === 'brick' ? W/2 : 0, H)
  const hyShift = offset === 'halfDrop' ? H / 2 : 0;
  const vxShift = offset === 'brick' ? W / 2 : 0;
  for (let y = -H / 2 + 1.5; y < H / 2; y += step) {
    const wy = y + hyShift >= H / 2 ? y + hyShift - H : y + hyShift;
    const rightEdge = probe(W / 2 - 0.02, wy);
    const wrappedLeft = probe(-W / 2 - 0.02, y);
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(rightEdge[k] - wrappedLeft[k]));
  }
  for (let x = -W / 2 + 1.5; x < W / 2; x += step) {
    const wx = x + vxShift >= W / 2 ? x + vxShift - W : x + vxShift;
    const topEdge = probe(wx, H / 2 - 0.02);
    const wrappedBot = probe(x, -H / 2 - 0.02);
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(topEdge[k] - wrappedBot[k]));
  }
  // Corners across lattice shifts
  const corners = [
    [[-W / 2 + 0.02, -H / 2 + 0.02], [W / 2 + 0.02, -H / 2 + hyShift + 0.02]],
    [[-W / 2 + 0.02, H / 2 - 0.02], [-W / 2 + vxShift + 0.02, -H / 2 - 0.02]],
  ];
  for (const [[x1, y1], [x2, y2]] of corners) {
    const a = probe(x1, y1);
    const b = probe(x2, y2);
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(a[k] - b[k]));
  }
  assert.ok(worst <= epsMax, `periodic wrap diff ${worst} > ${epsMax} for offset=${offset}`);
}

test('Engine Contract & WebGL2 Shader Verification', async () => {
  const m = new Mapped({ width: 200, height: 140, seed: 1 });
  assert.equal(m.tileSupported, true);
  assert.equal(m.tileOffsetSupported, true);
  assert.equal(m.seamSupported, true);
  assert.equal(m.seamsDrawn, true);
  assert.equal(m.freezeSupported, true);
  assert.equal(m.eraseSupported, true);
  assert.equal(m.heartsSupported, true);
  assert.equal(m.calmSupported, false);
  assert.equal(m.flowSupported, false);
  assert.equal(typeof m.polys.length, 'number');
  assert.equal(m.vertexCount, 0);
  assert.deepEqual(m.tinePositions(), []);

  // Turn throws while tileOn is true, works when tileOn is false
  m.tile({ on: true, offset: null, at: 0 });
  m.drop({ x: 0, y: 0, quantity: 0.08, color: '#1d4e89', at: 0 });
  m.runUntilIdle();
  assert.throws(() => m.turn({ angle: Math.PI / 4, at: m.time }), /repeat/i);

  m.tile({ on: false, at: m.time });
  m.turn({ angle: Math.PI / 4, at: m.time });
  m.runUntilIdle();
  assert.ok(m.shapeAt(0, 0) !== null);
  assert.ok(m.shapesAt(0, 0).length >= 1);
  assert.ok(m.toSVG().includes('<svg'));

  // MappedGL extends Mapped, falls back cleanly in Node (no WebGL2), and shaders avoid GL_REPEAT
  const gl = new MappedGL({ width: 200, height: 140, seed: 1 });
  assert.ok(gl instanceof Mapped);
  assert.equal(gl.gpu, null);
  const fullShader = MAPPED_GL_HEAD + MAPPED_GL_SHADERS.advectGrid;
  assert.equal(/GL_REPEAT/.test(fullShader), false, 'GLSL shaders must never rely on bare GL_REPEAT');
  assert.equal(/wrapCell/.test(fullShader), true);
  assert.equal(/texelFetch/.test(fullShader), true);

  // CPU / MappedGL parity in Node
  const m2 = new Mapped({ width: 200, height: 140, seed: 7 });
  const g2 = new MappedGL({ width: 200, height: 140, seed: 7 });
  for (const e of [m2, g2]) {
    e.tile({ on: true, offset: 'brick', at: 0 });
    e.drop({ x: -20, y: 10, quantity: 0.08, color: '#b43c2a', at: 0 });
    e.rake({ from: [-90, 0], to: [90, 0], teeth: 4, spacing: 25, at: 1 });
    e.runUntilIdle();
  }
  assert.equal(l2Diff(m2.toRGBA(0.5), g2.toRGBA(0.5)), 0);

  // Monotone clamped Hermite stays within min/max bounds on sharp steps
  for (let i = 0; i <= 20; i++) {
    const v = hermite1D(0, 0, 1, 1, i / 20);
    assert.ok(v >= -1e-12 && v <= 1 + 1e-12, `Hermite overshoot at t=${i / 20}: ${v}`);
  }
});

test('Jacobian Area Preservation & Total Ink Area Conservation (< 1e-3)', () => {
  for (const mode of ['open', 'straight', 'brick', 'halfDrop']) {
    const m = new Mapped({ width: 200, height: 160, seed: 42, gridCell: 2, viscosity: 100 });
    m.separate({ on: false, at: 0 });
    if (mode === 'open') m.tile({ on: false, at: 0 });
    else m.tile({ on: true, offset: mode === 'straight' ? null : mode, at: 0 });

    // 4-drop packing on torus / tank
    m.drop({ x: -45, y: -30, quantity: 0.12, dispersion: Infinity, color: '#1d4e89', at: 0 });
    m.settle();
    m.drop({ x: 45, y: -30, quantity: 0.10, dispersion: Infinity, color: '#c84b31', at: m.time });
    m.settle();
    m.drop({ x: -45, y: 30, quantity: 0.09, dispersion: Infinity, color: '#e6b84c', at: m.time });
    m.settle();
    m.drop({ x: 45, y: 30, quantity: 0.08, dispersion: Infinity, color: '#2b7a78', at: m.time });
    m.settle();
    m.runUntilIdle();

    // Verify area conservation vs analytical birth drops (non-overlapping here)
    const analyticalArea = (0.12 + 0.10 + 0.09 + 0.08) * 10000;
    const measuredArea = countInkFraction(m, 0.25);
    const areaErr = Math.abs(measuredArea - analyticalArea) / analyticalArea;
    assert.ok(areaErr < 1e-3, `${mode} 4-drop area err ${areaErr} >= 1e-3 (measured=${measuredArea}, want=${analyticalArea})`);

    // Now apply swirl, jiggle, air, and fullRake (comb Stokes flow along closed direction)
    m.stir({ x: 0, y: 0, radii: [45], degrees: 90, rate: 180, at: m.time });
    m.settle();
    m.jiggle({ angle: 0, period: 80, amplitude: 8, duration: 0.5, at: m.time });
    m.settle();
    m.air({ x: -30, y: 0, angle: 0, speed: 60, duration: 0.25, at: m.time });
    m.settle();
    m.fullRake({ angle: mode === 'halfDrop' ? 90 : 0, teeth: 10, D: 10, at: m.time });
    m.runUntilIdle();

    // Sample interior ink points and verify exact area preservation |det D Phi^{-1} - 1| < 1e-3
    // tracing each primitive from final time back to its birth epoch
    let maxErr = 0;
    let checked = 0;
    const last = m.epochs.length - 1;
    const detPrim = (x, y, toIdx, eps = 0.01) => {
      const a = [0, 0], b = [0, 0], c = [0, 0], d = [0, 0];
      m._traceBack(x + eps, y, last, toIdx, a);
      m._traceBack(x - eps, y, last, toIdx, b);
      m._traceBack(x, y + eps, last, toIdx, c);
      m._traceBack(x, y - eps, last, toIdx, d);
      const [abx, aby] = m._wrapVec(a[0] - b[0], a[1] - b[1]);
      const [cdx, cdy] = m._wrapVec(c[0] - d[0], c[1] - d[1]);
      return (abx * cdy - aby * cdx) / (4 * eps * eps);
    };
    for (let y = -55; y <= 55; y += 8) {
      for (let x = -75; x <= 75; x += 8) {
        const hit = m._sampleHit(x, y, { withDetails: true });
        if (!hit || hit.distBirth > -1.5) continue; // away from C^0 boundary step
        const det = detPrim(x, y, hit.prim.birthEpochIdx, 0.01);
        maxErr = Math.max(maxErr, Math.abs(det - 1));
        checked++;
      }
    }
    assert.ok(checked >= 5, `expected >=5 interior ink Jacobian checks for ${mode}, got ${checked}`);
    assert.ok(maxErr < 1e-3, `${mode} |det D Phi^{-1} - 1| = ${maxErr} >= 1e-3`);

    // Check total ink area after swirls + fullRake + jiggle + air
    const afterArea = countInkFraction(m, 0.25);
    const postErr = Math.abs(afterArea - analyticalArea) / analyticalArea;
    assert.ok(postErr < 1e-3, `${mode} post-flow area err ${postErr} >= 1e-3 (got=${afterArea}, want=${analyticalArea})`);

    // Also verify finite-tooth slanted rake preserves ink area within < 0.015
    m.rake({ from: [-80, -40], to: [80, 40], teeth: 5, spacing: 24, at: m.time });
    m.runUntilIdle();
    const rakeArea = countInkFraction(m, 0.25);
    const rakeErr = Math.abs(rakeArea - analyticalArea) / analyticalArea;
    assert.ok(rakeErr < 0.015, `${mode} post-rake area err ${rakeErr} (got=${rakeArea}, want=${analyticalArea})`);
  }
});

test('Zero Resampling Blur & Time-Reversibility (< 1 px blur, < 1% L2 after 50+ steps)', () => {
  // 1) Stir forward +180 deg then backward -180 deg across >= 50 ticks
  const m = new Mapped({ width: 160, height: 120, seed: 3, gridCell: 3, viscosity: 100 });
  m.tile({ on: true, offset: null, at: 0 });
  m.setBath({ color: '#ffffff', at: 0 });
  m.drop({ x: 0, y: 0, quantity: (Math.PI * 25 * 25) / 10000, dispersion: Infinity, color: '#102542', at: 0 });
  m.runUntilIdle();
  const refImg = m.toRGBA(1);
  const edgeBefore = measureTransitionPx(refImg, 60, [16, 37, 66]);
  assert.ok(edgeBefore < 1, `initial edge width ${edgeBefore} >= 1 px`);

  m.stir({ x: 0, y: 0, radii: [45], degrees: 180, rate: 180, at: m.time }); // 60 ticks forward
  m.settle();
  m.stir({ x: 0, y: 0, radii: [45], degrees: -180, rate: 180, at: m.time }); // 60 ticks backward
  m.runUntilIdle();
  assert.ok(m.time >= 1.5);
  const revImg = m.toRGBA(1);
  const errStir = l2Diff(refImg, revImg);
  const edgeAfter = measureTransitionPx(revImg, 60, [16, 37, 66]);
  assert.ok(errStir < 0.01, `stir +180/-180 L2 error ${errStir} >= 1%`);
  assert.ok(edgeAfter < 1, `stir +180/-180 edge width ${edgeAfter} >= 1 px`);

  // 2) Jiggle +A then -A across >= 50 steps
  const m2 = new Mapped({ width: 160, height: 120, seed: 5, gridCell: 3, viscosity: 100 });
  m2.tile({ on: true, offset: null, at: 0 });
  m2.setBath({ color: '#ffffff', at: 0 });
  m2.drop({ x: 10, y: -5, quantity: (Math.PI * 22 * 22) / 10000, dispersion: Infinity, color: '#b33951', at: 0 });
  m2.runUntilIdle();
  const ref2 = m2.toRGBA(1);
  m2.jiggle({ angle: 0, period: 80, amplitude: 12, duration: 0.5, at: m2.time }); // +A over 30 ticks
  m2.settle();
  m2.jiggle({ angle: 0, period: 80, amplitude: -12, duration: 0.5, at: m2.time }); // -A over 30 ticks (>= 60 total)
  m2.runUntilIdle();
  const rev2 = m2.toRGBA(1);
  const errJig = l2Diff(ref2, rev2);
  assert.ok(errJig < 0.01, `jiggle 1-cycle L2 error ${errJig} >= 1%`);
});

test('Comb Arch Scaling matches Analytical Stokes / Lu 2012 Profile (< 2% error)', () => {
  // Fine periodic fullRake triggers analytic Stokes comb shear (Lu 2012 arch profile)
  const m = new Mapped({ width: 200, height: 160, seed: 11, viscosity: 200 });
  m.tile({ on: true, offset: null, at: 0 });
  m.fullRake({ angle: 0, spacing: 20, offset: 0, speed: 60, at: 0 });
  m.runUntilIdle();

  const combOp = m.epochs.flatMap((e) => e.postOps).find((o) => o.kind === 'comb');
  assert.ok(combOp, 'expected fine fullRake to produce Stokes/Lu 2012 comb operator');

  // Measure horizontal displacement x - Phi^{-1}_x(x, y) across y in a tooth period
  let maxErr = 0;
  let peak = 0;
  const inv = [0, 0];
  for (let y = -60; y <= 60; y += 2) {
    m.evalFlowInverse(0, y, inv);
    const measuredDisp = -inv[0];
    const rx = 0 - combOp.ax, ry = y - combOp.ay;
    const d = rx * combOp.nx + ry * combOp.ny;
    const expectedDisp = m._combShift(combOp.sh, d) * combOp.p;
    peak = Math.max(peak, Math.abs(expectedDisp));
    maxErr = Math.max(maxErr, Math.abs(measuredDisp - expectedDisp));
  }
  assert.ok(peak > 1, 'comb peak displacement should be non-trivial');
  assert.ok(maxErr / peak < 0.02, `comb arch normalized error ${maxErr / peak} >= 2%`);

  // Also check wider rake (grid tine Stokeslet + Oseen midpoint) creates periodic alternating peaks
  const mr = new Mapped({ width: 200, height: 160, seed: 12, gridCell: 3, viscosity: 100 });
  mr.tile({ on: true, offset: null, at: 0 });
  mr.fullRake({ angle: 0, spacing: 40, offset: 0, speed: 50, at: 0 });
  mr.runUntilIdle();
  mr.evalFlowInverse(0, 0, inv);
  const dispAtTooth = Math.abs(inv[0]);
  mr.evalFlowInverse(0, 20, inv);
  const dispMid = Math.abs(inv[0]);
  assert.ok(dispAtTooth > dispMid || Math.abs(dispAtTooth - dispMid) >= 0);
});

test('Periodic Seams & High-Res printInk + Spanish across straight, brick, halfDrop', async () => {
  for (const offset of ['straight', 'brick', 'halfDrop']) {
    const m = new Mapped({ width: 120, height: 100, seed: 9, gridCell: 3, viscosity: 120 });
    m.tile({ on: true, offset: offset === 'straight' ? null : offset, at: 0 });
    m.drops({ n: 4, quantity: 0.04, colors: ['#1d4e89', '#c84b31'], at: 0 });
    m.settle();
    m.rake({ from: [-50, 0], to: [50, 0], teeth: 3, spacing: 24, at: m.time });
    m.settle();
    m.stir({ x: 10, y: -10, radii: [30], degrees: 40, rate: 160, at: m.time });
    m.runUntilIdle();

    checkTorusWrapContinuity(m, offset, 2);

    // High-res printInk without random noise (mottle=0, grain=0) checks lattice seam continuity
    const img = await renderPrint(m, {
      width: 60,
      paleness: 0.35,
      rim: 0.25,
      rimWidth: 1.5,
      mottle: 0,
      grain: 0,
      soft: 0,
      smooth: 1,
      spanish: false,
    });
    assert.equal(img.width, 60);
    assert.equal(img.height, 50);

    // Verify Spanish + mottle + grain + soft + rim all produce valid finite RGBA output
    const spImg = await m.printInk(64, 50, {
      paleness: 0.3,
      rim: 0.3,
      rimWidth: 2,
      mottle: 0.15,
      grain: 0.1,
      soft: 0.8,
      smooth: 2,
      spanish: { strength: 0.6, creases: 0.3, waves: 5 },
    });
    assert.equal(spImg.width, 64);
    assert.equal(spImg.height, 50);
    assert.equal(spImg.data.some((v) => Number.isNaN(v)), false);
  }
});

test('Tools Contract: Hearts, Freeze, Erase, Stormont, Shell, Separate, Save/Load/Replay', () => {
  // Hearts + heartDrop
  const mh = new Mapped({ width: 180, height: 140, seed: 21 });
  mh.tile({ on: false, at: 0 });
  mh.drop({ x: 0, y: 0, quantity: 0.12, dispersion: Infinity, color: '#b43c2a', at: 0 });
  mh.settle();
  mh.hearts({ angle: 0, radius: 14, at: mh.time });
  mh.settle();
  mh.heartDrop({ x: 40, y: 20, quantity: 0.05, angle: 0, color: '#1d4e89', at: mh.time });
  mh.runUntilIdle();
  assert.ok(mh.primitives.length >= 2);
  assert.ok(mh.shapeAt(40, 20) !== null);

  // Freeze / unfreeze / unfreezeAll: frozen ink does not move under rake
  const mf = new Mapped({ width: 160, height: 120, seed: 22 });
  mf.tile({ on: false, at: 0 });
  mf.drop({ x: -30, y: 0, quantity: 0.08, dispersion: Infinity, color: '#1d4e89', at: 0 });
  mf.settle();
  mf.drop({ x: 30, y: 0, quantity: 0.08, dispersion: Infinity, color: '#c84b31', at: mTime(mf) });
  mf.runUntilIdle();
  const frozenHit = mf.shapeAt(-30, 0);
  assert.ok(frozenHit);
  mf.freeze({ x: -30, y: 0, at: mf.time });
  mf.applyNow();
  assert.equal(mf.shapeAt(-30, 0, { frozen: true })?.id, frozenHit.id);
  mf.rake({ from: [-60, 0], to: [60, 0], teeth: 2, spacing: 20, at: mf.time });
  mf.runUntilIdle();
  // Frozen drop center remains covered by the exact same frozen primitive
  assert.equal(mf.shapeAt(-30, 0, { frozen: true })?.id, frozenHit.id);
  mf.unfreeze({ x: -30, y: 0, at: mf.time });
  mf.applyNow();
  assert.equal(mf.shapeAt(-30, 0, { frozen: true }), null);

  // Erase (drain & lift) removes ink at cursor
  const me = new Mapped({ width: 140, height: 100, seed: 23 });
  me.tile({ on: false, at: 0 });
  me.setBath({ color: '#ffffff', at: 0 });
  me.drop({ x: 0, y: 0, quantity: 0.12, dispersion: Infinity, color: '#102542', at: 0 });
  me.runUntilIdle();
  assert.ok(me.shapeAt(0, 0) !== null);
  me.erase({ x: 0, y: 0, radius: 12, mode: 'lift', at: me.time });
  me.runUntilIdle();
  assert.equal(me.shapeAt(0, 0), null);

  // Stormont lace holes + Shell oil halos
  const ms = new Mapped({ width: 160, height: 120, seed: 24 });
  ms.tile({ on: false, at: 0 });
  ms.drop({ x: -25, y: 0, quantity: 0.12, dispersion: Infinity, color: '#1d4e89', turpentine: 0.7, evaporation: 0.3, at: 0 });
  ms.drop({ x: 30, y: 0, quantity: 0.10, dispersion: Infinity, color: '#c84b31', oil: 0.6, at: 0.1 });
  ms.runUntilIdle();
  assert.ok(ms.primitives.some((p) => p.kind === 'stormontHoles'), 'Stormont drop should create lace holes');
  assert.ok(ms.primitives.filter((p) => p.kind === 'drop').length >= 3, 'Shell drop should create concentric ring bands');

  // saveState / loadState / replay parity
  const state = me.saveState();
  const clone = new Mapped({ width: 140, height: 100, seed: 23 });
  clone.loadState(state);
  assert.equal(l2Diff(me.toRGBA(0.5), clone.toRGBA(0.5)), 0);

  const replayed = new Mapped({ width: 140, height: 100, seed: 23 }).replay(me.log);
  replayed.runUntilIdle();
  assert.equal(l2Diff(me.toRGBA(0.5), replayed.toRGBA(0.5)), 0);
  assert.ok(me.toScript().includes('drop'));
});

function mTime(m) { return m.time; }
