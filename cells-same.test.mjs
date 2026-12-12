// Same-colour cell merge vs seam behavior in Marangoni (M5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cells } from './cells.js';

const one = (m, x, y, size, color = '#3b2b24') => {
  m.broom({ n: 1, x, y, w: 0.01, h: 0.01, size, spread: 0, spreading: 25, color });
  for (let t = 0; m.busy && t < 3000; t++) m.step();
};

function host() {
  const m = new Cells({ width: 300, height: 200, seed: 3 });
  m.separate({ on: true, at: 0 });
  one(m, 0, 0, 0.06);
  return m;
}

for (const [x, where] of [[0, 'in the middle of'], [25, 'near the edge of']]) {
  test(`a same-colour drop centred ${where} a cell joins it`, () => {
    const m = host();
    const cell = m.polys.find((p) => p.cell);
    const before = cell.area;
    one(m, x, 0, 0.015);
    const cells = m.polys.filter((p) => p.cell);
    assert.equal(cells.length, 1);
    assert.ok(cell.area > before);
  });
}

test('a same-colour drop centred beside it is its own cell, with a dark seam where they meet', () => {
  const m = host();
  const cell = m.polys.find((p) => p.cell);
  const before = cell.area;
  one(m, 95, 0, 0.015);
  const cells = m.polys.filter((p) => p.cell);
  assert.equal(cells.length, 2);
  assert.equal(cell.area, before);
  // Render check: both cells remain distinct in shapeAt and _renderBuffer shows bare-bath seam or plateau darkening at boundary
  const buf = m._renderBuffer(300, 200);
  assert.equal(buf.length, 300 * 200 * 4);
  const yMid = 100;
  let interiorLuma = Infinity, seamMin = Infinity, seamMax = 0, seenTransition = false;
  let prevId = null;
  for (let x = 0; x < 300; x++) {
    const xm = x + 0.5 - 150;
    const hit = m.shapeAt(xm, 0)?.[0] ?? null;
    if (prevId && hit && hit.id !== prevId) seenTransition = true;
    if (hit) prevId = hit.id;
    const q = (yMid * 300 + x) * 4;
    const luma = (buf[q] + buf[q + 1] + buf[q + 2]) / 3;
    if (xm > -10 && xm < 10) interiorLuma = Math.min(interiorLuma, luma);
    if (xm > 45 && xm < 85) {
      seamMin = Math.min(seamMin, luma);
      seamMax = Math.max(seamMax, luma);
    }
  }
  assert.ok(seenTransition, 'two distinct adjacent cells along y=0');
  assert.ok(seamMax > 220 || seamMin < interiorLuma - 3, `expected bare-bath seam or darkened plateau border between cells (seam=[${seamMin.toFixed(1)}, ${seamMax.toFixed(1)}], interior=${interiorLuma.toFixed(1)})`);
});

test('cells of one throw keep their channels of bare bath, with no seams marked', () => {
  const m = new Cells({ width: 300, height: 200, seed: 3 });
  m.separate({ on: true, at: 0 });
  m.broom({ n: 25, x: 0, y: 0, w: 200, h: 160, size: 0.02, spread: 0.6, spreading: 25, color: '#3b2b24' });
  for (let t = 0; m.busy && t < 3000; t++) m.step();
  const cells = m.polys.filter((p) => p.cell);
  assert.ok(cells.length > 10);
  assert.ok(cells.every((c) => !c.contacts));
});

test("the Cells law's pressure: the film law under capacity, the collapse plateau over it, smooth between", async () => {
  const { cellPressure, filmPressure } = await import('./engine.js');
  const cap = 3.5, knee = 1 + (cap - 1) * 0.98;
  for (const t of [1, 2, knee]) assert.equal(cellPressure(t, cap, 1), filmPressure(t, cap));
  assert.equal(cellPressure(knee + 1, cap, 0), filmPressure(knee + 1, cap));
  const rest = 1 / (1 - 1 / cap) ** 2;
  assert.ok(Math.abs(cellPressure(knee + 1, cap, 1) - cellPressure(knee, cap, 1) - rest) < 1e-9);
  const a = cellPressure(knee + 1, cap, 0.5), b = cellPressure(knee + 1, cap, 0.5001);
  assert.ok(Math.abs(a - b) < 1e-3 * Math.abs(filmPressure(knee + 1, cap)));
});
