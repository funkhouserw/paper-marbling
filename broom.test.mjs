// Broom straw: many drops of one colour at once, sizes heavy-tailed, each keeping its own cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';

import { Cells } from './cells.js';

// The packed-cell layout belongs to the Cells simulator; elsewhere a broom only places drops.
const CellsTank = Cells;

test('a broom throw is one logged command of many separate cells with bare seams between them', () => {
  const m = new CellsTank({ width: 600, height: 420, seed: 2 });
  m.broom({ n: 40, size: 0.05, color: '#b5793f' });
  m.runUntilIdle();
  assert.equal(m.log.length, 1);
  assert.equal(m.log[0].fn, 'broom');
  const cells = m.polys.filter((p) => p.cell);
  assert.ok(cells.length > 20, `${cells.length} cells`);
  // Walking straight across the tank, cells keep distinct ids and bare-bath seams exist when Separate is on.
  let seen = new Set(), transitions = 0;
  for (let y = -180; y <= 180; y += 15) {
    let last = null;
    for (let x = -290; x <= 290; x += 1) {
      const hit = m.shapeAt(x, y)?.[0] ?? null;
      if (hit) seen.add(hit.id);
      if (hit !== last) {
        if (last && hit) transitions++;
        last = hit;
      }
    }
  }
  assert.ok(seen.size >= 10, `${seen.size} distinct cells crossed`);
  assert.ok(transitions > 10, `${transitions} cell boundaries crossed`);
  // With Keep cells separate on (default), _renderBuffer adds subtle Plateau-border darkening
  // along touching cell interfaces without opening bare-bath white cracks between cells.
  const meanInkLuma = (sep) => {
    const t = new CellsTank({ width: 600, height: 420, seed: 2 });
    if (!sep) t.separate({ on: false, at: 0 });
    t.broom({ n: 40, size: 0.05, color: '#b5793f' });
    t.runUntilIdle();
    const buf = t._renderBuffer(600, 420);
    let sum = 0, inkPx = 0;
    for (let i = 0; i < buf.length; i += 4) {
      if (buf[i] < 235 || buf[i + 1] < 235) {
        sum += 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
        inkPx++;
      }
    }
    return inkPx > 0 ? sum / inkPx : 255;
  };
  assert.ok(meanInkLuma(true) < meanInkLuma(false), 'Keep cells separate darkens Plateau borders between touching cells');
  const again = new CellsTank({ width: 600, height: 420, seed: 2 }).replay(m.log);
  again.runUntilIdle();
  assert.equal(again.polys.length, m.polys.length);
});

test('broom sizes vary widely: the biggest cell is many times the smallest', () => {
  const m = new CellsTank({ width: 1000, height: 700, seed: 4 });
  const throwOp = m.broom({ n: 80, size: 0.05, spread: 1 });
  const q = throwOp.drops.map((d) => d.quantity).sort((a, b) => a - b);
  assert.ok(q.at(-1) / q[0] > 20, `${q[0]} to ${q.at(-1)}`);
});

test('cells laid out by transport keep their areas, nest, and squeeze the colour they land in', () => {
  const m = new CellsTank({ width: 1000, height: 700, seed: 3 });
  // The first colour covers most of a walled bath, so the second can only make room by squeezing it.
  m.walls({ on: true, at: 0 });
  m.broom({ n: 260, size: 0.05, spread: 0.8, spreading: 6, color: '#b5793f' });
  m.settle();
  m.broom({ n: 90, size: 0.05, spread: 0.6, spreading: 6, color: '#1f2f5c' });
  m.runUntilIdle();
  const brown = m.polys.filter((p) => p.color === '#b5793f');
  const blue = m.polys.filter((p) => p.color === '#1f2f5c');
  assert.ok(brown.length > 50 && blue.length > 30);
  // Blue drops landed inside brown host cells nest surrounded by brown ink.
  const nested = blue.some((b) => {
    const r = Math.max(12, b.r * 1.6);
    let nbrBrown = 0;
    for (const [dx, dy] of [[r, 0], [-r, 0], [0, r], [0, -r]]) {
      if (m.shapeAt(b.x + dx, b.y + dy)?.[0]?.color === '#b5793f') nbrBrown++;
    }
    return m.shapeAt(b.x, b.y)?.[0]?.color === '#1f2f5c' && nbrBrown >= 2;
  });
  assert.ok(nested, 'some blue cells sit inside brown ones');
  // Ink surfactant concentration is squeezed above nominal (Gamma > 1.5) by the incoming blue ink.
  const inkArr = m.fvm?.gammaInk;
  let maxInkGamma = 0;
  if (inkArr) for (let q = 0; q < inkArr.length; q++) if (inkArr[q] > maxInkGamma) maxInkGamma = inkArr[q];
  assert.ok(maxInkGamma > 1.5, `ink squeezed by the blue (max Gamma = ${maxInkGamma.toFixed(2)})`);
  // No two cells overlap at any sampled point: shapesAt returns at most 1 cell.
  let doubled = 0;
  for (let x = -490; x < 490; x += 7) for (let y = -340; y < 340; y += 7) {
    if (m.shapesAt(x, y).length > 1) doubled++;
  }
  assert.equal(doubled, 0, `${doubled} points under multiple cells`);
});

test('a combed cell is never laid out again: a later throw leaves the combing alone', () => {
  const m = new CellsTank({ width: 1000, height: 700, seed: 3 });
  m.broom({ n: 40, size: 0.05, spreading: 6, color: '#b5793f' });
  m.runUntilIdle();
  const boundaryScore = () => {
    const nx = 300, ny = 120;
    const grid = new Int32Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      const y = ((j + 0.5) / ny - 0.5) * 360;
      for (let i = 0; i < nx; i++) {
        const x = ((i + 0.5) / nx - 0.5) * 960;
        const h = m.shapeAt(x, y)?.[0];
        grid[j * nx + i] = h && h.color === '#b5793f' ? h.id : 0;
      }
    }
    let edges = 0;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const c = grid[j * nx + i];
        if (i + 1 < nx && grid[j * nx + i + 1] !== c) edges++;
        if (j + 1 < ny && grid[(j + 1) * nx + i] !== c) edges++;
      }
    }
    return edges;
  };
  const beforeRake = boundaryScore();
  m.rake({ from: [-480, 0], to: [480, 0], teeth: 6, spacing: 60, speed: 150, D: 10 });
  m.runUntilIdle();
  const combed = boundaryScore();
  assert.ok(combed > beforeRake * 1.05, `combing should stretch veins (${combed} vs ${beforeRake})`);
  m.broom({ n: 20, size: 0.02, spreading: 6, color: '#1f2f5c' });
  m.runUntilIdle();
  const after = boundaryScore();
  // Laying the combed cells out again would snap them back to compact, convex shapes.
  assert.ok(after >= combed * 0.85, `combed boundary ${after} collapsed from ${combed}`);
});

test('without hard edges, broom cells near an edge carry on past it instead of pressing flat', () => {
  const run = (walls) => {
    const m = new CellsTank({ width: 1000, height: 700, seed: 3 });
    if (walls) m.walls({ on: true, at: 0 });
    m.broom({ n: 40, size: 0.4, spread: 0.8, spreading: 25, color: '#1f2f5c' });
    m.runUntilIdle();
    const g = m.fvm;
    const arr = g?.gammaInk;
    let far = 0;
    if (g && arr) {
      for (let j = 0; j < g.ny; j++) {
        const y = g.y0 + (j + 0.5) * g.hy;
        for (let i = 0; i < g.nx; i++) {
          if (arr[j * g.nx + i] > 0.05) {
            const x = g.x0 + (i + 0.5) * g.hx;
            far = Math.max(far, Math.abs(x) - 500, Math.abs(y) - 350);
          }
        }
      }
    }
    return far;
  };
  assert.ok(run(true) <= 1, 'walls hold the cells in');
  assert.ok(run(false) > 20, 'open water lets them carry on past the edge');
});

test('outside the Cells simulator a broom throw is ordinary drops: one logged command, no cells', () => {
  const m = new Marble({ width: 600, height: 420, seed: 2 });
  m.broom({ n: 30, size: 0.05, color: '#b5793f' });
  m.runUntilIdle();
  assert.equal(m.log.length, 1);
  assert.equal(m.log[0].fn, 'broom');
  assert.ok(m.polys.length > 20 && m.polys.length <= 30, `about one outline per drop (${m.polys.length})`);
  assert.ok(m.polys.every((p) => !p.cell), 'plain drops, not laid-out cells');
  // Replaying the log throws the same drops.
  const again = new Marble({ width: 600, height: 420, seed: 2 }).replay(m.log);
  again.runUntilIdle();
  assert.deepEqual(Array.from(again.polys[7].xy.subarray(0, 8)), Array.from(m.polys[7].xy.subarray(0, 8)));
});

test('a later flick leaves settled cells it cannot reach where they are (Hard edges)', () => {
  const m = new CellsTank({ width: 1000, height: 700, seed: 1 });
  m.walls({ on: true, at: 0 });
  const flick = (x, y, color) => {
    m.broom({ n: 100, x, y, w: 180, h: 180, size: 0.006, spread: 0.9, spreading: 12, color });
    for (let t = 0; t < 600 && m.busy; t++) m.step();
  };
  flick(-280, 150, '#1f5a3a');
  flick(280, 150, '#1f5a3a');
  const centroids = () => {
    const sums = new Map();
    for (let x = -495; x < 500; x += 5) {
      for (let y = -345; y < 350; y += 5) {
        const hit = m.shapeAt(x, y)?.[0];
        if (!hit || hit.color !== '#1f5a3a') continue;
        let s = sums.get(hit.id);
        if (!s) { s = [0, 0, 0]; sums.set(hit.id, s); }
        s[0] += x; s[1] += y; s[2]++;
      }
    }
    const out = new Map();
    for (const [id, [sx, sy, n]] of sums) out.set(id, [sx / n, sy / n, n]);
    return out;
  };
  const before = centroids();
  const farIds = [...before.entries()]
    .filter(([, [cx, cy, n]]) => n >= 4 && Math.hypot(cx - 0, cy + 220) > 280)
    .map(([id]) => id);
  assert.ok(farIds.length > 20, `most settled cells are out of reach (${farIds.length})`);
  flick(0, -220, '#6cb8a6');
  const after = centroids();
  const shifts = [];
  for (const id of farIds) {
    const pos = after.get(id);
    assert.ok(pos, 'a settled cell out of reach is still there');
    const [x0, y0] = before.get(id);
    const d = Math.hypot(pos[0] - x0, pos[1] - y0);
    shifts.push(d);
    assert.ok(d < 20, `far settled cell stayed near its place (${d.toFixed(2)} mm)`);
  }
  shifts.sort((a, b) => a - b);
  const med = shifts[Math.floor(shifts.length / 2)];
  assert.ok(med < 5, `median shift of far settled cells is small (${med.toFixed(2)} mm)`);
});

test('broom and spray pass turpentine and oil on to their drops (placement only)', () => {
  const m = new Marble({ width: 400, height: 300, seed: 3 });
  m.spray({ n: 6, radius: 50, turpentine: 0.6, evaporation: 2, colors: ['#335577'], at: 0 });
  assert.ok(m.pending.filter((o) => o.kind === 'drop').every((o) => o.stormont?.turpentine === 0.6), 'every sprayed drop is turpentined');
  const b = new Marble({ width: 400, height: 300, seed: 3 });
  b.broom({ n: 5, size: 0.05, oil: 0.5, bands: 4, color: '#335577', at: 0 });
  assert.equal(b.log[0].args.oil, 0.5, 'logged with the throw');
  b.step(); // the throw lands and places its drops
  const shells = [...b.pending, ...b.active].filter((o) => o.kind === 'shell');
  assert.equal(shells.length, 5, 'each drop of the flick is a Shell');
  const plain = new Marble({ width: 400, height: 300, seed: 3 });
  plain.broom({ n: 5, size: 0.05, color: '#335577', at: 0 });
  assert.equal('oil' in plain.log[0].args, false, 'not logged when unused');
});

test('in Cells a turpentined flick goes down as drops, which land as Stormont does', () => {
  const m = new CellsTank({ width: 400, height: 300, seed: 3 });
  m.broom({ n: 4, size: 0.05, turpentine: 0.5, color: '#335577', at: 0 });
  m.step();
  assert.ok([...m.pending, ...m.active].filter((o) => o.kind === 'drop' && o.stormont).length === 4);
});

test('multi-color broom distributes palette inks, supports thin shading, omits colors when single, and replays identically', async () => {
  const colors = ['#112233', '#aa3322', '#ddaa22'];
  const m = new Marble({ width: 600, height: 420, seed: 7 });
  m.broom({ n: 45, size: 0.05, thin: 0.8, colors });
  m.runUntilIdle();
  assert.equal(m.log.length, 1);
  assert.deepEqual(m.log[0].args.colors, colors);
  const seen = new Set(m.polys.map((p) => p.color));
  assert.ok(seen.size > 1, `expected multiple colours across drops, got ${[...seen]}`);
  const replay = new Marble({ width: 600, height: 420, seed: 7 }).replay(m.log);
  replay.runUntilIdle();
  assert.equal(replay.polys.length, m.polys.length);
  assert.deepEqual(Array.from(replay.polys[5].xy.subarray(0, 8)), Array.from(m.polys[5].xy.subarray(0, 8)));

  const { Film } = await import('./film.js');
  const film = new Film({ width: 400, height: 300, seed: 7 });
  film.broom({ n: 24, size: 0.05, colors: ['#112233', '#aa3322'] });
  film.runUntilIdle();
  const filmColors = new Set(film.polys.map((p) => p.color));
  assert.equal(filmColors.size, 2, `Film multi-color broom keeps both colours (${[...filmColors]})`);

  const { TOOLS } = await import('./tools.js');
  assert.equal(TOOLS.broom.choices.sprayColors[2], 'one', 'broom defaults to single colour');
  const calls = [];
  const stub = { random: () => 0.5, broom: (o) => calls.push(o) };
  TOOLS.broom.act({
    m: stub,
    v: { count: 10, quantity: 2, scatter: 20, variation: 0.5, sprayColors: 'one', thin: 0.5, turpentine: 0 },
    point: [0, 0], ink: { color: '#112233', shimmer: 0 }, inks: [{ color: '#112233' }, { color: '#aa3322' }], place: (fn) => fn(0),
  });
  TOOLS.broom.act({
    m: stub,
    v: { count: 10, quantity: 2, scatter: 20, variation: 0.5, sprayColors: 'palette', thin: 0.5, turpentine: 0 },
    point: [0, 0], ink: { color: '#112233', shimmer: 0 }, inks: [{ color: '#112233' }, { color: '#aa3322' }], place: (fn) => fn(0),
  });
  assert.equal('colors' in calls[0], false, 'single-colour mode does not pass colors');
  assert.deepEqual(calls[1].colors, [{ color: '#112233' }, { color: '#aa3322' }]);

  // A-7: multi-colour broom avoids assigning the same colour to nearest neighbours.
  const nb = new Marble({ width: 600, height: 420, seed: 11 });
  nb.broom({ n: 80, size: 0.05, colors: ['#112233', '#aa3322', '#ddaa22', '#226644'] });
  const op = nb.pending.find((o) => o.kind === 'broom');
  let sameNearest = 0;
  for (let i = 0; i < op.drops.length; i++) {
    let bestD = Infinity;
    let bestJ = -1;
    for (let j = 0; j < op.drops.length; j++) {
      if (i === j) continue;
      const d = Math.hypot(op.drops[i].x - op.drops[j].x, op.drops[i].y - op.drops[j].y);
      if (d < bestD) { bestD = d; bestJ = j; }
    }
    if (op.drops[i].color === op.drops[bestJ].color) sameNearest++;
  }
  assert.ok(sameNearest / op.drops.length < 0.12, `nearest-neighbour same-colour rate should be well below random 25% (got ${(100 * sameNearest / op.drops.length).toFixed(1)}%)`);
});
