// Cells compatibility tests adapted for Marangoni (M5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cells } from './cells.js';
import { MODELS, resolveModel } from './models.js';

const settle = (m) => { for (let t = 0; t < 2000 && m.busy; t++) m.step(); };

test('Cells is a simulator to choose', () => {
  assert.equal(resolveModel('cells'), 'marangoni');
  const eng = MODELS.find((x) => x.id === resolveModel('cells'))?.engine;
  assert.ok(eng === Cells || Object.getPrototypeOf(eng) === Cells);
});

test('plain drops landing together become packed cells, logged as drops', () => {
  const m = new Cells({ width: 300, height: 200, seed: 3 });
  m.drops({ n: 12, quantity: 0.3, colors: ['#335577', '#aa6633'] });
  settle(m);
  assert.equal(m.log.length, 12);
  assert.ok(m.log.every((e) => e.fn === 'drop'));
  const cells = m.polys.filter((p) => p.cell);
  assert.ok(cells.length >= 10, `most drops are cells (${cells.length})`);
  assert.deepEqual(new Set(cells.map((c) => c.color)), new Set(['#335577', '#aa6633']));
});

test('a drop landing in a cell of another colour nests in it; one of its own colour merges', () => {
  const m = new Cells({ width: 300, height: 200, seed: 3 });
  m.drop({ x: 0, y: 0, quantity: 2, color: '#335577' });
  settle(m);
  const big = m.polys.find((p) => p.cell);
  m.drop({ x: 0, y: 0, quantity: 0.2, color: '#aa6633' });
  settle(m);
  assert.equal(m.shapeAt(0, 0)?.[0]?.color, '#aa6633', 'nested inside blue');
  const before = m.polys.length;
  let spot = null;
  for (let r = 2; r < 80 && !spot; r += 2) if (m.shapesAt(r, 0)[0]?.[0] === big) spot = [r, 0];
  assert.ok(spot);
  m.drop({ x: spot[0], y: spot[1], quantity: 0.2, color: '#335577' });
  settle(m);
  assert.ok(m.polys.length <= before, 'merged, no new cell');
});

test('with Keep cells separate off, cells share walls with no seam (and separate on draws zero white cracks)', () => {
  const seamMetrics = (on) => {
    const m = new Cells({ width: 300, height: 200, seed: 3, bath: '#ffffff' });
    if (!on) m.separate({ on: false, at: 0 });
    m.drop({ x: -16, y: 0, quantity: 0.15, color: '#335577', at: 0 });
    settle(m);
    m.drop({ x: 16, y: 0, quantity: 0.15, color: '#aa6633', at: m.time });
    settle(m);
    const buf = m._renderBuffer(300, 200);
    let white = 0, minLuma = Infinity;
    for (let x = 120; x <= 180; x++) {
      const q = (100 * 300 + x) * 4;
      if (buf[q] > 235 && buf[q + 1] > 235 && buf[q + 2] > 235) white++;
      const luma = (buf[q] + buf[q + 1] + buf[q + 2]) / 3;
      if (luma < minLuma) minLuma = luma;
    }
    return { white, minLuma };
  };
  const sepOff = seamMetrics(false);
  const sepOn = seamMetrics(true);
  assert.equal(sepOn.white, 0, 'Bug 8: Keep cells separate must NOT insert white bath cracks between abutting ink cells');
  assert.equal(sepOff.white, 0);
  assert.ok(sepOn.minLuma < sepOff.minLuma - 2, `Keep cells separate should show subtle Plateau-border darkening (${sepOn.minLuma.toFixed(1)} vs ${sepOff.minLuma.toFixed(1)})`);
});

test('with rising gall a later colour spreads further in Cells, as the gall rule says', () => {
  const second = (gall) => {
    const m = new Cells({ width: 600, height: 420, seed: 3 });
    if (gall) m.setGall({ on: true, start: 1, step: 0.5 });
    m.broom({ n: 20, x: -150, w: 200, h: 200, size: 0.03, color: '#335577' });
    settle(m);
    m.broom({ n: 20, x: 150, w: 200, h: 200, size: 0.03, color: '#aa6633' });
    settle(m);
    const areas = m.cellAreas(4);
    return m.polys.filter((p) => p.color === '#aa6633').reduce((a, p) => a + (areas.get(p.id) ?? 0), 0);
  };
  const g1 = second(true), g0 = second(false);
  assert.ok(g1 > 1.08 * g0, `${g1} vs ${g0}`);
});

test('a spray over settled Fill dots pushes them aside rather than wiping them out (#31)', async () => {
  const { dialToValue } = await import('./api.js');
  const { PALETTES } = await import('./palettes.js');
  const m = new Cells({ width: 1000, height: 700, seed: 7 });
  m.setViscosity({ value: 60 });
  const pal = PALETTES.find((p) => /academia/i.test(p.name ?? p.id ?? ''));
  const colors = (pal?.inks ?? pal?.colors ?? ['#4b231a', '#7a3e2c', '#b38a6a']).map((c) => c.color ?? c);
  const k = m.width / 100;
  m.fillDots({ count: 70, max: dialToValue(61, 0.5, 30) * k, min: dialToValue(53, 0.1, 5) * k, gap: dialToValue(25, 0, 5) * k, tightness: 0.15, rings: 1, colors });
  settle(m);
  const dots = m.polys.slice();
  const max = dialToValue(95, 0.05, 5) * k;
  m.spray({ x: 0, y: 0, n: 40, max, min: max * 0.73, radius: dialToValue(72, 1, 60) * k, skew: 0.6, colors });
  settle(m);
  const kept = dots.filter((p) => m.polys.includes(p)).length;
  assert.ok(kept >= 0.95 * dots.length, `${kept} of ${dots.length} settled dots still there`);
});

test('on an empty tank, every drop of a dense spray grows: none is left a tiny dot (#31)', async () => {
  const { dialToValue } = await import('./api.js');
  const m = new Cells({ width: 1000, height: 700, seed: 7 });
  const k = m.width / 100;
  const max = dialToValue(95, 0.05, 5) * k;
  m.spray({ x: 0, y: 0, n: 40, max, min: max * 0.73, radius: dialToValue(72, 1, 60) * k, skew: 0.6, colors: ['#4b231a', '#7a3e2c', '#b38a6a', '#d9c6b3'] });
  settle(m);
  const areasMap = m.cellAreas(4);
  const areas = m.polys.map((p) => areasMap.get(p.id) ?? 0).filter((a) => a > 0).sort((a, b) => a - b);
  assert.ok(areas.length >= 20, `enough visible spray cells: ${areas.length}`);
  assert.ok(areas[0] > 0.1 * areas[areas.length >> 1], `smallest ${Math.round(areas[0])} against a median of ${Math.round(areas[areas.length >> 1])}`);
});
