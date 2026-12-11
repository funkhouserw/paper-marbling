// Sibling cells under rising gall in Marangoni (M5): four brown flicks leave balanced cells with no giant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cells } from './cells.js';

function brown(seed) {
  const m = new Cells({ width: 1000, height: 700, seed, bath: '#e9e6df' });
  m.separate({ on: true, at: 0 });
  m.walls({ on: true, at: 0 });
  m.setGall({ on: true, start: 1, step: 0.5 });
  const size = (2.5 / 60 / Math.exp(0.9 ** 2 / 2)) * 0.7;
  for (const [x, y] of [[-250, -120], [250, 120], [220, -170], [-230, 170]]) {
    m.broom({ n: 60, x, y, w: 500, h: 500, size, spread: 0.9, spreading: 25, color: '#3b2b24' });
    for (let t = 0; t < 4000 && m.busy; t++) m.step();
  }
  const areasMap = m.cellAreas(6);
  return [...areasMap.values()].filter((a) => a > 0);
}

for (const seed of [11, 5, 2]) {
  test(`law on, seed ${seed}: four brown flicks leave no giant`, () => {
    const areas = brown(seed).sort((a, b) => a - b);
    const p90 = areas[Math.floor(0.9 * areas.length)];
    const most = areas.at(-1);
    assert.ok(areas.length > 100, `${areas.length} cells`);
    assert.ok(most <= 5 * p90, `largest ${most.toFixed(0)} mm² against p90 ${p90.toFixed(0)}`);
  });
}
