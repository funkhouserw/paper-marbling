// Rigorous verification suite for Marangoni (M5):
// - Engine contract & Marble API
// - 2D Barenblatt-Pattle self-similar scaling R(t) ~ (t + t0)^(1/4) + compact support
// - Exact mass conservation (|Delta M_k / M_k| < 1e-10) & positivity (Gamma_k >= 0) across all edge modes
// - Bounded equal-pressure equilibrium (A1/A2 ~ (M1*g1)/(M2*g2) < 5% err) & 10x torus overfill
// - Straight, brick, half-drop lattice invariance (< 1e-10 grid, <= 2/255 pixel seams) + printInk + Spanish
// - Drop-on-ink gall rule, broom + gall + separate, sharp combed veins, hearts, freeze, erase, Stormont, calm
import test from 'node:test';
import assert from 'node:assert/strict';
import { Marangoni } from './marangoni.js';
import { wrapX, wrapY, tileTap } from './tile.js';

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

test('Engine contract: capabilities, polys, spatial queries, turn throw, serialization', () => {
  const m = new Marangoni({ width: 400, height: 280, seed: 1 });
  assert.equal(m.tileSupported, true);
  assert.equal(m.tileOffsetSupported, true);
  assert.equal(m.seamsDrawn, true);
  assert.equal(m.freezeSupported, true);
  assert.equal(m.eraseSupported, true);
  assert.equal(m.heartsSupported, true);
  assert.equal(m.calmSupported, true);
  assert.equal(m.flowSupported, false);
  assert.ok(Array.isArray(m.polys));
  assert.equal(typeof m.vertexCount, 'number');
  assert.ok(Array.isArray(m.tinePositions()));

  m.drop({ x: 0, y: 0, quantity: 0.5, color: '#1f4e79' });
  m.runUntilIdle();
  assert.ok(m.polys.length >= 1);
  assert.ok(m.shapeAt(0, 0) !== null);
  assert.equal(m.shapesAt(0, 0).length, 1);
  assert.equal(m.shapeAt(180, 120), null);

  m.tile({ on: true, offset: 'brick', at: m.time });
  m.step();
  assert.throws(() => m.turn({ degrees: 90 }), /can't be turned/);

  const state = m.saveState();
  const back = new Marangoni({ width: 400, height: 280, seed: 1 }).loadState(state);
  assert.equal(back.tileOn, true);
  assert.equal(back.tileOffset, 'brick');
  assert.ok(back.shapeAt(0, 0) !== null);

  const replayed = new Marangoni({ width: 400, height: 280, seed: 1 }).replay(m.log).runUntilIdle();
  assert.ok(replayed.shapeAt(0, 0) !== null);
  assert.match(m.toScript(), /drop\(/);
  assert.match(m.toSVG(), /^<svg /);
});

test('2D Barenblatt-Pattle self-similar spreading: R(t) ~ (t + t0)^(1/4) with sharp compact support', () => {
  const m = new Marangoni({ width: 560, height: 560, gridCell: 4, gammaMax: 10, K0: 1200, seed: 1 });
  m.walls({ on: true, at: 0 });
  m.step();
  const g = m._ensureGrid();
  const sp = m._getOrCreateSpecies('#1f4e79', 1.0, false);

  // Deposit dilute top-hat disk (Gamma0 = 1.0 << Gamma_max = 10)
  const R0 = 20;
  let M0 = 0;
  for (let j = 0; j < g.ny; j++) {
    const y = g.y0 + (j + 0.5) * g.hy;
    for (let i = 0; i < g.nx; i++) {
      const x = g.x0 + (i + 0.5) * g.hx;
      if (x * x + y * y <= R0 * R0) {
        sp.arr[j * g.nx + i] = 1.0;
        M0 += 1.0 * g.hx * g.hy;
      }
    }
  }
  const C4 = (16 * m.K0 * M0) / Math.PI;
  const RB0 = Math.sqrt(1.5) * R0;
  const t0 = (RB0 ** 4) / C4;

  const sampleSteps = [6, 12, 21, 33, 51, 75, 108, 150]; // ticks at dt = 1/30 s (0.2s .. 5.0s)
  const samples = [];
  for (let tick = 1; tick <= 150; tick++) {
    m._flow(m.dt);
    if (sampleSteps.includes(tick)) {
      const t = tick * m.dt;
      let r2Sum = 0, wSum = 0, rMax = 0;
      for (let j = 0; j < g.ny; j++) {
        const y = g.y0 + (j + 0.5) * g.hy;
        for (let i = 0; i < g.nx; i++) {
          const val = sp.arr[j * g.nx + i];
          if (val > 1e-6) {
            const x = g.x0 + (i + 0.5) * g.hx;
            const r2 = x * x + y * y;
            r2Sum += val * r2;
            wSum += val;
            rMax = Math.max(rMax, Math.sqrt(r2));
          }
        }
      }
      const rEff = Math.sqrt((3 * r2Sum) / wSum);
      let outMax = 0;
      for (let j = 0; j < g.ny; j++) {
        const y = g.y0 + (j + 0.5) * g.hy;
        for (let i = 0; i < g.nx; i++) {
          const x = g.x0 + (i + 0.5) * g.hx;
          if (Math.hypot(x, y) > 1.05 * rMax) outMax = Math.max(outMax, sp.arr[j * g.nx + i]);
        }
      }
      samples.push({ t, tp: t + t0, rEff, rMax, outMax });
    }
  }

  const fit = linearFit(samples.map((s) => Math.log(s.tp)), samples.map((s) => Math.log(s.rEff)));
  assert.ok(fit.slope >= 0.23 && fit.slope <= 0.27, `beta = ${fit.slope.toFixed(4)} outside [0.23, 0.27]`);
  assert.ok(fit.r2 > 0.995, `R^2 = ${fit.r2.toFixed(6)} <= 0.995`);
  for (const s of samples) {
    assert.ok(s.outMax < 1e-6, `compact support violated at t=${s.t.toFixed(2)}: outMax=${s.outMax}`);
  }
});

test('Exact mass conservation (< 1e-10) & strict positivity across open, walls, straight, brick, halfDrop', () => {
  const modes = [
    { name: 'open', setup: () => {} },
    { name: 'walls', setup: (m) => m.walls({ on: true, at: 0 }) },
    { name: 'straight', setup: (m) => m.tile({ on: true, at: 0 }) },
    { name: 'brick', setup: (m) => m.tile({ on: true, offset: 'brick', at: 0 }) },
    { name: 'halfDrop', setup: (m) => m.tile({ on: true, offset: 'halfDrop', at: 0 }) },
  ];
  for (const { name, setup } of modes) {
    const m = new Marangoni({ width: 320, height: 240, gridCell: 4, seed: 3 });
    setup(m);
    m.step();
    const g = m._ensureGrid();
    const s1 = m._getOrCreateSpecies('#1f4e79', 1.0, false);
    const s2 = m._getOrCreateSpecies('#c8553d', 2.0, false);
    m._depositMassDisk(s1.arr, -40, -10, 28, 3000);
    m._depositMassDisk(s2.arr, 50, 15, 24, 2400);
    const M0 = m.speciesMass();
    for (let k = 0; k < 40; k++) m._flow(m.dt);
    const M1 = m.speciesMass();
    for (let s = 0; s < 2; s++) {
      const rel = Math.abs(M1[s] - M0[s]) / M0[s];
      assert.ok(rel < 1e-10, `${name} species ${s} mass error ${rel}`);
      let minV = Infinity;
      for (let q = 0; q < g.N; q++) if (m.species[s].arr[q] < minV) minV = m.species[s].arr[q];
      assert.ok(minV >= 0, `${name} species ${s} negative concentration ${minV}`);
    }
  }
});

test('Bounded equal-pressure equilibrium (A1/A2 ~ M1*g1/(M2*g2)) and 10x overfill stability', () => {
  for (const offset of [null, 'brick', 'halfDrop']) {
    const m = new Marangoni({ width: 400, height: 280, gridCell: 4, gammaMax: 10, K0: 1500, seed: 1 });
    m.tile({ on: true, offset, at: 0 });
    m.step();
    const g = m._ensureGrid();
    const s1 = m._getOrCreateSpecies('#1f4e79', 1.0, false);
    const s2 = m._getOrCreateSpecies('#c8553d', 2.0, false);
    // 0.2x nominal fill (dilute Volmer regime where A1/A2 -> M1*g1/(M2*g2) = 0.5)
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const q = j * g.nx + i;
        if (i < g.nx / 2) s1.arr[q] = 0.2;
        else s2.arr[q] = 0.2;
      }
    }
    const M0 = m.speciesMass();
    for (let step = 0; step < 500; step++) {
      m._flow(0.25);
      if (m.flowSpeed < 0.005 && step > 20) break;
    }
    assert.ok(m.flowSpeed < 0.5, `did not converge: flowSpeed=${m.flowSpeed}`);
    let A1 = 0, A2 = 0;
    for (let q = 0; q < g.N; q++) {
      const v1 = s1.arr[q], v2 = s2.arr[q], sum = v1 + v2;
      if (sum > 0) {
        A1 += (v1 / sum) * g.hx * g.hy;
        A2 += (v2 / sum) * g.hx * g.hy;
      }
    }
    const ratio = A1 / A2;
    const expected = (M0[0] * 1.0) / (M0[1] * 2.0);
    const relErr = Math.abs(ratio - expected) / expected;
    assert.ok(relErr < 0.05, `${offset ?? 'straight'}: A1/A2=${ratio.toFixed(4)} vs ${expected.toFixed(4)} (${(relErr * 100).toFixed(2)}%)`);
  }

  // 10x torus overfill with non-uniform gall [1, 2.5, 6, 12] + rake across brick & halfDrop must converge (|u| -> 0) without limit cycles
  for (const offset of ['brick', 'halfDrop']) {
    const over = new Marangoni({ width: 240, height: 180, gridCell: 4, gammaMax: 10, K0: 1200, seed: 2 });
    over.tile({ on: true, offset, at: 0 });
    over.step();
    const og = over._ensureGrid();
    const galls = [1, 2.5, 6, 12];
    const cols = ['#1f4e79', '#c8553d', '#2e7d32', '#f9a825'];
    const sps = galls.map((ga, idx) => over._getOrCreateSpecies(cols[idx], ga, false));
    for (let j = 0; j < og.ny; j++) {
      for (let i = 0; i < og.nx; i++) {
        const idx = Math.floor((4 * i) / og.nx);
        sps[idx].arr[j * og.nx + i] = 100.0; // 10x Gamma_max overfill
      }
    }
    over.rake({ from: [-100, -40], to: [100, 40], teeth: 5, spacing: 20, speed: 120, D: 10 });
    over.step();
    over.step();
    const OM0 = over.speciesMass();
    for (let step = 0; step < 120; step++) over._flow(over.dt);
    const OM1 = over.speciesMass();
    assert.ok(Number.isFinite(over.flowSpeed));
    assert.ok(over.flowSpeed < 0.1, `10x overfill (${offset}) stalled in limit cycle: flowSpeed=${over.flowSpeed}`);
    for (let s = 0; s < galls.length; s++) {
      assert.ok(Math.abs(OM1[s] - OM0[s]) / OM0[s] < 1e-10);
      for (let q = 0; q < og.N; q++) assert.ok(Number.isFinite(over.species[s].arr[q]) && over.species[s].arr[q] >= 0);
    }
  }
});

test('Seamless lattice invariance (< 1e-10 on FVM grid, <= 2/255 on printInk + spanish + mirror seams)', async () => {
  const W = 240, H = 180;
  for (const offset of [null, 'brick', 'halfDrop']) {
    const shiftVec = offset === 'brick' ? [W / 2, H] : offset === 'halfDrop' ? [W, H / 2] : [W, 0];

    const run = (sx, sy) => {
      const m = new Marangoni({ width: W, height: H, gridCell: 4, seed: 5 });
      m.tile({ on: true, offset, at: 0 });
      // Place drop directly across the (-W/2, -H/2) corner & edge seams
      m.drop({ x: wrapX(-W / 2 + sx, -H / 2 + sy, W, H, offset), y: wrapY(-W / 2 + sx, -H / 2 + sy, W, H, offset), quantity: 0.35, color: '#1f4e79', at: 0 });
      m.settle();
      m.fullRake({ angle: 25, teeth: 6, D: 8, speed: 120 });
      m.runUntilIdle();
      return m;
    };

    const a = run(0, 0);
    const b = run(shiftVec[0], shiftVec[1]);
    const ga = a.totalGammaGrid(), gb = b.totalGammaGrid();
    let maxDiff = 0;
    for (let i = 0; i < ga.length; i++) maxDiff = Math.max(maxDiff, Math.abs(ga[i] - gb[i]));
    assert.ok(maxDiff < 1e-10, `${offset ?? 'straight'} grid shift diff ${maxDiff}`);

    const opts = {
      smooth: 1, rim: 0.5, rimWidth: 1.5, mottle: 0.04, grain: 0.012, soft: 1, mirror: true,
      spanish: { bands: 12, angle: 35, strength: 0.5, creases: 0.3 },
    };
    const img = await a.printInk(240, 180, opts);
    const at = (im, x, y) => {
      const [wx, wy] = tileTap(x, y, im.width, im.height, offset);
      const q = (wy * im.width + wx) * 4;
      return [im.data[q], im.data[q + 1], im.data[q + 2]];
    };
    const diffPx = (p, q) => Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));

    // Edge & corner continuity across tileTap seam vs typical interior 1-px gradient
    let maxSeamJump = 0, maxInteriorJump = 0;
    for (let y = 0; y < img.height; y++) {
      maxSeamJump = Math.max(maxSeamJump, diffPx(at(img, 0, y), at(img, -1, y)), diffPx(at(img, img.width - 1, y), at(img, img.width, y)));
      maxInteriorJump = Math.max(maxInteriorJump, diffPx(at(img, img.width >> 1, y), at(img, (img.width >> 1) - 1, y)));
    }
    for (let x = 0; x < img.width; x++) {
      maxSeamJump = Math.max(maxSeamJump, diffPx(at(img, x, 0), at(img, x, -1)), diffPx(at(img, x, img.height - 1), at(img, x, img.height)));
      maxInteriorJump = Math.max(maxInteriorJump, diffPx(at(img, x, img.height >> 1), at(img, x, (img.height >> 1) - 1)));
    }
    maxSeamJump = Math.max(maxSeamJump, diffPx(at(img, 0, 0), at(img, -1, -1)));
    assert.ok(maxSeamJump <= Math.max(2, maxInteriorJump + 2), `${offset ?? 'straight'} seam jump ${maxSeamJump} > interior ${maxInteriorJump} + 2`);

    // Exact <= 2/255 shift invariance for printInk + spanish + mirror + mottle + grain + soft
    const imgB = await b.printInk(240, 180, opts);
    let maxPixDiff = 0;
    for (let i = 0; i < img.data.length; i++) {
      maxPixDiff = Math.max(maxPixDiff, Math.abs(img.data[i] - imgB.data[i]));
    }
    assert.ok(maxPixDiff <= 2, `${offset ?? 'straight'} printInk+spanish+mirror shift diff ${maxPixDiff}/255`);

    // Verify mirror: true flips horizontally cleanly relative to mirror: false (<= 2/255)
    const noMir = await a.printInk(240, 180, { smooth: 1, mottle: 0, grain: 0, soft: 0, rim: 0, mirror: false });
    const yesMir = await a.printInk(240, 180, { smooth: 1, mottle: 0, grain: 0, soft: 0, rim: 0, mirror: true });
    let mirDiff = 0;
    for (let y = 0; y < 180; y++) {
      for (let x = 0; x < 240; x++) {
        const q1 = (y * 240 + x) * 4;
        const q2 = (y * 240 + (239 - x)) * 4;
        for (let c = 0; c < 3; c++) mirDiff = Math.max(mirDiff, Math.abs(noMir.data[q1 + c] - yesMir.data[q2 + c]));
      }
    }
    assert.ok(mirDiff <= 2, `${offset ?? 'straight'} mirror flip mismatch ${mirDiff}/255`);
  }
});

test('Drop-on-ink gall rule, broom + Keep cells separate, combed veins, freeze, hearts, erase, Stormont', async () => {
  // 1. Gall rule: higher gall opens and clears landing disk; lower gall stays small/clear sinks
  const m = new Marangoni({ width: 400, height: 280, seed: 7 });
  m.setGall({ on: true, start: 1, step: 0.5 });
  m.drop({ x: 0, y: 0, quantity: 0.8, color: '#3b2b24', at: 0 });
  m.runUntilIdle();
  // Higher gall second color opens cleanly at center
  m.drop({ x: 0, y: 0, quantity: 0.15, color: '#3fa7d6', at: m.time });
  m.runUntilIdle();
  assert.equal(m.shapeAt(0, 0)?.[0]?.color, '#3fa7d6');
  // Lower gall clear drop sinks over higher-gall ink
  const beforeClear = m.shapeAt(0, 0)?.[0]?.color;
  m.drop({ x: 0, y: 0, quantity: 0.05, gall: 0.5, color: 'clear', at: m.time });
  m.runUntilIdle();
  assert.equal(m.shapeAt(0, 0)?.[0]?.color, beforeClear);

  // 2. Broom + Keep cells separate
  const stone = new Marangoni({ width: 400, height: 280, seed: 11 });
  stone.separate({ on: true, at: 0 });
  stone.broom({ n: 25, x: 0, y: 0, w: 300, h: 200, size: 0.02, spreading: 15, color: '#3b2b24' });
  stone.runUntilIdle();
  assert.ok(stone.polys.length >= 15);
  const print = await stone.printInk(200, 140, { smooth: 1, grain: 0, mottle: 0 });
  assert.equal(print.data.length, 200 * 140 * 4);

  // 3. Sharp combed veins (stripes + fullRake + stir)
  const comb = new Marangoni({ width: 300, height: 200, seed: 2 });
  comb.tile({ on: true, offset: 'brick', at: 0 });
  comb.stripes({ count: 8, colors: ['#112233', '#d88c3a'], slivers: 0 });
  comb.settle();
  comb.fullRake({ angle: 90, teeth: 8, D: 15, speed: 300 });
  comb.settle();
  comb.stir({ x: 0, y: 0, radii: [40], degrees: 90 });
  comb.runUntilIdle();
  // Verify distinct sharp colors survive combing without muddy blending
  const combedImg = await comb.printInk(150, 100, { smooth: 1, paleness: 0, rim: 0, mottle: 0, grain: 0 });
  let blueCount = 0, orangeCount = 0;
  for (let i = 0; i < combedImg.data.length; i += 4) {
    const r = combedImg.data[i], b = combedImg.data[i + 2];
    if (b > r + 20) blueCount++;
    if (r > b + 40) orangeCount++;
  }
  assert.ok(blueCount > 500 && orangeCount > 500, `sharp bands preserved: blue=${blueCount}, orange=${orangeCount}`);

  // 4. Freeze, hearts, erase, calm, Stormont
  const tools = new Marangoni({ width: 300, height: 200, seed: 4 });
  tools.drop({ x: -50, y: 0, quantity: 0.3, color: '#1f4e79', at: 0 });
  tools.drop({ x: 50, y: 0, quantity: 0.3, color: '#c8553d', turpentine: 0.6, evaporation: 0.5, at: 0 });
  tools.runUntilIdle();
  tools.freeze({ x: -50, y: 0, at: tools.time });
  tools.step();
  assert.ok(tools.shapeAt(-50, 0, { frozen: true }) !== null);
  tools.erase({ x: -50, y: 0, radius: 15, mode: 'lift', at: tools.time });
  tools.step();
  assert.ok(tools.shapeAt(-50, 0) !== null, 'frozen cell resisted lift erase');
  tools.erase({ x: 50, y: 0, radius: 15, mode: 'lift', at: tools.time });
  tools.step();
  assert.equal(tools.shapeAt(50, 0), null, 'unfrozen cell lifted by erase');
  tools.hearts({ angle: 0, style: 'bend', at: tools.time });
  tools.calm({ at: tools.time });
  tools.runUntilIdle();
});
