// Tests for deterministic script-to-video recording (recorder.js + recordStart/recordStop markers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble, runScript } from './engine.js';
import { outputSize, planFrames, firstRecordOptions, recordRun } from './recorder.js';

function memorySink() {
  const timestamps = [];
  return {
    timestamps,
    get bytes() { return timestamps.length * 1024; },
    async addFrame(_canvas, ts) { timestamps.push(ts); },
    async finish() { return { blob: null, bytes: timestamps.length * 1024, extension: 'webm' }; },
  };
}

test('outputSize produces even dimensions for 4:2:0 codecs and brick/half-drop parity', () => {
  const s = outputSize(1000, 700, 1920);
  assert.equal(s.width, 1920);
  assert.equal(s.height, 1344);
  assert.equal(s.width % 2, 0);
  assert.equal(s.height % 2, 0);

  const odd = outputSize(1000, 700, 1281, 721);
  assert.equal(odd.width, 1280);
  assert.equal(odd.height, 720);

  // Instagram Post (4:5) and Reel (9:16) exact 1080p dimensions.
  const igPost = outputSize(800, 1000, 1080);
  assert.equal(igPost.width, 1080);
  assert.equal(igPost.height, 1350);
  const igReel = outputSize(540, 960, 1080);
  assert.equal(igReel.width, 1080);
  assert.equal(igReel.height, 1920);
});

test('planFrames enforces whole steps per frame and computes timestamps cleanly', () => {
  const p1 = planFrames({ fps: 30, speed: 1, dt: 1 / 30, holdEnd: 2 });
  assert.equal(p1.stepsPerFrame, 1);
  assert.equal(p1.holdEndFrames, 60);

  const p2 = planFrames({ fps: 30, speed: 2, dt: 1 / 30, holdEnd: 0 });
  assert.equal(p2.stepsPerFrame, 2);

  assert.throws(() => planFrames({ fps: 60, speed: 1, dt: 1 / 30 }), /whole number/);
});

test('recordStart and recordStop respect settle() gates and clip only the marked section', async () => {
  const m = new Marble({ width: 400, height: 280, seed: 1 });
  runScript(m, `
    drop({ x: 50, y: 50, quantity: 0.2, color: '#1f4e79' });
    settle();
    recordStart({ width: 1280, speed: 2, holdEnd: 0.5 });
    fullRake({ angle: 0, teeth: 8, speed: 40, D: 1 });
    settle();
    recordStop();
    wait(0.2);
    drop({ x: 30, y: 50, quantity: 0.1, color: '#9e1b24' });
  `);
  assert.equal(m._hasRecordMarkers, true);
  assert.deepEqual(firstRecordOptions(m), { width: 1280, speed: 2, holdEnd: 0.5 });

  const sink = memorySink();
  const res = await recordRun(m, { fps: 30, speed: 2, holdEnd: 0.5, width: 1280 }, {
    sink,
    yieldFn: () => Promise.resolve(),
  });
  // Recorded only the rake + 15 hold frames, and stopped at recordStop before the final red drop ran.
  assert.ok(res.frames > 15, `expected > 15 frames, got ${res.frames}`);
  assert.equal(m.polys.length, 1, 'stopped at recordStop before the post-stop drop landed');
  for (let i = 1; i < sink.timestamps.length; i++) {
    assert.ok(sink.timestamps[i] > sink.timestamps[i - 1], 'strictly increasing timestamps');
  }
});

test('recordRun matches while(m.busy) step() bit-for-bit and is deterministic across runs', async () => {
  const code = `
    drop({ x: 40, y: 50, quantity: 0.2, color: '#1f4e79' });
    drop({ x: 60, y: 50, quantity: 0.2, color: '#9e1b24' });
    settle();
    fullRake({ angle: 0, teeth: 6, speed: 50, D: 1 });
  `;
  const ref = new Marble({ width: 400, height: 280, seed: 7 });
  runScript(ref, code);
  while (ref.busy) ref.step();

  const rec = new Marble({ width: 400, height: 280, seed: 7 });
  runScript(rec, code);
  const sink = memorySink();
  const res = await recordRun(rec, { fps: 30, speed: 1, holdEnd: 0, width: 640 }, {
    sink,
    yieldFn: () => Promise.resolve(),
  });
  assert.ok(res.frames > 10);
  assert.equal(rec.polys.length, ref.polys.length);
  for (let i = 0; i < ref.polys.length; i++) {
    assert.deepEqual(Array.from(rec.polys[i].xy), Array.from(ref.polys[i].xy));
  }
});
