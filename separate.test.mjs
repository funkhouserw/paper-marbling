// Keep cells separate: fronts that meet keep a hairline seam; a same-colour drop inside merges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';
import { ThinFilm } from './thinfilm.js';
import { Film } from './film.js';
import { Wake } from './wake.js';
import { GridInk } from './gridink.js';
import { seamed, SEAM } from './seam.js';

// What's drawn at (x, y): the colour of the topmost path in the SVG that covers it, or the bath.
const insideD = (d, x, y) => {
  let inside = false;
  for (const loop of d.split('Z').filter(Boolean)) {
    const pts = loop.replace('M', '').split('L').map((p) => p.split(' ').map(Number));
    for (let i = 0, k = pts.length - 1; i < pts.length; k = i++) {
      const [ax, ay] = pts[k], [bx, by] = pts[i];
      if ((ay > -y) !== (by > -y) && x < ax + ((-y - ay) * (bx - ax)) / (by - ay)) inside = !inside;
    }
  }
  return inside;
};
const colourAt = (m, x, y) => {
  const svg = m.toSVG();
  const clips = new Map([...svg.matchAll(/<clipPath id="([^"]+)"><path d="([^"]+)"\/><\/clipPath>/g)].map(([, id, d]) => [id, d]));
  let found = 'bath';
  for (const [tag, fill, d] of svg.matchAll(/<path fill="([^"]+)"[^>]* d="([^"]+)"/g)) {
    const clip = tag.match(/clip-path="url\(#([^)]+)\)"/);
    if (clip && !insideD(clips.get(clip[1]), x, y)) continue;
    if (insideD(d, x, y)) found = fill;
  }
  return found;
};

const twoDrops = (on, color2 = '#224466', Engine = Marble) => {
  const m = new Engine({ width: 200, height: 140, seed: 1 });
  if (!on) m.separate({ on: false, at: 0 });
  m.drop({ x: -12, y: 0, quantity: 1, color: '#224466', at: 0 });
  m.drop({ x: 12, y: 0, quantity: 1, color: color2, at: 0 });
  for (let t = 0; t < 4000 && m.busy; t++) m.step();
  return m;
};

// Where the two drops meet: the point on the line between them where the left drop's outline ends.
// Where an outline crosses the line y = 0: its furthest crossing to the right (or left).
const crossing = (poly, right = true) => {
  let best = right ? -Infinity : Infinity;
  for (let i = 0, k = poly.n - 1; i < poly.n; k = i++) {
    const ay = poly.xy[k * 2 + 1], by = poly.xy[i * 2 + 1];
    if ((ay > 0) === (by > 0)) continue;
    const x = poly.xy[k * 2] + ((0 - ay) * (poly.xy[i * 2] - poly.xy[k * 2])) / (by - ay);
    best = right ? Math.max(best, x) : Math.min(best, x);
  }
  return best;
};
// Where the two drops meet: the point on the line between them where the left drop's outline ends.
const meeting = (m) => crossing(m.polys[0], true);

test('separate is on by default and logged when changed', () => {
  const m = new Marble({ width: 100, height: 100, seed: 1 });
  assert.equal(m.separateOn, true);
  m.separate({ on: false, seam: 1, at: 0 });
  m.step();
  assert.equal(m.separateOn, false);
  assert.equal(m.seam, 1);
  assert.deepEqual(m.log.at(-1), { fn: 'separate', args: { on: false, seam: 1, at: 0 } });
});

test('two drops of one colour that meet keep a bare seam; off, they join', () => {
  const on = twoDrops(true);
  const x = meeting(on);
  assert.equal(colourAt(on, x, 0), 'bath', 'a seam of bare bath where the fronts met');
  const off = twoDrops(false);
  const y = meeting(off);
  assert.notEqual(colourAt(off, y, 0), 'bath', 'off, the hairline stroke joins them');
  assert.match(off.toSVG(), /stroke=/);
  assert.doesNotMatch(on.toSVG(), /stroke=/);
});

test('a drop inside an older colour shows that colour as a hairline round it', () => {
  const m = new Marble({ width: 200, height: 140, seed: 1 });
  m.drop({ x: 0, y: 0, quantity: 2, color: '#aa3322', at: 0 });
  m.drop({ x: 0, y: 0, quantity: 0.5, color: '#2244aa', at: 1 });
  m.runUntilIdle();
  const inner = m.polys[1];
  let r = 0;
  for (let i = 0; i < inner.n; i++) r = Math.max(r, Math.hypot(inner.xy[i * 2], inner.xy[i * 2 + 1]));
  assert.equal(colourAt(m, r - 0.1, 0), '#aa3322', 'the older colour shows at the inner drop\'s edge');
  assert.equal(colourAt(m, r - 1, 0), '#2244aa');
});

test('a drop inside a drop of its own colour merges: no seam shows', () => {
  const m = new Marble({ width: 200, height: 140, seed: 1 });
  m.drop({ x: 0, y: 0, quantity: 2, color: '#aa3322', at: 0 });
  m.drop({ x: 0, y: 0, quantity: 0.5, color: '#aa3322', at: 1 });
  m.runUntilIdle();
  for (let x = 0; x < 15; x += 0.1) assert.equal(colourAt(m, x, 0), '#aa3322');
});

test('an old saved tank loads joined, and stays joined after undoing', () => {
  const m = new Marble({ width: 100, height: 100, seed: 1 });
  m.drop({ x: 0, y: 0, color: '#123456', at: 0 });
  const state = m.saveState();
  delete state.separateOn;
  delete state.seam;
  const n = new Marble({ width: 100, height: 100, seed: 1 }).loadState(state);
  assert.equal(n.separateOn, false);
  assert.equal(n.log[0].fn, 'separate');
  const again = new Marble({ width: 100, height: 100, seed: 1 }).replay(n.log);
  again.runUntilIdle();
  assert.equal(again.separateOn, false);
});

test('simulators without seams yet ignore the setting', () => {
  const m = new GridInk({ width: 100, height: 100, seed: 1 });
  assert.equal(m.seamsDrawn, false);
});

for (const Engine of [Film, Wake]) {
  // #33: where two films press together there's no white seam but a darker band inside each edge
  // (a Plateau border); bare bath shows only where fronts stopped short.
  test(`${Engine.name}: drops that meet press into a dark border, not a white seam, with no underpaint; off, they join`, () => {
    const on = twoDrops(true, '#224466', Engine);
    assert.equal(on.seamsDrawn, true);
    // The contact isn't pulled in: just inside the left drop's front is ink.
    assert.notEqual(colourAt(on, meeting(on) - 0.2, 0), 'bath');
    const svg = on.toSVG();
    assert.match(svg, /<path data-border="1" fill="none" stroke=/, 'a border band');
    // And the band, stroked across each front, is wide enough to cover the hair between them.
    const xr = crossing(on.polys[1], false);
    const widest = Math.max(...[...svg.matchAll(/data-border="1"[^>]*stroke-width="([\d.]+)"/g)].map(([, w]) => Number(w)));
    assert.ok(widest >= xr - meeting(on), `band ${widest} mm covers the ${(xr - meeting(on)).toFixed(2)} mm between the fronts`);
    assert.doesNotMatch(svg.replace(/<path data-border="1"[^>]*>/g, ''), /fill="none" stroke=/, 'no underpaint');
    const off = twoDrops(false, '#224466', Engine);
    const offSvg = off.toSVG();
    assert.match(offSvg, /<path data-gap="1" fill=/, 'contact-only gap closer fills gap between touching drops when separate is off');
    assert.ok(offSvg.indexOf('data-gap="1"') < offSvg.indexOf('fill="#224466"'), 'gap closer paints under the ink');
  });
}

test('Thin film draws seams, and drops landing together make room for each other', () => {
  const m = new ThinFilm({ width: 200, height: 140, seed: 1 });
  m.drop({ x: -10, y: 0, quantity: 1, color: '#224466', at: 0 });
  m.drop({ x: 10, y: 0, quantity: 1, color: '#663322', at: 0 });
  for (let t = 0; t < 3000 && m.busy; t++) m.step();
  assert.equal(m.seamsDrawn, true);
  assert.doesNotMatch(m.toSVG(), /stroke=/);
  // The later drop landed in the earlier one, which now lies round it: none of the later drop's
  // outline is outside the earlier one's, and the two never cross.
  const [a, b] = m.polys;
  const inside = (p, x, y) => { let w = false; for (let i = 0, k = p.n - 1; i < p.n; k = i++) { const ax = p.xy[k * 2], ay = p.xy[k * 2 + 1], bx = p.xy[i * 2], by = p.xy[i * 2 + 1]; if ((ay > y) !== (by > y) && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) w = !w; } return w; };
  let crossings = 0;
  for (let i = 0; i < b.n; i++) if (!inside(a, b.xy[i * 2], b.xy[i * 2 + 1])) crossings++;
  assert.ok(crossings === 0 || crossings === b.n, `the drops' outlines cross (${crossings} of ${b.n} points outside)`);
});

test('two drops of one colour that overlap show no seam inside the overlap; touching ones keep it', () => {
  // Outlines with points all along their edges, as drops have.
  const square = (x0, x1) => {
    const pts = [];
    for (let i = 0; i < 20; i++) pts.push(x0 + ((x1 - x0) * i) / 20, -20);
    for (let i = 0; i < 20; i++) pts.push(x1, -20 + 2 * i);
    for (let i = 0; i < 20; i++) pts.push(x1 - ((x1 - x0) * i) / 20, 20);
    for (let i = 0; i < 20; i++) pts.push(x0, 20 - 2 * i);
    return { xy: Float64Array.from(pts), n: 80, color: '#1e4d2b' };
  };
  const m = new Film({ width: 200, height: 140, seed: 1 });
  // Overlapping by 0.4 mm, less than a seam: each one's seam band would lie in the other's, leaving
  // a hairline of bath through what is one merged region (Ilse's photo 38).
  m.polys.push(square(-30, 0.2), square(-0.2, 30));
  assert.equal(colourAt(m, 0, 0), '#1e4d2b');
  const t = new Film({ width: 200, height: 140, seed: 1 });
  t.polys.push(square(-30, 0), square(0, 30)); // edge to edge
  assert.equal(colourAt(t, 0, 0), 'bath', 'touching fronts keep their seam');
});

test('where cells face bare bath the seam widens with their size; inside another colour it stays a hairline', () => {
  const disc = (cx, r, color) => {
    const pts = [];
    for (let i = 0; i < 96; i++) pts.push(cx + r * Math.cos((i / 96) * 2 * Math.PI), r * Math.sin((i / 96) * 2 * Math.PI));
    return { xy: Float64Array.from(pts), n: 96, color };
  };
  const m = new Marble({ width: 600, height: 400, seed: 1 });
  m.polys.push(disc(0, 100, '#224466'), disc(0, 30, '#aa6633'));
  // The big disc, ~177 mm across, faces bare bath: its edge is pulled in by 3% of √area / 2 ≈ 2.7 mm.
  assert.equal(colourAt(m, 98, 0), 'bath');
  assert.equal(colourAt(m, 96.5, 0), '#224466');
  // The small one lies inside the blue: only a hairline of blue shows round it.
  assert.equal(colourAt(m, 29.85, 0), '#224466');
  assert.equal(colourAt(m, 29.5, 0), '#aa6633');
  // share 0: the old fixed seam everywhere.
  m.separate({ share: 0, at: 0 });
  m.step();
  assert.equal(colourAt(m, 99.5, 0), '#224466');
});

test('Thin film with separation off joins drops of one colour across a hairline gap', () => {
  const probe = new ThinFilm({ width: 200, height: 140, seed: 1 });
  if (typeof probe._renderBuffer === 'function') {
    const run = (on, c2) => {
      const m = new ThinFilm({ width: 200, height: 140, seed: 1 });
      if (!on) m.separate({ on: false, at: 0 });
      m.drop({ x: -12, y: 0, quantity: 0.5, color: '#1e4d2b', at: 0 });
      m.drop({ x: 12, y: 0, quantity: 0.5, color: c2, at: 0.3 });
      for (let t = 0; t < 3000 && m.busy; t++) m.step();
      return m;
    };
    const sameOff = run(false, '#1e4d2b');
    assert.equal(sameOff.seamsDrawn, false);
    const sameBuf = sameOff._renderBuffer(200, 140);
    // Midpoint (x=100, y=70) shows joined ink, not bath.
    const mid = (70 * 200 + 100) * 4;
    assert.ok(sameBuf[mid + 1] > sameBuf[mid] && sameBuf[mid + 1] > sameBuf[mid + 2], 'same-colour drops join seamlessly');
    const on = run(true, '#224466')._renderBuffer(200, 140);
    const off = run(false, '#224466')._renderBuffer(200, 140);
    let diff = 0;
    for (let i = 0; i < on.length; i += 4) {
      diff += Math.abs(on[i] - off[i]) + Math.abs(on[i + 1] - off[i + 1]) + Math.abs(on[i + 2] - off[i + 2]);
    }
    assert.ok(diff > 0, 'separation on vs off changes the seam between touching drops');
    return;
  }
  const square = (x0, x1) => ({ xy: Float64Array.from([x0, -20, x1, -20, x1, 20, x0, 20]), n: 4, color: '#1e4d2b' });
  const make = (on) => {
    const m = new ThinFilm({ width: 200, height: 140, seed: 1 });
    if (!on) m.separateOn = false;
    m.polys.push(square(-30, -0.4), square(0.4, 30)); // 0.8 mm apart
    return m;
  };
  // Off: each square gets an underpaint stroke reaching half its width past its edge, so two of
  // them cover a gap up to that wide (the sampler here doesn't model strokes, so read the widths).
  const widths = [...make(false).toSVG().matchAll(/fill="none" stroke="[^"]+" stroke-width="([\d.]+)"/g)].map((w) => Number(w[1]));
  assert.equal(widths.length, 2, 'off: an underpaint under each drop');
  assert.ok(widths.every((w) => w >= 0.8), `wide enough to close a 0.8 mm gap (${widths})`);
  assert.equal(colourAt(make(true), 0, 0), 'bath', 'on: the seam stays');
});

test('gall-water holes are never seamed: two holes side by side show no ink between them (#35)', () => {
  const m = new Marble({ width: 300, height: 200, seed: 1 });
  m.drop({ x: 0, y: 0, quantity: 3, color: '#224466', at: 0 });
  m.runUntilIdle();
  m.drop({ x: -6, y: 0, quantity: 0.05, color: 'clear' });
  m.drop({ x: 6, y: 0, quantity: 0.05, color: 'clear' });
  m.runUntilIdle();
  const holes = m.polys.filter((p) => p.clear && p.hole);
  // Holes that meet are one hole (gallJoin.test.mjs), so side by side now leaves one loop.
  assert.ok(holes.length >= 1, 'the clear drops are a hole in the blue');
  assert.equal(colourAt(m, -6, 0), m.bath);
  assert.equal(colourAt(m, 6, 0), m.bath);
  // The SVG's hole loops are exactly the outlines, not pushed out.
  const svg = m.toSVG();
  const first = holes[0];
  assert.ok(svg.includes(`${first.xy[0].toFixed(2)} ${(-first.xy[1]).toFixed(2)}`), 'hole drawn as its own outline');
});

test('thin curved swirled ribbons stay smooth and positive-area under seamed() without sawtooth teeth (Bug 11)', () => {
  const N = 160;
  const width = 0.7; // thin curved ribbon (~0.35 mm half-thickness)
  const pts = [];
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * Math.PI * 1.5;
    const r = 40 + 25 * Math.sin(2 * t);
    const nx = Math.cos(t), ny = Math.sin(t);
    pts.push([r * Math.cos(t) + (width / 2) * nx, r * Math.sin(t) + (width / 2) * ny]);
  }
  for (let i = N; i >= 0; i--) {
    const t = (i / N) * Math.PI * 1.5;
    const r = 40 + 25 * Math.sin(2 * t);
    const nx = Math.cos(t), ny = Math.sin(t);
    pts.push([r * Math.cos(t) - (width / 2) * nx, r * Math.sin(t) - (width / 2) * ny]);
  }
  const n = pts.length;
  const xy = Float64Array.from(pts.flat());
  const areaOf = (arr) => {
    let s = 0;
    for (let i = 0, k = n - 1; i < n; k = i++) s += arr[k * 2] * arr[i * 2 + 1] - arr[i * 2] * arr[k * 2 + 1];
    return s / 2;
  };
  const a0 = areaOf(xy);
  const out = seamed(xy, n, SEAM / 2, true, null, 2.5);
  const a1 = areaOf(out);
  assert.ok(a1 * a0 > 0, `positive same-sign winding area (${a1.toFixed(1)} vs ${a0.toFixed(1)})`);
  const disp = Array.from({ length: n }, (_, i) => Math.hypot(out[i * 2] - xy[i * 2], out[i * 2 + 1] - xy[i * 2 + 1]));
  assert.ok(Math.max(...disp) <= 0.35 * 2, `displacement stays bounded (${Math.max(...disp).toFixed(3)})`);
  let maxJump = 0;
  for (let i = 1; i < N; i++) maxJump = Math.max(maxJump, Math.abs(disp[i] - disp[i - 1]));
  assert.ok(maxJump < 0.08, `no sawtooth jumps along curved ribbon (${maxJump.toFixed(4)})`);
});

test('Wake lone drop stroked with a tine keeps a razor-sharp tail with Keep cells separate off and on', () => {
  for (const sepOn of [false, true]) {
    const m = new Wake({ width: 1000, height: 700, viscosity: 84, seed: 1 });
    m.setFlow({ push: 1, friction: 0.25, coast: 25, jet: false });
    if (!sepOn) m.separate({ on: false, at: 0 });
    m.drop({ x: -60, y: 30, quantity: 2, color: '#2a2420' });
    m.runUntilIdle(120);
    m.rake({ from: [-480, 75], to: [560, 75], teeth: 1, speed: 60, D: 36, width: 0 });
    m.runUntilIdle(200);
    const svg = m.toSVG();
    assert.equal((svg.match(/data-gap="1"/g) ?? []).length, 0, `sep=${sepOn}: lone drop emits no gap-closer`);
    assert.doesNotMatch(svg, /fill="none"/, `sep=${sepOn}: no 7 mm underpaint stroke`);
    // Measure actual polygon tail width 8 mm behind the tip: must be a sharp hair (< 1.0 mm), not 7 mm.
    const poly = m.polys.filter((p) => !p.clear).sort((a, b) => b.n - a.n)[0];
    let tipX = -1e9;
    for (let i = 0; i < poly.n; i++) tipX = Math.max(tipX, poly.xy[i * 2]);
    const X = tipX - 8;
    const ys = [];
    for (let i = 0; i < poly.n; i++) {
      const j = (i + 1) % poly.n;
      const ax = poly.xy[i * 2], bx = poly.xy[j * 2];
      if ((ax > X) !== (bx > X)) ys.push(poly.xy[i * 2 + 1] + ((X - ax) / (bx - ax)) * (poly.xy[j * 2 + 1] - poly.xy[i * 2 + 1]));
    }
    const w = ys.length ? Math.max(...ys) - Math.min(...ys) : 0;
    assert.ok(w < 1.0, `sep=${sepOn}: tail width 8 mm behind tip is ${w.toFixed(3)} mm`);
  }
});

test('contactGapPolys emits zero bars on thin parallel filaments 4 mm apart and closes fat drops', async () => {
  const { contactGapPolys } = await import('./thin.js');
  const rect = (x0, x1, y0, y1) => Float64Array.from([x0, y0, x1, y0, x1, y1, x0, y1]);
  const thinBar = rect(0, 80, 0, 0.5);
  const faces = Uint8Array.from([1, 1, 1, 1]);
  const gaps = Float32Array.from([4, 4, 4, 4]);
  const thinThicks = Float32Array.from([0.5, 0.5, 0.5, 0.5]);
  assert.equal(contactGapPolys(thinBar, 0, 4, faces, gaps, thinThicks, 3.5).length, 0, 'thin filament emits no gap bar');

  const fatGap = Float32Array.from([1.5, 1.5, 1.5, 1.5]);
  const fatThicks = Float32Array.from([6, 6, 6, 6]);
  const strips = contactGapPolys(rect(0, 80, 0, 40), 0, 4, faces, fatGap, fatThicks, 3.5);
  assert.ok(strips.length >= 1, 'thick touching shapes still emit outward gap closer');
});
