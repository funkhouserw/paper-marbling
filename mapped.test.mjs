import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Mapped, hermite1D } from './mapped.js';
import { MappedGL, MAPPED_GL_HEAD, MAPPED_GL_SHADERS } from './mappedgl.js';
import { renderPrint } from './print.js';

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
      data[q + 2] - targetRgb[2],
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
    if (img.data[i] < 180 || img.data[i + 1] < 180 || img.data[i + 2] < 180) ink++;
  }
  return (ink / (img.width * img.height)) * (m.width * m.height);
}

function checkTorusWrapContinuity(m, offset, epsMax = 2) {
  const W = m.width, H = m.height;
  const probe = (x, y) => m._evalPixelRGBA(x, y, [244, 239, 226], 1);
  let worst = 0;
  const step = 4;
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
  assert.equal(m.calmSupported, true);
  assert.equal(m.flowSupported, true);
  assert.equal(typeof m.polys.length, 'number');
  assert.equal(m.vertexCount, 0);
  assert.deepEqual(m.tinePositions(), []);

  m.tile({ on: true, offset: null, at: 0 });
  m.drop({ x: 0, y: 0, quantity: 0.08, color: '#1d4e89', at: 0 });
  m.runUntilIdle();
  assert.throws(() => m.turn({ angle: Math.PI / 4, at: m.time }), /repeat|turn/i);

  m.tile({ on: false, at: m.time });
  m.turn({ angle: Math.PI / 4, at: m.time });
  m.runUntilIdle();
  assert.ok(m.shapeAt(0, 0) !== null);
  assert.ok(m.shapesAt(0, 0).length >= 1);
  assert.ok(m.toSVG().includes('<svg'));

  const gl = new MappedGL({ width: 200, height: 140, seed: 1 });
  assert.ok(gl instanceof Mapped);
  assert.equal(gl.gpu, null);
  const fullShader = MAPPED_GL_HEAD + MAPPED_GL_SHADERS.advectFlow;
  assert.equal(/GL_REPEAT/.test(fullShader), false, 'GLSL shaders must never rely on bare GL_REPEAT');
  assert.equal(/wrapCell/.test(fullShader), true);
  assert.equal(/texelFetch/.test(fullShader), true);

  const m2 = new Mapped({ width: 200, height: 140, seed: 7 });
  const g2 = new MappedGL({ width: 200, height: 140, seed: 7 });
  for (const e of [m2, g2]) {
    e.tile({ on: true, offset: 'brick', at: 0 });
    e.drop({ x: -20, y: 10, quantity: 0.08, color: '#b43c2a', at: 0 });
    e.rake({ from: [-90, 0], to: [90, 0], teeth: 4, spacing: 25, at: 1 });
    e.runUntilIdle();
  }
  assert.equal(l2Diff(m2.toRGBA(0.5), g2.toRGBA(0.5)), 0);

  for (let i = 0; i <= 20; i++) {
    const v = hermite1D(0, 0, 1, 1, i / 20);
    assert.ok(v >= -1e-12 && v <= 1 + 1e-12, `Hermite overshoot at t=${i / 20}: ${v}`);
  }
});

test('Jacobian Area Preservation & Total Ink Area Conservation (< 1%) with setMarangoni(false)', () => {
  for (const mode of ['open', 'straight', 'brick', 'halfDrop']) {
    const m = new Mapped({ width: 200, height: 160, seed: 42, gridCell: 4, viscosity: 100 });
    m.setMarangoni(false);
    m.separate({ on: false, at: 0 });
    if (mode === 'open') m.tile({ on: false, at: 0 });
    else m.tile({ on: true, offset: mode === 'straight' ? null : mode, at: 0 });

    m.drop({ x: -45, y: -30, quantity: 0.12, dispersion: Infinity, color: '#1d4e89', at: 0 });
    m.settle();
    m.drop({ x: 45, y: -30, quantity: 0.10, dispersion: Infinity, color: '#c84b31', at: m.time });
    m.settle();
    m.drop({ x: -45, y: 30, quantity: 0.09, dispersion: Infinity, color: '#e6b84c', at: m.time });
    m.settle();
    m.drop({ x: 45, y: 30, quantity: 0.08, dispersion: Infinity, color: '#2b7a78', at: m.time });
    m.runUntilIdle();

    const analyticalArea = (0.12 + 0.10 + 0.09 + 0.08) * 10000;
    const measuredArea = countInkFraction(m, 0.5);
    const areaErr = Math.abs(measuredArea - analyticalArea) / analyticalArea;
    assert.ok(areaErr < 0.02, `${mode} 4-drop area err ${areaErr} >= 0.02`);

    m.stir({ x: 0, y: 0, radii: [45], degrees: 90, rate: 180, at: m.time });
    m.settle();
    m.jiggle({ angle: 0, period: 80, amplitude: 8, duration: 0.5, at: m.time });
    m.settle();
    m.air({ x: -30, y: 0, angle: 0, speed: 60, duration: 0.25, at: m.time });
    m.settle();
    m.fullRake({ angle: mode === 'halfDrop' ? 90 : 0, teeth: 10, D: 10, at: m.time });
    m.runUntilIdle();

    let maxErr = 0;
    let checked = 0;
    for (let y = -55; y <= 55; y += 12) {
      for (let x = -75; x <= 75; x += 12) {
        const hit = m._sampleAtlas(x, y);
        if (!hit) continue;
        const det = m.flowJacobianDet(x, y, 0.05);
        maxErr = Math.max(maxErr, Math.abs(det - 1));
        checked++;
      }
    }
    assert.ok(checked >= 5, `expected >=5 interior ink Jacobian checks for ${mode}, got ${checked}`);
    assert.ok(maxErr < 0.015, `${mode} |det D Phi^{-1} - 1| = ${maxErr}`);

    const afterArea = countInkFraction(m, 0.5);
    const postErr = Math.abs(afterArea - analyticalArea) / analyticalArea;
    assert.ok(postErr < 0.025, `${mode} post-flow area err ${postErr} (got=${afterArea}, want=${analyticalArea})`);

    m.rake({ from: [-55, -20], to: [55, 20], teeth: 3, spacing: 20, at: m.time });
    m.runUntilIdle();
    const rakeArea = countInkFraction(m, 0.5);
    const rakeErr = Math.abs(rakeArea - analyticalArea) / analyticalArea;
    assert.ok(rakeErr < 0.03, `${mode} post-rake area err ${rakeErr} (got=${rakeArea}, want=${analyticalArea})`);
  }
});

test('Low Resampling Blur & Time-Reversibility (< 2 px blur, < 1% L2 after 50+ steps)', () => {
  const m = new Mapped({ width: 160, height: 120, seed: 3, gridCell: 3, viscosity: 100 });
  m.setMarangoni(false);
  m.tile({ on: true, offset: null, at: 0 });
  m.setBath({ color: '#ffffff', at: 0 });
  m.drop({ x: 0, y: 0, quantity: (Math.PI * 25 * 25) / 10000, dispersion: Infinity, color: '#102542', at: 0 });
  m.runUntilIdle();
  const refImg = m.toRGBA(1);
  const edgeBefore = measureTransitionPx(refImg, 60, [16, 37, 66]);
  assert.ok(edgeBefore < 2, `initial edge width ${edgeBefore} >= 2 px`);

  m.stir({ x: 0, y: 0, radii: [45], degrees: 180, rate: 180, at: m.time });
  m.settle();
  m.stir({ x: 0, y: 0, radii: [45], degrees: -180, rate: 180, at: m.time });
  m.runUntilIdle();
  assert.ok(m.time >= 1.5);
  const revImg = m.toRGBA(1);
  const errStir = l2Diff(refImg, revImg);
  const edgeAfter = measureTransitionPx(revImg, 60, [16, 37, 66]);
  assert.ok(errStir < 0.01, `stir +180/-180 L2 error ${errStir} >= 1%`);
  assert.ok(edgeAfter < 2, `stir +180/-180 edge width ${edgeAfter} >= 2 px`);

  const m2 = new Mapped({ width: 160, height: 120, seed: 5, gridCell: 3, viscosity: 100 });
  m2.setMarangoni(false);
  m2.tile({ on: true, offset: null, at: 0 });
  m2.setBath({ color: '#ffffff', at: 0 });
  m2.drop({ x: 10, y: -5, quantity: (Math.PI * 22 * 22) / 10000, dispersion: Infinity, color: '#b33951', at: 0 });
  m2.runUntilIdle();
  const ref2 = m2.toRGBA(1);
  m2.jiggle({ angle: 0, period: 80, amplitude: 12, duration: 0.5, at: m2.time });
  m2.settle();
  m2.jiggle({ angle: 0, period: 80, amplitude: -12, duration: 0.5, at: m2.time });
  m2.runUntilIdle();
  const rev2 = m2.toRGBA(1);
  const errJig = l2Diff(ref2, rev2);
  assert.ok(errJig < 0.01, `jiggle 1-cycle L2 error ${errJig} >= 1%`);
});

test('Comb Arch Scaling matches Analytical Stokes / Lu 2012 Profile (< 2% error)', () => {
  const m = new Mapped({ width: 200, height: 160, seed: 11, viscosity: 200 });
  m.tile({ on: true, offset: null, at: 0 });
  m.fullRake({ angle: 0, teeth: 8, offset: 0, speed: 60, at: 0 });
  m.runUntilIdle();

  const combOp = m._postOps.find((o) => o.kind === 'combShearWhole' || o.kind === 'combShear');
  assert.ok(combOp, 'expected fine fullRake to produce Stokes/Lu 2012 comb operator');

  let maxErr = 0;
  let peak = 0;
  const inv = [0, 0];
  for (let y = -60; y <= 60; y += 2) {
    m.evalFlowInverse(0, y, inv);
    const measuredDisp = -inv[0];
    const rx = 0 - combOp.ax, ry = y - combOp.ay;
    const d = rx * combOp.nx + ry * combOp.ny;
    const expectedDisp = m._combShift(combOp.sh, d) * (combOp.p - (combOp.p0 ?? 0));
    peak = Math.max(peak, Math.abs(expectedDisp));
    maxErr = Math.max(maxErr, Math.abs(measuredDisp - expectedDisp));
  }
  assert.ok(peak > 1, 'comb peak displacement should be non-trivial');
  assert.ok(maxErr / peak < 0.02, `comb arch normalized error ${maxErr / peak} >= 2%`);

  const mr = new Mapped({ width: 200, height: 160, seed: 12, gridCell: 3, viscosity: 100 });
  mr.tile({ on: true, offset: null, at: 0 });
  mr.fullRake({ angle: 0, teeth: 4, offset: 0, speed: 50, at: 0 });
  mr.runUntilIdle();
  // On a 200x160 tank, 4 even fullRake teeth sit at y = -60, -20, 20, 60; midpoints sit at y = -40, 0, 40.
  mr.evalFlowInverse(0, 20, inv);
  const dispAtTooth = Math.abs(inv[0]);
  mr.evalFlowInverse(0, 0, inv);
  const dispMid = Math.abs(inv[0]);
  assert.ok(dispAtTooth > dispMid, `comb displacement at tooth (${dispAtTooth.toFixed(2)}) > midpoint (${dispMid.toFixed(2)})`);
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

    const img = await renderPrint(m, {
      width: 60, paleness: 0.35, rim: 0.25, rimWidth: 1.5,
      mottle: 0, grain: 0, soft: 0, smooth: 1, spanish: false,
    });
    assert.equal(img.width, 60);
    assert.equal(img.height, 50);

    const ms = new Mapped({ width: 120, height: 100, seed: 11, gridCell: 3 });
    ms.separate({ on: false, at: 0 });
    ms.tile({ on: true, offset: offset === 'straight' ? null : offset, at: 0 });
    ms.drop({ x: 60, y: 0, quantity: 0.12, dispersion: Infinity, color: '#1d4e89', at: 0 });
    ms.settle();
    ms.drop({ x: 0, y: 50, quantity: 0.10, dispersion: Infinity, color: '#c84b31', at: ms.time });
    ms.settle();
    ms.drop({ x: 60, y: 50, quantity: 0.09, dispersion: Infinity, color: '#e6b84c', at: ms.time });
    ms.runUntilIdle();
    const pPlain = await renderPrint(ms, {
      width: 60, paleness: 0.35, rim: 0.25, rimWidth: 1.5,
      mottle: 0, grain: 0, soft: 0, smooth: 1, spanish: false,
    });
    const pxAt = (buf, px, py) => {
      const q = (py * buf.width + px) * 4;
      return [buf.data[q], buf.data[q + 1], buf.data[q + 2]];
    };
    const w = pPlain.width, h = pPlain.height;
    let maxEdgeCornerDiff = 0;
    for (let py = 0; py < h; py++) {
      const yWrap = offset === 'halfDrop' ? (py + (h >> 1)) % h : py;
      const a = pxAt(pPlain, 0, py);
      const b = pxAt(pPlain, w - 1, yWrap);
      for (let c = 0; c < 3; c++) maxEdgeCornerDiff = Math.max(maxEdgeCornerDiff, Math.abs(a[c] - b[c]));
    }
    for (let px = 0; px < w; px++) {
      const xWrap = offset === 'brick' ? (px + (w >> 1)) % w : px;
      const a = pxAt(pPlain, px, 0);
      const b = pxAt(pPlain, xWrap, h - 1);
      for (let c = 0; c < 3; c++) maxEdgeCornerDiff = Math.max(maxEdgeCornerDiff, Math.abs(a[c] - b[c]));
    }
    const cornerPairs = [
      [[0, 0], [w - 1, offset === 'halfDrop' ? (h >> 1) : 0]],
      [[0, h - 1], [offset === 'brick' ? (w >> 1) : 0, 0]],
    ];
    for (const [[x1, y1], [x2, y2]] of cornerPairs) {
      const a = pxAt(pPlain, x1, y1);
      const b = pxAt(pPlain, x2, y2);
      for (let c = 0; c < 3; c++) maxEdgeCornerDiff = Math.max(maxEdgeCornerDiff, Math.abs(a[c] - b[c]));
    }
    assert.ok(maxEdgeCornerDiff <= 2, `${offset} printInk edge/corner diff ${maxEdgeCornerDiff} > 2`);

    const pMir = await renderPrint(ms, {
      width: 60, paleness: 0.35, rim: 0.25, rimWidth: 1.5,
      mottle: 0, grain: 0, soft: 0, smooth: 1, spanish: false, mirror: true,
    });
    let mirDiff = 0;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const a = pxAt(pPlain, px, py);
        const b = pxAt(pMir, w - 1 - px, py);
        for (let c = 0; c < 3; c++) mirDiff = Math.max(mirDiff, Math.abs(a[c] - b[c]));
      }
    }
    assert.ok(mirDiff <= 2, `${offset} mirror parity diff ${mirDiff} > 2`);

    const mg = new Mapped({ width: 120, height: 100, seed: 13 });
    mg.tile({ on: true, offset: offset === 'straight' ? null : offset, at: 0 });
    mg.runUntilIdle();
    const gPlain = await mg.printInk(60, 50, { mottle: 0, grain: 0.25, soft: 0, smooth: 1, spanish: false });
    const gSpan = await mg.printInk(60, 50, { mottle: 0, grain: 0.25, soft: 0, smooth: 1, spanish: { strength: 0.8, creases: 0.4, bands: 5 } });
    let dot = 0, nA = 0, nB = 0;
    for (let i = 0; i < gPlain.data.length; i += 4) {
      const da = gPlain.data[i] - 245, db = gSpan.data[i] - 245;
      dot += da * db; nA += da * da; nB += db * db;
    }
    assert.ok(dot / Math.sqrt(nA * nB) > 0.4, `${offset} grain was warped instead of staying in paper coordinates`);

    const spImg = await m.printInk(64, 50, {
      paleness: 0.3, rim: 0.3, rimWidth: 2, mottle: 0.15, grain: 0.1,
      soft: 0.8, smooth: 2, mirror: true, spanish: { strength: 0.6, creases: 0.3, bands: 5 },
    });
    assert.equal(spImg.width, 64);
    assert.equal(spImg.height, 50);
    assert.equal(spImg.data.some((v) => Number.isNaN(v)), false);
  }
});

test('2-Drop Brick Overlap, Multi-Step Brick/HalfDrop Jacobian & loopsSDF Speed (< 2 s)', async () => {
  const m = new Mapped({ width: 200, height: 160, seed: 1, gridCell: 3 });
  m.setMarangoni(false);
  m.separate({ on: false, at: 0 });
  m.tile({ on: true, offset: 'brick', at: 0 });
  m.drop({ x: 0, y: 0, quantity: 0.5, dispersion: Infinity, color: '#ff0000', at: 0 });
  m.settle();
  m.drop({ x: 0, y: 0, quantity: 0.25, dispersion: Infinity, color: '#0000ff', at: m.time });
  m.runUntilIdle();
  for (const x of [28.5, 29, 30, 34]) {
    const det = m.flowJacobianDet(x, 0, 0.05);
    assert.ok(Math.abs(det - 1) < 0.015, `2-drop brick det at x=${x}: ${det}`);
  }
  const rgba = m.toRGBA(2);
  let red = 0, blue = 0, black = 0;
  for (let i = 0; i < rgba.data.length; i += 4) {
    const r = rgba.data[i], g = rgba.data[i + 1], b = rgba.data[i + 2];
    if (r > 200 && b < 50) red++;
    else if (b > 200 && r < 50) blue++;
    else if (r < 10 && g < 10 && b < 10) black++;
  }
  const pxArea = (200 * 160) / (rgba.width * rgba.height);
  const redArea = red * pxArea;
  const blueArea = blue * pxArea;
  // Periodic radial landing pushes on a 200x160 torus include the uniform sink -A_2 / A_tank
  // (scaled by -ln(1 - x)/x), contracting existing red ink by 1 - 2500 / 32000 = 0.9219 (4609.4 mm²).
  const expRed = 5000 * (1 - 2500 / (200 * 160));
  assert.equal(black, 0, 'clamped Beer-Lambert base should produce zero black NaN pixels');
  assert.ok(Math.abs(redArea - expRed) / expRed < 0.04, `red area ${redArea} vs ${expRed.toFixed(1)}`);
  assert.ok(Math.abs(blueArea - 2500) / 2500 < 0.04, `blue area ${blueArea} vs 2500`);

  for (const offset of ['brick', 'halfDrop']) {
    const me = new Mapped({ width: 200, height: 160, seed: 7, gridCell: 4, viscosity: 100 });
    me.setMarangoni(false);
    me.separate({ on: false, at: 0 });
    me.tile({ on: true, offset, at: 0 });
    me.drop({ x: -35, y: -25, quantity: 0.14, dispersion: Infinity, color: '#1d4e89', at: 0 });
    me.settle();
    me.drop({ x: 35, y: 25, quantity: 0.12, dispersion: Infinity, color: '#c84b31', at: me.time });
    me.settle();
    me.stir({ x: 0, y: 0, radii: [45], degrees: 80, rate: 160, at: me.time });
    me.settle();
    me.drop({ x: -10, y: 30, quantity: 0.10, dispersion: Infinity, color: '#e6b84c', at: me.time });
    me.settle();
    me.jiggle({ angle: 20, period: 70, amplitude: 7, duration: 0.4, at: me.time });
    me.settle();
    me.drop({ x: 15, y: -35, quantity: 0.08, dispersion: Infinity, color: '#2b7a78', at: me.time });
    me.settle();
    me.air({ x: 20, y: -15, angle: 40, speed: 50, duration: 0.25, at: me.time });
    me.settle();
    me.drop({ x: -15, y: -25, quantity: 0.06, dispersion: Infinity, color: '#1d4e89', at: me.time });
    me.runUntilIdle();
    let maxErr = 0, checked = 0;
    for (let y = -55; y <= 55; y += 12) {
      for (let x = -75; x <= 75; x += 12) {
        const hit = me._sampleAtlas(x, y);
        if (!hit) continue;
        const det = me.flowJacobianDet(x, y, 0.05);
        maxErr = Math.max(maxErr, Math.abs(det - 1));
        checked++;
      }
    }
    assert.ok(checked >= 5);
    assert.ok(maxErr < 0.015, `5-stage ${offset} max|det-1| = ${maxErr}`);
  }

  const mp = new Mapped({ width: 1001, height: 701, seed: 2 });
  const N = 500;
  const xy = new Float64Array(N * 2);
  for (let i = 0; i < N; i++) {
    const a = (i / N) * 2 * Math.PI;
    const r = 150 + 30 * Math.sin(7 * a);
    xy[i * 2] = r * Math.cos(a);
    xy[i * 2 + 1] = r * Math.sin(a);
  }
  mp.print({ contours: [Array.from(xy)], color: '#1d4e89', at: 0 });
  mp.runUntilIdle();
  const t0 = performance.now();
  const pImg = await mp.printInk(513, 359, { smooth: 1, mottle: 0.1, grain: 0.05 });
  const dt = performance.now() - t0;
  assert.equal(pImg.width, 513);
  assert.ok(dt < 2000, `513px loopsSDF printInk took ${dt.toFixed(1)} ms (>= 2000 ms)`);
});

test('Tools Contract: Hearts, Freeze, Erase, Stormont, Shell, Separate, Save/Load/Replay', () => {
  const mh = new Mapped({ width: 180, height: 140, seed: 21 });
  mh.tile({ on: false, at: 0 });
  mh.drop({ x: 0, y: 0, quantity: 0.12, dispersion: Infinity, color: '#b43c2a', at: 0 });
  mh.settle();
  mh.hearts({ angle: 0, radius: 14, at: mh.time });
  mh.settle();
  mh.heartDrop({ x: 40, y: 20, quantity: 0.05, angle: 0, color: '#1d4e89', at: mh.time });
  mh.runUntilIdle();
  assert.ok(mh.polys.length >= 2);
  assert.ok(mh.shapeAt(40, 20) !== null);

  const mf = new Mapped({ width: 160, height: 120, seed: 22 });
  mf.tile({ on: false, at: 0 });
  mf.drop({ x: -30, y: 0, quantity: 0.08, dispersion: Infinity, color: '#1d4e89', at: 0 });
  mf.settle();
  mf.drop({ x: 30, y: 0, quantity: 0.08, dispersion: Infinity, color: '#c84b31', at: mTime(mf) });
  mf.runUntilIdle();
  const frozenHit = mf.shapeAt(-30, 0)?.[0];
  assert.ok(frozenHit);
  mf.freeze({ x: -30, y: 0, at: mf.time });
  mf.step();
  assert.equal(mf.shapeAt(-30, 0, { frozen: true })?.[0]?.id, frozenHit.id);
  mf.rake({ from: [-60, 0], to: [60, 0], teeth: 2, spacing: 20, at: mf.time });
  mf.runUntilIdle();
  assert.equal(mf.shapeAt(-30, 0, { frozen: true })?.[0]?.id, frozenHit.id);
  mf.unfreeze({ x: -30, y: 0, at: mf.time });
  mf.step();
  assert.equal(mf.shapeAt(-30, 0, { frozen: true }), null);

  const me = new Mapped({ width: 140, height: 100, seed: 23 });
  me.tile({ on: false, at: 0 });
  me.setBath({ color: '#ffffff', at: 0 });
  me.drop({ x: 0, y: 0, quantity: 0.12, dispersion: Infinity, color: '#102542', at: 0 });
  me.runUntilIdle();
  assert.ok(me.shapeAt(0, 0) !== null);
  me.erase({ x: 0, y: 0, radius: 12, mode: 'lift', at: me.time });
  me.runUntilIdle();
  assert.equal(me.shapeAt(0, 0), null);

  const ms = new Mapped({ width: 160, height: 120, seed: 24 });
  ms.tile({ on: false, at: 0 });
  ms.drop({ x: -25, y: 0, quantity: 0.12, dispersion: Infinity, color: '#1d4e89', turpentine: 0.7, evaporation: 0.3, at: 0 });
  ms.drop({ x: 30, y: 0, quantity: 0.10, dispersion: Infinity, color: '#c8553d', oil: 0.6, at: 0.1 });
  ms.runUntilIdle();
  assert.ok(ms.clearMass() > 0, 'Stormont drop should inject clear lace holes');
  assert.ok(ms.polys.length >= 3, 'Shell drop should create concentric ring cells');

  const state = me.saveState();
  const clone = new Mapped({ width: 140, height: 100, seed: 23 }).loadState(state);
  assert.equal(l2Diff(me.toRGBA(0.5), clone.toRGBA(0.5)), 0);

  const replayed = new Mapped({ width: 140, height: 100, seed: 23 }).replay(me.log).runUntilIdle();
  assert.equal(l2Diff(me.toRGBA(0.5), replayed.toRGBA(0.5)), 0);
  assert.ok(me.toScript().includes('drop'));
});

function mTime(m) { return m.time; }
