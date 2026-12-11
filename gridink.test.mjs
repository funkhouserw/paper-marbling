import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GridInk, Mapped } from './gridink.js';
import { GridInkGL } from './gridgl.js';

const TANK = { width: 200, height: 140, seed: 1, viscosity: 100, gridCell: 3 };

function diffRGBA(a, b) {
  let max = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(a.data[i + c] - b.data[i + c]));
  }
  return max;
}

test('GridInk & GridInkGL preserve pre-M6 inheritance and capability contracts', () => {
  const g = new GridInk(TANK);
  const gl = new GridInkGL(TANK);
  assert.ok(g instanceof Mapped);
  assert.ok(gl instanceof GridInk);
  assert.equal(gl.gpu, null);

  assert.equal(g.tileOn, true);
  assert.equal(g.tileSupported, true);
  assert.equal(g.tileOffsetSupported, false);
  assert.equal(g.seamSupported, false);
  assert.equal(g.seamsDrawn, false);
  assert.equal(g.freezeSupported, false);
  assert.equal(g.eraseSupported, false);
  assert.equal(g.heartsSupported, false);
  assert.equal(g.evenWalls, false);
  assert.equal(g.polys.length, 0);

  assert.throws(() => g.turn({ angle: 0.2, at: 0 }), /turn/i);
  assert.throws(() => g.erase({ x: 0, y: 0, at: 0 }), /erase/i);
  assert.throws(() => g.freeze({ x: 0, y: 0, at: 0 }), /freeze/i);
  assert.throws(() => g.hearts({ angle: 0, at: 0 }), /loops/i);
});

test('GridInk runs drops, fillDots, stripes, rake, and stir with periodic continuity', () => {
  const m = new GridInk({ ...TANK, method: 'bimocq' });
  const gl = new GridInkGL({ ...TANK, method: 'bimocq' });
  for (const e of [m, gl]) {
    e.drops({ n: 3, quantity: 0.04, colors: ['#1d4e89', '#c84b31'], at: 0 });
    e.settle();
    e.fillDots({ radius: 5, gap: 6, color: '#e6b84c', at: e.time });
    e.settle();
    e.stripes({ count: 3, width: 8, gap: 10, angle: 0, over: false, color: '#2b7a78', at: e.time });
    e.settle();
    e.rake({ from: [-80, 0], to: [80, 0], teeth: 4, spacing: 25, at: e.time });
    e.settle();
    e.stir({ x: 0, y: 0, angle: 0.6, duration: 0.25, at: e.time });
    e.runUntilIdle();
  }

  const a = m.toRGBA(0.5);
  const b = gl.toRGBA(0.5);
  assert.equal(diffRGBA(a, b), 0);
  assert.equal(m.polys.length, 0);
  assert.ok(m.primitives.length > 0);

  // saveState / loadState preserves GridInk adapter state
  const saved = m.saveState();
  const copy = new GridInk(TANK);
  copy.loadState(saved);
  assert.equal(diffRGBA(a, copy.toRGBA(0.5)), 0);
});
