import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';
import { Film } from './film.js';
import { renderPrint } from './print.js';
import { spanishWave, spanishMap, spanishEval } from './paper.js';
import { tileTap, latticeShifts } from './tile.js';

const TANK = { width: 1000, height: 700 };
const plainOptions = { paleness: 0, rim: 0, mottle: 0, grain: 0, width: 200, smooth: 1 };
const pixel = ({ width, height, data }, xMm, yMm) => {
  const x = Math.round((xMm / 1000 + 0.5) * (width - 1));
  const y = Math.round((0.5 - yMm / 700) * (height - 1));
  return [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)];
};
const settled = (m) => { m.runUntilIdle(); return m; };

test('with everything off, ink keeps its chosen colour on the paper', async () => {
  const m = settled(new Film(TANK));
  m.drop({ x: 0, y: 0, quantity: 2, spreading: 1, color: '#174a7e' });
  settled(m);
  const image = await renderPrint(m, plainOptions);
  const [r, g, b] = pixel(image, 0, 0);
  assert.ok(Math.abs(r - 0x17) <= 2 && Math.abs(g - 0x4a) <= 2 && Math.abs(b - 0x7e) <= 2, `${r},${g},${b}`);
  assert.deepEqual(pixel(image, 450, 300), [246, 241, 228]);
});

test('a drop that spread further prints paler than one at plain size', async () => {
  const m = new Film(TANK);
  m.drop({ x: -250, y: 0, quantity: 2, spreading: 1, color: '#174a7e' });
  m.drop({ x: 250, y: 0, quantity: 2, spreading: 4, color: '#174a7e' });
  settled(m);
  const image = await renderPrint(m, { ...plainOptions, paleness: 0.5 });
  assert.ok(pixel(image, 250, 0)[0] > pixel(image, -250, 0)[0] + 10);
});

test('a thin gap between films fills with ink, and open water does not', async () => {
  const m = new Film(TANK);
  m.separateOn = false; // the joined look: Keep cells separate off
  m.polys.push({ xy: Float64Array.from([-100, -50, -2, -50, -2, 50, -100, 50]), n: 4, color: '#112233' });
  m.polys.push({ xy: Float64Array.from([2, -50, 100, -50, 100, 50, 2, 50]), n: 4, color: '#112233' });
  const image = await renderPrint(m, { ...plainOptions, width: 1000 });
  assert.ok(pixel(image, 0, 0)[0] < 60);
  assert.ok(pixel(image, 200, 0)[0] > 200);
});

test('printing leaves the tank alone and reports its progress', async () => {
  const m = new Film(TANK);
  m.drop({ x: 0, y: 0, quantity: 2, color: '#112233' });
  settled(m);
  const before = Float64Array.from(m.polys[0].xy);
  const seen = [];
  await renderPrint(m, plainOptions, (share) => seen.push(share));
  assert.deepEqual(Float64Array.from(m.polys[0].xy), before);
  assert.equal(seen.at(-1), 1);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
});

test('no rim is drawn between touching regions of one colour', async () => {
  const m = new Film(TANK);
  m.separateOn = false; // the joined look: Keep cells separate off
  // With a thin gap between them, which the print closes.
  m.polys.push({ xy: Float64Array.from([-100, -50, -2, -50, -2, 50, -100, 50]), n: 4, color: '#c8553d' });
  m.polys.push({ xy: Float64Array.from([2, -50, 100, -50, 100, 50, 2, 50]), n: 4, color: '#c8553d' });
  const image = await renderPrint(m, { ...plainOptions, width: 1000, rim: 0.5, rimWidth: 2 });
  assert.deepEqual(pixel(image, 0, 0), pixel(image, 50, 0));
});

test('a print draws a many-sided outline as a curve, not straight chords', async () => {
  const m = new Film(TANK);
  m.separateOn = false; // the outline itself, with no seam drawn in from it
  const xy = [];
  for (let i = 0; i < 16; i++) xy.push(200 * Math.cos((i / 16) * 2 * Math.PI), 200 * Math.sin((i / 16) * 2 * Math.PI));
  m.polys.push({ xy: Float64Array.from(xy), n: 16, color: '#112233' });
  const image = await renderPrint(m, { ...plainOptions, width: 1000 });
  // Halfway along a side, the curve is on the circle and a straight chord would be 3.8 mm inside.
  const angle = Math.PI / 16;
  assert.ok(pixel(image, 198.5 * Math.cos(angle), 198.5 * Math.sin(angle))[0] < 60);
});

test('soft edges blend inks at an edge and leave flat ink alone', async () => {
  const m = new Film(TANK);
  m.paint({ path: [[-600, 0], [600, 0]], width: 300, color: '#174a7e' });
  m.step();
  const crisp = await renderPrint(m, plainOptions);
  const soft = await renderPrint(m, { ...plainOptions, soft: 12 });
  assert.deepEqual(pixel(soft, 0, 0), pixel(crisp, 0, 0));
  assert.deepEqual(pixel(soft, 0, 330), pixel(crisp, 0, 330));
  let changed = 0;
  for (let x = -480; x <= 480; x += 20) {
    const a = pixel(crisp, x, 150);
    const b = pixel(soft, x, 150);
    if (Math.abs(a[0] - b[0]) > 5) changed++;
  }
  assert.ok(changed > 5, `only ${changed} points along the edge softened`);
});

class Tiled extends Film {
  get tileSupported() { return true; }
}

test('a tile is drawn wherever it shows, and joins itself at the seam', async () => {
  const m = new Tiled(TANK);
  m.tile({ on: true });
  m.paint({ path: [[300, 0], [800, 0]], width: 100, color: '#174a7e' });
  m.step();
  const { xy, n } = m.polys[0];
  // Its right end runs past the edge, so it comes back in on the left.
  assert.deepEqual(m.tileShifts([m.polys[0]]).map(([x]) => x).sort((a, b) => a - b), [-1000, 0]);
  assert.ok(n > 8 && xy.length >= n * 2);
  const image = await renderPrint(m, plainOptions);
  const [r] = pixel(image, -400, 0);
  assert.ok(Math.abs(r - 0x17) <= 2, 'the part past the right edge shows on the left');
  assert.deepEqual(pixel(image, -100, 0), [246, 241, 228]);
});

test('stripes on a tile match across both seams', async () => {
  const m = new Tiled(TANK);
  m.tile({ on: true });
  m.stripes({ count: 14, colors: ['#111111', '#777777', '#dddddd'], slivers: 0 });
  m.step();
  const { width, height, data } = await renderPrint(m, { ...plainOptions, width: 500 });
  const at = (x, y) => data[(y * width + x) * 4];
  let differ = 0;
  for (let y = 0; y < height; y++) if (Math.abs(at(0, y) - at(width - 1, y)) > 40) differ++;
  assert.ok(differ / height < 0.02, `${differ} of ${height} rows differ across the left and right seam`);
  let bare = 0;
  for (let i = 0; i < width * height; i++) if (data[i * 4] > 240) bare++;
  assert.equal(bare, 0, 'no water shows');
});

class NoTile extends Film {
  get tileSupported() { return false; }
}

test('tile refuses simulators without repeating motion, and leaves them unchanged', () => {
  assert.throws(() => new NoTile(TANK).tile({ on: true }), /can't repeat/);
  const m = new NoTile(TANK);
  m.drop({ x: 0, y: 0, quantity: 1 });
  m.runUntilIdle();
  assert.deepEqual(m.tileShifts([m.polys[0]]), [[0, 0]]);
});

test('renderPrint tiles seamlessly (<= 2/255) across straight, brick, and halfDrop edges and corners with spanish, rim, soft, mottle, grain, and mirror', async () => {
  const W = 400, H = 280;
  const tiledIdx = (x, y, w, h, offset) => {
    const [wx, wy] = tileTap(x, y, w, h, offset);
    return (wy * w + wx) * 4;
  };
  for (const offset of [null, 'brick', 'halfDrop']) {
    // 1. Non-uniform ink (drop straddling top-left corner + touching neighbour) vs 2x2 interior reference.
    const m = new Marble({ width: W, height: H, seed: 3 });
    m.tile({ on: true, offset });
    m.drop({ x: -W / 2, y: H / 2, quantity: 0.6, color: '#174a7e' });
    m.drop({ x: 0, y: 0, quantity: 0.5, color: '#c8553d' });
    m.runUntilIdle();

    // Build a 3W x 3H tank containing all W x H lattice copies of m's polygons so m's entire
    // tile (edges & corners) sits strictly in the interior of m2 at an exact lattice vector!
    const m2 = new Marble({ width: 3 * W, height: 3 * H, seed: 3 });
    m2.tile({ on: true, offset });
    m2.step();
    const shiftX = offset === 'brick' ? -W / 2 : 0;
    const shiftY = offset === 'halfDrop' ? H / 2 : 0;
    for (const poly of m.polys) {
      for (const [sx, sy] of latticeShifts(-1.5 * W - 120, 1.5 * W + 120, -1.5 * H - 120, 1.5 * H + 120, W, H, offset)) {
        const xy = new Float64Array(poly.n * 2);
        for (let i = 0; i < poly.n; i++) {
          xy[i * 2] = poly.xy[i * 2] + sx + shiftX;
          xy[i * 2 + 1] = poly.xy[i * 2 + 1] + sy + shiftY;
        }
        m2.polys.push({ xy, n: poly.n, color: poly.color });
      }
    }

    const w1px = 200, h1px = 140;
    let bands = 12;
    for (let b = 10; b <= 20; b++) {
      const s1 = spanishWave(w1px, h1px, { bands: b, angle: 37 }, { offset });
      const s3 = spanishWave(3 * w1px, 3 * h1px, { bands: 3 * b, angle: 37 }, { offset });
      if (Math.abs(s1.wavelength - s3.wavelength) < 1e-6 && Math.abs(s1.ux - s3.ux) < 1e-6) { bands = b; break; }
    }

    for (const mirror of [false, true]) {
      for (const spanish of [null, { bands, angle: 37, strength: 0.6, creases: 0.5 }]) {
        // paleness: 0, soft: 0 isolates rim + closeGaps + spanish + creases + seamed + mergedPoints across boundaries
        const opts1 = { width: w1px, smooth: 1, paleness: 0, rim: 0.35, rimWidth: 2, soft: 0, mottle: 0, grain: 0, mirror, spanish };
        const opts2 = { ...opts1, width: 3 * w1px, spanish: spanish ? { ...spanish, bands: spanish.bands * 3 } : null };
        const a = await renderPrint(m, opts1);
        const b = await renderPrint(m2, opts2);
        if (!mirror) {
          const ox = offset === 'brick' ? w1px / 2 : w1px;
          const oy = offset === 'halfDrop' ? h1px / 2 : h1px;
          let maxDiff = 0;
          for (let y = 0; y < a.height; y++) {
            for (const x of [0, 1, a.width - 2, a.width - 1]) {
              const qa = (y * a.width + x) * 4;
              const qb = ((y + oy) * b.width + (x + ox)) * 4;
              for (let c = 0; c < 3; c++) maxDiff = Math.max(maxDiff, Math.abs(a.data[qa + c] - b.data[qb + c]));
            }
          }
          for (let x = 0; x < a.width; x++) {
            for (const y of [0, 1, a.height - 2, a.height - 1]) {
              const qa = (y * a.width + x) * 4;
              const qb = ((y + oy) * b.width + (x + ox)) * 4;
              for (let c = 0; c < 3; c++) maxDiff = Math.max(maxDiff, Math.abs(a.data[qa + c] - b.data[qb + c]));
            }
          }
          assert.ok(maxDiff <= 2, `${offset ?? 'straight'} spanish=${Boolean(spanish)} border diff ${maxDiff}/255 > 2/255`);
        }

        // Check periodic mottle + grain + rim + soft + spanish + mirror second-difference continuity across all seams & corners!
        const full = new Marble({ width: W, height: H, seed: 5 });
        full.tile({ on: true, offset });
        full.step();
        full.polys.push({ xy: Float64Array.from([-W, -H, W, -H, W, H, -W, H]), n: 4, color: '#174a7e' });
        const img = await renderPrint(full, {
          width: 800, smooth: 1, paleness: 0.35, rim: 0.3, rimWidth: 2, soft: 4, mottle: 0.04, grain: 0.012, mirror, spanish: spanish ? { ...spanish, bands: 24 } : null,
        });
        let maxJump = 0, maxInterior = 0;
        const jumpX = (x, y) => {
          const pL = tiledIdx(x - 1, y, img.width, img.height, offset);
          const p0 = tiledIdx(x, y, img.width, img.height, offset);
          const p1 = tiledIdx(x + 1, y, img.width, img.height, offset);
          let m = 0;
          for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs((img.data[p0 + c] - img.data[pL + c]) - (img.data[p1 + c] - img.data[p0 + c])));
          return m;
        };
        const jumpY = (x, y) => {
          const pT = tiledIdx(x, y - 1, img.width, img.height, offset);
          const p0 = tiledIdx(x, y, img.width, img.height, offset);
          const p1 = tiledIdx(x, y + 1, img.width, img.height, offset);
          let m = 0;
          for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs((img.data[p0 + c] - img.data[pT + c]) - (img.data[p1 + c] - img.data[p0 + c])));
          return m;
        };
        for (let y = 0; y < img.height; y++) {
          maxJump = Math.max(maxJump, jumpX(0, y), jumpX(img.width - 1, y));
          maxInterior = Math.max(maxInterior, jumpX(img.width >> 2, y), jumpX(img.width >> 1, y), jumpX((img.width * 3) >> 2, y));
        }
        for (let x = 0; x < img.width; x++) {
          maxJump = Math.max(maxJump, jumpY(x, 0), jumpY(x, img.height - 1));
          maxInterior = Math.max(maxInterior, jumpY(x, img.height >> 2), jumpY(x, img.height >> 1), jumpY(x, (img.height * 3) >> 2));
        }
        assert.ok(maxJump <= Math.max(2, maxInterior + 1), `${offset ?? 'straight'} mirror=${mirror} spanish=${Boolean(spanish)} noise jump ${maxJump} vs interior ${maxInterior}`);
      }
    }
  }
});

test('Row 93: Stripes + Brick + Separate produces zero bare-bath slivers in renderPrint', async () => {
  for (const offset of [null, 'brick', 'halfDrop']) {
    for (const angle of [0, 90]) {
      const m = new Marble({ width: 1000, height: 700, seed: 7 });
      m.tile({ on: true, offset });
      m.separate({ on: true, seam: 0.6, share: 0.03 });
      m.stripes({ angle, count: 16, colors: ['#112233', '#883322', '#ddaa33'], slivers: 0.5 });
      m.step();
      const { width, height, data } = await renderPrint(m, { ...plainOptions, width: 400 });
      let bare = 0;
      for (let i = 0; i < width * height; i++) {
        const q = i * 4;
        if (data[q] > 235 && data[q + 1] > 230 && data[q + 2] > 215) bare++;
      }
      assert.equal(bare, 0, `${offset ?? 'straight'} angle=${angle} had ${bare} bare-bath pixels`);
    }
  }
});

test('non-tiled renderPrint with spanish performs exact 4-tap bilinear interpolation without row duplication', async () => {
  const m = new Marble({ width: 400, height: 280, seed: 1 });
  m.separateOn = false;
  // Crisp horizontal boundary at y = 0 (bottom half inked #174a7e, top half bare paper #f6f1e4)
  m.polys.push({ xy: Float64Array.from([-200, -140, 200, -140, 200, 0, -200, 0]), n: 4, color: '#174a7e' });
  const spanish = { bands: 10, angle: 0, strength: 0.5, creases: 0.4 };
  const img = await renderPrint(m, { ...plainOptions, width: 200, smooth: 1, spanish });
  const { width: w, height: h, data } = img;

  // Verify vertical transition is monotone (never reverses due to k10 reading j0 + 1 instead of j0)
  // and matches exact bilinear interpolation across the y = h/2 boundary.
  const wave = spanishWave(w, h, spanish, null);
  const map = spanishMap({
    wavelength: wave.wavelength,
    along: (0.5 * 0.95 * wave.wavelength) / Math.PI,
    across: 0.4 * wave.wavelength * 0.5,
  });
  const paper = [0xf6 / 255, 0xf1 / 255, 0xe4 / 255];
  const ink = [0x17 / 255, 0x4a / 255, 0x7e / 255];
  const absorb = ink.map((v, c) => -Math.log(v / paper[c]));
  const midY = h / 2; // rows [0..midY-1] are paper, [midY..h-1] are ink

  let maxErr = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [bx, by, gamma] = spanishEval(x + 0.5, y + 0.5, wave, map);
      const gx = bx - 0.5, gy = by - 0.5;
      const i0 = Math.floor(gx), j0 = Math.floor(gy);
      const ax = gx - i0, ay = gy - j0;
      const y0 = Math.min(h - 1, Math.max(0, j0)), y1 = Math.min(h - 1, Math.max(0, j0 + 1));
      const gFactor = Math.sqrt(Math.max(0.05, gamma));
      const tapR = (ty) => (ty < midY ? paper[0] : paper[0] * Math.exp(-absorb[0] * gFactor));
      const rTop = tapR(y0);
      const rBot = tapR(y1);
      // Since horizontal edge has identical row values for x0 and x1, exact bilinear depends only on ay!
      const expectedR = Math.round(255 * (rTop * (1 - ay) + rBot * ay));
      const actualR = data[(y * w + x) * 4];
      maxErr = Math.max(maxErr, Math.abs(actualR - expectedR));
    }
  }
  assert.ok(maxErr <= 1, `non-tiled bilinear spanish error ${maxErr}/255 > 1/255`);
});
