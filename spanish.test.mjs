// Spanish as a Pull option: Jaffer's transfer map for rocking the paper as it's laid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spanishMap, spanishWave, spanishTransfer, pullPrint } from './paper.js';
import { tileTap } from './tile.js';

test('with no rocking the map is the identity, and the paper takes paint evenly', () => {
  const map = spanishMap({ wavelength: 20 });
  for (const [p, q] of [[0, 0], [7.3, -2], [55, 10]]) {
    const [a, b, g] = map(p, q);
    assert.ok(Math.abs(a - p) < 1e-9 && Math.abs(b - q) < 1e-9 && g === 1);
  }
});

test('rocking conserves paint on average over a wave, and the factor stays within 0 to 2', () => {
  const lambda = 20;
  const map = spanishMap({ wavelength: lambda, along: (0.9 * lambda) / Math.PI });
  let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
  // Over one wave of bath (a), γ averages to 1: the paper takes as much paint as it would laid flat.
  const k = (2 * Math.PI) / lambda, A = (0.9 * lambda) / Math.PI;
  for (let a = 0; a < lambda; a += 0.01) {
    const p = a + (A / 2) * Math.sin(k * a);
    const [back, , g] = map(p, 0);
    assert.ok(Math.abs(back - a) < 1e-6, 'the map inverts f');
    lo = Math.min(lo, g); hi = Math.max(hi, g);
    sum += g; n++;
  }
  assert.ok(lo >= 0 && hi <= 2, `γ in [${lo}, ${hi}]`);
  assert.ok(Math.abs(sum / n - 1) < 0.01, `mean γ ${sum / n}`);
  const [a0] = map(0, 0), [a1] = map(lambda, 0);
  assert.ok(Math.abs(a1 - a0 - lambda) < 1e-6, 'one wave of paper is one wave of bath');
});

test('too much rocking is clamped, so the contact line never goes backwards', () => {
  const lambda = 20;
  const map = spanishMap({ wavelength: lambda, along: lambda });
  let last = -Infinity;
  for (let p = 0; p < 2 * lambda; p += 0.05) {
    const [a, , g] = map(p, 0);
    assert.ok(g > 0, 'γ stays positive');
    assert.ok(a >= last - 1e-9, 'a keeps moving forward');
    last = a;
  }
});

// #65: on a repeating tank a Spanish pull must still repeat. The band wave has to come back onto
// itself over every lattice step of the tile (a whole number of waves along each), for a plain,
// brick or half-drop repeat; then the map commutes with the tile's shifts and the print tiles.
test('on a repeating tank the Spanish bands fit the tile, for every repeat', () => {
  const w = 2400, h = 1680;
  const steps = { plain: [[w, 0], [0, h]], brick: [[w, 0], [w / 2, h]], halfDrop: [[0, h], [w, h / 2]] };
  for (const [name, gens] of Object.entries(steps)) {
    for (const angle of [0, 30, 45, 90, 137, 200]) {
      for (const bands of [1, 7, 30, 80]) {
        const { ux, uy, wavelength } = spanishWave(w, h, { bands, angle }, { offset: name === 'plain' ? null : name });
        assert.ok(Math.abs(Math.hypot(ux, uy) - 1) < 1e-9 && wavelength > 0);
        for (const [gx, gy] of gens) {
          const waves = (ux * gx + uy * gy) / wavelength;
          assert.ok(Math.abs(waves - Math.round(waves)) < 1e-9, `${name} ${angle}° ${bands}: ${waves} waves over (${gx}, ${gy})`);
        }
        // Close to what was asked: the snapped wavelength within a band's worth of the wanted one.
        const t = (angle * Math.PI) / 180;
        const want = (Math.abs(w * Math.cos(t)) + Math.abs(h * Math.sin(t))) / bands;
        if (bands >= 7) assert.ok(Math.abs(wavelength - want) / want < 0.25, `${name} ${angle}° ${bands}: ${wavelength} vs ${want}`);
      }
    }
  }
});

test('a pull from a tank that does not repeat keeps its bands as asked', () => {
  const { ux, uy, wavelength } = spanishWave(2400, 1680, { bands: 30, angle: 45 });
  assert.ok(Math.abs(ux - Math.SQRT1_2) < 1e-12 && Math.abs(uy - Math.SQRT1_2) < 1e-12);
  assert.ok(Math.abs(wavelength - (2400 + 1680) * Math.SQRT1_2 / 30) < 1e-9);
});

// Lightweight Canvas2D harness for exercising spanishTransfer & pullPrint pixel output in Node.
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
      const evalStyle = (style, x, y) => {
        if (typeof style === 'string') return parseCssColor(style);
        if (style && style._kind === 'radial') {
          const d = Math.hypot(x - style.x0, y - style.y0);
          const t = Math.min(1, Math.max(0, (d - style.r0) / Math.max(1e-6, style.r1 - style.r0)));
          return style.at(t);
        }
        if (style && style._kind === 'linear') {
          const dx = style.x1 - style.x0, dy = style.y1 - style.y0;
          const t = Math.min(1, Math.max(0, ((x - style.x0) * dx + (y - style.y0) * dy) / (dx * dx + dy * dy || 1)));
          return style.at(t);
        }
        if (style && style._kind === 'pattern') {
          const sd = style.src.getContext('2d').getImageData(0, 0, style.src.width, style.src.height).data;
          const sx = ((Math.floor(x) % style.src.width) + style.src.width) % style.src.width;
          const sy = ((Math.floor(y) % style.src.height) + style.src.height) % style.src.height;
          const q = (sy * style.src.width + sx) * 4;
          return [sd[q], sd[q + 1], sd[q + 2], sd[q + 3]];
        }
        return [0, 0, 0, 255];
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
          if (typeof state.fillStyle === 'string' && state.globalAlpha === 1 && state.gco === 'source-over') {
            const [r, g, b, a] = parseCssColor(state.fillStyle);
            if (a === 255) {
              for (let y = ly; y <= hy; y++) {
                let o = (y * width + lx) * 4;
                for (let x = lx; x <= hx; x++, o += 4) { buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = 255; }
              }
              return;
            }
          }
          for (let y = ly; y <= hy; y++) for (let x = lx; x <= hx; x++) {
            const [r, g, b, a] = evalStyle(state.fillStyle, x + 0.5, y + 0.5);
            blend(x, y, r, g, b, a);
          }
        },
        createRadialGradient(x0, y0, r0, x1, y1, r1) {
          const stops = [];
          return {
            _kind: 'radial', x0, y0, r0, x1, y1, r1,
            addColorStop(t, c) { stops.push([t, parseCssColor(c)]); stops.sort((a, b) => a[0] - b[0]); },
            at(t) {
              if (!stops.length) return [0, 0, 0, 0];
              if (t <= stops[0][0]) return stops[0][1];
              if (t >= stops.at(-1)[0]) return stops.at(-1)[1];
              for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) {
                const u = (t - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0] || 1);
                return stops[i - 1][1].map((v, c) => Math.round(v + (stops[i][1][c] - v) * u));
              }
              return stops.at(-1)[1];
            },
          };
        },
        createLinearGradient(x0, y0, x1, y1) {
          const stops = [];
          return {
            _kind: 'linear', x0, y0, x1, y1,
            addColorStop(t, c) { stops.push([t, parseCssColor(c)]); stops.sort((a, b) => a[0] - b[0]); },
            at(t) {
              if (!stops.length) return [0, 0, 0, 0];
              if (t <= stops[0][0]) return stops[0][1];
              if (t >= stops.at(-1)[0]) return stops.at(-1)[1];
              for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) {
                const u = (t - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0] || 1);
                return stops[i - 1][1].map((v, c) => Math.round(v + (stops[i][1][c] - v) * u));
              }
              return stops.at(-1)[1];
            },
          };
        },
        createPattern(src) { return { _kind: 'pattern', src }; },
        beginPath() { path = []; sub = null; },
        moveTo(x, y) { sub = [toDev(x, y)]; path.push(sub); },
        lineTo(x, y) { if (!sub) ctx.moveTo(x, y); else sub.push(toDev(x, y)); },
        quadraticCurveTo(cx, cy, x, y) {
          if (!sub) return;
          const [x0, y0] = sub.at(-1), [cx0, cy0] = toDev(cx, cy), [x1, y1] = toDev(x, y);
          for (let k = 1; k <= 6; k++) {
            const t = k / 6, u = 1 - t;
            sub.push([u * u * x0 + 2 * u * t * cx0 + t * t * x1, u * u * y0 + 2 * u * t * cy0 + t * t * y1]);
          }
        },
        arc(cx, cy, r) {
          const ring = [];
          for (let k = 0; k < 24; k++) {
            const a = (k / 24) * 2 * Math.PI;
            ring.push(toDev(cx + r * Math.cos(a), cy + r * Math.sin(a)));
          }
          path.push(ring);
        },
        closePath() { if (sub && sub.length > 1) sub.push(sub[0]); },
        fill(rule = 'nonzero') {
          let y0 = height, y1 = -1;
          for (const ring of path) for (const [, y] of ring) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
          const lo = Math.max(0, Math.floor(y0)), hi = Math.min(height - 1, Math.ceil(y1));
          for (let y = lo; y <= hi; y++) {
            const py = y + 0.5;
            const hits = [];
            for (const ring of path) {
              for (let i = 0; i < ring.length - 1; i++) {
                const [ax, ay] = ring[i], [bx, by] = ring[i + 1];
                if ((ay > py) !== (by > py)) {
                  hits.push([ax + ((py - ay) * (bx - ax)) / (by - ay), by > ay ? 1 : -1]);
                }
              }
            }
            hits.sort((u, v) => u[0] - v[0]);
            if (rule === 'evenodd') {
              for (let k = 0; k + 1 < hits.length; k += 2) {
                const xStart = Math.max(0, Math.ceil(hits[k][0] - 0.5));
                const xEnd = Math.min(width - 1, Math.floor(hits[k + 1][0] - 0.5));
                for (let x = xStart; x <= xEnd; x++) {
                  const [r, g, b, a] = evalStyle(state.fillStyle, x + 0.5, py);
                  blend(x, y, r, g, b, a);
                }
              }
            } else {
              let wind = 0;
              for (let k = 0; k + 1 < hits.length; k++) {
                wind += hits[k][1];
                if (wind !== 0) {
                  const xStart = Math.max(0, Math.ceil(hits[k][0] - 0.5));
                  const xEnd = Math.min(width - 1, Math.floor(hits[k + 1][0] - 0.5));
                  for (let x = xStart; x <= xEnd; x++) {
                    const [r, g, b, a] = evalStyle(state.fillStyle, x + 0.5, py);
                    blend(x, y, r, g, b, a);
                  }
                }
              }
            }
          }
        },
        stroke() {
          const [r, g, b, a] = parseCssColor(state.strokeStyle);
          const half = Math.max(0.5, state.lineWidth / 2);
          for (const ring of path) {
            for (let i = 0; i < ring.length - 1; i++) {
              const [ax, ay] = ring[i], [bx, by] = ring[i + 1];
              const lx = Math.max(0, Math.floor(Math.min(ax, bx) - half));
              const hx = Math.min(width - 1, Math.ceil(Math.max(ax, bx) + half));
              const ly = Math.max(0, Math.floor(Math.min(ay, by) - half));
              const hy = Math.min(height - 1, Math.ceil(Math.max(ay, by) + half));
              const ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey || 1;
              for (let y = ly; y <= hy; y++) for (let x = lx; x <= hx; x++) {
                const px = x + 0.5, py = y + 0.5;
                const t = Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / l2));
                if (Math.hypot(ax + ex * t - px, ay + ey * t - py) <= half) blend(x, y, r, g, b, a);
              }
            }
          }
        },
        drawImage(src, dx = 0, dy = 0, dw = src.width, dh = src.height) {
          const sd = src._buf();
          const sw = src.width, sh = src.height;
          if (state.globalAlpha === 1 && state.gco === 'source-over' && state.b === 0 && state.c === 0
            && state.d === 1 && state.f === 0 && dx === 0 && dy === 0 && dw === width && dh === height && sw === width && sh === height) {
            if (state.a === 1 && state.e === 0) {
              for (let i = 0; i < buf.length; i += 4) {
                const a = sd[i + 3];
                if (a === 255) { buf[i] = sd[i]; buf[i + 1] = sd[i + 1]; buf[i + 2] = sd[i + 2]; buf[i + 3] = 255; }
                else if (a > 0) blend((i >> 2) % width, Math.floor((i >> 2) / width), sd[i], sd[i + 1], sd[i + 2], a);
              }
              return;
            }
            if (state.a === -1 && state.e === width) {
              for (let y = 0; y < height; y++) {
                const row = y * width;
                for (let x = 0; x < width; x++) {
                  const q = (row + (width - 1 - x)) * 4;
                  const a = sd[q + 3];
                  if (a === 255) {
                    const o = (row + x) * 4;
                    buf[o] = sd[q]; buf[o + 1] = sd[q + 1]; buf[o + 2] = sd[q + 2]; buf[o + 3] = 255;
                  } else if (a > 0) blend(x, y, sd[q], sd[q + 1], sd[q + 2], a);
                }
              }
              return;
            }
          }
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
  };
  return canvas;
}

test('spanishTransfer tiles seamlessly (<= 2/255) across straight, brick, and halfDrop edges and corners', () => {
  const fillPeriodic = (ctx, w, h, offset, tileW, tileH) => {
    const img = ctx.createImageData(w, h);
    const d = img.data;
    const period = tileTap;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [wx, wy] = period(x, y, tileW, tileH, offset);
        const u = (wx + 0.5) / tileW, v = (wy + 0.5) / tileH;
        const o = (y * w + x) * 4;
        // Continuous lattice-periodic pattern (even across brick & halfDrop shifts!)
        const wave = offset === 'brick'
          ? Math.sin(2 * Math.PI * (2 * u - v)) * Math.cos(2 * Math.PI * 2 * v)
          : offset === 'halfDrop'
          ? Math.sin(2 * Math.PI * (u - 2 * v)) * Math.cos(2 * Math.PI * 2 * u)
          : Math.sin(2 * Math.PI * u) * Math.cos(2 * Math.PI * v);
        d[o] = Math.round(90 + 60 * wave);
        d[o + 1] = Math.round(110 - 50 * wave);
        d[o + 2] = Math.round(160 + 40 * wave);
        d[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  const w = 120, h = 84;
  for (const offset of [null, 'brick', 'halfDrop']) {
    for (const angle of [30, 45, 137]) {
      // Pick a band count near 12 whose snapped wave vector doubles cleanly (round(2*r) === 2*round(r))
      // so the 2w x 2h reference evaluates the exact same Spanish wave in its interior.
      let bands = 12;
      for (let b = 10; b <= 20; b++) {
        const w1 = spanishWave(w, h, { bands: b, angle }, { offset });
        const w2 = spanishWave(2 * w, 2 * h, { bands: 2 * b, angle }, { offset });
        if (Math.abs(w1.wavelength - w2.wavelength) < 1e-6 && Math.abs(w1.ux - w2.ux) < 1e-6) { bands = b; break; }
      }
      for (const creases of [0, 0.5]) {
        const c1 = makeCanvas(w, h), c2 = makeCanvas(2 * w, 2 * h);
        const ctx1 = c1.getContext('2d'), ctx2 = c2.getContext('2d');
        fillPeriodic(ctx1, w, h, offset, w, h);
        fillPeriodic(ctx2, 2 * w, 2 * h, offset, w, h);
        spanishTransfer(ctx1, w, h, { bands, angle, strength: 0.65, creases }, { offset });
        spanishTransfer(ctx2, 2 * w, 2 * h, { bands: 2 * bands, angle, strength: 0.65, creases }, { offset });
        const d1 = c1._buf(), d2 = c2._buf();
        let maxDiff = 0;
        // Check all 4 borders and corners of tile c1 against interior pixels of c2 (shifted by one full lattice step into interior)
        for (let y = 0; y < h; y++) {
          for (const x of [0, 1, w - 2, w - 1]) {
            const q1 = (y * w + x) * 4;
            const q2 = ((y + h) * (2 * w) + (x + (offset === 'brick' ? w / 2 : w))) * 4;
            for (let c = 0; c < 4; c++) maxDiff = Math.max(maxDiff, Math.abs(d1[q1 + c] - d2[q2 + c]));
          }
        }
        for (let x = 0; x < w; x++) {
          for (const y of [0, 1, h - 2, h - 1]) {
            const q1 = (y * w + x) * 4;
            const q2 = ((y + (offset === 'halfDrop' ? h / 2 : h)) * (2 * w) + (x + w)) * 4;
            for (let c = 0; c < 4; c++) maxDiff = Math.max(maxDiff, Math.abs(d1[q1 + c] - d2[q2 + c]));
          }
        }
        assert.ok(maxDiff <= 2, `${offset ?? 'straight'} angle=${angle} creases=${creases} border diff ${maxDiff}/255 > 2/255`);
      }
    }
  }

  // Also verify odd-dimension safety (no -1 OOB black reads)
  const odd = makeCanvas(61, 43);
  const octx = odd.getContext('2d');
  octx.fillStyle = '#446688';
  octx.fillRect(0, 0, 61, 43);
  spanishTransfer(octx, 61, 43, { bands: 8, angle: 45, strength: 0.6, creases: 0.4 }, { offset: 'brick' });
  const ob = odd._buf();
  for (let i = 0; i < 61 * 43; i++) assert.equal(ob[i * 4 + 3], 255);
});

test('pullPrint tiles cleanly across straight, brick, and halfDrop with imperfection 0 & 0.5, creases, mirror, and angled waves', () => {
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => (tag === 'canvas' ? makeCanvas(300, 150) : null) };
  try {
    // Smooth periodic tank so pixel-level seam diff checks C1 continuity across edges & corners
    const makePeriodicMarble = (wTank, hTank, offset, smoothBlob = false) => ({
      width: wTank,
      height: hTank,
      tileOn: true,
      tileOffset: offset,
      bath: '#f6f1e4',
      draw(ctx, scale) {
        const pw = Math.round(wTank * scale), ph = Math.round(hTank * scale);
        if (!smoothBlob) {
          ctx.fillStyle = '#174a7e';
          ctx.fillRect(0, 0, pw, ph);
          return;
        }
        const img = ctx.createImageData(pw, ph);
        const d = img.data;
        for (let y = 0; y < ph; y++) {
          for (let x = 0; x < pw; x++) {
            const [wx, wy] = tileTap(x, y, pw, ph, offset);
            const u = (wx + 0.5) / pw, v = (wy + 0.5) / ph;
            const wave = offset === 'brick'
              ? Math.sin(2 * Math.PI * (2 * u - v)) * Math.cos(2 * Math.PI * 2 * v)
              : offset === 'halfDrop'
              ? Math.sin(2 * Math.PI * (u - 2 * v)) * Math.cos(2 * Math.PI * 2 * u)
              : Math.sin(2 * Math.PI * u) * Math.cos(2 * Math.PI * v);
            const o = (y * pw + x) * 4;
            d[o] = Math.round(45 + 35 * wave);
            d[o + 1] = Math.round(90 - 30 * wave);
            d[o + 2] = Math.round(145 + 35 * wave);
            d[o + 3] = 255;
          }
        }
        ctx.putImageData(img, 0, 0);
      },
    });

    for (const offset of [null, 'brick', 'halfDrop']) {
      for (const [mirror, angle, creases] of [[false, 30, 0], [true, 45, 0.5], [false, 137, 0.5]]) {
        // 1) imperfection: 0 — C1 seam & corner continuity <= 2/255 across all edges & corners
        const m = makePeriodicMarble(200, 140, offset, true);
        const { print } = pullPrint(m, {
          imperfection: 0,
          mirror,
          seed: 4,
          spanish: { bands: 18, angle, strength: 0.6, creases },
        });
        const w = print.width, h = print.height, d = print._buf();
        let maxJump = 0, maxInterior = 0;
        const jumpAtX = (x, y) => {
          const [lx, ly] = tileTap(x - 1, y, w, h, offset);
          const [cx, cy] = tileTap(x, y, w, h, offset);
          const [rx, ry] = tileTap(x + 1, y, w, h, offset);
          const qL = (ly * w + lx) * 4, q0 = (cy * w + cx) * 4, qR = (ry * w + rx) * 4;
          let mx = 0;
          for (let c = 0; c < 3; c++) mx = Math.max(mx, Math.abs((d[q0 + c] - d[qL + c]) - (d[qR + c] - d[q0 + c])));
          return mx;
        };
        const jumpAtY = (x, y) => {
          const [tx, ty] = tileTap(x, y - 1, w, h, offset);
          const [cx, cy] = tileTap(x, y, w, h, offset);
          const [bx, by] = tileTap(x, y + 1, w, h, offset);
          const qT = (ty * w + tx) * 4, q0 = (cy * w + cx) * 4, qB = (by * w + bx) * 4;
          let mx = 0;
          for (let c = 0; c < 3; c++) mx = Math.max(mx, Math.abs((d[q0 + c] - d[qT + c]) - (d[qB + c] - d[q0 + c])));
          return mx;
        };
        for (let y = 0; y < h; y++) {
          maxJump = Math.max(maxJump, jumpAtX(0, y), jumpAtX(w - 1, y));
          maxInterior = Math.max(maxInterior, jumpAtX(w >> 1, y));
        }
        for (let x = 0; x < w; x++) {
          maxJump = Math.max(maxJump, jumpAtY(x, 0), jumpAtY(x, h - 1));
          maxInterior = Math.max(maxInterior, jumpAtY(x, h >> 1));
        }
        assert.ok(maxJump <= Math.max(2, maxInterior + 1), `pullPrint imp=0 ${offset ?? 'straight'} mirror=${mirror} angle=${angle} seam=${maxJump} vs interior=${maxInterior}`);
      }

      // 2) imperfection: 0.5 (with hesitationLine, airBubbles, modulate, paperSheet fibres/blotch/grain, mirror, spanish)
      const uniform = makePeriodicMarble(200, 140, offset, false);
      for (const mirror of [false, true]) {
        const { print } = pullPrint(uniform, {
          imperfection: 0.5,
          mirror,
          seed: 11,
          spanish: { bands: 18, angle: 45, strength: 0.6, creases: 0.5 },
        });
        const w = print.width, h = print.height, d = print._buf();
        const avgPatch = (cx, cy) => {
          let r = 0, g = 0, b = 0, n = 0;
          for (let dy = -7; dy <= 7; dy++) for (let dx = -7; dx <= 7; dx++) {
            const [wx, wy] = tileTap(cx + dx, cy + dy, w, h, offset);
            const q = (wy * w + wx) * 4;
            r += d[q]; g += d[q + 1]; b += d[q + 2]; n++;
          }
          return [r / n, g / n, b / n];
        };
        let maxPatchJump = 0, maxInteriorPatch = 0;
        for (let y = 16; y < h - 16; y += 200) {
          const pL = avgPatch(-8, y), p0 = avgPatch(0, y), pR = avgPatch(8, y);
          const iL = avgPatch((w >> 1) - 8, y), i0 = avgPatch(w >> 1, y), iR = avgPatch((w >> 1) + 8, y);
          const jL = avgPatch((w >> 2) - 8, y), j0 = avgPatch(w >> 2, y), jR = avgPatch((w >> 2) + 8, y);
          for (let c = 0; c < 3; c++) {
            maxPatchJump = Math.max(maxPatchJump, Math.abs((p0[c] - pL[c]) - (pR[c] - p0[c])));
            maxInteriorPatch = Math.max(
              maxInteriorPatch,
              Math.abs((i0[c] - iL[c]) - (iR[c] - i0[c])),
              Math.abs((j0[c] - jL[c]) - (jR[c] - j0[c])),
            );
          }
        }
        for (let x = 16; x < w - 16; x += 200) {
          const pT = avgPatch(x, -8), p0 = avgPatch(x, 0), pB = avgPatch(x, 8);
          const iT = avgPatch(x, (h >> 1) - 8), i0 = avgPatch(x, h >> 1), iB = avgPatch(x, (h >> 1) + 8);
          const jT = avgPatch(x, (h >> 2) - 8), j0 = avgPatch(x, h >> 2), jB = avgPatch(x, (h >> 2) + 8);
          for (let c = 0; c < 3; c++) {
            maxPatchJump = Math.max(maxPatchJump, Math.abs((p0[c] - pT[c]) - (pB[c] - p0[c])));
            maxInteriorPatch = Math.max(
              maxInteriorPatch,
              Math.abs((i0[c] - iT[c]) - (iB[c] - i0[c])),
              Math.abs((j0[c] - jT[c]) - (jB[c] - j0[c])),
            );
          }
        }
        const cL = avgPatch(-8, -8), c0 = avgPatch(0, 0), cR = avgPatch(8, 8);
        for (let c = 0; c < 3; c++) maxPatchJump = Math.max(maxPatchJump, Math.abs((c0[c] - cL[c]) - (cR[c] - c0[c])));
        assert.ok(maxPatchJump <= Math.max(2, maxInteriorPatch + 2), `pullPrint imp=0.5 ${offset ?? 'straight'} mirror=${mirror} patch jump ${maxPatchJump.toFixed(2)} vs interior ${maxInteriorPatch.toFixed(2)}`);
      }
    }
  } finally {
    globalThis.document = prevDoc;
  }
});
