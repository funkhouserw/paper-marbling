// Clear (gall-water) drops cut real holes; Stormont's turpentine breaks a colour into a lace of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';

const area = ({ xy, n }) => {
  let s = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) s += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return Math.abs(s) / 2;
};
const tank = () => new Marble({ width: 1000, height: 700, seed: 1 });

test('a clear drop inside ink cuts a real hole as a standalone clear cutout', () => {
  const m = tank();
  m.drop({ quantity: 1, color: '#2c4f86' });
  m.settle();
  m.drop({ quantity: 0.1, spreading: 1, color: 'clear' });
  m.runUntilIdle();
  assert.equal(m.polys.length, 2);
  const [ink, hole] = m.polys;
  assert.ok(!ink.clear && !ink.group);
  assert.ok(hole.clear && hole.hole && !hole.group);
  assert.equal(m.shapeAt(0, 0), null, 'nothing at the hole');
});

test('a clear drop on open water only pushes, and one too weak for the ink under it sinks', () => {
  const m = tank();
  m.drop({ x: 200, quantity: 0.3, color: 'clear' });
  m.runUntilIdle();
  assert.ok(m.polys.every((p) => p.color === 'rgba(0,0,0,0)'), 'invisible on open water');
  const s = tank();
  s.drop({ quantity: 1, gall: 3, color: '#2c4f86' });
  s.settle();
  s.drop({ quantity: 0.1, gall: 1, color: 'clear' });
  s.runUntilIdle();
  assert.equal(s.polys.length, 1, 'the weak gall water sank');
});

test('turpentine breaks only its own colour into many holes, more with more, and replays exactly', () => {
  const run = (turpentine) => {
    const m = tank();
    m.drop({ x: -250, quantity: 0.8, color: '#a8322d' });
    m.drop({ x: 250, quantity: 0.8, turpentine, color: '#e2b23a' });
    m.runUntilIdle();
    return m;
  };
  const few = run(0.3);
  const many = run(0.9);
  const holesNear = (m, cx) => m.polys.filter((p) => p.clear && Math.abs(p.xy[0] - cx) < 220).length;
  const holes = (m) => m.polys.filter((p) => p.clear).length;
  assert.equal(holesNear(few, -250), 0, 'the other colour stays solid');
  assert.ok(holes(few) >= 20 && holes(few) <= 75, `few holes: ${holes(few)}`);
  assert.ok(holes(many) > holes(few) && holes(many) <= 75, `many holes: ${holes(many)}`);
  assert.equal(few.log.length, 2, 'only the two drops are logged');
  const again = tank().replay(few.log);
  again.runUntilIdle();
  assert.equal(again.polys.length, few.polys.length);
  assert.equal(mShapeCheck(few), null);
});
function mShapeCheck(m) {
  const h = m.polys.find((p) => p.clear);
  return h ? m.shapeAt(h.xy[0] * 0.5 + h.xy[Math.floor(h.n / 2) * 2] * 0.5, h.xy[1] * 0.5 + h.xy[Math.floor(h.n / 2) * 2 + 1] * 0.5) : null;
}

test('evaporation closes the holes partway', () => {
  const holeArea = (evaporation) => {
    const m = tank();
    m.drop({ quantity: 0.8, turpentine: 0.5, evaporation, color: '#e2b23a' });
    m.runUntilIdle();
    return m.polys.slice(1).reduce((s, p) => s + area(p), 0);
  };
  const open = holeArea(0);
  const closed = holeArea(2);
  assert.ok(closed < open * 0.8, `${closed} vs ${open}`);
});

test('clear cuts through every layer of ink at its point, down to the bath', () => {
  for (const Engine of [Marble]) {
    const m = new Engine({ width: 600, height: 420, seed: 1 });
    m.drop({ quantity: 3, color: '#1a2a66' });
    m.drop({ quantity: 1, color: '#d8b84a', at: 0 });
    m.runUntilIdle();
    assert.equal(m.shapesAt(0, 0).length, 2, 'two layers over the middle');
    m.drop({ quantity: 0.3, spreading: 1, color: 'clear' });
    m.runUntilIdle();
    assert.equal(m.shapesAt(0, 0).length, 0, 'bare bath');
  }
});

// #44: in Film and Wake a Stormont's few hundred holes open together. Each source pinned away all the
// drift it read, its neighbours' push included, so the ring was pulled in on itself and its middle
// crushed into hairline scribbles; and the ring's rest area was fed what the holes asked for, not
// what they took, so it read as squeezed past its cap.
test('a Stormont in Film and Wake opens outward into a lace: the ring keeps its ink and is not squeezed', async () => {
  const { Film } = await import('./film.js');
  const { Wake } = await import('./wake.js');
  for (const [Engine, extra] of [[Film, {}], [Wake, { viscosity: 227 }]]) {
    const m = new Engine({ width: 400, height: 300, seed: 3, ...extra });
    m.drop({ quantity: 1, dispersion: 0.6, turpentine: 0.65, color: '#8a6a30' });
    let rest = 0;
    while (!m.polys[0]?.a0 && m.time < 20) { m.step(); rest = m.polys[0] ? area(m.polys[0]) : 0; }
    m.runUntilIdle();
    const ring = m.polys[0];
    const holes = m.polys.filter((p) => p !== ring && p.clear);
    assert.ok(holes.length >= 30 && holes.length <= 75, `${Engine.name}: ${holes.length} holes`);
    const ink = area(ring) - holes.reduce((s, h) => s + area(h), 0);
    assert.ok(area(ring) > 2.2 * rest, `${Engine.name}: the ring opened outward (${area(ring).toFixed(0)} vs ${rest.toFixed(0)} at rest)`);
    assert.ok(ink > 0.85 * rest, `${Engine.name}: its ink kept (${ink.toFixed(0)} of ${rest.toFixed(0)})`);
    assert.ok(ring.a0 / area(ring) < 1.1, `${Engine.name}: not read as squeezed (τ ${(ring.a0 / area(ring)).toFixed(2)})`);
    const points = m.polys.reduce((s, p) => s + p.n, 0);
    assert.ok(points < 30000, `${Engine.name}: no hairline scribble (${points} points)`);
  }
});

test('Bug 3: Classic, Film, and Wake match high-turpentine Stormont stretch at t=0.5 and t=1.0 without sub-mm ghosts', async () => {
  const { Film } = await import('./film.js');
  const { Wake } = await import('./wake.js');
  for (const [Engine, extra] of [[Marble, {}], [Film, {}], [Wake, { viscosity: 227 }]]) {
    const run = (turpentine) => {
      const m = new Engine({ width: 500, height: 350, seed: 3, ...extra });
      m.drop({ quantity: 1, dispersion: 0.6, turpentine, color: '#8a6a30' });
      let rest = 0;
      while (!m.polys[0]?.a0 && m.time < 20) { m.step(); rest = m.polys[0] ? area(m.polys[0]) : 0; }
      m.runUntilIdle();
      const ring = m.polys[0];
      const holes = m.polys.filter((p) => p.clear);
      const minHole = Math.min(...holes.map(area));
      return { holes: holes.length, minHole, stretch: area(ring) / rest, tau: ring.a0 / area(ring) };
    };
    const mid = run(0.5);
    const high = run(1.0);
    assert.ok(mid.holes >= 25 && mid.holes <= 75, `${Engine.name} t=0.5 holes=${mid.holes}`);
    assert.ok(high.holes >= 40 && high.holes <= 75, `${Engine.name} t=1.0 holes=${high.holes}`);
    assert.ok(mid.minHole > 100 && high.minHole > 200, `${Engine.name}: no choked micro-bubbles (${mid.minHole.toFixed(1)}, ${high.minHole.toFixed(1)})`);
    assert.ok(mid.stretch > 2.0, `${Engine.name} t=0.5 stretch=${mid.stretch.toFixed(2)}`);
    assert.ok(high.stretch > 5.0 && high.stretch > 2 * mid.stretch, `${Engine.name} t=1.0 dramatic stretch=${high.stretch.toFixed(2)} vs ${mid.stretch.toFixed(2)}`);
    assert.ok(high.tau < 1.15, `${Engine.name} t=1.0 tau=${high.tau.toFixed(2)}`);
  }
  // Bounded walls cap Stormont share and bath gall does not sink Stormont holes.
  const bounded = new Marble({ width: 400, height: 300, seed: 1 });
  bounded.walls();
  bounded.setGall({ on: true, start: 3, step: 1 });
  bounded.drop({ quantity: 2, spreading: 4, turpentine: 1.0, color: '#224466' });
  bounded.runUntilIdle();
  const holes = bounded.polys.filter((p) => p.clear);
  assert.ok(holes.length >= 20 && holes.length <= 180, `bounded gall-on Stormont kept ${holes.length} holes`);
  assert.ok(area(bounded.polys[0]) <= 1.05 * 400 * 300, 'bounded tank Stormont stays within tank area');
});

test('Stormont fly-out expands by phi/(1 - phi), pushes neighbours, and batched evaporation relaxes without per-hole erase ops', () => {
  const m = new Marble({ width: 600, height: 400, seed: 2 });
  m.walls();
  m.drop({ x: -160, y: 0, quantity: 0.4, spreading: 4, color: '#aa2222' });
  m.runUntilIdle();
  const xSpan = (poly) => {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < poly.n; i++) {
      if (Math.abs(poly.xy[i * 2 + 1]) < 10) {
        lo = Math.min(lo, poly.xy[i * 2]);
        hi = Math.max(hi, poly.xy[i * 2]);
      }
    }
    return hi - lo;
  };
  const w0 = xSpan(m.polys[0]);
  m.drop({ x: 30, y: 0, quantity: 0.8, turpentine: 0.8, evaporation: 2, color: '#224488' });
  let peakRingArea = 0;
  let wPeak = w0;
  let sawBatchedStormont = false;
  for (let i = 0; i < 400 && m.busy; i++) {
    m.step();
    if (m.active.some((o) => o.kind === 'stormont')) {
      sawBatchedStormont = true;
      assert.equal(m.active.some((o) => o.kind === 'erase'), false, 'batched contraction avoids per-hole erase ops');
    }
    const ring = m.polys.find((p) => p.color === '#224488' && !p.hole);
    if (ring) peakRingArea = Math.max(peakRingArea, area(ring));
    wPeak = Math.min(wPeak, xSpan(m.polys[0]));
  }
  assert.ok(sawBatchedStormont, 'ran batched stormont contraction');
  const ring = m.polys.find((p) => p.color === '#224488' && !p.hole);
  const restStormont = Math.PI * ((0.8 * 1000) / (m.film * Math.PI)) * 4;
  // At turpentine = 0.8, phi = 0.63 -> fly-out A_out / A_ink = 1 / (1 - 0.63) ≈ 2.7x
  assert.ok(peakRingArea > 1.8 * restStormont, `fly-out expanded ring (${peakRingArea.toFixed(0)} vs rest ${restStormont.toFixed(0)})`);
  assert.ok(wPeak < w0 - 5, `neighbour squeezed during fly-out (${wPeak.toFixed(1)} vs ${w0.toFixed(1)})`);
  assert.ok(area(ring) < peakRingArea * 0.85, `ring contracted on evaporation (${area(ring).toFixed(0)} vs peak ${peakRingArea.toFixed(0)})`);
  assert.ok(xSpan(m.polys[0]) > wPeak, `neighbour relaxed after evaporation (${xSpan(m.polys[0]).toFixed(1)} vs ${wPeak.toFixed(1)})`);
});

test('0.17–0.34 mm Stormont lace threads survive ribbonCut while ordinary 0.25 mm threads are cut', () => {
  const makeStrip = (w, stormont = false) => {
    const pts = [];
    for (let a = 0; a <= 32; a++) { const t = -Math.PI / 2 + (a / 32) * Math.PI; pts.push([60 + 20 * Math.cos(t), 20 * Math.sin(t)]); }
    for (let i = 60; i >= 0; i--) pts.push([-60 + i * 2, w / 2]);
    for (let i = 0; i <= 60; i++) pts.push([-60 + i * 2, -w / 2]);
    const xy = new Float64Array(pts.length * 4);
    pts.forEach(([x, y], i) => { xy[i * 2] = x; xy[i * 2 + 1] = y; });
    return { xy, n: pts.length, color: '#aa2222', ...(stormont ? { stormont: true } : {}) };
  };
  const mStormont = new Marble({ width: 600, height: 420, seed: 1 });
  const vein = makeStrip(0.25, true);
  mStormont.polys = [vein];
  mStormont._cutFilaments();
  assert.equal(mStormont.polys[0].n, vein.n, '0.25 mm Stormont thread is protected');

  const mPlain = new Marble({ width: 600, height: 420, seed: 1 });
  const plain = makeStrip(0.25, false);
  const beforeN = plain.n;
  mPlain.polys = [plain];
  mPlain._cutFilaments();
  assert.ok(mPlain.polys[0].n < beforeN, 'ordinary 0.25 mm thread is still cut');
});

test('tools.js defaults Stormont evaporation to 3 s with 0.1 s step for drop, broom, and spray (Bug 2)', async () => {
  const { TOOLS } = await import('./tools.js');
  assert.equal(TOOLS.drop.params.evaporation[1], 3);
  assert.equal(TOOLS.drop.params.evaporation[4], 0.1);
  const calls = [];
  const stub = {
    random: () => 0.5,
    broom: (o) => calls.push(['broom', o]),
    spray: (o) => calls.push(['spray', o]),
  };
  TOOLS.broom.act({ m: stub, v: { count: 10, quantity: 2, scatter: 20, variation: 0.5, thin: 0.5, turpentine: 0.6 }, point: [0, 0], ink: { color: '#112233', shimmer: 0 }, place: (fn) => fn(0) });
  TOOLS.spray.act({ m: stub, v: { n: 10, radius: 15, max: 1, smallest: 20, sizes: 'even', sprayColors: 'one', thin: 0.5, turpentine: 0.5 }, point: [0, 0], ink: { color: '#112233', shimmer: 0 }, inks: [{ color: '#112233' }], place: (fn) => fn(0) });
  assert.equal(calls[0][1].evaporation, 3);
  assert.equal(calls[1][1].evaporation, 3);
});
