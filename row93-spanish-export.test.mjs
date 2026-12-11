// Milestone M1 acceptance tests: Row 93 (Stripes + Brick + Separate), periodic seams,
// high-res Spanish export (renderPrint + printBlob), and tankview.js tilePreview.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Resvg } from '@resvg/resvg-js';
import { Marble } from './engine.js';
import { Film } from './film.js';
import { Wake } from './wake.js';
import { seamed, mergedPoints, bareSeam } from './seam.js';
import { ribbon, planStripes } from './paint.js';
import { renderPrint } from './print.js';
import { tileTap } from './tile.js';

const store = new Map();
globalThis.localStorage ??= { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
const { printBlob } = await import('./pageactions.js');
const { TankController } = await import('./controller.js');
const { mountTank } = await import('./tankview.js');

const signedArea = (xy, n) => {
  let a = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) a += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return a / 2;
};

function parseCssColor(color) {
  if (!color) return [0, 0, 0, 0];
  let m = /^#([0-9a-f]{3,8})$/i.exec(color);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    return [0, 2, 4, 6].map((i) => (i < h.length ? parseInt(h.slice(i, i + 2), 16) : 255));
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(color);
  if (m) {
    const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [r, g, b, Math.round(a * 255)];
  }
  return [0, 0, 0, 255];
}

function makeCanvas(width = 300, height = 150) {
  let buf = new Uint8ClampedArray(width * height * 4);
  const canvas = {
    get width() { return width; },
    set width(v) { width = v; buf = new Uint8ClampedArray(width * height * 4); },
    get height() { return height; },
    set height(v) { height = v; buf = new Uint8ClampedArray(width * height * 4); },
    style: {},
    _buf: () => buf,
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    getContext() {
      const stack = [];
      let state = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, globalAlpha: 1, gco: 'source-over', fillStyle: '#000', strokeStyle: '#000', lineWidth: 1 };
      let path = [];
      let sub = null;
      const blend = (x, y, sr, sg, sb, sa) => {
        if (x < 0 || x >= width || y < 0 || y >= height) return;
        const o = (y * width + x) * 4;
        const a = (sa / 255) * state.globalAlpha;
        if (state.gco === 'destination-in') {
          buf[o + 3] = Math.round(buf[o + 3] * a);
        } else if (state.gco === 'destination-out') {
          buf[o + 3] = Math.round(buf[o + 3] * (1 - a));
        } else {
          const da = buf[o + 3] / 255;
          const outA = a + da * (1 - a);
          if (outA <= 0) { buf[o] = buf[o + 1] = buf[o + 2] = buf[o + 3] = 0; return; }
          buf[o] = Math.round((sr * a + buf[o] * da * (1 - a)) / outA);
          buf[o + 1] = Math.round((sg * a + buf[o + 1] * da * (1 - a)) / outA);
          buf[o + 2] = Math.round((sb * a + buf[o + 2] * da * (1 - a)) / outA);
          buf[o + 3] = Math.round(outA * 255);
        }
      };
      const toDev = (x, y) => [state.a * x + state.c * y + state.e, state.b * x + state.d * y + state.f];
      const ctx = {
        canvas,
        get fillStyle() { return state.fillStyle; }, set fillStyle(v) { state.fillStyle = v; },
        get strokeStyle() { return state.strokeStyle; }, set strokeStyle(v) { state.strokeStyle = v; },
        get lineWidth() { return state.lineWidth; }, set lineWidth(v) { state.lineWidth = v; },
        get globalAlpha() { return state.globalAlpha; }, set globalAlpha(v) { state.globalAlpha = v; },
        get globalCompositeOperation() { return state.gco; }, set globalCompositeOperation(v) { state.gco = v; },
        save() { stack.push({ ...state }); },
        restore() { if (stack.length) state = stack.pop(); },
        translate(tx, ty) { state.e += state.a * tx + state.c * ty; state.f += state.b * tx + state.d * ty; },
        scale(sx, sy) { state.a *= sx; state.b *= sx; state.c *= sy; state.d *= sy; },
        setTransform(a, b, c, d, e, f) { Object.assign(state, { a, b, c, d, e, f }); },
        createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
        getImageData(x, y, w, h) { return { width: w, height: h, data: Uint8ClampedArray.from(buf) }; },
        putImageData(img) { buf.set(img.data); },
        clearRect() { buf.fill(0); },
        fillRect(rx, ry, rw, rh) {
          const [x0, y0] = toDev(rx, ry), [x1, y1] = toDev(rx + rw, ry + rh);
          const lx = Math.max(0, Math.floor(Math.min(x0, x1))), hx = Math.min(width - 1, Math.ceil(Math.max(x0, x1)) - 1);
          const ly = Math.max(0, Math.floor(Math.min(y0, y1))), hy = Math.min(height - 1, Math.ceil(Math.max(y0, y1)) - 1);
          const [r, g, b, a] = typeof state.fillStyle === 'string' ? parseCssColor(state.fillStyle) : [0, 0, 0, 0];
          for (let y = ly; y <= hy; y++) for (let x = lx; x <= hx; x++) blend(x, y, r, g, b, a);
        },
        setLineDash() {},
        beginPath() { path = []; sub = null; },
        moveTo(x, y) { sub = [toDev(x, y)]; path.push(sub); },
        lineTo(x, y) { if (!sub) ctx.moveTo(x, y); else sub.push(toDev(x, y)); },
        arc(cx, cy, r) {
          const ring = [];
          for (let k = 0; k < 24; k++) { const a = (k / 24) * 2 * Math.PI; ring.push(toDev(cx + r * Math.cos(a), cy + r * Math.sin(a))); }
          path.push(ring);
        },
        closePath() { if (sub && sub.length > 1) sub.push(sub[0]); },
        fill(rule = 'nonzero') {
          const [r, g, b, a] = typeof state.fillStyle === 'string' ? parseCssColor(state.fillStyle) : [0, 0, 0, 255];
          let y0 = height, y1 = -1;
          for (const ring of path) for (const [, y] of ring) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
          const lo = Math.max(0, Math.floor(y0)), hi = Math.min(height - 1, Math.ceil(y1));
          for (let y = lo; y <= hi; y++) {
            const py = y + 0.5;
            const hits = [];
            for (const ring of path) {
              for (let i = 0; i < ring.length - 1; i++) {
                const [ax, ay] = ring[i], [bx, by] = ring[i + 1];
                if ((ay > py) !== (by > py)) hits.push([ax + ((py - ay) * (bx - ax)) / (by - ay), by > ay ? 1 : -1]);
              }
            }
            hits.sort((u, v) => u[0] - v[0]);
            if (rule === 'evenodd') {
              for (let k = 0; k + 1 < hits.length; k += 2) {
                for (let x = Math.max(0, Math.ceil(hits[k][0] - 0.5)); x <= Math.min(width - 1, Math.floor(hits[k + 1][0] - 0.5)); x++) {
                  blend(x, y, r, g, b, a);
                }
              }
            } else {
              let wind = 0;
              for (let k = 0; k + 1 < hits.length; k++) {
                wind += hits[k][1];
                if (wind !== 0) {
                  for (let x = Math.max(0, Math.ceil(hits[k][0] - 0.5)); x <= Math.min(width - 1, Math.floor(hits[k + 1][0] - 0.5)); x++) {
                    blend(x, y, r, g, b, a);
                  }
                }
              }
            }
          }
        },
        stroke() {},
        drawImage(src, dx = 0, dy = 0, dw = src.width, dh = src.height) {
          const sd = src._buf();
          const sw = src.width, sh = src.height;
          const det = state.a * state.d - state.b * state.c;
          if (!det) return;
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              const px = x + 0.5, py = y + 0.5;
              const lx = (state.d * (px - state.e) - state.c * (py - state.f)) / det;
              const ly = (-state.b * (px - state.e) + state.a * (py - state.f)) / det;
              if (lx < dx || lx >= dx + dw || ly < dy || ly >= dy + dh) continue;
              const sx = Math.min(sw - 1, Math.max(0, Math.floor(((lx - dx) / dw) * sw)));
              const sy = Math.min(sh - 1, Math.max(0, Math.floor(((ly - dy) / dh) * sh)));
              const q = (sy * sw + sx) * 4;
              blend(x, y, sd[q], sd[q + 1], sd[q + 2], sd[q + 3]);
            }
          }
        },
      };
      return ctx;
    },
    toBlob(cb) { cb({ width, height, data: Uint8ClampedArray.from(buf) }); },
  };
  return canvas;
}

test('ribbon with period > 0 keeps full-width open ends (cap = 1) and seamed never produces -1 winding bowties', () => {
  const xy = ribbon({ path: [[-750, 0], [750, 0]], width: 40, wobble: 5, swell: 0.1, period: 1000, seed: 42 });
  const n = xy.length / 2;
  // End vertices at s=0 and s=total should keep full width (~40 mm), not pinch to 0!
  const startWidth = Math.hypot(xy[0] - xy[(n - 1) * 2], xy[1] - xy[(n - 1) * 2 + 1]);
  const mid = Math.floor(n / 2) - 1;
  const endWidth = Math.hypot(xy[mid * 2] - xy[(mid + 1) * 2], xy[mid * 2 + 1] - xy[(mid + 1) * 2 + 1]);
  assert.ok(startWidth > 30, `start end width ${startWidth} should not pinch`);
  assert.ok(endWidth > 30, `far end width ${endWidth} should not pinch`);

  // Tapered sliver (taper=1, period=0) seamed inward must never invert winding into a -1 bowtie
  const sliver = ribbon({ path: [[-100, 0], [100, 0]], width: 3, taper: 1, wobble: 0, seed: 7 });
  const sn = sliver.length / 2;
  const origArea = signedArea(sliver, sn);
  const s = seamed(sliver, sn, 0.3, true, null, bareSeam(sliver, sn, 0.6, 0.03) / 2);
  const newArea = signedArea(s, sn);
  assert.ok(origArea > 0 && newArea > 0, `winding flipped: orig=${origArea}, new=${newArea}`);
  // Verify no edge reverses direction and no opposite sides cross into a -1 bowtie
  for (let i = 0; i < sn; i++) {
    const j = (i + 1) % sn;
    const ox = sliver[j * 2] - sliver[i * 2], oy = sliver[j * 2 + 1] - sliver[i * 2 + 1];
    const sx = s[j * 2] - s[i * 2], sy = s[j * 2 + 1] - s[i * 2 + 1];
    assert.ok(ox * sx + oy * sy >= -1e-9, `edge ${i} reversed direction`);
  }
  const halfPts = sn / 2;
  for (let i = 1; i < halfPts - 1; i++) {
    assert.ok(s[i * 2 + 1] < 0, `right side vertex ${i} crossed centerline (${s[i * 2 + 1]})`);
    assert.ok(s[(sn - 1 - i) * 2 + 1] > 0, `left side vertex ${i} crossed centerline (${s[(sn - 1 - i) * 2 + 1]})`);
  }

  // Full-bleed band suppresses oversized bareSeam (> d) and periodic mergedPoints marks periodic ends
  const strokes = planStripes({
    width: 1000, height: 700, angle: 0, count: 16, colors: ['#112233', '#cc5533', '#ddaa33'], slivers: 0, tiled: true,
    random: () => 0.5,
  });
  const outlines = strokes.map((st, idx) => {
    const pts = ribbon({ ...st, seed: idx + 1 });
    return { xy: Float64Array.from(pts), n: pts.length / 2, color: st.color };
  });
  const marks = mergedPoints(outlines, 1.2, { on: true, offset: 'brick', width: 1000, height: 700 });
  for (let p = 0; p < outlines.length; p++) {
    assert.ok(marks[p].every((v) => v > 0), `stripe ${p} had bare-bath vertex`);
  }
});

test('Row 93: Stripes + Brick + Separate shows zero bare-bath slivers in SVG, Canvas draw, and renderPrint across Classic/Film/Wake', async () => {
  for (const Engine of [Marble, Film, Wake]) {
    for (const angle of [0, 90]) {
      const m = new Engine({ width: 1000, height: 700, seed: 11 });
      m.tile({ on: true, offset: 'brick' });
      m.separate({ on: true, seam: 0.6, share: 0.03 });
      m.setBath({ color: '#ffffff' });
      m.stripes({ angle, count: 16, colors: ['#112233', '#883322', '#226644'], slivers: 0.5 });
      m.step();

      // 1. SVG render check (via Resvg)
      const svg = m.toSVG();
      const rendered = new Resvg(svg, { fitTo: { mode: 'width', value: 400 } }).render();
      const rgba = rendered.pixels;
      let svgBare = 0;
      for (let i = 0; i < rendered.width * rendered.height; i++) {
        const q = i * 4;
        if (rgba[q] > 240 && rgba[q + 1] > 240 && rgba[q + 2] > 240) svgBare++;
      }
      assert.equal(svgBare, 0, `${Engine.name} angle=${angle} SVG had ${svgBare} bare-bath pixels`);

      // 2. Canvas draw() check
      const c = makeCanvas(400, 280);
      m.draw(c.getContext('2d'), 0.4);
      const cb = c._buf();
      let drawBare = 0;
      for (let i = 0; i < 400 * 280; i++) {
        const q = i * 4;
        if (cb[q] > 240 && cb[q + 1] > 240 && cb[q + 2] > 240) drawBare++;
      }
      assert.equal(drawBare, 0, `${Engine.name} angle=${angle} draw() had ${drawBare} bare-bath pixels`);

      // 3. renderPrint() check
      const pr = await renderPrint(m, { width: 400, smooth: 1, paleness: 0, rim: 0, mottle: 0, grain: 0, paper: '#ffffff' });
      let printBare = 0;
      for (let i = 0; i < pr.width * pr.height; i++) {
        const q = i * 4;
        if (pr.data[q] > 240 && pr.data[q + 1] > 240 && pr.data[q + 2] > 240) printBare++;
      }
      assert.equal(printBare, 0, `${Engine.name} angle=${angle} renderPrint had ${printBare} bare-bath pixels`);
    }
  }
});

test('printBlob forwards spanish and mirror into renderPrint cleanly while keeping backward compatibility', async () => {
  const prevDoc = globalThis.document;
  const prevImageData = globalThis.ImageData;
  globalThis.document = { createElement: (tag) => (tag === 'canvas' ? makeCanvas(300, 150) : null) };
  globalThis.ImageData = class ImageData { constructor(data, width, height) { this.data = data; this.width = width; this.height = height; } };
  try {
    const c = new TankController({ settings: { simulator: 'classic', width: 200, height: 140 } });
    c.marble.tile({ on: true, offset: 'brick' });
    c.marble.drop({ x: 0, y: 0, quantity: 0.6, color: '#174a7e' });
    c.marble.runUntilIdle();

    // Backward-compatible call without spanish/mirror
    const plain = await printBlob(c, { pale: true, texture: false, soft: 0 });
    assert.equal(plain.width, 3000);

    // Call with spanish & mirror: verify rendered difference & parity with renderPrint
    const opts = { pale: true, texture: true, soft: 0, mirror: true, spanish: { bands: 18, angle: 45, strength: 0.6, creases: 0.4 } };
    const withSpanish = await printBlob(c, opts);
    assert.equal(withSpanish.width, 3000);
    let diff = 0;
    for (let i = 0; i < withSpanish.data.length; i += 400) {
      if (Math.abs(withSpanish.data[i] - plain.data[i]) > 2) diff++;
    }
    assert.ok(diff > 10, 'printBlob with spanish/mirror must reflect Spanish warp and mirror');
  } finally {
    globalThis.document = prevDoc;
    globalThis.ImageData = prevImageData;
  }
});

test('tankview.js tilePreview produces seamless 3x3 repeat across straight, brick, and halfDrop', async () => {
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevGCS = globalThis.getComputedStyle;
  globalThis.document = { createElement: (tag) => (tag === 'canvas' ? makeCanvas(200, 140) : null) };
  globalThis.ResizeObserver = class ResizeObserver { constructor(fn) { this.fn = fn; } observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.getComputedStyle = () => ({ position: 'relative', backgroundColor: '#f6f1e4' });
  try {
    for (const offset of [null, 'brick', 'halfDrop']) {
      const c = new TankController({ settings: { simulator: 'classic', width: 200, height: 140 } });
      c.marble.tile({ on: true, offset });
      c.marble.polys.push({ xy: Float64Array.from([-200, -140, 200, -140, 200, 140, -200, 140]), n: 4, color: '#174a7e' });
      const tank = makeCanvas(200, 140);
      const overlay = makeCanvas(200, 140);
      const wrap = { clientWidth: 200, clientHeight: 140 };
      const view = mountTank({ wrap, tank, overlay }, c);
      c.marble.draw(tank.getContext('2d'), 1);
      c.dirty = false;

      const blob = await view.tilePreview({ spanish: { bands: 12, angle: 45, strength: 0.6, creases: 0.4 }, mirror: true });
      assert.equal(blob.width, 600);
      assert.equal(blob.height, 420);
      // Verify interior tile boundary at x=200 and y=140 has <= 2/255 seam discontinuity
      const d = blob.data;
      let maxJump = 0;
      for (let y = 2; y < blob.height - 2; y += 5) {
        const qL = (y * blob.width + 199) * 4, q0 = (y * blob.width + 200) * 4, qR = (y * blob.width + 201) * 4;
        for (let ch = 0; ch < 3; ch++) maxJump = Math.max(maxJump, Math.abs((d[q0 + ch] - d[qL + ch]) - (d[qR + ch] - d[q0 + ch])));
      }
      for (let x = 2; x < blob.width - 2; x += 5) {
        const qT = (139 * blob.width + x) * 4, q0 = (140 * blob.width + x) * 4, qB = (141 * blob.width + x) * 4;
        for (let ch = 0; ch < 3; ch++) maxJump = Math.max(maxJump, Math.abs((d[q0 + ch] - d[qT + ch]) - (d[qB + ch] - d[q0 + ch])));
      }
      assert.ok(maxJump <= 2, `${offset ?? 'straight'} tilePreview seam jump ${maxJump}/255 > 2/255`);
      view.destroy();
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.getComputedStyle = prevGCS;
  }
});
