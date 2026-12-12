// Pulling a sheet of paper off the tank: the print, the sweep animation and the gallery.
import { wrapX, wrapY, latticeShifts, tileTap } from './tile.js';

export const TINTS = {
  'Warm white': '#f7f1e3',
  'Bright white': '#fbfbf8',
  Cream: '#efe3c4',
  Kraft: '#c9a97c',
  'Pale blue': '#dce6ea',
  Black: '#1d1c1b',
};

const PRINT_MAX_PX = 2400;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

// A w×h canvas of black noise whose alpha runs from `low` to 1.
function noiseField(w, h, low, random) {
  const c = canvas(w, h);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    img.data[i * 4 + 3] = 255 * (low + (1 - low) * random());
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Multiplies the canvas's alpha by a noise field stretched over it (periodic over tile when given).
function modulate(ctx, w, h, cols, low, random, tile = null) {
  let c = cols;
  let r = Math.max(2, Math.round((cols * h) / w));
  const offset = tile ? (tile.offset ?? null) : null;
  if (!tile) {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(noiseField(c, r, low, random), 0, 0, w, h);
    ctx.restore();
    return;
  }
  if (offset === 'brick' && (c & 1)) c += 1;
  if (offset === 'halfDrop' && (r & 1)) r += 1;
  const table = new Float32Array(c * r);
  for (let i = 0; i < table.length; i++) table[i] = low + (1 - low) * random();
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const exact = c === w && r === h;
  for (let y = 0; y < h; y++) {
    const v = exact ? y : ((y + 0.5) * r) / h - 0.5;
    const j0 = exact ? y : Math.floor(v);
    const b = exact ? 0 : v - j0;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (d[o + 3] === 0) continue;
      if (exact) {
        d[o + 3] = Math.round(d[o + 3] * table[j0 * c + x]);
        continue;
      }
      const u = ((x + 0.5) * c) / w - 0.5;
      const i0 = Math.floor(u);
      const a = u - i0;
      const [x0, y0] = tileTap(i0, j0, c, r, offset);
      const [x1, y1] = tileTap(i0 + 1, j0, c, r, offset);
      const [x2, y2] = tileTap(i0, j0 + 1, c, r, offset);
      const [x3, y3] = tileTap(i0 + 1, j0 + 1, c, r, offset);
      const m = (table[y0 * c + x0] * (1 - a) + table[y1 * c + x1] * a) * (1 - b)
        + (table[y2 * c + x2] * (1 - a) + table[y3 * c + x3] * a) * b;
      d[o + 3] = Math.round(d[o + 3] * m);
    }
  }
  ctx.putImageData(img, 0, 0);
}

// Knocks soft-edged holes where air was trapped under the sheet.
function airBubbles(ctx, w, h, amount, random, tile = null) {
  const count = Math.round(amount * (3 + random() * 7));
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  const offset = tile ? (tile.offset ?? null) : null;
  const stamp = (x, y, r) => {
    const g = ctx.createRadialGradient(x, y, r * 0.75, x, y, r);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 7);
    ctx.fill();
  };
  const bubble = (x, y, r) => {
    if (!tile) { stamp(x, y, r); return; }
    for (const [sx, sy] of latticeShifts(-(x + r), w - (x - r), -(y + r), h - (y - r), w, h, offset)) {
      stamp(x + sx, y + sy, r);
    }
  };
  const unit = Math.max(w, h) / 1000;
  for (let i = 0; i < count; i++) {
    const x = random() * w, y = random() * h;
    bubble(x, y, unit * (2 + random() ** 2 * 11));
    // Bubbles tend to gather in small clusters.
    for (let k = Math.floor(random() * 4); k > 0; k--) {
      bubble(x + (random() - 0.5) * unit * 40, y + (random() - 0.5) * unit * 40, unit * (1 + random() * 3));
    }
  }
  ctx.restore();
}

// A faint line across the sheet where the paper paused on its way down.
function hesitationLine(ctx, w, h, amount, random, tile = null) {
  if (random() > amount) return;
  const band = Math.max(w, h) / 500;
  const x = Math.max(band + 1, Math.min(w - band - 1, w * (0.15 + random() * 0.7)));
  const g = ctx.createLinearGradient(x - band, 0, x + band, 0);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(0.5, `rgba(0,0,0,${0.35 * amount})`);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = g;
  if (tile?.offset === 'brick') {
    const fade = Math.max(1, Math.round(h * 0.12));
    const steps = Math.min(fade, 32);
    for (let i = 0; i < steps; i++) {
      const a0 = i / steps;
      const y0 = (i * fade) / steps;
      const y1 = ((i + 1) * fade) / steps;
      ctx.globalAlpha = a0 * a0 * (3 - 2 * a0);
      ctx.fillRect(x - band, y0, band * 2, y1 - y0 + 0.5);
      ctx.fillRect(x - band, h - y1, band * 2, y1 - y0 + 0.5);
    }
    ctx.globalAlpha = 1;
    ctx.fillRect(x - band, fade, band * 2, Math.max(0, h - 2 * fade));
  } else {
    ctx.fillRect(x - band, 0, band * 2, h);
  }
  ctx.restore();
}

// Evaluates the Spanish pull map at point (x, y) in bath space, returning [bathX, bathY, gamma].
export function spanishEval(x, y, { ux, uy }, map) {
  const p = x * ux + y * uy, q = -x * uy + y * ux;
  const [a, b, gamma] = map(p, q);
  return [a * ux - b * uy, a * uy + b * ux, gamma];
}

// Spanish marbling (Jaffer, "Pigment Transport in Paint Marbling"): the paper is rocked to and fro
// as it's laid, so its contact line moves along the lay direction a as f(a) = a + (A/2)·sin(2πa/λ),
// and sideways by (B/2)·sin(2πa/λ). Where the paper runs ahead (f′ > 1) it takes a thicker layer of
// paint and prints darker; where it's pushed back (f′ < 1), thinner and lighter. Jaffer tints by
// 1 − (1 − I)^γ with γ = f′(a), the law Marbler already uses for squeezed ink. A sideways motion B
// turns the compression bands into creases. f must keep moving forward, so A < λ/π.
// The map from a point (p, q) on the paper (along and across the lay) back to the bath, with γ.
export function spanishMap({ wavelength, along = 0, across = 0 }) {
  const k = (2 * Math.PI) / wavelength;
  const A = Math.min(Math.max(0, along), (0.95 * wavelength) / Math.PI);
  const B = Math.max(0, across);
  return (p, q) => {
    // Invert p = a + (A/2) sin(k a) by Newton's method; f is monotonic, so it converges quickly.
    let a = p;
    for (let i = 0; i < 8; i++) {
      const f = a + (A / 2) * Math.sin(k * a) - p;
      a -= f / (1 + (A / 2) * k * Math.cos(k * a));
    }
    return [a, q - (B / 2) * Math.sin(k * a), 1 + (A / 2) * k * Math.cos(k * a)];
  };
}

// The band direction and wavelength for a pull: angle in degrees (0 laid left to right), bands across
// the sheet. On a repeating tank (#65) the wave must come back onto itself across every edge of the
// tile, so its wave vector is snapped to the nearest one that repeats over the tile's lattice: a whole
// number of waves along each of the lattice's two steps (plain (W, 0) and (0, H); brick (W, 0) and
// (W/2, H); half-drop (0, H) and (W, H/2)). Returns the unit lay direction and the wavelength.
export function spanishWave(w, h, { bands = 30, angle = 45 } = {}, tile = null) {
  const t = (angle * Math.PI) / 180;
  let ux = Math.cos(t), uy = Math.sin(t);
  const span = Math.abs(w * ux) + Math.abs(h * uy);
  let wavelength = span / Math.max(1, bands);
  if (!tile) return { ux, uy, wavelength };
  const offset = tile.offset ?? null;
  const g1 = offset === 'halfDrop' ? [0, h] : [w, 0];
  const g2 = offset === 'brick' ? [w / 2, h] : offset === 'halfDrop' ? [w, h / 2] : [0, h];
  // Waves per lattice step for the wanted wave vector (ux, uy) / wavelength, rounded to whole numbers.
  let m1 = Math.round((ux * g1[0] + uy * g1[1]) / wavelength), m2 = Math.round((ux * g2[0] + uy * g2[1]) / wavelength);
  if (!m1 && !m2) Math.abs(ux * g1[0] + uy * g1[1]) >= Math.abs(ux * g2[0] + uy * g2[1]) ? (m1 = Math.sign(ux * g1[0] + uy * g1[1]) || 1) : (m2 = Math.sign(ux * g2[0] + uy * g2[1]) || 1);
  // Solve k · g1 = m1, k · g2 = m2 for k (waves per pixel).
  const det = g1[0] * g2[1] - g1[1] * g2[0];
  const kx = (m1 * g2[1] - m2 * g1[1]) / det, ky = (g1[0] * m2 - g2[0] * m1) / det;
  const k = Math.hypot(kx, ky);
  ux = kx / k; uy = ky / k; wavelength = 1 / k;
  return { ux, uy, wavelength };
}

// Prints the ink canvas through spanishMap: bands across the lay direction (angle in degrees, 0 laid
// left to right), wavelength in pixels, strength 0-1 of the largest A, creases 0-1 for B. On a
// repeating tank (tile = { offset }), the bands fit the tile and the lookup wraps round its edges, so
// the pulled sheet still repeats; otherwise the lookup stops at the sheet's edge.
export function spanishTransfer(ctx, w, h, { bands = 30, angle = 45, strength = 0.6, creases = 0 } = {}, tile = null) {
  const wave = spanishWave(w, h, { bands, angle }, tile);
  const map = spanishMap({
    wavelength: wave.wavelength,
    along: Math.max(0, Math.min(1, strength)) * (0.95 * wave.wavelength) / Math.PI,
    across: Math.max(0, creases) * wave.wavelength * 0.5,
  });
  const src = ctx.getImageData(0, 0, w, h);
  const out = ctx.createImageData(w, h);
  const s = src.data, d = out.data;
  const offset = tile ? (tile.offset ?? null) : null;
  const evenTile = !tile || ((offset !== 'brick' || !(w & 1)) && (offset !== 'halfDrop' || !(h & 1)));

  const sampleOdd = (ix, iy, cOut) => {
    const px = wrapX(ix + 0.5 - w / 2, iy + 0.5 - h / 2, w, h, offset) + w / 2;
    const py = wrapY(ix + 0.5 - w / 2, iy + 0.5 - h / 2, w, h, offset) + h / 2;
    const gx = px - 0.5, gy = py - 0.5;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = gx - x0, fy = gy - y0;
    const ix0 = ((x0 % w) + w) % w, ix1 = (ix0 + 1) % w;
    const iy0 = ((y0 % h) + h) % h, iy1 = (iy0 + 1) % h;
    const k00 = (iy0 * w + ix0) * 4, k10 = (iy0 * w + ix1) * 4;
    const k01 = (iy1 * w + ix0) * 4, k11 = (iy1 * w + ix1) * 4;
    const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
    const a = s[k00 + 3] * w00 + s[k10 + 3] * w10 + s[k01 + 3] * w01 + s[k11 + 3] * w11;
    cOut[3] = a;
    if (a <= 0) { cOut[0] = cOut[1] = cOut[2] = 0; return; }
    for (let c = 0; c < 3; c++) {
      cOut[c] = (s[k00 + c] * s[k00 + 3] * w00 + s[k10 + c] * s[k10 + 3] * w10
        + s[k01 + c] * s[k01 + 3] * w01 + s[k11 + c] * s[k11 + 3] * w11) / a;
    }
  };
  const tmp00 = [0, 0, 0, 0], tmp10 = [0, 0, 0, 0], tmp01 = [0, 0, 0, 0], tmp11 = [0, 0, 0, 0];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [fx, fy, gamma] = spanishEval(x + 0.5, y + 0.5, wave, map);
      const gx = fx - 0.5, gy = fy - 0.5;
      const i0 = Math.floor(gx), j0 = Math.floor(gy);
      const ax = gx - i0, ay = gy - j0;
      const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
      const o = (y * w + x) * 4;
      // Thicker paint where γ > 1: the squeeze tint with τ multiplied by γ (the tint goes by √τ).
      const e = 1 / Math.sqrt(Math.max(0.05, gamma));

      if (evenTile) {
        let k00, k10, k01, k11;
        if (tile) {
          const [x0, y0] = tileTap(i0, j0, w, h, offset);
          const [x1, y1] = tileTap(i0 + 1, j0, w, h, offset);
          const [x2, y2] = tileTap(i0, j0 + 1, w, h, offset);
          const [x3, y3] = tileTap(i0 + 1, j0 + 1, w, h, offset);
          k00 = (y0 * w + x0) * 4; k10 = (y1 * w + x1) * 4;
          k01 = (y2 * w + x2) * 4; k11 = (y3 * w + x3) * 4;
        } else {
          const x0 = Math.min(w - 1, Math.max(0, i0)), x1 = Math.min(w - 1, Math.max(0, i0 + 1));
          const y0 = Math.min(h - 1, Math.max(0, j0)), y1 = Math.min(h - 1, Math.max(0, j0 + 1));
          k00 = (y0 * w + x0) * 4; k10 = (y0 * w + x1) * 4;
          k01 = (y1 * w + x0) * 4; k11 = (y1 * w + x1) * 4;
        }
        const a00 = s[k00 + 3], a10 = s[k10 + 3], a01 = s[k01 + 3], a11 = s[k11 + 3];
        const alpha = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
        if (alpha <= 0) { d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; continue; }
        if (a00 === 255 && a10 === 255 && a01 === 255 && a11 === 255) {
          for (let c = 0; c < 3; c++) {
            const val = Math.min(255, Math.max(0, s[k00 + c] * w00 + s[k10 + c] * w10 + s[k01 + c] * w01 + s[k11 + c] * w11));
            d[o + c] = Math.round(255 * (1 - (1 - val / 255) ** e));
          }
          d[o + 3] = 255;
        } else {
          for (let c = 0; c < 3; c++) {
            const premul = s[k00 + c] * a00 * w00 + s[k10 + c] * a10 * w10 + s[k01 + c] * a01 * w01 + s[k11 + c] * a11 * w11;
            const val = Math.min(255, Math.max(0, premul / alpha));
            d[o + c] = Math.round(255 * (1 - (1 - val / 255) ** e));
          }
          d[o + 3] = Math.round(alpha);
        }
      } else {
        sampleOdd(i0, j0, tmp00); sampleOdd(i0 + 1, j0, tmp10);
        sampleOdd(i0, j0 + 1, tmp01); sampleOdd(i0 + 1, j0 + 1, tmp11);
        const alpha = tmp00[3] * w00 + tmp10[3] * w10 + tmp01[3] * w01 + tmp11[3] * w11;
        if (alpha <= 0) { d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; continue; }
        for (let c = 0; c < 3; c++) {
          const premul = tmp00[c] * tmp00[3] * w00 + tmp10[c] * tmp10[3] * w10
            + tmp01[c] * tmp01[3] * w01 + tmp11[c] * tmp11[3] * w11;
          const val = Math.min(255, Math.max(0, premul / alpha));
          d[o + c] = Math.round(255 * (1 - (1 - val / 255) ** e));
        }
        d[o + 3] = Math.round(alpha);
      }
    }
  }
  ctx.putImageData(out, 0, 0);
}

function paperSheet(w, h, tint, random, tile = null) {
  const c = canvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = tint;
  ctx.fillRect(0, 0, w, h);
  const offset = tile ? (tile.offset ?? null) : null;
  if (!tile) {
    // Blotchy tone, then fine grain, tiled because the grain is too fine to need more.
    ctx.globalAlpha = 0.02;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(noiseField(40, Math.max(2, Math.round((40 * h) / w)), 0, random), 0, 0, w, h);
    ctx.globalAlpha = 0.07;
    ctx.fillStyle = ctx.createPattern(noiseField(256, 256, 0, random), 'repeat');
    ctx.fillRect(0, 0, w, h);
  } else {
    const bc = 40;
    let br = Math.max(2, Math.round((40 * h) / w));
    if (offset === 'halfDrop' && (br & 1)) br += 1;
    const blotch = new Float32Array(bc * br);
    for (let i = 0; i < blotch.length; i++) blotch[i] = random();
    let nx = Math.max(1, Math.round(w / 256));
    if (offset === 'brick' && (nx & 1)) nx += 1;
    let ny = Math.max(1, Math.round(h / 256));
    if (offset === 'halfDrop' && (ny & 1)) ny += 1;
    const gSize = 256;
    const grain = new Float32Array(gSize * gSize);
    for (let i = 0; i < grain.length; i++) grain[i] = random();
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let y = 0; y < h; y++) {
      const bv = ((y + 0.5) * br) / h - 0.5;
      const bj0 = Math.floor(bv), bb = bv - bj0;
      const gv = ((y + 0.5) * ny * gSize) / h - 0.5;
      const gj0 = Math.floor(gv), gb = gv - gj0;
      const gy0 = ((gj0 % gSize) + gSize) % gSize, gy1 = (gy0 + 1) % gSize;
      for (let x = 0; x < w; x++) {
        const bu = ((x + 0.5) * bc) / w - 0.5;
        const bi0 = Math.floor(bu), ba = bu - bi0;
        const [bx0, by0] = tileTap(bi0, bj0, bc, br, offset);
        const [bx1, by1] = tileTap(bi0 + 1, bj0, bc, br, offset);
        const [bx2, by2] = tileTap(bi0, bj0 + 1, bc, br, offset);
        const [bx3, by3] = tileTap(bi0 + 1, bj0 + 1, bc, br, offset);
        const mb = (blotch[by0 * bc + bx0] * (1 - ba) + blotch[by1 * bc + bx1] * ba) * (1 - bb)
          + (blotch[by2 * bc + bx2] * (1 - ba) + blotch[by3 * bc + bx3] * ba) * bb;
        const gu = ((x + 0.5) * nx * gSize) / w - 0.5;
        const gi0 = Math.floor(gu), ga = gu - gi0;
        const gx0 = ((gi0 % gSize) + gSize) % gSize, gx1 = (gx0 + 1) % gSize;
        const mg = (grain[gy0 * gSize + gx0] * (1 - ga) + grain[gy0 * gSize + gx1] * ga) * (1 - gb)
          + (grain[gy1 * gSize + gx0] * (1 - ga) + grain[gy1 * gSize + gx1] * ga) * gb;
        const keep = (1 - 0.02 * mb) * (1 - 0.07 * mg);
        const o = (y * w + x) * 4;
        d[o] = Math.round(d[o] * keep);
        d[o + 1] = Math.round(d[o + 1] * keep);
        d[o + 2] = Math.round(d[o + 2] * keep);
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  // Stray fibres.
  ctx.globalAlpha = 0.06;
  ctx.strokeStyle = '#3a2d1c';
  ctx.lineWidth = Math.max(1, w / 2400);
  const unit = Math.max(w, h) / 100;
  for (let i = 0; i < 260; i++) {
    const x = random() * w, y = random() * h, a = random() * Math.PI * 2;
    const len = unit * (0.3 + random());
    const cx = x + Math.cos(a) * len + (random() - 0.5) * unit;
    const cy = y + Math.sin(a) * len + (random() - 0.5) * unit;
    const ex = x + Math.cos(a) * len * 2, ey = y + Math.sin(a) * len * 2;
    const strokeAt = (sx, sy) => {
      ctx.beginPath();
      ctx.moveTo(x + sx, y + sy);
      ctx.quadraticCurveTo(cx + sx, cy + sy, ex + sx, ey + sy);
      ctx.stroke();
    };
    if (!tile) { strokeAt(0, 0); continue; }
    const x0 = Math.min(x, cx, ex) - 2, x1 = Math.max(x, cx, ex) + 2;
    const y0 = Math.min(y, cy, ey) - 2, y1 = Math.max(y, cy, ey) + 2;
    for (const [sx, sy] of latticeShifts(-x1, w - x0, -y1, h - y0, w, h, offset)) strokeAt(sx, sy);
  }
  return c;
}

// Renders the tank's ink onto paper and returns { print, sheet } canvases at the same size.
export function pullPrint(marble, { tint = TINTS['Warm white'], imperfection = 0.5, mirror = false, seed = 1, spanish = null, size = PRINT_MAX_PX } = {}) {
  const random = rng(seed);
  const offset = marble.tileOn ? (marble.tileOffset ?? null) : null;
  const tile = marble.tileOn ? { offset } : null;
  const maxPx = Math.max(256, Math.min(8192, Math.round(Number(size) || PRINT_MAX_PX)));
  let scale = maxPx / Math.max(marble.width, marble.height);
  let w = Math.round(marble.width * scale), h = Math.round(marble.height * scale);
  if (offset === 'brick' && (w & 1)) { w = 2 * Math.round(w / 2); scale = w / marble.width; h = Math.round(marble.height * scale); }
  if (offset === 'halfDrop' && (h & 1)) { h = 2 * Math.round(h / 2); scale = h / marble.height; w = Math.round(marble.width * scale); }

  // The bath stays behind on a real pull, so only the ink is drawn here.
  const ink = canvas(w, h);
  const ictx = ink.getContext('2d');
  const inkOnly = Object.create(marble);
  inkOnly.bath = 'rgba(0,0,0,0)';
  inkOnly.draw(ictx, scale);

  if (imperfection > 0) {
    modulate(ictx, w, h, 14, 1 - 0.28 * imperfection, random, tile);   // broad, uneven pickup
    modulate(ictx, w, h, 160, 1 - 0.14 * imperfection, random, tile);  // mottling
    modulate(ictx, w, h, w, 1 - 0.18 * imperfection, random, tile);    // ink missing the paper's tooth
    airBubbles(ictx, w, h, imperfection, random, tile);
    hesitationLine(ictx, w, h, imperfection, random, tile);
  }
  if (spanish) spanishTransfer(ictx, w, h, spanish, tile);

  const sheet = paperSheet(w, h, tint, random, tile);
  const print = canvas(w, h);
  const pctx = print.getContext('2d');
  pctx.drawImage(sheet, 0, 0);
  if (mirror) { pctx.translate(w, 0); pctx.scale(-1, 1); }
  pctx.drawImage(ink, 0, 0);
  return { print, sheet };
}

// ---- Sweep animation ------------------------------------------------------

export const LAY_SECONDS = 1.8;
export const HOLD_SECONDS = 0.35;
export const LIFT_SECONDS = 1;
export const PULL_SECONDS = LAY_SECONDS + HOLD_SECONDS + LIFT_SECONDS;

const smooth = (t) => t * t * (3 - 2 * t);

// The contact line bows forwards in the middle, as a sheet lowered by its edges does.
function contactPath(ctx, w, h, x, bow, closeLeft) {
  ctx.beginPath();
  ctx.moveTo(x, 0);
  ctx.quadraticCurveTo(x + bow, h / 2, x, h);
  if (closeLeft) {
    ctx.lineTo(-bow, h);
    ctx.lineTo(-bow, 0);
  } else {
    ctx.lineTo(w + bow, h);
    ctx.lineTo(w + bow, 0);
  }
  ctx.closePath();
}

// Draws the moving sheet over the tank at `elapsed` seconds into the pull.
// The whole tank is covered by the end of the lay and uncovered by the end of the lift.
export function drawSweep(ctx, { print, sheet }, elapsed) {
  const { width: w, height: h } = ctx.canvas;
  const bow = w * 0.05;
  ctx.save();
  if (elapsed < LAY_SECONDS + HOLD_SECONDS) {
    // Laying: the sheet's back, with ink starting to show through behind the contact line.
    const t = Math.min(elapsed / LAY_SECONDS, 1);
    const x = smooth(t) * (w + bow * 2) - bow * 2;
    ctx.save();
    contactPath(ctx, w, h, x, bow, true);
    ctx.clip();
    ctx.drawImage(sheet, 0, 0, w, h);
    ctx.globalAlpha = 0.3 * t;
    ctx.drawImage(print, 0, 0, w, h);
    ctx.restore();
    // The part still in the air casts a shadow onto the bath ahead of the line.
    if (t < 1) {
      const shadow = ctx.createLinearGradient(x, 0, x + bow * 2.5, 0);
      shadow.addColorStop(0, 'rgba(0,0,0,.4)');
      shadow.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = shadow;
      ctx.fillRect(x, 0, bow * 3.5, h);
    }
  } else {
    // Lifting: the sheet comes away from the left, leaving the tank behind it.
    const t = Math.min((elapsed - LAY_SECONDS - HOLD_SECONDS) / LIFT_SECONDS, 1);
    const x = smooth(t) * (w + bow * 2) - bow * 2;
    ctx.save();
    contactPath(ctx, w, h, x, bow, false);
    ctx.clip();
    ctx.drawImage(sheet, 0, 0, w, h);
    ctx.globalAlpha = 0.3;
    ctx.drawImage(print, 0, 0, w, h);
    ctx.restore();
  }
  ctx.restore();
}

// ---- Gallery: prints kept in IndexedDB, so they survive a reload --------------

const DB = 'marbler';
const STORE = 'pulls';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const savePull = (blob) => withStore('readwrite', (s) => s.add({ blob, date: Date.now() }));
export const listPulls = () => withStore('readonly', (s) => s.getAll());
export const deletePull = (id) => withStore('readwrite', (s) => s.delete(id));
