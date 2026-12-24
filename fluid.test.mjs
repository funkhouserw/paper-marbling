// Comprehensive Analytical Physics & Integration Test Suite for Marangoni Fluid (Fluid & FluidGL).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Fluid, exactMarangoniMobility, fft2Pow2, hermite1D, makePeriodicRadialStepFn, makeRadialInverseFn, torusBatchScale, computeRadialSteps } from './fluid.js';
import { FluidGL, FLUID_GL_VERT, FLUID_GL_HEAD, FLUID_GL_SHADERS } from './fluidgl.js';
import { Marble, runScript } from './engine.js';
import { MODELS, resolveModel } from './models.js';
import { makeTileField, wrapX, wrapY } from './tile.js';

function linearFit(xs, ys) {
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  const slope = num / den;
  const intercept = my - slope * mx;
  let ssRes = 0, ssTot = 0;
  for (let i = 0; i < xs.length; i++) {
    ssRes += (ys[i] - (intercept + slope * xs[i])) ** 2;
    ssTot += (ys[i] - my) ** 2;
  }
  return { slope, intercept, r2: 1 - ssRes / ssTot };
}

function l2Diff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = (a.data[i + c] - b.data[i + c]) / 255;
      sum += d * d;
    }
  }
  return Math.sqrt(sum / (3 * (a.data.length / 4)));
}

test('Model lineup, capabilities, WebGL2 shader safety (zero per-frame readPixels), & serialization', () => {
  assert.equal(MODELS.length, 4);
  assert.deepEqual(MODELS.map((m) => m.id), ['classic', 'film', 'wake', 'marangoni']);
  const marModel = MODELS.find((m) => m.id === 'marangoni');
  assert.equal(marModel.label, 'Marangoni Fluid');
  assert.equal(marModel.engine, FluidGL);
  for (const alias of ['mapped', 'gridink', 'thinfilm', 'cells']) {
    assert.equal(resolveModel(alias), 'marangoni');
  }
  assert.equal(resolveModel('wakefast'), 'wake');
  assert.equal(resolveModel('spreading'), 'film');

  const m = new Fluid({ width: 320, height: 240, seed: 1 });
  assert.equal(m.flowSupported, true);
  assert.equal(m.tileSupported, true);
  assert.equal(m.tileOffsetSupported, true);
  assert.equal(m.wallsSupported, true);
  assert.equal(m.evenWalls, true);
  assert.equal(m.seamSupported, true);
  assert.equal(m.seamsDrawn, true);
  assert.equal(m.freezeSupported, true);
  assert.equal(m.eraseSupported, true);
  assert.equal(m.heartsSupported, true);
  assert.equal(m.calmSupported, true);
  assert.equal(m.combShearSupported, true);

  // Mobility kernel safety: Taylor kH < 0.05 smooth, no float32 sinh overflow for huge kH
  const mLow = exactMarangoniMobility(0.001, 20, 100, 1);
  const mExact = exactMarangoniMobility(0.0025, 20, 100, 1);
  assert.ok(Math.abs(mLow - 20 / 400) / (20 / 400) < 1e-3);
  assert.ok(Number.isFinite(mExact) && mExact > 0);
  const mHuge = exactMarangoniMobility(50, 20, 100, 1); // kH = 1000
  assert.ok(Number.isFinite(mHuge) && Math.abs(mHuge - 1 / (2 * 100 * 50)) < 1e-12);

  // Stockham 2D FFT forward + inverse roundtrip
  const fx = 16, fy = 8, N = fx * fy;
  const plan = {
    fx, fy, n: N,
    px: { N: fx, stages: 4, cosFwd: new Float64Array(fx), sinFwd: new Float64Array(fx) },
    py: { N: fy, stages: 3, cosFwd: new Float64Array(fy), sinFwd: new Float64Array(fy) },
    tmpRe: new Float64Array(N), tmpIm: new Float64Array(N),
  };
  for (let i = 0; i < fx; i++) { plan.px.cosFwd[i] = Math.cos((2 * Math.PI * i) / fx); plan.px.sinFwd[i] = -Math.sin((2 * Math.PI * i) / fx); }
  for (let i = 0; i < fy; i++) { plan.py.cosFwd[i] = Math.cos((2 * Math.PI * i) / fy); plan.py.sinFwd[i] = -Math.sin((2 * Math.PI * i) / fy); }
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const ref = new Float64Array(N);
  for (let i = 0; i < N; i++) { re[i] = Math.sin(0.3 * i) + Math.cos(0.7 * i); ref[i] = re[i]; }
  fft2Pow2(plan, re, im, false);
  fft2Pow2(plan, re, im, true);
  for (let i = 0; i < N; i++) assert.ok(Math.abs(re[i] - ref[i]) < 1e-12);

  // FluidGL shader verification (no GL_REPEAT, no bare texture(), overflow cutoff present)
  const glInst = new FluidGL({ width: 200, height: 140, seed: 1 });
  assert.ok(glInst instanceof Fluid);
  assert.equal(glInst.gpu, null);
  assert.ok(FLUID_GL_VERT.includes('#version 300 es'));
  for (const [name, src] of Object.entries(FLUID_GL_SHADERS)) {
    const full = FLUID_GL_HEAD + src;
    assert.equal(/GL_REPEAT/.test(full), false, `${name} must not use GL_REPEAT`);
    assert.equal(/\btexture\s*\(/.test(full), false, `${name} must use texelFetch`);
  }
  assert.ok(/<= 15\.0/.test(FLUID_GL_HEAD), 'GLSL exactMob must guard sinh(2kH) float32 overflow');
  assert.ok(/uTwiddle/.test(FLUID_GL_SHADERS.fftStage), 'fftStage must use precomputed twiddle LUT');
  assert.ok(/a\.zw\s*\+\s*t2/.test(FLUID_GL_SHADERS.fftStage), 'fftStage must butterfly .xy and .zw separately');
  assert.ok(/vec4\(w\.x,\s*w\.y,\s*psi\.x,\s*psi\.y\)/.test(FLUID_GL_SHADERS.spectralFilter), 'spectralFilter must separate w_hat (.xy) and psi_hat (.zw)');
  for (const sName of ['computePinDrag', 'updatePinPhase', 'computePinBeta', 'finalizePinPush', 'toolFvmFluxBatch', 'toolFvmFluxVel', 'reanchorRadialAtlasMRT']) {
    assert.ok(sName in FLUID_GL_SHADERS, `FLUID_GL_SHADERS must include ${sName}`);
  }
  assert.ok(/invertRadialBatch\s*\(/.test(FLUID_GL_SHADERS.reanchorRadialAtlasMRT), 'reanchorRadialAtlasMRT must use invertRadialBatch');
  assert.ok(/invertRadialBatch\s*\(/.test(FLUID_GL_SHADERS.applyToolBatch), 'applyToolBatch must use invertRadialBatch');
  assert.ok(/jr1\.z\s*\*\s*dot\(vW,\s*t\)/.test(FLUID_GL_SHADERS.computePinDrag), 'computePinDrag must scale pull velocity dot(vW, t) by jr1.z');
  const glSrc = readFileSync(new URL('./fluidgl.js', import.meta.url), 'utf8');
  assert.ok(/const bigBox = 1000/.test(glSrc), 'verifyFluidGLDriver must check 1000mm mode-(1,0) FFT stability');
  assert.ok(/_runToolFvmStepLoop\s*\(/.test(glSrc), 'FluidGL must define _runToolFvmStepLoop for conservative GPU surfactant transport');
  assert.ok(/diffSubs/.test(glSrc), 'FluidGL.step() must include parabolic Marangoni diffusion substep floor diffSubs');
  const drawBody = glSrc.slice(glSrc.indexOf('draw(ctx, pxPerMm)'));
  assert.equal(/readPixels/.test(drawBody), false, 'FluidGL.draw() must NEVER call gl.readPixels');
  const stepStart = glSrc.indexOf('  step() {');
  const stepEnd = glSrc.indexOf('  get vorticity()', stepStart);
  const stepBody = glSrc.slice(stepStart, stepEnd);
  assert.equal(/readPixels/.test(stepBody), false, 'FluidGL.step() must NEVER call gl.readPixels');

  // Monotone clamped Hermite
  for (let i = 0; i <= 20; i++) {
    const v = hermite1D(0, 0, 1, 1, i / 20);
    assert.ok(v >= -1e-12 && v <= 1 + 1e-12);
  }

  // Mid-run saveState / loadState parity
  const s1 = new Fluid({ width: 240, height: 180, seed: 3 });
  s1.tile({ on: true, offset: 'brick', at: 0 });
  s1.drop({ x: -20, y: 10, quantity: 0.25, color: '#1f4e79', at: 0 });
  for (let t = 0; t < 20; t++) s1.step();
  const saved = s1.saveState();
  const s2 = new Fluid({ width: 240, height: 180, seed: 3 }).loadState(saved);
  assert.equal(l2Diff(s1.toRGBA(0.5), s2.toRGBA(0.5)), 0);
  s1.runUntilIdle();
  s2.runUntilIdle();
  assert.equal(l2Diff(s1.toRGBA(0.5), s2.toRGBA(0.5)), 0);
});

test('Benchmark 1: Taylor-Green viscous + Rayleigh floor-drag decay (< 2% error) & nu=10 vs nu=200 coasting', () => {
  // Periodic Taylor-Green (flowFriction: 0 tests literal Rayleigh pi^2*nu/(4H^2) with no clamp)
  const m = new Fluid({ width: 200, height: 200, gridCell: 3.125, viscosity: 50, flowFriction: 0 });
  m.tile({ on: true, at: 0 });
  m.step();
  const kx = (2 * Math.PI) / 200, ky = (2 * Math.PI) / 200, k2 = kx * kx + ky * ky;
  m.seedVorticity((x, y) => Math.cos(kx * x) * Math.cos(ky * y));
  const w0 = m.vorticity.slice();
  const lam0 = (Math.PI * Math.PI * m.viscosity) / (4 * m.bathDepth * m.bathDepth);
  const steps = 15; // 0.5 s
  for (let i = 0; i < steps; i++) m.step();
  const exact = Math.exp(-(m.viscosity * k2 + lam0) * (steps * m.dt));
  let num = 0, den = 0;
  for (let q = 0; q < w0.length; q++) {
    const ew = w0[q] * exact;
    num += (m.vorticity[q] - ew) ** 2;
    den += ew * ew;
  }
  const relErr = Math.sqrt(num / den);
  assert.ok(relErr < 0.02, `Taylor-Green relative L2 error ${relErr} >= 2%`);

  // Walled DST-I Taylor-Green decay
  const mw = new Fluid({ width: 200, height: 200, gridCell: 3.125, viscosity: 50, flowFriction: 0 });
  mw.walls({ on: true, at: 0 });
  mw.step();
  const kxW = Math.PI / 200, kyW = Math.PI / 200, k2W = kxW * kxW + kyW * kyW;
  mw.seedVorticity((x, y) => Math.cos(kxW * x) * Math.cos(kyW * y));
  const wW0 = mw.vorticity.slice();
  for (let i = 0; i < steps; i++) mw.step();
  const lam0W = (Math.PI * Math.PI * mw.viscosity) / (4 * mw.bathDepth * mw.bathDepth);
  const exactW = Math.exp(-(mw.viscosity * k2W + lam0W) * (steps * mw.dt));
  let numW = 0, denW = 0;
  for (let q = 0; q < wW0.length; q++) {
    const ew = wW0[q] * exactW;
    numW += (mw.vorticity[q] - ew) ** 2;
    denW += ew * ew;
  }
  assert.ok(Math.sqrt(numW / denW) < 0.02, 'walled Taylor-Green decay error >= 2%');

  // Viscosity nu=10 coasts much longer than nu=200 (Fixes Bug 7), and width=0 stays narrower than width=20 (Bug 9)
  const coastFor = (visc, width = 0) => {
    const t = new Fluid({ width: 400, height: 280, gridCell: 10, viscosity: visc, seed: 1 });
    t.drop({ x: 0, y: 0, quantity: 0.4, dispersion: Infinity, color: '#1f4e79', at: 0 });
    t.settle();
    t.stylus({ path: [[-140, 0], [140, 0]], speed: 300, D: 20, width, at: t.time });
    const tStart = t.time;
    t.runUntilIdle();
    return { simTime: t.time - tStart, obj: t };
  };
  const low = coastFor(10, 0);
  const high = coastFor(200, 0);
  assert.ok(low.simTime > 2.5 * high.simTime, `nu=10 coasted ${low.simTime.toFixed(2)}s vs nu=200 ${high.simTime.toFixed(2)}s`);

  // Needle width=0 creates localized wake compared to wide brush width=24
  const probeWake = (width) => {
    const t = new Fluid({ width: 320, height: 240, gridCell: 8, viscosity: 15, seed: 1 });
    t.stylus({ path: [[-100, 0], [100, 0]], speed: 240, D: 20, width, at: 0 });
    for (let k = 0; k < 15; k++) t.step();
    let maxW = 0;
    for (const v of t._vort.w) maxW = Math.max(maxW, Math.abs(v));
    const inv = t.evalFlowInverse(0, 12);
    return { maxW, offAxisShift: Math.hypot(inv[0], inv[1] - 12) };
  };
  const fine = probeWake(0);
  const wide = probeWake(24);
  assert.ok(fine.maxW > 0.1, 'width=0 needle still injects real curling vorticity');
  assert.ok(fine.offAxisShift < wide.offAxisShift, `width=0 off-axis shift ${fine.offAxisShift.toFixed(2)} < wide ${wide.offAxisShift.toFixed(2)}`);
});

test('Benchmark 2: Incompressible area conservation (< 1%) with setMarangoni(false) & comb arch profile (< 2%)', () => {
  const m = new Fluid({ width: 240, height: 180, seed: 2, gridCell: 3 });
  m.setMarangoni(false);
  m.tile({ on: true, offset: 'brick', at: 0 });
  m.drop({ x: 0, y: 0, quantity: 0.35, dispersion: Infinity, color: '#1f4e79', at: 0 });
  m.runUntilIdle();
  const a0 = m.cellArea(1, 1);

  m.stir({ x: 0, y: 0, radii: [45], degrees: 120, rate: 180, at: m.time });
  m.settle();
  m.jiggle({ angle: 15, period: 80, amplitude: 8, duration: 0.4, at: m.time });
  m.settle();
  m.fullRake({ angle: 0, spacing: 20, offset: 0, speed: 60, at: m.time });
  m.runUntilIdle();

  const a1 = m.cellArea(1, 1);
  const areaErr = Math.abs(a1 - a0) / a0;
  assert.ok(areaErr < 0.01, `incompressible area error ${areaErr} >= 1%`);

  // Analytical Lu 2012 comb arch verification
  const mc = new Fluid({ width: 200, height: 160, seed: 11, viscosity: 200 });
  mc.tile({ on: true, offset: null, at: 0 });
  mc.fullRake({ angle: 0, teeth: 8, offset: 0, speed: 60, at: 0 });
  mc.runUntilIdle();
  const combOp = mc._postOps.find((o) => o.kind === 'combShearWhole' || o.kind === 'combShear');
  assert.ok(combOp, 'fine periodic fullRake triggers analytic Lu 2012 comb shear');
  const inv = [0, 0];
  let maxErr = 0, peak = 0;
  for (let y = -60; y <= 60; y += 2) {
    mc.evalFlowInverse(0, y, inv);
    const disp = -inv[0];
    const exp = mc._combShift(combOp.sh, y);
    peak = Math.max(peak, Math.abs(exp));
    maxErr = Math.max(maxErr, Math.abs(disp - exp));
  }
  assert.ok(peak > 1);
  assert.ok(maxErr / peak < 0.02, `comb arch error ${maxErr / peak} >= 2%`);
});

test('Benchmark 3: Shallow-bath Barenblatt spreading R(t) ~ t^(1/4) (0.25 +/- 0.04) with Gamma >= 0', () => {
  const m = new Fluid({ width: 560, height: 560, gridCell: 4.375, bathDepth: 1, eta: 100, KScale: 50000 });
  m.walls({ on: true, at: 0 });
  m.step();
  m.setEosMode('linear', 1.0);
  const dom = m._ensureDomains();
  let M0 = 0;
  const R0 = 20;
  for (let j = 0; j < dom.ny; j++) {
    const y = dom.y0 + (j + 0.5) * dom.hy;
    for (let i = 0; i < dom.nx; i++) {
      const x = dom.x0 + (i + 0.5) * dom.hx;
      if (x * x + y * y <= R0 * R0) {
        const q = j * dom.nx + i;
        m._fvm.gammaInk[q] = 1;
        m._fvm.gWeighted[q] = 1;
        M0 += dom.hx * dom.hy;
      }
    }
  }
  const D2 = (m.KScale * m.bathDepth * m.linearAlpha) / (4 * m._effectiveEta());
  const C4 = (16 * D2 * M0) / Math.PI;
  const t0 = ((Math.sqrt(1.5) * R0) ** 4) / C4;
  m.marangoniActive = true;

  const sampleTicks = [6, 12, 21, 33, 51, 75, 108, 150];
  const xs = [], ys = [];
  for (let k = 1; k <= 150; k++) {
    m.step();
    if (sampleTicks.includes(k)) {
      let r2Sum = 0, wSum = 0;
      for (let j = 0; j < dom.ny; j++) {
        const y = dom.y0 + (j + 0.5) * dom.hy;
        for (let i = 0; i < dom.nx; i++) {
          const v = m._fvm.gammaInk[j * dom.nx + i];
          if (v > 1e-6) {
            const x = dom.x0 + (i + 0.5) * dom.hx;
            r2Sum += v * (x * x + y * y);
            wSum += v;
          }
        }
      }
      xs.push(Math.log(k * m.dt + t0));
      ys.push(Math.log(Math.sqrt((3 * r2Sum) / wSum)));
    }
    for (let q = 0; q < dom.N; q++) {
      assert.ok(m._fvm.gammaInk[q] >= 0, 'negative Gibbs undershoot');
    }
  }
  const fit = linearFit(xs, ys);
  assert.ok(fit.slope >= 0.21 && fit.slope <= 0.29, `Barenblatt beta = ${fit.slope.toFixed(4)} outside [0.21, 0.29]`);
  assert.ok(fit.r2 > 0.99, `R^2 = ${fit.r2.toFixed(5)} <= 0.99`);
});

test('Benchmark 4: Deep-bath 1D spreading R(t) ~ t^(1/2) & finite-time Temprano-Coleto hole closure', () => {
  // 4a: Semi-circle pulse spreading in deep bath (kH >> 1)
  const m = new Fluid({ width: 512, height: 64, gridCell: 2, bathDepth: 500, eta: 100, KScale: 4000 });
  m.tile({ on: true, at: 0 });
  m.step();
  m.setEosMode('linear', 1.0);
  const dom = m._ensureDomains();
  const L0 = 16;
  for (let j = 0; j < dom.ny; j++) {
    for (let i = 0; i < dom.nx; i++) {
      const x = dom.x0 + (i + 0.5) * dom.hx;
      if (Math.abs(x) <= L0) {
        const q = j * dom.nx + i;
        m._fvm.gammaInk[q] = 1;
        m._fvm.gWeighted[q] = 1;
      }
    }
  }
  const M1D = 2 * L0;
  const aDeep = (m.KScale * m.linearAlpha) / (2 * m._effectiveEta());
  const t0 = ((2 * L0 / Math.sqrt(3)) ** 2) / ((4 * M1D * aDeep) / Math.PI);
  m.marangoniActive = true;

  const xs = [], ys = [];
  for (let k = 1; k <= 300; k++) {
    m.step();
    if ([30, 60, 100, 150, 210, 300].includes(k)) {
      let x2Sum = 0, wSum = 0;
      for (let i = 0; i < dom.nx; i++) {
        const x = dom.x0 + (i + 0.5) * dom.hx;
        const v = m._fvm.gammaInk[i];
        if (v > 1e-6) { x2Sum += v * x * x; wSum += v; }
      }
      xs.push(Math.log(k * m.dt + t0));
      ys.push(Math.log(Math.sqrt((4 * x2Sum) / wSum)));
    }
  }
  const fit = linearFit(xs, ys);
  assert.ok(fit.slope >= 0.44 && fit.slope <= 0.56, `Deep 1D slope ${fit.slope.toFixed(4)} outside [0.44, 0.56]`);
  assert.ok(fit.r2 > 0.99, `R^2 = ${fit.r2}`);

  // 4b: Bare strip hole closure t* = pi * eta * l0 / (KScale * alpha * Gamma_eq)
  const mh = new Fluid({ width: 512, height: 64, gridCell: 2, bathDepth: 500, eta: 100, KScale: 12000 });
  mh.tile({ on: true, at: 0 });
  mh.step();
  mh.setEosMode('linear', 1.0);
  const dh = mh._ensureDomains();
  const l0 = 24;
  for (let j = 0; j < dh.ny; j++) {
    for (let i = 0; i < dh.nx; i++) {
      const x = dh.x0 + (i + 0.5) * dh.hx;
      if (Math.abs(x) > l0) {
        const q = j * dh.nx + i;
        mh._fvm.gammaInk[q] = 1;
        mh._fvm.gWeighted[q] = 1;
      }
    }
  }
  const tStarTheory = (Math.PI * l0 * mh._effectiveEta()) / (mh.KScale * mh.linearAlpha * 1.0);
  mh.marangoniActive = true;
  let tClose = null;
  for (let k = 1; k <= 120; k++) {
    mh.step();
    let midG = 0;
    for (let j = 0; j < dh.ny; j++) midG += mh._fvm.gammaInk[j * dh.nx + (dh.nx >> 1)];
    midG /= dh.ny;
    if (midG > 0.25 && tClose === null) tClose = k * mh.dt;
  }
  assert.ok(tClose !== null, 'deep bare strip hole must close in finite time');
  assert.ok(Math.abs(tClose - tStarTheory) / tStarTheory < 0.08, `tClose=${tClose.toFixed(3)} vs exact ${tStarTheory.toFixed(3)}`);
});

test('Benchmark 5: Multi-gall, clear gall hole, 10x overfill mass conservation (< 1e-10), & Bug 6 drop-size parity', () => {
  // Multi-gall + clear gall rule
  const mg = new Fluid({ width: 400, height: 280, seed: 7 });
  mg.setGall({ on: true, start: 1, step: 0.5 });
  mg.drop({ x: 0, y: 0, quantity: 0.8, color: '#3b2b24', at: 0 });
  mg.runUntilIdle();
  mg.drop({ x: 0, y: 0, quantity: 0.15, color: '#3fa7d6', at: mg.time });
  mg.runUntilIdle();
  assert.equal(mg.shapeAt(0, 0)?.[0]?.color, '#3fa7d6', 'higher gall opens inside earlier film');
  mg.drop({ x: 0, y: 0, quantity: 0.06, gall: 0.4, color: 'clear', at: mg.time });
  mg.runUntilIdle();
  assert.equal(mg.shapeAt(0, 0)?.[0]?.color, '#3fa7d6', 'lower-gall clear drop sinks without hole');
  mg.drop({ x: 0, y: 0, quantity: 0.12, gall: 4.0, color: 'clear', at: mg.time });
  mg.runUntilIdle();
  assert.equal(mg.shapeAt(0, 0), null, 'high-gall clear drop cuts real bare-bath hole');

  // 10x overfill stability & exact mass conservation across straight/brick/halfDrop
  for (const offset of [null, 'brick', 'halfDrop']) {
    const over = new Fluid({ width: 240, height: 180, gridCell: 6, gammaMax: 4, KScale: 2000, seed: 2 });
    over.tile({ on: true, offset, at: 0 });
    over.step();
    const dom = over._ensureDomains();
    const galls = [1, 2.5, 5, 8];
    for (let j = 0; j < dom.ny; j++) {
      for (let i = 0; i < dom.nx; i++) {
        const idx = Math.floor((4 * i) / dom.nx);
        const q = j * dom.nx + i;
        over._fvm.gammaInk[q] = 40;
        over._fvm.gWeighted[q] = 40 * galls[idx];
      }
    }
    const m0 = over.totalSurfactantMass();
    over.marangoniActive = true;
    for (let k = 0; k < 60; k++) over.step();
    const m1 = over.totalSurfactantMass();
    const relErr = Math.abs(m1 - m0) / m0;
    assert.ok(relErr < 1e-10, `${offset ?? 'straight'} 10x overfill mass err ${relErr}`);
    for (let q = 0; q < dom.N; q++) {
      assert.ok(Number.isFinite(over._fvm.gammaInk[q]) && over._fvm.gammaInk[q] >= 0);
    }
  }

  // Bug 6 parity: isolated drop diameter matches Classic within ~12%
  const mc = new Marble({ width: 1000, height: 700, seed: 1 });
  mc.drop({ x: 0, y: 0, quantity: 1.0388, color: '#1f4e79', at: 0 });
  mc.runUntilIdle();
  const classicDiam = 2 * Math.sqrt(mc._inkArea(mc.polys[0]) / Math.PI);

  const mf = new Fluid({ width: 1000, height: 700, seed: 1 });
  mf.drop({ x: 0, y: 0, quantity: 1.0388, color: '#1f4e79', at: 0 });
  mf.runUntilIdle();
  const fluidDiam = 2 * Math.sqrt(mf.cellArea(1, 6) / Math.PI);
  const diamErr = Math.abs(fluidDiam - classicDiam) / classicDiam;
  assert.ok(diamErr < 0.12, `Fluid diam ${fluidDiam.toFixed(1)} vs Classic ${classicDiam.toFixed(1)} (${(diamErr * 100).toFixed(1)}%)`);
});

test('Benchmark 6: Seamless Straight/Brick/Half-drop, Spanish+mirror, Zero white cracks (Bug 8), & Smooth Fill dots (Bugs 4/5)', async () => {
  // 1. Seamless repeats + Spanish + mirror
  const W = 240, H = 180;
  for (const offset of [null, 'brick', 'halfDrop']) {
    const shiftVec = offset === 'brick' ? [W / 2, H] : offset === 'halfDrop' ? [W, H / 2] : [W, 0];
    const run = (sx, sy) => {
      const m = new Fluid({ width: W, height: H, gridCell: 4, seed: 5 });
      m.tile({ on: true, offset, at: 0 });
      m.drop({ x: wrapX(-W / 2 + sx, -H / 2 + sy, W, H, offset), y: wrapY(-W / 2 + sx, -H / 2 + sy, W, H, offset), quantity: 0.35, color: '#1f4e79', at: 0 });
      m.settle();
      m.fullRake({ angle: 25, teeth: 6, D: 8, speed: 120 });
      m.runUntilIdle();
      return m;
    };
    const a = run(0, 0), b = run(shiftVec[0], shiftVec[1]);
    const opts = { smooth: 1, mottle: 0.04, grain: 0.012, soft: 1, mirror: true, spanish: { bands: 12, angle: 35, strength: 0.5, creases: 0.3 } };
    const imgA = await a.printInk(240, 180, opts);
    const imgB = await b.printInk(240, 180, opts);
    let maxPixDiff = 0;
    for (let i = 0; i < imgA.data.length; i++) maxPixDiff = Math.max(maxPixDiff, Math.abs(imgA.data[i] - imgB.data[i]));
    assert.ok(maxPixDiff <= 2, `${offset ?? 'straight'} printInk+spanish+mirror diff ${maxPixDiff}/255`);

    // Verify mirror flips horizontally cleanly (<= 1/255)
    const noMir = await a.printInk(240, 180, { smooth: 1, mottle: 0, grain: 0, soft: 0, rim: 0, mirror: false });
    const yesMir = await a.printInk(240, 180, { smooth: 1, mottle: 0, grain: 0, soft: 0, rim: 0, mirror: true });
    let mirDiff = 0;
    for (let y = 0; y < 180; y++) {
      for (let x = 0; x < 240; x++) {
        const q1 = (y * 240 + x) * 4, q2 = (y * 240 + (239 - x)) * 4;
        for (let c = 0; c < 3; c++) mirDiff = Math.max(mirDiff, Math.abs(noMir.data[q1 + c] - yesMir.data[q2 + c]));
      }
    }
    assert.ok(mirDiff <= 2, `${offset ?? 'straight'} mirror flip mismatch ${mirDiff}/255`);

    // Verify torus wrap continuity across fundamental lattice edges & corners on `a`
    const renderPx = (inst, x, y) => {
      const px = inst._evalPixelDetailed(x, y, 0.5);
      if (px.cov <= 1e-4) return [244, 239, 226];
      const t = 1 / Math.sqrt(Math.max(1, px.tau));
      return [255 * (1 - (1 - px.r / 255) ** t), 255 * (1 - (1 - px.g / 255) ** t), 255 * (1 - (1 - px.b / 255) ** t)];
    };
    const hyS = offset === 'halfDrop' ? H / 2 : 0;
    const vxS = offset === 'brick' ? W / 2 : 0;
    let wrapDiff = 0;
    for (let y = -H / 2 + 2; y < H / 2; y += 6) {
      const wy = y + hyS >= H / 2 ? y + hyS - H : y + hyS;
      const pR = renderPx(a, W / 2 - 0.02, wy), pL = renderPx(a, -W / 2 - 0.02, y);
      for (let k = 0; k < 3; k++) wrapDiff = Math.max(wrapDiff, Math.abs(pR[k] - pL[k]));
    }
    for (let x = -W / 2 + 2; x < W / 2; x += 6) {
      const wx = x + vxS >= W / 2 ? x + vxS - W : x + vxS;
      const pT = renderPx(a, wx, H / 2 - 0.02), pB = renderPx(a, x, -H / 2 - 0.02);
      for (let k = 0; k < 3; k++) wrapDiff = Math.max(wrapDiff, Math.abs(pT[k] - pB[k]));
    }
    assert.ok(wrapDiff <= 2, `${offset ?? 'straight'} torus wrap diff ${wrapDiff} > 2`);
  }

  // 2. Zero white interface cracks between abutting ink drops (Fixes Bug 8)
  const runAbut = (sepOn) => {
    const ab = new Fluid({ width: 200, height: 140, seed: 1, bath: '#ffffff' });
    if (!sepOn) ab.separate({ on: false, at: 0 });
    ab.drop({ x: -16, y: 0, quantity: 0.12, color: '#1f4e79', at: 0 });
    ab.settle();
    ab.drop({ x: 16, y: 0, quantity: 0.12, color: '#c8553d', at: ab.time });
    ab.runUntilIdle();
    return ab;
  };
  const abut = runAbut(true);
  const abutJoined = runAbut(false);
  assert.notEqual(abut.shapeAt(-20, 0)?.[0]?.id, abut.shapeAt(10, 0)?.[0]?.id);
  const bufSepOn = abut._renderBuffer(200, 140);
  const bufSepOff = abutJoined._renderBuffer(200, 140);
  let whiteCracks = 0, minLumaDelta = 0;
  for (let x = 80; x <= 120; x++) {
    const q = (70 * 200 + x) * 4;
    if (bufSepOn[q] > 235 && bufSepOn[q + 1] > 235 && bufSepOn[q + 2] > 235) whiteCracks++;
    const la = (bufSepOn[q] + bufSepOn[q + 1] + bufSepOn[q + 2]) / 3;
    const lb = (bufSepOff[q] + bufSepOff[q + 1] + bufSepOff[q + 2]) / 3;
    if (la - lb < minLumaDelta) minLumaDelta = la - lb;
  }
  assert.equal(whiteCracks, 0, 'Keep cells separate must NOT insert white bath cracks between abutting ink cells');
  assert.ok(minLumaDelta < -2, `Plateau border darkening missing: delta=${minLumaDelta.toFixed(1)}`);

  // 3. Bug 5: isolated fillDots stay smooth & circular (not lumpy polygons)
  const dots = new Fluid({ width: 400, height: 280, seed: 3 });
  dots.fillDots({ count: 35, min: 3, max: 14, gap: 4, tightness: 0.6, colors: ['#1f4e79', '#c8553d', '#d88c3a'] });
  const t0 = performance.now();
  dots.runUntilIdle();
  const ms = performance.now() - t0;
  assert.ok(dots.cells.length >= 20, `placed ${dots.cells.length} dots`);
  assert.ok(ms < 4000, `headless fillDots took ${ms.toFixed(0)} ms`);
  const d0 = dots.cells[0];
  const rs = [];
  for (let a = 0; a < 24; a++) {
    const th = (a / 24) * Math.PI * 2;
    let r = 0;
    while (r < d0.r * 2.5 && dots.shapeAt(d0.x + r * Math.cos(th), d0.y + r * Math.sin(th))?.[0]?.id === d0.id) r += 0.3;
    rs.push(r);
  }
  assert.ok(Math.max(...rs) < 1.25 * Math.min(...rs), `dot roundness ratio ${(Math.max(...rs) / Math.min(...rs)).toFixed(2)}`);
});

test('Fluid supports seed() for fresh random or repeatable layouts', async () => {
  const { runScript } = await import('./engine.js');
  const f1 = new Fluid({ width: 300, height: 210, seed: 1 });
  const f2 = new Fluid({ width: 300, height: 210, seed: 1 });
  runScript(f1, "seed(); fillDots({ count: 10, min: 2, max: 8, gap: 0.5, colors: ['#111', '#eee'] });");
  runScript(f2, f1.toScript());
  assert.equal(f1.log[0].fn, 'setSeed');
  assert.equal(f2.cells.length, f1.cells.length);
  assert.deepEqual(
    f2.cells.map((c) => [c.x, c.y, c.r, c.color]),
    f1.cells.map((c) => [c.x, c.y, c.r, c.color]),
    'toScript() replays the exact same Fluid cells',
  );
});

test('Fluid clear broom with high spreading produces zero NaNs in surfactant fields', async () => {
  const { runScript } = await import('./engine.js');
  const fluid = new Fluid({ width: 400, height: 280, seed: 7 });
  runScript(fluid, `
    bath({ color: '#25233a' });
    tile({ on: true });
    viscosity({ value: 30 });
    seed({ value: 7 });
    broom({ n: 70, size: 0.055, spread: 1, spreading: 12, color: 'clear' });
  `);
  for (let s = 0; s < 20; s++) fluid.step(1 / 60);
  const { gammaClear, gammaInk, gWeighted } = fluid._fvm;
  let bad = 0;
  for (let q = 0; q < gammaClear.length; q++) {
    if (!Number.isFinite(gammaClear[q]) || !Number.isFinite(gammaInk[q]) || !Number.isFinite(gWeighted[q])) bad++;
  }
  assert.equal(bad, 0, `expected 0 non-finite surfactant entries, got ${bad}`);
});

test('Fluid pin-blob limiter caps high-push bath speed below U, preserves push=0, and supports flow({ jet })', () => {
  const probe = (push, jet) => {
    const f = new Fluid({ width: 1000, height: 700, viscosity: 108, bath: '#050505' });
    f.tile({ on: true, offset: 'halfDrop' });
    f.setFlow({ push, cell: 7, friction: 0.05, coast: 40, jet });
    f.drop({ x: -180, y: 0, quantity: 6, color: '#ee5522' });
    f.runUntilIdle(15);
    f.rake({ path: [[-260, 0], [220, 0]], teeth: 1, speed: 55.23, D: 3.14, at: f.time });
    let maxU = 0;
    f.step();
    while (f.active.some((o) => o.kind === 'rake')) {
      f.step();
      maxU = Math.max(maxU, f.flowSpeed ?? 0);
    }
    return { maxU, rgba: push === 0 ? f.toRGBA(0.5).data : null };
  };
  const p0Fixed = probe(0, false);
  const p0Jet = probe(0, true);
  assert.equal(p0Fixed.maxU, 0);
  assert.deepEqual(p0Fixed.rgba, p0Jet.rgba, 'push=0 must be bit-identical between fixed and jet');

  const p20Fixed = probe(20, false);
  const p20Jet = probe(20, true);
  assert.ok(p20Fixed.maxU / 55.23 <= 0.90, `fixed maxU/U=${(p20Fixed.maxU / 55.23).toFixed(3)} must stay <= 0.90`);
  assert.ok(p20Jet.maxU > p20Fixed.maxU, `jet maxU=${p20Jet.maxU.toFixed(1)} should exceed fixed=${p20Fixed.maxU.toFixed(1)}`);
});

test('Fluid _radialPushBatch is continuous across half-tile boundaries for all tile offsets and conserves mass', async () => {
  const { wrap } = await import('./tile.js');
  const W = 400, H = 280, eps = 0.25;
  for (const offset of [null, 'brick', 'halfDrop']) {
    const f = new Fluid({ width: W, height: H, viscosity: 30, bath: '#050505' });
    f.tile({ on: true, offset });
    f.drop({ x: 0, y: 0, quantity: 0.4, color: '#ee5522' });
    f.runUntilIdle(15);
    const fvm = f._fvm;
    const cellA = f._dom.hx * f._dom.hy;
    const sumBefore = fvm.gammaInk.reduce((a, b) => a + b, 0) * cellA;

    f._radialPushBatch([[0, 0, 100, Infinity]]);

    const disp = (x, y) => {
      const inv = f.evalFlowInverse(x, y);
      return f._wrapRel(inv[0] - x, inv[1] - y);
    };
    const ySample = 20;
    const yTwin = offset === 'halfDrop' ? wrap(ySample - H / 2, H) : ySample;
    const dLeft = disp(W / 2 - eps, ySample);
    const dRight = disp(-W / 2 + eps, yTwin);
    const jumpX = Math.hypot(dLeft[0] - dRight[0], dLeft[1] - dRight[1]);
    assert.ok(jumpX < 0.05, `${offset ?? 'plain'} vertical seam jump=${jumpX.toFixed(4)} mm should be < 0.05`);

    const xSample = 30;
    const xTwin = offset === 'brick' ? wrap(xSample - W / 2, W) : xSample;
    const dTop = disp(xSample, H / 2 - eps);
    const dBot = disp(xTwin, -H / 2 + eps);
    const jumpY = Math.hypot(dTop[0] - dBot[0], dTop[1] - dBot[1]);
    assert.ok(jumpY < 0.05, `${offset ?? 'plain'} horizontal seam jump=${jumpY.toFixed(4)} mm should be < 0.05`);

    let bad = 0;
    let sumAfter = 0;
    for (let q = 0; q < fvm.gammaInk.length; q++) {
      const g = fvm.gammaInk[q];
      if (!Number.isFinite(g) || g < 0) bad++;
      sumAfter += g;
    }
    sumAfter *= cellA;
    assert.equal(bad, 0, `${offset ?? 'plain'} has ${bad} invalid FVM cells`);
    const relErr = Math.abs(sumAfter - sumBefore) / Math.max(1e-12, sumBefore);
    assert.ok(relErr < 1e-6, `${offset ?? 'plain'} relMassErr=${relErr} should be < 1e-6`);
  }

  for (const rLand of [200, 280]) {
    const BW = 1000, BH = 700, hw = BW / 2, hh = BH / 2, s = rLand * rLand;
    const expSink = 1 - (Math.PI * s) / (BW * BH);
    for (const offset of [null, 'brick', 'halfDrop']) {
      const f = new Fluid({ width: BW, height: BH, viscosity: 30, bath: '#050505' });
      f.tile({ on: true, offset });
      f.drop({ x: 0, y: 0, quantity: 0.4, color: '#ee5522' });
      f.runUntilIdle(15);
      const cellA = f._dom.hx * f._dom.hy;
      const sumBefore = f._fvm.gammaInk.reduce((a, b) => a + b, 0) * cellA;

      let fwd = null;
      const origCompose = f._composeToolForward.bind(f);
      f._composeToolForward = (fn, opts) => { fwd = fn; return origCompose(fn, opts); };
      f._radialPushBatch([[0, 0, s, Infinity]]);

      const out = [0, 0];
      const fDisp = (x, y) => { fwd(x, y, out); return [out[0] - x, out[1] - y]; };
      // Hole area opened around (0, 0) must match drop area π*s (plain/halfDrop are slightly oval at r=280 from periodic images, but total area matches).
      const holePts = 64, holeRing = [];
      for (let i = 0; i < holePts; i++) {
        const th = (i / holePts) * 2 * Math.PI;
        fwd(Math.cos(th), Math.sin(th), out);
        holeRing.push([out[0], out[1]]);
      }
      let holeArea = 0;
      for (let i = 0, j = holePts - 1; i < holePts; j = i++) {
        holeArea += holeRing[j][0] * holeRing[i][1] - holeRing[i][0] * holeRing[j][1];
      }
      holeArea = Math.abs(holeArea) * 0.5;
      assert.ok(Math.abs(holeArea / (Math.PI * s) - 1) < 0.02, `${offset ?? 'plain'} r=${rLand} holeArea=${holeArea.toFixed(0)} vs ${(Math.PI * s).toFixed(0)}`);
      let maxFwdJump = 0;
      const e = 0.001;
      for (let t = -0.49; t < 0.5; t += 0.04) {
        const a = fDisp(hw - e, t * BH), b = fDisp(hw + e, t * BH);
        maxFwdJump = Math.max(maxFwdJump, Math.hypot(a[0] - b[0], a[1] - b[1]));
        const c = fDisp(t * BW, hh - e), d = fDisp(t * BW, hh + e);
        maxFwdJump = Math.max(maxFwdJump, Math.hypot(c[0] - d[0], c[1] - d[1]));
      }
      assert.ok(maxFwdJump < 0.02, `${offset ?? 'plain'} r=${rLand} forward seam jump=${maxFwdJump.toFixed(4)} >= 0.02`);

      const h = 0.5;
      for (let x = -hw + 25; x < hw; x += 50) {
        for (let y = -hh + 25; y < hh; y += 50) {
          if (Math.hypot(x, y) < 0.2 * rLand + 3) continue;
          const a = fDisp(x + h, y), b = fDisp(x - h, y), c = fDisp(x, y + h), d = fDisp(x, y - h);
          const J = (1 + (a[0] - b[0]) / (2 * h)) * (1 + (c[1] - d[1]) / (2 * h)) - ((a[1] - b[1]) / (2 * h)) * ((c[0] - d[0]) / (2 * h));
          assert.ok(Math.abs(J - expSink) < 0.05, `${offset ?? 'plain'} r=${rLand} J=${J.toFixed(3)} vs expSink=${expSink.toFixed(3)}`);
        }
      }

      const invDisp = (x, y) => { const inv = f.evalFlowInverse(x, y); return f._wrapRel(inv[0] - x, inv[1] - y); };
      const yTwin = offset === 'halfDrop' ? wrap(20 - BH / 2, BH) : 20;
      const dL = invDisp(hw - e, 20), dR = invDisp(-hw + e, yTwin);
      assert.ok(Math.hypot(dL[0] - dR[0], dL[1] - dR[1]) < 0.05, `${offset ?? 'plain'} r=${rLand} inverse X seam jump`);
      const xTwin = offset === 'brick' ? wrap(30 - BW / 2, BW) : 30;
      const dT = invDisp(30, hh - e), dB = invDisp(xTwin, -hh + e);
      assert.ok(Math.hypot(dT[0] - dB[0], dT[1] - dB[1]) < 0.05, `${offset ?? 'plain'} r=${rLand} inverse Y seam jump`);

      let bad = 0, sumAfter = 0;
      for (const g of f._fvm.gammaInk) { if (!Number.isFinite(g) || g < 0) bad++; sumAfter += g; }
      assert.equal(bad, 0);
      const relErr = Math.abs(sumAfter * cellA - sumBefore) / Math.max(1e-12, sumBefore);
      assert.ok(relErr < 1e-6, `${offset ?? 'plain'} r=${rLand} relMassErr=${relErr}`);
    }
  }

  // Multi-drop batch hole-area conservation: two r=150 drops in one batch open 2 * pi * 150^2.
  {
    const BW = 1000, BH = 700, s1 = 150 * 150;
    const f = new Fluid({ width: BW, height: BH, viscosity: 30, bath: '#050505' });
    f.tile({ on: true, offset: null });
    f.step();
    let fwd = null;
    const origCompose = f._composeToolForward.bind(f);
    f._composeToolForward = (fn, opts) => { fwd = fn; return origCompose(fn, opts); };
    f._radialPushBatch([[-150, 0, s1, Infinity], [150, 0, s1, Infinity]]);
    let sumHole = 0;
    const out = [0, 0];
    for (const cx of [-150, 150]) {
      const pts = [];
      for (let i = 0; i < 64; i++) {
        const th = (i / 64) * 2 * Math.PI;
        fwd(cx + Math.cos(th), Math.sin(th), out);
        pts.push([out[0], out[1]]);
      }
      let a = 0;
      for (let i = 0, j = 63; i < 64; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
      sumHole += Math.abs(a) * 0.5;
    }
    assert.ok(Math.abs(sumHole / (2 * Math.PI * s1) - 1) < 0.02, `2-drop batch holeArea=${sumHole.toFixed(0)} vs ${(2 * Math.PI * s1).toFixed(0)}`);
  }
});

test('Fluid saveState and loadState preserve _marAge and default to 0 for legacy snapshots', () => {
  const f = new Fluid({ width: 400, height: 280, seed: 1 });
  const d = f.drop({ x: 0, y: 0, quantity: 0.8, color: '#ee5522', at: 0 });
  for (let i = 0; i < 20; i++) f.step();
  const savedAge = f._marAge;
  assert.ok(savedAge > 0, `expected _marAge > 0 after 20 ticks, got ${savedAge}`);

  const state = f.saveState();
  assert.equal(state._marAge, savedAge);
  f.runUntilIdle();
  const areaDirect = f.cellArea(d.cellId, 4);

  const restored = new Fluid({ width: 400, height: 280, seed: 1 }).loadState(state);
  assert.equal(restored._marAge, savedAge);
  restored.runUntilIdle();
  assert.ok(Math.abs(restored.cellArea(d.cellId, 4) - areaDirect) < 1e-6, 'restored drop area should match uninterrupted run');

  const legacyState = { ...state };
  delete legacyState._marAge;
  const legacyRestored = new Fluid({ width: 400, height: 280, seed: 1 }).loadState(legacyState);
  assert.equal(legacyRestored._marAge, 0);
  legacyRestored.runUntilIdle();
  assert.equal(legacyRestored.busy, false);
});

test('Fluid repeating tank: large same-colour drop inside host leaves zero pale ring across plain, brick, halfDrop', () => {
  const W = 500, H = 350, q = 7.5;
  for (const offset of [null, 'brick', 'halfDrop']) {
    const f = new Fluid({ width: W, height: H, viscosity: 108, bath: '#ffffff' });
    f.tile({ on: true, offset });
    f.setSeed({ value: 5 });
    f.drop({ x: 0, y: 0, quantity: q, color: '#c0392b', at: 0 });
    f.drop({ x: 10, y: 7.5, quantity: q * 0.7, color: '#c0392b', at: 2 });
    for (let k = 0; k < 200 && (f.busy || k < 90); k++) f.step();

    // Check rendered RGBA for pale specks inside the red host
    const rgba = f.toRGBA(2);
    const { width: w, height: h, data: d } = rgba;
    const red = (x, y) => { const i = (y * w + x) * 4; return d[i] > 120 && d[i + 2] < 70; };
    const B = (x, y) => d[(y * w + x) * 4 + 2];
    let specks = 0;
    for (let y = 7; y < h - 7; y++) {
      for (let x = 7; x < w - 7; x++) {
        if (red(x - 6, y) && red(x + 6, y) && red(x, y - 6) && red(x, y + 6)) {
          const e = B(x, y) - Math.max(B(x - 6, y), B(x + 6, y), B(x, y - 6), B(x, y + 6));
          if (e > 20) specks++;
        }
      }
    }
    assert.equal(specks, 0, `${offset ?? 'plain'} had ${specks} pale specks inside red host`);

    // Check interior atlas coverage (r < 170 around center stays solid ink without seam gaps)
    const at = f._atlas;
    let minMask = 1;
    for (let j = 0; j < at.ay; j++) {
      const y = at.y0 + (j + 0.5) * at.ahy;
      for (let i = 0; i < at.ax; i++) {
        const x = at.x0 + (i + 0.5) * at.ahx;
        if (Math.hypot(x - 10, y - 7.5) < 160) {
          const mask = at.inkMask[j * at.ax + i];
          if (mask < minMask) minMask = mask;
        }
      }
    }
    assert.ok(minMask >= 0.99, `${offset ?? 'plain'} interior minMask=${minMask}`);
  }
});

test('Fluid repeating tank: small dots on ink match traced hole area within 3% (no hMin inflation)', () => {
  for (const q of [0.002, 0.01, 0.05]) {
    const f = new Fluid({ width: 1000, height: 700, viscosity: 108, bath: '#ffffff' });
    f.tile({ on: true, offset: 'halfDrop' });
    f.setSeed({ value: 5 });
    f.drop({ x: 0, y: 0, quantity: 30, color: '#c0392b', at: 0 });
    const ops = [];
    const specs = [];
    const origPrep = f._prepareLandingDrop.bind(f);
    f._prepareLandingDrop = (op, host) => {
      const s = origPrep(op, host);
      if (s && op.at >= 1.9) specs.push(s);
      return s;
    };
    for (let i = 0; i < 20; i++) {
      const ang = (i / 20) * 2 * Math.PI;
      const r = 40 + (i % 4) * 35;
      ops.push(f.drop({ x: r * Math.cos(ang), y: r * Math.sin(ang), quantity: q, color: '#1f5a96', at: 2 }));
    }
    for (let k = 0; k < 62; k++) f.step();

    let tracedArea = 0;
    for (const s of specs) {
      if (s.rProfile) {
        let sumR2 = 0;
        for (const rv of s.rProfile) sumR2 += rv * rv;
        tracedArea += Math.PI * (sumR2 / s.rProfile.length);
      } else {
        tracedArea += Math.PI * s.rLand * s.rLand;
      }
    }
    const blueIds = new Set(ops.map((o) => o.cellId).filter(Boolean));
    const at = f._atlas;
    let atlasArea = 0;
    const cellA = at.ahx * at.ahy;
    for (let i = 0; i < at.cellId.length; i++) {
      if (blueIds.has(at.cellId[i])) atlasArea += cellA;
    }
    assert.ok(tracedArea > 500, `q=${q} expected non-zero tracedArea, got ${tracedArea}`);
    const relErr = Math.abs(atlasArea - tracedArea) / tracedArea;
    assert.ok(relErr < 0.03, `q=${q} atlasArea=${atlasArea.toFixed(1)} vs traced=${tracedArea.toFixed(1)} (${(relErr * 100).toFixed(2)}%)`);
  }
});

test('Fluid fillDots with over:false goes around settled ink (plain, halfDrop, brick, combed, clear cutout)', () => {
  for (const offset of [null, 'halfDrop', 'brick']) {
    const f = new Fluid({ width: 500, height: 350, seed: 42 });
    if (offset) f.tile({ on: true, offset });
    const n1 = f.fillDots({ count: 40, min: 1.5, max: 18, gap: 2, tightness: 0.4, colors: ['#2a6f66', '#b87333'] });
    assert.ok(n1 > 0);
    f.runUntilIdle();
    const taken = f._takenRoom(Boolean(offset), offset);
    assert.ok(taken.clearance, `${offset ?? 'plain'} should build non-null clearance from settled atlas ink`);

    const n2 = f.fillDots({ count: 40, min: 1.5, max: 18, gap: 2, tightness: 0.4, colors: ['#26619c', '#d4af37'], over: false });
    const secondOps = [...f.active, ...f.queued].filter((op) => op.kind === 'drop');
    assert.equal(secondOps.length, n2);
    let onInk = 0;
    for (const op of secondOps) {
      if (f._sampleAtlas(op.x, op.y, { withTau: false })) onInk++;
    }
    assert.equal(onInk, 0, `${offset ?? 'plain'} second fillDots over:false placed ${onInk}/${n2} dots centred on settled ink`);
  }

  // Combed filament path (_flowMoved / _postOps) and reopened clear cutout
  const fc = new Fluid({ width: 500, height: 350, seed: 7 });
  fc.drop({ x: 0, y: 0, quantity: 4, color: '#2a6f66', at: 0 });
  fc.runUntilIdle();
  fc.rake({ from: [-200, 0], to: [200, 0], teeth: 5, spacing: 25, speed: 300, at: fc.time });
  fc.runUntilIdle();
  const nCombed = fc.fillDots({ count: 40, min: 1.5, max: 15, gap: 2, tightness: 0.5, colors: ['#d4af37'], over: false });
  const combedOps = [...fc.active, ...fc.queued].filter((op) => op.kind === 'drop');
  assert.ok(nCombed > 0);
  let onThread = 0;
  for (const op of combedOps) {
    if (fc._sampleAtlas(op.x, op.y, { withTau: false })) onThread++;
  }
  assert.equal(onThread, 0, `combed tank fillDots over:false landed ${onThread}/${nCombed} dots on moved ink`);

  // Clear cutout reopens bare water inside ink
  const fClr = new Fluid({ width: 400, height: 300, seed: 9 });
  fClr.drop({ x: 0, y: 0, quantity: 40, spreading: 4, color: '#2a6f66', at: 0 });
  fClr.runUntilIdle();
  fClr.drop({ x: 0, y: 0, quantity: 12, spreading: 4, color: 'clear', at: fClr.time });
  fClr.runUntilIdle();
  const nOpen = fClr.fillDots({ count: 10, min: 1, max: 8, gap: 1, tightness: 0.5, colors: ['#d4af37'], over: false });
  assert.ok(nOpen > 0, 'clear cutout inside ink should reopen bare water for fillDots');
  const openOps = [...fClr.active, ...fClr.queued].filter((op) => op.kind === 'drop');
  assert.ok(openOps.every((op) => !fClr._sampleAtlas(op.x, op.y, { withTau: false })), 'dots land inside reopened clear hole, not surrounding ink');

  // over: true still allows dots to land on existing ink
  const fOver = new Fluid({ width: 300, height: 210, seed: 11 });
  fOver.drop({ x: 0, y: 0, quantity: 40, spreading: 4, color: '#2a6f66', at: 0 });
  fOver.runUntilIdle();
  fOver.fillDots({ count: 20, min: 2, max: 12, gap: 1, colors: ['#d4af37'], over: true });
  const overOps = [...fOver.active, ...fOver.queued].filter((op) => op.kind === 'drop');
  assert.ok(overOps.some((op) => Boolean(fOver._sampleAtlas(op.x, op.y, { withTau: false }))), 'over:true can land on existing ink');
});

test('Fluid flow-map chaining keeps stroke smooth, unbroken, and avoids destructive mid-stroke reanchors', () => {
  const m = new Fluid({ width: 1000, height: 700, atlasSize: 768, flowMaxDim: 256, physMaxDim: 128, seed: 1 });
  let reanchors = 0;
  const origRe = m._reanchorAtlas.bind(m);
  m._reanchorAtlas = () => { if (m._hasFlowTransform || m._postOps.length) reanchors++; return origRe(); };
  m.drop({ x: -60, y: 75, quantity: 2, color: '#2a2420' });
  m.drop({ x: -240, y: 75, quantity: 0.08, color: '#d4a017' });
  m.runUntilIdle(120);
  const beforeStrokeReanchors = reanchors;
  m.rake({ from: [-450, 75], to: [520, 75], teeth: 1, speed: 60, D: 36, width: 0 });
  m.runUntilIdle(200);
  assert.ok(m._flowChain.length > 0, `expected flow chain to accumulate epochs, got ${m._flowChain.length}`);
  assert.equal(reanchors - beforeStrokeReanchors, 0, 'stroke should chain epochs instead of resampling the atlas');

  // Verify smooth sub-pixel tail top edge (zero steps > 0.25 mm)
  const bg = [244, 239, 226, 255], out = [0, 0, 0, 255];
  const covAt = (x, y) => { m._evalPixelRGBA(x, y, bg, 0.25, out); return Math.max(0, Math.min(1, (244 - out[0]) / (244 - 42))); };
  const topY = [];
  for (let x = 80; x <= 220; x += 2) {
    let y = 135, prev = 0;
    for (let py = 135; py >= 76; py -= 0.25) {
      const c = covAt(x, py);
      if (c >= 0.5) { y = py + 0.25 * (c - 0.5) / Math.max(1e-6, c - prev); break; }
      prev = c;
    }
    topY.push(y);
  }
  let steps = 0;
  for (let i = 1; i < topY.length - 1; i++) {
    if (Math.abs(topY[i + 1] - 2 * topY[i] + topY[i - 1]) > 0.25) steps++;
  }
  assert.equal(steps, 0, `expected 0 stair steps on chained tail edge, got ${steps}`);
});

test('Fluid saveState/loadState preserves non-empty _flowChain with identical rendered pixels', () => {
  const m = new Fluid({ width: 320, height: 220, atlasSize: 256, flowMaxDim: 128, physMaxDim: 64, seed: 3 });
  m.drop({ x: -20, y: 0, quantity: 0.4, color: '#2a2420' });
  m.runUntilIdle(60);
  // Seed two chained epochs so _flowChain is definitely non-empty
  m.rake({ from: [-140, 20], to: [140, 20], teeth: 1, speed: 60, D: 24, width: 0 });
  for (let i = 0; i < 10 && m.busy; i++) m.step();
  m._archiveFlowEpoch();
  const chainLen = m._flowChain.length;
  assert.ok(chainLen >= 1, `expected >= 1 chained epoch, got ${chainLen}`);
  m.rake({ from: [-140, -15], to: [140, -15], teeth: 1, speed: 60, D: 24, width: 0 });
  for (let i = 0; i < 10 && m.busy; i++) m.step();
  const snap = m.saveState();
  const r1 = m._renderBuffer(120, 84);
  const m2 = new Fluid({ width: 320, height: 220, atlasSize: 256, flowMaxDim: 128, physMaxDim: 64, seed: 3 }).loadState(snap);
  assert.equal(m2._flowChain.length, m._flowChain.length);
  const r2 = m2._renderBuffer(120, 84);
  let maxDiff = 0;
  for (let i = 0; i < r1.length; i++) maxDiff = Math.max(maxDiff, Math.abs(r1[i] - r2[i]));
  assert.equal(maxDiff, 0, `restored flowChain render differed by ${maxDiff}`);
});

test('Fluid flow-chain overflow (> FLOW_CHAIN_MAX) flattens cleanly without NaN and continues', () => {
  const m = new Fluid({ width: 240, height: 180, atlasSize: 192, flowMaxDim: 96, physMaxDim: 64, seed: 5 });
  m.drop({ x: 0, y: 0, quantity: 0.3, color: '#1f4e79' });
  m.runUntilIdle(60);
  for (let k = 0; k < 14; k++) {
    m.rake({ from: [-90, (k % 2 ? 12 : -12)], to: [90, (k % 2 ? 12 : -12)], teeth: 1, speed: 80, D: 18, width: 0 });
    for (let i = 0; i < 4 && m.busy; i++) m.step();
    m._archiveFlowEpoch();
  }
  assert.ok(m._flowChain.length <= 12, `chain length ${m._flowChain.length} must stay bounded <= 12`);
  const sd = m._atlas.signedDist;
  for (let i = 0; i < sd.length; i++) assert.ok(Number.isFinite(sd[i]), `non-finite SDF at ${i}`);
  const img = m._renderBuffer(96, 72);
  let inkPx = 0;
  for (let i = 0; i < img.length; i += 4) if (img[i + 2] > img[i] + 20) inkPx++;
  assert.ok(inkPx > 50, `ink survived chain overflow (${inkPx} px)`);
});

test('Fluid directional normal SDF pullback preserves crisp stretched drop tip during reanchor', () => {
  const m = new Fluid({ width: 320, height: 220, atlasSize: 256, flowMaxDim: 128, physMaxDim: 64, seed: 7 });
  m.setMarangoni(false);
  m.drop({ x: -20, y: 0, quantity: 0.4, color: '#2a2420' });
  m.runUntilIdle(30);
  m.rake({ from: [-140, 0], to: [140, 0], teeth: 1, speed: 120, D: 36, width: 0 });
  m.runUntilIdle(30);
  const before = m._renderBuffer(160, 110);
  m._reanchorAtlas();
  const after = m._renderBuffer(160, 110);
  // Check that ink along the stretched tip survives reanchor without vanishing or smearing badly
  let tipBefore = 0, tipAfter = 0;
  for (let x = 80; x < 155; x++) {
    for (let y = 50; y < 60; y++) {
      const q = (y * 160 + x) * 4;
      if (before[q] < 180) tipBefore++;
      if (after[q] < 180) tipAfter++;
    }
  }
  assert.ok(tipBefore > 20, `expected stretched tip pixels before reanchor, got ${tipBefore}`);
  assert.ok(tipAfter >= tipBefore * 0.6, `tip lost too much coverage across reanchor: ${tipAfter} vs ${tipBefore}`);
});

test('Fluid Stormont 4-wave push opens real holes, conserves neighbor ink, and keeps host blue ink > 70%', () => {
  const run = (turpentine) => {
    const m = new Fluid({ width: 600, height: 420, seed: 101 });
    m.walls();
    m.drop({ x: -120, y: 0, quantity: 0.4, spreading: 4, gall: 1, color: '#8f242c' });
    m.settle();
    m.drop({ x: 30, y: 0, quantity: 0.4, spreading: 4, gall: 1.6, turpentine, evaporation: 3, color: '#1b4965' });
    m.runUntilIdle();
    const { width, height, data } = m.toRGBA(1);
    let blue = 0, red = 0, minX = width, maxX = -1, minY = height, maxY = -1;
    const isBlue = new Uint8Array(width * height);
    const isRed = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (data[i * 4 + 3] < 128) continue;
        if (data[i * 4 + 2] > data[i * 4] + 20) {
          blue++; isBlue[i] = 1;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        } else if (data[i * 4] > data[i * 4 + 2] + 40) { red++; isRed[i] = 1; }
      }
    }
    // Count bare-bath pixels enclosed horizontally by blue ink (holes).
    let holePx = 0;
    for (let y = minY; y <= maxY; y++) {
      let lx = -1, rx = -1;
      for (let x = minX; x <= maxX; x++) {
        if (isBlue[y * width + x]) { if (lx < 0) lx = x; rx = x; }
      }
      if (lx < 0) continue;
      for (let x = lx + 1; x < rx; x++) {
        const i = y * width + x;
        if (!isBlue[i] && !isRed[i]) holePx++;
      }
    }
    return { blue, red, holePx, clrMass: m.clearMass() };
  };
  const base = run(0);
  const t07 = run(0.7);
  assert.ok(t07.clrMass > 0, 'Stormont injected clear surfactant mass');
  assert.ok(t07.holePx > 0.15 * (t07.blue + t07.holePx), `expected visible holes > 15% of footprint, got ${t07.holePx} / ${t07.blue + t07.holePx}`);
  assert.ok(t07.blue > base.blue * 0.70, `blue dropped too far: ${t07.blue} vs ${base.blue}`);
  assert.ok(Math.abs(t07.red - base.red) / base.red < 0.05, `neighbor red drifted: ${t07.red} vs ${base.red}`);
});

test('Fluid calm() during progressive surfactant feeding deposits remaining mass without losing ink', () => {
  const mFull = new Fluid({ width: 600, height: 400, seed: 42, eosMode: 'soft' });
  mFull.walls();
  mFull.drop({ x: 0, y: 0, quantity: 0.3, spreading: 25, color: '#1b4965' });
  mFull.runUntilIdle();

  const mCalm = new Fluid({ width: 600, height: 400, seed: 42, eosMode: 'soft' });
  mCalm.walls();
  mCalm.drop({ x: 0, y: 0, quantity: 0.3, spreading: 25, color: '#1b4965' });
  for (let i = 0; i < 4; i++) mCalm.step();
  mCalm.calm({ at: mCalm.time });
  mCalm.runUntilIdle();

  assert.ok(Math.abs(mCalm.inkMass() - mFull.inkMass()) < 1e-3, `calm() dropped unfed ink: ${mCalm.inkMass()} vs ${mFull.inkMass()}`);
});

test('Fluid progressive surfactant feeding caps high-spreading broom peak concentration and finishes cleanly', () => {
  const m = new Fluid({ width: 600, height: 400, seed: 42, eosMode: 'soft' });
  m.walls();
  m.broom({ n: 60, spreading: 25, color: '#1b4965' });
  let maxG = 0;
  for (let i = 0; i < 45; i++) {
    m.step();
    const { gammaInk, gammaClear } = m._fvm;
    for (let q = 0; q < gammaInk.length; q++) {
      const g = gammaInk[q] + gammaClear[q];
      if (g > maxG) maxG = g;
    }
  }
  assert.ok(maxG < 60, `expected progressive feeding to keep maxG < 60 (was 162), got ${maxG.toFixed(1)}`);
  assert.ok((m._cflDroppedDt ?? 0) < 0.1, `unexpected dropped dt: ${m._cflDroppedDt}`);
  assert.ok(m.inkMass() > 1e5, 'all broom ink mass deposited');
});

test('Fluid multi-label cellSdf keeps nested drop-on-drop inner border crisp through reanchors and saveState/loadState', () => {
  const m = new Fluid({ width: 400, height: 280, seed: 11, eosMode: 'soft' });
  m.walls();
  m.setGall({ on: true, start: 1, step: 0.4 });
  m.drop({ x: 0, y: 0, quantity: 0.8, color: '#2b1e16', at: 0 });
  m.runUntilIdle();
  m.drop({ x: 10, y: 0, quantity: 0.15, color: '#e8dcc8', at: m.time });
  m.runUntilIdle();
  // Stretch the nested pair with a rake so _reanchorAtlas() runs on inner color-vs-color boundary
  m.fullRake({ angle: 90, teeth: 4, D: 16, speed: 120 });
  m.runUntilIdle();

  assert.ok(m._atlas.cellSdf?.length === m._dom.aN, 'cellSdf allocated with atlas dimensions');
  // Measure color transition width along a horizontal scanline across the inner light drop
  const scan = m.toRGBA(2);
  let transitions = 0;
  let midBlend = 0;
  const row = Math.round(scan.height * 0.5);
  for (let x = 1; x < scan.width - 1; x++) {
    const q = (row * scan.width + x) * 4;
    const qp = (row * scan.width + x - 1) * 4;
    const lum = 0.299 * scan.data[q] + 0.587 * scan.data[q + 1] + 0.114 * scan.data[q + 2];
    const lump = 0.299 * scan.data[qp] + 0.587 * scan.data[qp + 1] + 0.114 * scan.data[qp + 2];
    if (Math.abs(lum - lump) > 40) transitions++;
    if (lum > 70 && lum < 185) midBlend++;
  }
  assert.ok(transitions >= 2, `expected nested inner color edges along scanline, got ${transitions}`);
  assert.ok(midBlend <= 12, `expected crisp inner transition band (<= 12 px total across edges), got ${midBlend}`);

  // Round-trip saveState / loadState preserves cellSdf bit-for-bit
  const saved = m.saveState();
  assert.ok(saved.grid?.cellSdf?.length === m._dom.aN, 'saveState includes grid.cellSdf');
  const m2 = new Fluid({ width: 400, height: 280, seed: 11, eosMode: 'soft' });
  m2.loadState(saved);
  let maxDiff = 0;
  for (let i = 0; i < m._atlas.cellSdf.length; i++) {
    maxDiff = Math.max(maxDiff, Math.abs(m._atlas.cellSdf[i] - m2._atlas.cellSdf[i]));
  }
  assert.equal(maxDiff, 0, 'loadState must restore cellSdf exactly');
});

test('Fluid large Stormont drop (open tank, qty=12 and qty=53, turp=0.80) forms closed ink veins instead of a hollow ring', () => {
  const run = (quantity, turpentine) => {
    const m = new Fluid({ width: 1000, height: 700, gridCell: 10, seed: 42 });
    m.drop({ x: 0, y: 0, quantity, dispersion: Infinity, color: '#42261c', turpentine, evaporation: turpentine > 0 ? 0.8 : 0, at: 0 });
    for (let i = 0; i < 60; i++) m.step();
    const img = m.toRGBA(0.25);
    const { width: w, height: h, data } = img;
    let brown = 0;
    for (let i = 0; i < w * h; i++) {
      const r = data[i * 4], g = data[i * 4 + 1];
      if (r < 120 && r > g + 8) brown++;
    }
    const countBands = (isRow, idx) => {
      const len = isRow ? w : h;
      let bands = 0, inDark = false;
      for (let k = 0; k < len; k++) {
        const px = isRow ? (idx * w + k) * 4 : (k * w + idx) * 4;
        const dark = data[px] < 120 && data[px] > data[px + 1] + 8;
        if (dark && !inDark) bands++;
        inDark = dark;
      }
      return bands;
    };
    return {
      brown,
      clearMass: m.clearMass(),
      hBands: countBands(true, Math.floor(h / 2)),
      vBands: countBands(false, Math.floor(w / 2)),
    };
  };
  const b12 = run(12, 0);
  const s12 = run(12, 0.8);
  assert.ok(s12.clearMass > 0, 'qty=12 Stormont injected clear surfactant mass');
  assert.ok(s12.hBands >= 4 && s12.vBands >= 4, `qty=12 expected >= 4 closed ink bands across center (got h=${s12.hBands}, v=${s12.vBands})`);
  assert.ok(s12.brown >= b12.brown * 0.65, `qty=12 expected brown retention >= 65% of baseline (${s12.brown} vs ${b12.brown})`);

  const b53 = run(53, 0);
  const s53 = run(53, 0.8);
  assert.ok(s53.clearMass > 0, 'qty=53 Stormont injected clear surfactant mass');
  assert.ok(s53.hBands >= 2 && s53.vBands >= 2, `qty=53 expected closed ink veins across center (got h=${s53.hBands}, v=${s53.vBands})`);
  assert.ok(s53.brown >= b53.brown * 0.65, `qty=53 expected brown retention >= 65% of baseline (${s53.brown} vs ${b53.brown})`);
});

test('Fluid Stormont turpentine slider monotonically expands footprint and open hole share (evap=0 and evap=0.8)', () => {
  const run = (turpentine, evaporation) => {
    const m = new Fluid({ width: 1000, height: 700, seed: 42, bath: '#fcfaf5' });
    m.drop({ x: 0, y: 0, quantity: 0.4, color: '#4a2010', turpentine, evaporation });
    m.runUntilIdle();
    const { width: w, height: h, data } = m.toRGBA(0.5);
    let ink = 0, rMax = 0;
    const cx = w / 2, cy = h / 2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (data[i] < 160 && data[i] > data[i + 2] + 15) {
          ink++;
          const d = Math.hypot((x - cx) * 2, (y - cy) * 2);
          if (d > rMax) rMax = d;
        }
      }
    }
    const disk = Math.PI * (rMax / 2) ** 2;
    const openShare = disk > 0 ? Math.max(0, 1 - ink / disk) : 0;
    return { ink, rMax, openShare };
  };

  for (const evap of [0, 0.8]) {
    const base = run(0, evap);
    const ts = [0.1, 0.4, 0.7, 1.0];
    const results = ts.map((t) => ({ t, ...run(t, evap) }));
    for (let i = 1; i < results.length; i++) {
      assert.ok(
        results[i].rMax >= results[i - 1].rMax - 0.5,
        `evap=${evap}: expected monotonic rMax from t=${results[i - 1].t} (${results[i - 1].rMax.toFixed(1)}) to t=${results[i].t} (${results[i].rMax.toFixed(1)})`,
      );
    }
    const first = results[0];
    const last = results[results.length - 1];
    if (evap === 0) {
      assert.ok(
        last.rMax >= 1.35 * first.rMax,
        `evap=0: expected rMax(1.0) >= 1.35 * rMax(0.1), got ${last.rMax.toFixed(1)} vs ${first.rMax.toFixed(1)}`,
      );
      assert.ok(
        last.openShare >= 0.42,
        `evap=0: expected openShare(1.0) >= 0.42, got ${(last.openShare * 100).toFixed(1)}%`,
      );
    } else {
      assert.ok(
        last.openShare >= 0.25,
        `evap=0.8: expected openShare(1.0) >= 0.25, got ${(last.openShare * 100).toFixed(1)}%`,
      );
    }
    assert.ok(
      last.openShare > first.openShare + 0.12,
      `evap=${evap}: expected openShare to rise > 12pp from t=0.1 (${(first.openShare * 100).toFixed(1)}%) to t=1.0 (${(last.openShare * 100).toFixed(1)}%)`,
    );
    for (const res of results) {
      assert.ok(
        res.ink >= base.ink * 0.75,
        `evap=${evap} t=${res.t}: expected host ink >= 75% of baseline (${res.ink} vs ${base.ink})`,
      );
    }
  }
});

test('Fluid exact radial-push inverse roundtrips open, multi-drop, and tiled halfDrop without interior sign-flip', () => {
  const o1 = [0, 0];
  const o2 = [0, 0];

  // Single open drop across all zones + interior r < rLand
  {
    const cx = 10, cy = -5, rLand = 28.15;
    const pushes = [[cx, cy, rLand * rLand, rLand * 8]];
    const fwd = makePeriodicRadialStepFn(pushes, 1000, 700, false, null, null, 1, 1);
    const inv = makeRadialInverseFn(pushes, 1000, 700, false, null, null, 1, 1);
    let maxErr = 0;
    for (let r = 0.01; r < 240; r += 0.5) {
      const x = cx + r * 0.8, y = cy + r * 0.6;
      fwd(x, y, o1);
      inv(o1[0], o1[1], o2);
      maxErr = Math.max(maxErr, Math.hypot(o2[0] - x, o2[1] - y));
    }
    assert.ok(maxErr < 1e-4, `single open maxErr=${maxErr}`);
    for (let r = 0; r < rLand; r += 1) {
      inv(cx + r * 0.8, cy + r * 0.6, o2);
      assert.equal(Math.hypot(o2[0] - cx, o2[1] - cy), 0, `interior r=${r} must map to drop center`);
    }
  }

  // 12-drop open batch (multi-step)
  {
    const pushes = [];
    for (let i = 0; i < 12; i++) pushes.push([-300 + (i % 4) * 180, -200 + Math.floor(i / 4) * 180, 625, 200]);
    const steps = 4;
    const fwd = makePeriodicRadialStepFn(pushes, 1000, 700, false, null, null, 1, steps);
    const inv = makeRadialInverseFn(pushes, 1000, 700, false, null, null, 1, steps);
    let maxErr = 0;
    for (let x = -400; x <= 400; x += 25) {
      for (let y = -300; y <= 300; y += 25) {
        let px = x, py = y;
        for (let st = 0; st < steps; st++) { fwd(px, py, o1); px = o1[0]; py = o1[1]; }
        inv(px, py, o2);
        maxErr = Math.max(maxErr, Math.hypot(o2[0] - x, o2[1] - y));
      }
    }
    assert.ok(maxErr < 1e-3, `12-drop open maxErr=${maxErr}`);
  }

  // Tiled halfDrop multi-drop (periodic torus + blend zone)
  {
    const W = 500, H = 350, offset = 'halfDrop';
    const tf = makeTileField(W, H, offset);
    const pushes = [[0, 0, 900, Infinity], [80, 50, 400, Infinity], [-90, 60, 500, Infinity]];
    const kScale = torusBatchScale(pushes, W, H);
    const steps = 6;
    const fwd = makePeriodicRadialStepFn(pushes, W, H, true, offset, tf, kScale, steps);
    const inv = makeRadialInverseFn(pushes, W, H, true, offset, tf, kScale, steps);
    let maxErr = 0;
    for (let x = -220; x <= 220; x += 20) {
      for (let y = -150; y <= 150; y += 20) {
        if (pushes.some(([px0, py0]) => Math.hypot(wrapX(x - px0, y - py0, W, H, offset), wrapY(x - px0, y - py0, W, H, offset)) < 1)) continue;
        let px = x, py = y;
        for (let st = 0; st < steps; st++) { fwd(px, py, o1); px = o1[0]; py = o1[1]; }
        inv(px, py, o2);
        maxErr = Math.max(maxErr, Math.hypot(wrapX(o2[0] - x, o2[1] - y, W, H, offset), wrapY(o2[0] - x, o2[1] - y, W, H, offset)));
      }
    }
    assert.ok(maxErr < 1e-2, `tiled halfDrop maxErr=${maxErr}`);
  }
});

test('Fluid stacked off-center same-color leaf drops leave zero interior holes at FluidGL grid ratios', () => {
  const m = new Fluid({
    width: 1000, height: 700, seed: 7,
    physMaxDim: 256, flowMaxDim: 512, atlasSize: 1024, flowTargetFull: false,
  });
  runScript(m, `
    tile({ on: false }); separate({ on: false });
    flow({ preset: 'calm' }); viscosity({ value: 60 }); flow({ friction: 9, coast: 1 });
    const TEAL = '#1f7268', HT = 100 * ASPECT;
    const dot = (x, y, r, color, speed = 4) => drop({ x, y: y / ASPECT, quantity: Math.PI * r * r / HT, spreading: 1, dispersion: speed, color });
    const pull = (pts, D, speed = 11) => stylus({ path: pts.map(p => [p[0], p[1] / ASPECT]), D, speed });
    const leaves = [
      { a: [40, 35], L: 10.12, W: 2.84, c: 1, s: 0 },
      { a: [35, 55], L: 6.04, W: 1.76, c: -0.15, s: -0.988 },
      { a: [44, 55], L: 8.55, W: 2.40, c: -0.05, s: -0.998 },
    ];
    const at = (l, d) => [l.a[0] + l.c * d, l.a[1] + l.s * d];
    const leafDot = (l, d, r) => { const p = at(l, d); dot(p[0], p[1], r, TEAL, 3.5); };
    leaves.forEach((l) => leafDot(l, 0.35, 0.85)); settle();
    leaves.forEach((l) => pull([at(l, 0.4), at(l, l.L * 0.3)], 0.38)); settle();
    leaves.forEach((l) => leafDot(l, l.L * 0.33, l.W * 0.55)); settle();
    leaves.forEach((l) => leafDot(l, l.L * 0.46, l.W * 0.72)); settle();
    leaves.forEach((l) => leafDot(l, l.L * 0.64, l.W * 0.92)); settle();
  `);
  let ticks = 0;
  while (m.busy && ticks < 2000) { m.step(); ticks++; }

  // 2D interior-hole check: bare-bath pixel (cov < 0.5) enclosed on all 4 cardinal sides within 3mm by ink (cov > 0.5).
  const countHoles = (x0, x1, y0, y1) => {
    let holes = 0;
    for (let y = y0; y <= y1; y += 0.5) {
      for (let x = x0; x <= x1; x += 0.5) {
        if (m._evalPixelDetailed(x, y, 0.5).cov >= 0.5) continue;
        if (m._evalPixelDetailed(x - 3, y, 0.5).cov > 0.5
          && m._evalPixelDetailed(x + 3, y, 0.5).cov > 0.5
          && m._evalPixelDetailed(x, y - 3, 0.5).cov > 0.5
          && m._evalPixelDetailed(x, y + 3, 0.5).cov > 0.5) {
          holes++;
        }
      }
    }
    return holes;
  };
  assert.equal(countHoles(-105, 10, -32, 32), 0, 'leaf 0 must have zero interior cream holes');
  assert.equal(countHoles(-195, -125, -210, -100), 0, 'leaf 11 (upper half) must have zero interior cream holes');
  assert.equal(countHoles(-195, -125, 100, 210), 0, 'leaf 11 (lower half) must have zero interior cream holes');
});

test('Fluid pulled stem growth with separate(false) has zero gaps from bare-bath FVM pushHost', () => {
  const m = new Fluid({ width: 1000, height: 700, seed: 7 });
  runScript(m, `
    tile({ on: false }); separate({ on: false });
    flow({ preset: 'calm' }); viscosity({ value: 60 }); flow({ friction: 9, coast: 1 });
    const TEAL = '#1f7268', HT = 100 * ASPECT, hyp = Math.hypot;
    const dot = (x, y, r, color, speed = 4) => drop({ x, y: y / ASPECT, quantity: Math.PI * r * r / HT, spreading: 1, dispersion: speed, color });
    const pull = (pts, D, speed = 11) => stylus({ path: pts.map(p => [p[0], p[1] / ASPECT]), D, speed });
    const toward = (a, b, d) => { const m = hyp(b[0] - a[0], b[1] - a[1]) || 1; return [a[0] + (b[0] - a[0]) * d / m, a[1] + (b[1] - a[1]) * d / m]; };
    const J = [];
    for (let k = 0; k <= 8; k++) J.push([20 + k * 5, 35]);
    for (let k = 0; k < J.length - 1; k++) {
      dot(J[k][0], J[k][1], 1.12, TEAL); settle();
      pull([toward(J[k], J[k + 1], 0.45), J[k + 1]], 0.4); settle();
    }
    dot(J[J.length - 1][0], J[J.length - 1][1], 0.8, TEAL); settle();
  `);
  let ticks = 0;
  while (m.busy && ticks < 3000) { m.step(); ticks++; }
  let gaps = [];
  let inInk = false, gapStart = null;
  for (let x = -300; x <= 100; x += 1) {
    let maxCov = 0;
    for (let y = -4; y <= 4; y += 1) {
      const cov = m._evalPixelDetailed(x, y, 0.5).cov;
      if (cov > maxCov) maxCov = cov;
    }
    if (maxCov > 0.3) {
      if (gapStart !== null) { gaps.push([gapStart, x - 1]); gapStart = null; }
      inInk = true;
    } else if (inInk && gapStart === null) {
      gapStart = x;
    }
  }
  assert.deepEqual(gaps, [], `expected zero stem gaps, got ${JSON.stringify(gaps)}`);
});

test('Fluid tiled halfDrop & brick radial push has no sheet-jump cliff in flow map', () => {
  for (const offset of [null, 'brick', 'halfDrop']) {
    const m = new Fluid({ width: 500, height: 350, seed: 1 });
    m._applyTile({ on: true, offset });
    m._ensureDomains();
    m._radialPushBatch([[-240, 100, 400, Infinity], [200, -75, 400, Infinity]]);
    const { mx, my } = m._dom;
    const { dx, dy } = m._flow;
    let maxJump = 0;
    for (let j = 0; j < my; j++) {
      for (let i = 0; i < mx; i++) {
        const q = j * mx + i;
        if (i + 1 < mx) {
          const qr = q + 1;
          maxJump = Math.max(maxJump, Math.hypot(dx[qr] - dx[q], dy[qr] - dy[q]));
        }
        if (j + 1 < my) {
          const qu = q + mx;
          maxJump = Math.max(maxJump, Math.hypot(dx[qu] - dx[q], dy[qu] - dy[q]));
        }
      }
    }
    assert.ok(maxJump < 60, `offset=${offset ?? 'straight'} flow jump=${maxJump.toFixed(1)}mm (expected < 60mm)`);
  }
});

test('Fluid close unequal radial pushes invert cleanly with computeRadialSteps', () => {
  const pushes = [[18, 0, 64, 200], [0, 0, 625, 200]];
  const steps = computeRadialSteps(pushes, 1000, 700, false, 1, null);
  assert.ok(steps > 1, `expected steps > 1 for close unequal pushes, got ${steps}`);
  const fwd = makePeriodicRadialStepFn(pushes, 1000, 700, false, null, null, 1, steps);
  const inv = makeRadialInverseFn(pushes, 1000, 700, false, null, null, 1, steps);
  const o1 = [0, 0], o2 = [0, 0];
  let maxErr = 0;
  for (let x = -40; x <= 60; x += 0.5) {
    // Skip non-injective head-on collision interval where Drop 1 (r=25) physically swallows Drop 0 (x=18).
    if (x >= -0.5 && x <= 18.5) continue;
    let px = x, py = 0;
    for (let st = 0; st < steps; st++) { fwd(px, py, o1); px = o1[0]; py = o1[1]; }
    inv(px, py, o2);
    maxErr = Math.max(maxErr, Math.hypot(o2[0] - x, o2[1]));
  }
  assert.ok(maxErr < 0.05, `close unequal pushes maxErr=${maxErr.toFixed(4)}mm`);
  // Smooth non-oscillating inversion across Drop 0's shifted hole (x in [28, 36]).
  let prevInvX = -Infinity;
  for (let x = 28; x <= 36; x += 0.5) {
    inv(x, 0, o2);
    assert.ok(o2[0] >= prevInvX - 1e-6, `non-monotonic inv at x=${x}: ${o2[0]} < ${prevInvX}`);
    prevInvX = o2[0];
  }
});

test('Fluid overlapping same-color drops keep strict interior coverage >= 0.95 (no inward-arc sNorm seam)', () => {
  const m = new Fluid({
    width: 1000, height: 700, seed: 7,
    physMaxDim: 256, flowMaxDim: 512, atlasSize: 1024, flowTargetFull: false,
  });
  m.separate({ on: false });
  m.setFlow({ preset: 'calm' });
  m.setViscosity({ value: 60 });
  m.setFlow({ friction: 9, coast: 1 });
  // Drop 1 (r=20) at (0,0), Drop 2 (r=18) at (0,0) offset so Drop 2 lands ~2.2mm inside Drop 1's left rim
  const HT = 70;
  m.drop({ x: 0, y: 0, quantity: Math.PI * 20 * 20 / 1000 * 10, spreading: 1, dispersion: Infinity, color: '#1f7268', at: 0 });
  m.step();
  const x1 = -16; // inside Drop 1 (left rim around -20 -> drop r=10 lands close to rim)
  m.drop({ x: x1, y: 0, quantity: Math.PI * 10 * 10 / 1000 * 10, spreading: 1, dispersion: Infinity, color: '#1f7268', at: 0.05 });
  for (let k = 0; k < 4; k++) m.step();
  // Check interior along y=0 from right of Drop 2 toward Drop 1 center (strict cov >= 0.95)
  let minCov = 1, minX = 0;
  for (let x = -16; x <= 10; x += 0.25) {
    const cov = m._evalPixelDetailed(x, 0, 0.5).cov;
    if (cov < minCov) { minCov = cov; minX = x; }
  }
  assert.ok(minCov >= 0.95, `interior minCov=${minCov.toFixed(3)} at x=${minX} (expected >= 0.95)`);
  void HT;
});

test('FluidGL without WebGL (noGpu) forwards customInvFn and opens host ring on drop-on-drop', () => {
  const m = new FluidGL({ width: 500, height: 350, seed: 3, noGpu: true });
  m.drop({ x: 0, y: 0, quantity: 6, color: '#c0392b', dispersion: Infinity, at: 0 });
  m.step();
  m.drop({ x: 0, y: 0, quantity: 1.5, color: '#1f5a96', dispersion: Infinity, at: m.time });
  m.step();
  m.step();
  // Host red ink must be pushed outward beyond the blue drop radius
  const at = m._atlas;
  let redOutside = 0, blueInside = 0;
  for (let j = 0; j < at.ay; j++) {
    const y = at.y0 + (j + 0.5) * at.ahy;
    for (let i = 0; i < at.ax; i++) {
      const x = at.x0 + (i + 0.5) * at.ahx;
      const r = Math.hypot(x, y);
      const q = j * at.ax + i;
      if (at.cellId[q] === 2 && r < 18) blueInside++;
      if (at.cellId[q] === 1 && r > 22) redOutside++;
    }
  }
  assert.ok(blueInside > 10, `expected blue drop stamped inside host, got ${blueInside}`);
  assert.ok(redOutside > 10, `expected red host pushed outward, got ${redOutside}`);
});

test('Fluid clear drop landing near ink triggers pushHost and keeps FVM/atlas consistent', () => {
  const m = new Fluid({ width: 500, height: 350, seed: 1 });
  m.drop({ x: 0, y: 0, quantity: 4, color: '#1f7268', dispersion: Infinity, at: 0 });
  m.step();
  const massBefore = m.inkMass();
  // Drop clear ink just outside the rim where FVM gInk > 0.01
  const op = m.drop({ x: 26, y: 0, quantity: 1, clear: true, dispersion: Infinity, at: 0.05 });
  m.step();
  const massAfter = m.inkMass();
  assert.ok(Math.abs(massAfter - massBefore) / Math.max(1e-9, massBefore) < 0.05, `ink mass changed from ${massBefore} to ${massAfter}`);
  assert.ok(op.sank !== true);
});
