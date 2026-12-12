// Gall water is one clean surface: clear drops that meet join into one hole, including across repeating seams.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Marble } from './engine.js';
import { Film } from './film.js';
import { unionLoops } from './union.js';

const area = ({ xy, n }) => {
  let s = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) s += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return Math.abs(s) / 2;
};
const disc = (x, y, r, n = 32) => ({ xy: Float64Array.from({ length: n * 2 }, (_, i) => (i % 2 ? y + r * Math.sin((i >> 1) / n * 2 * Math.PI) : x + r * Math.cos((i >> 1) / n * 2 * Math.PI))), n });
// Engine units: mm and quantity as drop() takes them (not UI dial positions).
const tank = (Engine, clears) => {
  const m = new Engine({ width: 1000, height: 700, seed: 1, viscosity: 1000 });
  m.drop({ x: 500, y: 350, quantity: 3, color: '#222222' });
  m.runUntilIdle();
  for (const c of clears) { m.drop({ quantity: 0.2, color: 'clear', ...c }); m.runUntilIdle(); }
  return m;
};
const holes = (m) => m.polys.filter((p) => p.hole);
const hash = (m) => {
  const h = createHash('sha256');
  for (const p of m.polys) { h.update(p.color + (p.group ?? '') + p.n); h.update(Buffer.from(p.xy.buffer, p.xy.byteOffset, p.n * 16)); }
  return h.digest('hex');
};

test('unionLoops: crossing squares join, nested nest, touching join only within tol, a gap stays apart', () => {
  const a = disc(0, 0, 10, 64), u = (b, tol) => unionLoops(a.xy, a.n, b.xy, b.n, tol);
  assert.equal(u(disc(15, 0, 10, 64)).kind, 'joined');
  assert.equal(u(disc(0, 0, 3)).kind, 'b-in-a');
  assert.equal(u(disc(20.3, 0, 10, 64), 0.6).kind, 'joined');
  assert.equal(u(disc(20.3, 0, 10, 64)).kind, 'apart');
  assert.equal(u(disc(22, 0, 10, 64), 0.6).kind, 'apart');
  const r = u(disc(15, 0, 10, 64));
  const lens = 2 * 100 * Math.acos(0.75) - 15 * Math.sqrt(100 - 56.25); // overlap of two r=10 discs 15 apart
  assert.ok(Math.abs(area(r) - (2 * area(a) - lens)) < 0.02 * area(a));
});

for (const [name, Engine] of [['Classic', Marble], ['Film', Film]]) {
  test(`${name}: a clear drop landing inside a hole grows that hole, not a second shape`, () => {
    const one = tank(Engine, [{ x: 500, y: 350 }]);
    const two = tank(Engine, [{ x: 500, y: 350 }, { x: 500, y: 350, quantity: 0.05 }]);
    assert.equal(holes(two).length, 1);
    assert.equal(two.polys.length, 2, 'only the ink drop and the welded clear hole remain');
    assert.ok(area(holes(two)[0]) > area(holes(one)[0]));
  });

  test(`${name}: two clear drops that overlap or touch make one loop`, () => {
    for (const gap of [24, 30]) {
      const m = tank(Engine, [{ x: 500 - gap / 2, y: 350 }, { x: 500 + gap / 2, y: 350 }]);
      assert.equal(holes(m).length, 1, `gap ${gap}`);
    }
  });

  test(`${name}: colour left between two holes stays two loops`, () => {
    const m = tank(Engine, [{ x: 500 - 45, y: 350 }, { x: 500 + 45, y: 350 }]);
    assert.equal(holes(m).length, 2);
    const ink = m.polys.find((p) => !p.hole);
    assert.ok(area(ink) > 0);
    // The strip between them is real ink: the holes are wider apart than the touch tolerance (1.2 mm).
    const [h, k] = holes(m);
    let gap = Infinity;
    for (let i = 0; i < h.n; i++) for (let j = 0; j < k.n; j++) gap = Math.min(gap, Math.hypot(h.xy[i * 2] - k.xy[j * 2], h.xy[i * 2 + 1] - k.xy[j * 2 + 1]));
    assert.ok(gap > 1.2, `gap ${gap}`);
  });

  test(`${name}: colour drops only, and far-apart gall, are untouched and replay identically`, () => {
    const colours = () => {
      const m = new Engine({ width: 1000, height: 700, seed: 3, viscosity: 1000 });
      m.drop({ x: 400, y: 300, quantity: 1, color: '#cc3333' });
      m.drop({ x: 450, y: 320, quantity: 1, color: '#3333cc' });
      m.runUntilIdle();
      return hash(m);
    };
    assert.equal(colours(), colours());
    const far = () => hash(tank(Engine, [{ x: 350, y: 350, quantity: 0.1 }, { x: 650, y: 350, quantity: 0.1 }]));
    assert.equal(far(), far());
    assert.equal(holes(tank(Engine, [{ x: 350, y: 350, quantity: 0.1 }, { x: 650, y: 350, quantity: 0.1 }])).length, 2);
    const joined = () => hash(tank(Engine, [{ x: 488, y: 350 }, { x: 512, y: 350 }]));
    assert.equal(joined(), joined());
  });

  test(`${name}: two clear drops landing together keep their hole`, () => {
    const m = new Engine({ width: 300, height: 200, seed: 1 });
    m.drop({ x: 0, y: 0, quantity: 3, color: '#224466', at: 0 });
    m.runUntilIdle();
    m.drop({ x: -6, y: 0, quantity: 0.05, color: 'clear' });
    m.drop({ x: 6, y: 0, quantity: 0.05, color: 'clear' });
    m.runUntilIdle();
    assert.equal(holes(m).length, 1);
  });
}

for (const offset of [null, 'brick', 'halfDrop']) {
  test(`Classic repeating (${offset ?? 'straight'}): gall holes meeting across the seam weld into one loop`, () => {
    const W = 400, H = 300;
    const m = new Marble({ width: W, height: H, seed: 1 });
    m.tile({ on: true, offset });
    m.stripes({ count: 2, colors: ['#224466', '#224466'], variation: 0, wobble: 0, slivers: 0 });
    m.runUntilIdle();
    // Place two clear drops straddling a periodic seam:
    // straight: x = -W/2 + 8 and x = W/2 - 8 (16 mm apart modulo W)
    // brick: (0, H/2 - 8) and (W/2, -H/2 + 8) (16 mm apart modulo brick lattice)
    // halfDrop: (W/2 - 8, 0) and (-W/2 + 8, H/2) (16 mm apart modulo halfDrop lattice)
    const pair = offset === 'brick'
      ? [{ x: 0, y: H / 2 - 8 }, { x: W / 2, y: -H / 2 + 8 }]
      : offset === 'halfDrop'
        ? [{ x: W / 2 - 8, y: 0 }, { x: -W / 2 + 8, y: H / 2 }]
        : [{ x: -W / 2 + 8, y: 0 }, { x: W / 2 - 8, y: 0 }];
    for (const p of pair) {
      m.drop({ ...p, quantity: 0.08, color: 'clear' });
      m.runUntilIdle();
    }
    const welded = holes(m);
    assert.equal(welded.length, 1, `clear holes across ${offset ?? 'straight'} seam weld into one standalone cutout`);

    // A clear drop landing inside the welded hole from the opposite side of the seam grows it without leaving a stray shape.
    const insideOtherSide = offset === 'brick'
      ? { x: W / 2, y: -H / 2 + 2 }
      : offset === 'halfDrop'
        ? { x: -W / 2 + 2, y: H / 2 }
        : { x: W / 2 - 2, y: 0 };
    m.drop({ ...insideOtherSide, quantity: 0.02, color: 'clear' });
    m.runUntilIdle();
    assert.equal(holes(m).length, 1, 'third clear drop across seam welds into the same hole');
    assert.equal(m.polys.filter((p) => p.clear).length, 1, 'exactly one welded clear hole remains');
    assert.ok(m.polys.every((p) => !p.clear || p.hole), 'no stray non-hole clear polygon');
    assert.equal(m.shapeAt(insideOtherSide.x, insideOtherSide.y), null, 'hole shows bare bath on the other side of the seam');
  });
}
