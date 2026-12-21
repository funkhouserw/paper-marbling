// Marbling engine: no DOM, usable from the browser or Node.
//
// Units: mm, seconds, mL, degrees. Origin at the tank centre, +y up.
//
// Every drop is an outline polygon. Each simulation tick, every active process
// (a growing drop, a moving rake, ...) deforms all outlines by a small amount.
// Because deformations are incremental, processes can overlap in time.
//
// The drop, stir, jiggle and wriggle motions follow the formulas of pst-marble by Aubrey Jaffer
// (LPPL 1.3c), reworked here to apply incrementally, and _tine is translated from it. See NOTICE
// for what changed and the conditions on reusing that code. This is a modified version, not the
// original package, and its authors don't support it. The vortex uses the Lamb-Oseen velocity field.

import { PALETTES, palette } from './palettes.js';
import { makeAir } from './air.js';
import { wrapX, wrapY, doubled, closedDirection, latticeShifts, pushApartTiled, swirlTiled, texturePeriod, makeTileField, tileCell } from './tile.js';
import { cutDisc } from './erase.js';
import { tintOf, squeezedColour, paintColour } from './tint.js';
import { SEAM, SEAM_SHARE as BARE_SHARE, isClearPoly, isTranslucentColor, drawClearPoly, seamed, mergedPoints, nearPoints, bareSeam, contactKeep, contactRuns, bandWidth } from './seam.js';
import { COMMANDS, toMm, fromMm } from './api.js';
import { planDots, colourDots, dotGrid, clearanceFrom } from './fill.js';
import { ribbon, planStripes } from './paint.js';
import { heartOutline } from './heartshape.js';
import { unionLoops } from './union.js';
import { partialTransport, erode, grow, ccw, polygonArea, keepInside, centreOf } from './stone.js';
import { fft2, sinePlan } from './dst.js';
import {
  analyzeObstacleMask,
  buildObstacleSolver,
  greenPeriodicLookup,
  greenWalledLookup,
  computeToolCorrection,
  computeDropObstacleCorrection,
  prepareFrozenPolys,
  rasterizeFrozenPolys,
  pushOutOfFrozenPolys,
  isPointInFrozenEntries,
} from './obstacles.js';

const smooth7 = (n) => {
  for (; ; n++) {
    let m = n;
    for (const p of [2, 3, 5, 7]) while (m % p === 0) m /= p;
    if (m === 1) return n;
  }
};

const MIN_LEFT = 1; // mm²; the least ink an eraser's cut leaves as its own piece

const DEG = Math.PI / 180;
const GROWTH_DONE = 0.015; // a drop rests when this fraction of its area remains: the rest is too small to watch
const COMPACT_TOLERANCE = 0.04; // mm; about a tenth of a pixel in a 3000 pixel print
const NO_SHIFT = [[0, 0]];
const DETAIL_BUDGET = 60000; // outline points before detail starts to reduce
const MAX_DETAIL = 4;
// With spreading on, ink covers the surface: a drop keeps growing while any of its edge
// faces water, up to its quantity times its spreading. Fully surrounded by ink, it only
// gets this share of that, which is all it has to push the ink around it outward.
const AGAINST_INK_SHARE = 0.25;
// Ox gall. An ink's spreading pressure rises with its gall and levels off: Π(g) = g / (g + GALL_HALF).
// On clear water it spreads to 1 + (most - 1)·Π(g) times its plain area, where most is the bath's
// gall({ most }) (GALL_MOST by default, so gall 1 is the default spreading of 4). Raising most lets
// strong gall reach much further, thinning veins. A drop opens only if its pressure beats the ink
// it lands on.
const GALL_HALF = 1;
const GALL_MOST = 7;
export const gallPressure = (g) => g / (g + GALL_HALF);
const gallSpread = (g, most = GALL_MOST) => 1 + (most - 1) * gallPressure(g);

// Paint thick ↔ thin (row 62, items 5–7): water in a colour. FIRST VERSION, a monotone table that is
// neutral at 0.5 (today's paint), so nothing made before changes; the physical rule is driver's to
// write (TODO row 62: gall ratio → Marangoni spreading, thinness → opening; research notes
// 2026-11-09 from the researcher). Its shape follows the physics we have: water dilutes the gall in
// the colour (thin 0 → twice the gall, 1 → half), so a thinner drop opens a little less over the
// same surface; how far follows the gall's saturating pressure (gallSpread), and how fast follows
// the pressure contrast (√ of the spread ratio here), never the paint's own viscosity; and thinner
// paint carries less pigment per area, so it prints lighter (the τ tint law, paintColour in tint.js).
// TODO row 62 (researcher's review): whether a drop opens over its host still compares the host's gall
// with the undiluted gall, so a thin later colour on a gall-rich host should stay a dot and doesn't yet;
// that belongs to driver's physical rule.
export const THIN_NEUTRAL = 0.5;
export function paintThinness(thin, gall, most = GALL_MOST) {
  const t = Math.min(1, Math.max(0, thin ?? THIN_NEUTRAL));
  if (t === THIN_NEUTRAL) return null;
  const dilution = 2 ** (1 - 2 * t);
  const g0 = gall ?? 1;
  const spread = gallSpread(g0 * dilution, most) / gallSpread(g0, most);
  return { spread, speed: Math.sqrt(spread), tau: Math.sqrt(dilution) };
}

// Shell (oil in a colour): Jaffer's pigment profile across a drop that landed with radius r is
// τ(a) = exp(−ζa²/r²)·ζe^ζ/(e^ζ − 1), thickest in the middle for ζ > 0 (Jaffer 2019, §6; ζ ≈ 2.25
// matched walnut-oil shells). A shell drop lands as k bands of equal area, and band j, which covers
// a²/r² from j/k to (j+1)/k, takes the mean τ over that span. Its colour follows his tint law,
// I' = 1 − (1 − I)^γ per channel with γ = 1/τ.
export function shellTints(color, zeta, k) {
  const hex = /^#([0-9a-f]{6})$/i.exec(color);
  if (!hex || !zeta) return Array(k).fill(color);
  const n = parseInt(hex[1], 16);
  const rgb = [n >> 16, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const norm = (zeta * Math.exp(zeta)) / Math.expm1(zeta);
  return Array.from({ length: k }, (_, j) => {
    const tau = (norm * k * (Math.exp((-zeta * j) / k) - Math.exp((-zeta * (j + 1)) / k))) / zeta;
    const out = rgb.map((I) => Math.round(255 * (1 - (1 - I) ** (1 / tau))));
    return `#${out.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`;
  });
}
const NO_WATER_LEFT = 0.03; // the share of a drop's edge facing water below which it rests
// A full tank never quite runs out of water, so spreading also ends after this many times
// a drop's growth time. Without it, drops keep pushing each other and settle() never ends.
const SPREAD_TIME_LIMIT = 3;
// How far past its own edge a drop's push carries through ink, in mm. Without a limit, once
// the tank is full of ink every drop moves all of it, which is slow and never calms down.
const PUSH_THROUGH_INK = 60;
// How far past the edge of the ink a drop's push still carries, in mm. Bare water carries no
// pressure, so this is only long enough to keep the outlines from folding. A longer push
// makes drops shove each other away before they touch, leaving a film of water between them.
const PUSH_FADE = 1.5;
// Directions around a drop in which its push knows exactly where the ink ends.
const PUSH_DIRECTIONS = 48;

// How fast ink at a wide tine's centre moves, compared with the tine.
const TINE_SLIP = 0.8;

// Straight pieces per weave of a rake, for both its path and its preview.
export const WEAVE_POINTS = 32;

// Weave shapes: for t from 0 to 1 along one weave, [along, across], where along is in weave
// lengths and across runs from -1 to 1 in weave heights. Overhangs and loops come from along.
const TAU = 2 * Math.PI;
// A shape drawn by hand: points [x, y] across one weave, x from 0 to 1, joined by a smooth
// curve that repeats. Drawing out of order in x is what makes overhangs and curls.
function drawn(points) {
  const n = points.length;
  const at = (i) => {
    const k = Math.floor(i / n);
    const [x, y] = points[i - k * n];
    return [x + k, y];
  };
  return (t) => {
    const u = t * n;
    const i = Math.floor(u);
    const f = u - i;
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const blend = (a, b, c, d) => 0.5 * (2 * b + (c - a) * f + (2 * a - 5 * b + 4 * c - d) * f * f + (3 * b - a - 3 * c + d) * f * f * f);
    return [blend(p0[0], p1[0], p2[0], p3[0]) - t, Math.max(-1, Math.min(1, blend(p0[1], p1[1], p2[1], p3[1])))];
  };
}

export const WEAVE_SHAPES = {
  straight: () => [0, 0],
  sine: (t) => [0, Math.sin(TAU * t)],
  scallop: (t) => [0, 2 * Math.abs(Math.sin(Math.PI * t)) - 1],
  points: (t) => [0, 1 - 2 * Math.abs(Math.sin(Math.PI * t))],
  zigzag: (t) => [0, 1 - 4 * Math.abs(((t + 0.25) % 1) - 0.5)],
  // A long rise and a quick drop.
  fin: (t) => [0, t < 0.8 ? -1 + 2 * Math.sin((Math.PI / 2) * (t / 0.8)) : 1 - 2 * ((t - 0.8) / 0.2)],
  // The crest leans forward and hangs over the trough.
  breaker: (t) => {
    const a = TAU * t;
    return [0.16 * Math.sin(a) + 0.09 * Math.sin(2 * a), -Math.cos(a)];
  },
  // Traced from the reference: a rising line over a crest that winds into a spiral. The tine
  // has to come back out, so it retraces the spiral on its way to the next wave.
  spiral: drawn([[0, -0.6], [0.2, -0.1], [0.4, 0.55], [0.6, 1], [0.82, 0.9], [0.95, 0.35], [0.88, -0.35], [0.66, -0.72], [0.48, -0.45], [0.45, -0.02], [0.58, 0.22], [0.7, 0.05], [0.58, 0.22], [0.45, -0.02], [0.48, -0.45], [0.66, -0.72], [0.85, -0.75]]),
  // Traced from the reference: a surf wave. From the tip it runs over the crest, down into the
  // trough, then up and under the next crest, whose tip overhangs it.
  wave: drawn([[0, 0.95], [0.03, 0.98], [0.12, 1], [0.25, 0.93], [0.42, 0.35], [0.6, -0.55], [0.78, -1], [0.92, -0.85], [1.05, -0.35], [1.11, 0.2], [1.1, 0.62], [1.04, 0.92], [1.01, 0.95]]),
  // Overlapping arches, like a row of shells.
  shell: drawn([[0, 0.1], [0.15, 0.8], [0.45, 1], [0.8, 0.75], [1, 0.15], [0.95, -0.4], [0.65, -0.65], [0.3, -0.5], [0.12, -0.15]]),
  // A long low slide with a small flick at the end.
  flick: drawn([[0, -0.1], [0.3, -0.35], [0.6, -0.75], [0.82, -0.95], [0.92, -0.45], [0.8, 0.1], [0.72, 0.5], [0.85, 0.75], [1, 0.2]]),
  // A deep teardrop hanging from each crest.
  hook: drawn([[0, 0.9], [0.2, 0.3], [0.32, -0.5], [0.5, -0.95], [0.68, -0.55], [0.58, -0.1], [0.42, -0.3], [0.55, -0.6], [0.78, 0.2], [1, 0.9]]),
  // Each weave loops right back over itself.
  curl: (t) => {
    const a = TAU * t;
    return [-0.42 * Math.sin(a), -Math.cos(a)];
  },
};

// Tiling textures for metallic ink: fine flakes, and a broad soft sheen.
let shimmerTiles = null;
function makeShimmerTiles() {
  const tile = (size, paint) => {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(size, size);
    paint(img.data, size);
    ctx.putImageData(img, 0, 0);
    return c;
  };
  const rnd = mulberry32(7);
  const flakes = tile(256, (d) => {
    for (let i = 0; i < d.length; i += 4) {
      const r = rnd();
      const v = r > 0.93 ? 255 : r > 0.7 ? 190 : 110;
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v * 0.94;
      d[i + 3] = r > 0.93 ? 255 : r > 0.7 ? 70 : 25;
    }
  });
  const sheen = tile(512, (d, size) => {
    const k = (2 * Math.PI) / size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const w = Math.sin(k * (x + 2 * y)) + 0.6 * Math.sin(k * (3 * x - y) + 1) + 0.4 * Math.sin(k * (2 * x + 5 * y) + 2);
        const i = (y * size + x) * 4;
        const v = Math.max(0, Math.min(1, 0.5 + w / 4));
        d[i] = 255;
        d[i + 1] = 245;
        d[i + 2] = 220;
        d[i + 3] = v * v * 170;
      }
    }
  });
  return { flakes, sheen };
}

export const isTranslucent = isTranslucentColor;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Final area (mm^2) of a quantity (mL) spread over a film of thickness h (mm).
export function maxRadius(quantity, film) {
  return Math.sqrt((quantity * 1000) / (film * Math.PI));
}

const HEART_LAND = 0.6; // seconds a Heart drop takes to land and push the ink round it aside
const TAU_MAX = 4;
const SEAM_SHARE = 0.03; // bare channel between broom cells, as a share of a cell's size (√area)
const BROOM_TAU_MAX = 3.5; // how far a broom cell's ink can be squeezed; by eye on Ilse's photo 31, to measure
const ROUND_SHARE = 0.12;
const NEST_ROUND_SHARE = 0.25; // and their corners round more, as photo 31's blue cells
const BROOM_SPREAD = 2.5; // seconds a broom throw takes to spread out // corner radius, likewise // the most a film can be squeezed: a monolayer collapses past a point (Π–A isotherm)
const HOLES_CLOSE = 0.6; // share of a Stormont hole's area that evaporation closes
const PUSH_RAYS = 720; // directions a bending heart's push is worked out in
const ROUND_ENOUGH = 0.95; // Heart strike bends only loops at least this round: 4πA/P², 1 for a circle

// How far a ray from (cx, cy) along unit (dx, dy) runs before leaving an outline: its farthest
// crossing, so a slightly lumpy loop still gives its outer edge.
function rayReach({ xy, n }, cx, cy, dx, dy) {
  let best = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ax = xy[k * 2] - cx, ay = xy[k * 2 + 1] - cy;
    const ex = xy[i * 2] - xy[k * 2], ey = xy[i * 2 + 1] - xy[k * 2 + 1];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = (ax * ey - ay * ex) / den;
    const u = (ax * dy - ay * dx) / den;
    if (t > best && u >= 0 && u <= 1) best = t;
  }
  return best;
}

// Thickness. A film's thickness τ is its area when it stopped spreading, A₀, over its area now:
// combing is area-preserving and never changes it, but ink squeezed by later throws thickens (and
// Film's give records that). It darkens ink through Jaffer's tint law, I' = 1 − (1 − I)^τ, and
// spares squeezed seams from the ribbon cut, which looks at width × τ. Pieces keep their film's τ.
const outlineArea = ({ xy, n }) => {
  let s = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) s += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return Math.abs(s) / 2;
};
// Whether (x, y) lies inside the first n points of the outline xy (crossing rule).
const holdsPoint = (xy, n, [x, y]) => {
  let w = false;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ay = xy[k * 2 + 1], by = xy[i * 2 + 1];
    if ((ay > y) !== (by > y) && x < xy[k * 2] + ((y - ay) * (xy[i * 2] - xy[k * 2])) / (by - ay)) w = !w;
  }
  return w;
};
// τ is capped at the film's own spreading: squeezed back to its landing thickness but not past it.
// The film's equation of state: its surface pressure when squeezed to thickness τ = A0/A, in units
// of its stiffness Π₁ = kT/a_rest. Shifted Volmer (research/2026-11-07-broom-pressure-math.md §2.7):
// zero at rest and below (an under-filled film doesn't pull), linear for a small squeeze, and without
// bound as τ nears τ_max, so no film is ever squeezed past its cap.
//   Π(τ) = τ/(1 − τ/τ_max) − 1/(1 − 1/τ_max)  for τ ≥ 1
// Past 98% of the cap it carries straight on at its slope there: still very steep, but finite, so a
// solver that starts out squeezed past the cap (overlapping new drops) can find its way back.
const PRESSURE_KNEE = 0.98;
export function filmPressure(tau, tauMax = TAU_MAX) {
  if (!(tau > 1)) return 0;
  const m = Math.max(1.01, tauMax);
  const V = (t) => t / (1 - t / m);
  // 98% of the way from rest to the cap: never below rest, so Π stays monotone however low the cap
  // (98% of the cap itself fell below 1 for caps under ~1.02, and Π(1) went negative).
  const knee = 1 + (m - 1) * PRESSURE_KNEE;
  if (tau <= knee) return V(tau) - V(1);
  return V(knee) - V(1) + (tau - knee) / (1 - knee / m) ** 2;
}

// dΠ/dτ, for Newton's method.
export function filmPressureSlope(tau, tauMax = TAU_MAX) {
  const m = Math.max(1.01, tauMax);
  const t = Math.min(Math.max(tau, 1), 1 + (m - 1) * PRESSURE_KNEE);
  return 1 / (1 - t / m) ** 2;
}

// The Cells law's pressure (research/2026-11-09-cells-size-spread.md, last section). Up to the knee it
// is filmPressure. Past it a film near collapse folds instead of resisting (a monolayer past its
// collapse pressure, research ANSWERS §1), so Π rises only at its rest slope Π′(1), not ~2500 times
// steeper, but only as the solve's tank fills: weight w = smoothstep((room − 0.85)/0.15), room being
// the ink at its caps (Σ A0/τ_max) over the solve's area. Under capacity the steep knee keeps the
// solver's path safe (a throw's first iterates can push a cell past its cap, and the plateau gave
// nothing to push back: a cell lost 80 % in one tick); over capacity every cell squeezes evenly past
// its cap instead of shattering. A switch at a fixed room flipped the law between ticks and broke
// the recipe on seed 5; the blend is continuous in τ and in room.
export function cellPressure(tau, tauMax, w) {
  const m = Math.max(1.01, tauMax);
  const knee = 1 + (m - 1) * PRESSURE_KNEE;
  if (!(tau > knee) || !(w > 0)) return filmPressure(tau, tauMax);
  return filmPressure(knee, tauMax) + (tau - knee) * (w / (1 - 1 / m) ** 2 + (1 - w) / (1 - knee / m) ** 2);
}

export function cellPressureSlope(tau, tauMax, w) {
  const m = Math.max(1.01, tauMax);
  const knee = 1 + (m - 1) * PRESSURE_KNEE;
  if (!(tau > knee) || !(w > 0)) return filmPressureSlope(tau, tauMax);
  return w / (1 - 1 / m) ** 2 + (1 - w) / (1 - knee / m) ** 2;
}

// A Cells cell's marks for the dark band where it meets a cell of its own colour (#33): edgeFaces 1
// and edgeTau at those points, from the contact edges its layout kept (poly.contacts). Refreshed
// whenever the cell's points have changed (refining adds points along its edges).
const CONTACT_TAU = 1.5; // the band's least squeeze: a slight darkening, as Film's pressed films
function cellContacts(poly) {
  const c = poly.contacts;
  if (!c || poly.edgeFaces?.length === poly.n) return;
  const faces = new Uint8Array(poly.n), taus = new Float32Array(poly.n);
  const tau = Math.max(CONTACT_TAU, thickness(poly));
  const { seg, reach } = c;
  for (let i = 0; i < poly.n; i++) {
    const x = poly.xy[i * 2], y = poly.xy[i * 2 + 1];
    for (let k = 0; k < seg.length; k += 4) {
      const ax = seg[k], ay = seg[k + 1], dx = seg[k + 2] - ax, dy = seg[k + 3] - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(ax + dx * t - x, ay + dy * t - y) < reach) { faces[i] = 1; taus[i] = tau; break; }
    }
  }
  poly.edgeFaces = faces;
  poly.edgeTau = taus;
}

// A ring's ink is its outline less the drops inside it: poly.inkArea, where a simulator keeps it.
// a0 is the area the film's outline enclosed at rest, plus whatever drops have since landed inside it
// (see _feedHosts), so a drop nested in a ring doesn't count as squeezing it.
export const thickness = (poly) => (poly.a0 ? Math.max(1, Math.min(poly.tauMax ?? TAU_MAX, poly.a0 / (outlineArea(poly) || poly.a0))) : 1);
export { tintOf, squeezedColour } from './tint.js';

// A repeatable random sequence from a seed, so a heart's variation replays exactly.
function seeded(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// Draws a fresh 32-bit unsigned random seed, preferring crypto when available.
function randomSeed32() {
  if (globalThis.crypto?.getRandomValues) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] >>> 0;
  }
  return Math.floor(Math.random() * 4294967296) >>> 0;
}

// Resolves a user-supplied seed value (null/'random'/number/string) into a 32-bit unsigned int.
function resolveSeed(value) {
  if (value === null || value === undefined) return randomSeed32();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return randomSeed32();
    if (!Number.isInteger(value) && value > 0 && value < 1) {
      return Math.floor(value * 4294967296) >>> 0;
    }
    return value >>> 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.toLowerCase() === 'random') return randomSeed32();
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed) >>> 0;
    let h = 0x811c9dc5;
    for (let i = 0; i < trimmed.length; i++) {
      h ^= trimmed.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }
  return randomSeed32();
}

// Thin ribbons. Stretching makes ink ever longer and thinner, and past a certain width it can't be
// seen but still costs points, so every outline simulator cuts ribbons narrower than THINNEST.
const THINNEST = 0.5; // mm
// Model choice calibrated to research/2026-11-09-turpentine-physics.md: Stormont lace threads
// (0.17–0.34 mm) are protected below THINNEST so filament cutting leaves the fine lace intact.
const STORMONT_THINNEST = 0.15; // mm
// Two gall holes whose edges come within this of each other are one patch of bare bath: twice the
// seam between touching cells (SEAM, 0.6 mm), the hairline that holes pushed flush leave between them.
const HOLE_TOUCH = 2 * SEAM; // mm
// Fine combs (see _combAuto): the arch, as a share of the gap between tines, that stylus tines give at
// the reach cap (2.3 mm on a 4 mm comb, research/2026-11-08-fine-comb-analysis.md), and the most a
// very fine comb gives: 1.5, read by eye off the 1826 Commons endpaper
// (research/references/commons-nonpareil-endpaper-1826.jpg: each boundary runs 1.3-1.7 tine gaps from
// an arch's back to its cusp); provisional until fitted on 10-20 arches. Lu's falloff λ as a share
// of the gap.
const COMB_ARCH_AT_SWITCH = 0.57;
const COMB_ARCH_MOST = 1.5;
const COMB_SHARPNESS = 0.15;
const COMB_TABLE = 256; // samples over half a pitch of the comb shear's smooth part
const COMB_ROOM = 0.8; // share of the point limit a comb's spacing may plan to fill
const COMB_SAMPLES = 12; // points along an edge piece to measure the curve the comb will give it
const COMB_TERMS = 4000; // tine pairs summed for it (the terms fall off as 1/k³)
const REACH_SHARE = 0.5; // a comb tine's pull reaches at most this share of the gap to its neighbour
const CELL_ONE_THROW = 0.5; // s: Cells drops landing this close together are one throw (channels, not seams)
const BROOM_LANDING = 0.3; // s: a broom throw's drops all land within this of each other
// How stiff Cells' films are under the pressure law: κ as a share of a typical cell's R0².
const CELL_STIFFNESS = 1;
// How readily a squeezed cell drifts into free room, per second (overdamped): 0.5 a tick at 30 ticks
// a second, as it was tuned, so the drift no longer depends on the time step.
const CELL_DRIFT = 15;
const CUT_EVERY = 15; // ticks
const MIN_CUT = 8; // points
const MIN_PIECE = 24; // points

const insideOutline = (x, y, { xy, n }) => {
  let c = false;
  for (let i = 0, k = n - 1; i < n; k = i++) {
    const ay = xy[k * 2 + 1], by = xy[i * 2 + 1];
    if ((ay > y) !== (by > y) && x < xy[k * 2] + ((xy[i * 2] - xy[k * 2]) * (y - ay)) / (by - ay)) c = !c;
  }
  return c;
};

export class Marble {
  constructor({ width = 1000, height = 700, viscosity = 100, bath = '#f4efe2',
                film = 0.1, dt = 1 / 30, seed = 1, maxVertices = 400000, pointBudget = null } = {}) {
    Object.assign(this, { width, height, viscosity, bath, film, dt, seed, maxVertices, pointBudget });
    this.maxEdge = Math.max(width, height) / 400;
    this.reset();
  }

  // Clears the tank and the recorded log.
  reset() {
    this.time = 0;
    this.cursor = 0;
    this.pending = [];
    this.active = [];
    this.polys = [];
    this.sources = []; // every drop that has landed; centres move with the ink
    this.gates = []; // settle() points waiting for the tank to rest, each holding later actions
    this.orderGap = null; // seconds between actions while inOrder() is in force
    this.openWaterOn = false;
    this._live = false;
    this.wallsOn = false;
    this.separateOn = true; // Keep cells separate: fronts that meet keep a hairline seam
    this.ribbonCutOn = true; // ribbons thinner than THINNEST are cut while tools move ink
    this.seam = SEAM;
    this.seamShare = BARE_SHARE; // where cells face bare bath, the seam is this share of √area, at least seam
    this.tileOn = false;
    this.tileOffset = null;
    this.tileOffsetWanted = null;
    this.growth = [];
    this.landing = [];
    this.fieldAbove = 4e5; // point-source pairs per push before switching to the coarse field
    this.detail = 1;
    this.nextGroup = 1;
    this.sheenPhase = 0;
    this._recordActive = false;
    this._hasRecordMarkers = false;
    this._recordOptions = null;
    this._recordEvents = [];
    this.log = [];
    this.tick = 0;
    this.capped = false;
    this._mergedCache = null;
    this._freezeEpoch = 0;
    this._frozenEntriesCache = null;
    this._outlineObsCache = null;
    this._inObstacleCorr = false;
    this._skipMapDeflect = false;
    this._inTineSweep = false;
    this.activeSeed = this.seed;
    this.rngState = this.seed >>> 0;
  }

  random() {
    this.rngState = (this.rngState + 0x6d2b79f5) >>> 0;
    let t = this.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  // A complete copy of the tank, including ink still growing and anything queued. Fields
  // starting with _ are only caches.
  saveState() {
    const state = {};
    for (const [key, value] of Object.entries(this)) {
      if (!key.startsWith('_') && typeof value !== 'function') state[key] = value;
    }
    return structuredClone(state);
  }

  loadState(state) {
    for (const key of Object.keys(this)) if (key.startsWith('_')) delete this[key];
    Object.assign(this, structuredClone(state));
    // Saved before Keep cells separate existed: it stays as it was, joined, and its log says so, so
    // that undoing (which replays the log on a new tank) keeps it that way.
    if (!('separateOn' in state)) {
      this.separateOn = false;
      this.seam = SEAM;
      this.seamShare = BARE_SHARE;
      this.log.unshift({ fn: 'separate', args: { on: false, at: 0 } });
    }
    return this;
  }

  // ---- Scheduling ------------------------------------------------------

  // Where the timeline currently is. After a settle() it counts from that settle point.
  get _now() { return this.gates.length ? this.cursor : Math.max(this.cursor, this.time); }

  _schedule(fn, args, op, duration = 0, blocking = false) {
    const entry = { fn, args: { ...args } };
    const held = this.gates.length && !this._live;
    const at = args.at ?? this._now;
    if (held) {
      op.delay = at;
      this.gates.at(-1).ops.push(op);
    } else {
      op.at = at;
      this.pending.push(op);
      this.pending.sort((a, b) => a.at - b.at);
      entry.args.at = at;
      if (this._live) entry.live = true;
    }
    this.log.push(entry);
    if (this._togetherStart !== undefined) {
      if (held && args.at === undefined) entry.args.at = at;
      if (at + duration > this._togetherMaxEnd) this._togetherMaxEnd = at + duration;
      this.cursor = this._togetherStart;
    } else if (args.at === undefined) {
      if (this.orderGap !== null) this.cursor = at + duration + this.orderGap;
      else if (blocking) this.cursor = at + duration;
    }
    return op;
  }

  // Runs all actions scheduled inside fn() simultaneously starting at the current timeline cursor,
  // then advances the cursor to when the longest one finishes (useful right after settle()).
  together(fn) {
    if (typeof fn !== 'function') return this;
    const prevStart = this._togetherStart;
    const prevMax = this._togetherMaxEnd;
    const start = this.cursor;
    this._togetherStart = start;
    this._togetherMaxEnd = start;
    try {
      fn();
    } finally {
      const end = this._togetherMaxEnd;
      this._togetherStart = prevStart;
      if (prevStart !== undefined) {
        this._togetherMaxEnd = Math.max(prevMax, end);
        this.cursor = prevStart;
      } else {
        this._togetherMaxEnd = undefined;
        this.cursor = end;
        if (this.gates.length && end > start) {
          this.log.push({ fn: 'wait', args: { seconds: end - start } });
        }
      }
    }
    return this;
  }

  // Runs fn so that its actions start at the times given, even with a settle() waiting.
  // The UI uses this for actions the person performs directly.
  live(fn) {
    this._live = true;
    try { return fn(); } finally { this._live = false; }
  }

  // Replays log entries, reproducing the session they came from.
  replay(entries) {
    for (const { fn, args, live } of entries) {
      if (live) this.live(() => this[fn](args));
      else this[fn](args);
    }
    return this;
  }

  // Moves the timeline on. Takes seconds, or { seconds } when replayed from a log.
  wait(s) {
    const seconds = typeof s === 'object' ? s.seconds : s;
    this.cursor = this._now + seconds;
    if (this.gates.length) this.log.push({ fn: 'wait', args: { seconds } });
    return this;
  }

  // Everything after this waits until the tank is at rest: every drop has finished
  // growing and every earlier tool has finished moving. Later times count from then.
  settle() {
    this.gates.push({ ops: [] });
    this.cursor = 0;
    this.log.push({ fn: 'settle', args: {} });
    return this;
  }

  // Ends all outstanding spreading: every drop still growing keeps the size it has as its final one,
  // so nothing feeds the pressure any more and the motion dies away. No ink is deleted, moved or
  // recoloured. Only the simulators where drops push for a long time need it (calmSupported);
  // elsewhere it is logged and does nothing.
  calm({ at } = {}) {
    const args = {};
    if (at !== undefined) args.at = at;
    return this._schedule('calm', args, { kind: 'calm' });
  }

  get calmSupported() { return false; }

  _calmInk() {}

  // Marks where video recording begins when a script is run with Record. Respects settle(),
  // wait() and at. Harmless no-op during normal live Run.
  recordStart({ width, height, fps, speed, holdEnd, skipIdle, at } = {}) {
    const opts = {};
    for (const [k, v] of Object.entries({ width, height, fps, speed, holdEnd, skipIdle, at })) {
      if (v !== undefined && v !== null) opts[k] = v;
    }
    this._hasRecordMarkers = true;
    return this._schedule('recordStart', opts, { kind: 'recordStart', options: opts });
  }

  // Marks where video recording stops when a script is run with Record.
  recordStop({ at } = {}) {
    const args = {};
    if (at !== undefined) args.at = at;
    return this._schedule('recordStop', args, { kind: 'recordStop' });
  }

  // From here on, each action starts gap seconds after the previous one finishes.
  inOrder({ gap = 0.5 } = {}) {
    this.orderGap = gap;
    this.log.push({ fn: 'inOrder', args: { gap } });
    return this;
  }

  // Marks where the tank changed simulator. The controller hands the ink to the new engine here;
  // the engine itself only records it.
  simulator({ id, from, at } = {}) {
    this.log.push({ fn: 'simulator', args: { id, from, at } });
    return this;
  }

  // From here on, drops start together again (the default).
  allAtOnce() {
    this.orderGap = null;
    this.log.push({ fn: 'allAtOnce', args: {} });
    return this;
  }

  // Releases the next settle() once the tank is at rest.
  _releaseGates() {
    while (this.gates.length && !this.pending.length && !this.active.length) {
      const gate = this.gates.shift();
      for (const op of gate.ops) {
        op.at = this.time + op.delay;
        this.pending.push(op);
      }
      this.pending.sort((a, b) => a.at - b.at);
      if (!this.gates.length) this.cursor += this.time;
    }
  }

  // Everything scheduled but not yet started, including actions held by a settle().
  get queued() { return [...this.pending, ...this.gates.flatMap((g) => g.ops)]; }

  get busy() { return this.pending.length > 0 || this.active.length > 0 || this.gates.length > 0; }

  // Turns open-water spreading on or off. While on, a drop spreads further the more of
  // its edge faces open water and holds back once it meets other ink. Water gives way
  // instead of passing the push across the tank, so drops expand until they touch.
  openWater({ on = true, at } = {}) {
    const args = { on };
    if (at !== undefined) args.at = at;
    return this._schedule('openWater', args, { kind: 'openWater', on });
  }

  // Turns hard edges on or off. While on, ink stays inside the rectangle: drops
  // flatten against the walls and push back, however far they grow.
  walls({ on = true, at } = {}) {
    const args = { on };
    if (at !== undefined) args.at = at;
    return this._schedule('walls', args, { kind: 'walls', on });
  }

  // Keep cells separate, on by default: two drops whose spreading fronts meet keep a hairline seam
  // between them, even of one colour, while a drop landing inside a drop of its own colour merges
  // into it. seam is the seam's width in mm (null for the default). Off, touching drops of one
  // colour join, as they did before. Each simulator shows it its own way; see seamSupported.
  // share widens the seam where a cell faces bare bath to that share of √area (photo 26's channels);
  // 0 keeps it seam wide everywhere.
  separate({ on = true, seam = null, share = null, at } = {}) {
    const args = { on };
    if (seam !== null && seam !== undefined) args.seam = seam;
    if (share !== null && share !== undefined) args.share = share;
    if (at !== undefined) args.at = at;
    return this._schedule('separate', args, { kind: 'separate', on, seam: seam ?? SEAM, share: share ?? BARE_SHARE });
  }

  // The thin-ink cut, on by default: while a tool moves ink, ribbons stretched thinner than half a
  // millimetre (and not squeezed, τ) are cut away, which keeps long sessions fast. Off, every thread
  // stays, however thin, and the tank gets slower as combing piles up points.
  ribbonCut({ on = true, at } = {}) {
    const args = { on };
    if (at !== undefined) args.at = at;
    return this._schedule('ribbonCut', args, { kind: 'ribbonCut', on });
  }

  // How much surface a shape's own ink covers: its outline's area less the shapes of other colours
  // lying inside it and over it (later in the list), counting only those not inside another such
  // shape. A drop
  // that landed in a colour turned that colour into a ring; this is the ring's area.
  _inkArea(poly) {
    if (isClearPoly(poly)) return 0;
    const at = this.polys.indexOf(poly);
    const area = outlineArea(poly);
    if (at < 0 || poly.group) return area;
    const box = (q) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < q.n; i++) {
        const x = q.xy[i * 2], y = q.xy[i * 2 + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      return [x0, y0, x1, y1];
    };
    const holds = (q, x, y) => {
      let w = false;
      for (let i = 0, k = q.n - 1; i < q.n; k = i++) {
        const ay = q.xy[k * 2 + 1], by = q.xy[i * 2 + 1];
        if ((ay > y) !== (by > y) && x < q.xy[k * 2] + ((y - ay) * (q.xy[i * 2] - q.xy[k * 2])) / (by - ay)) w = !w;
      }
      return w;
    };
    const b = box(poly);
    const tiled = this.tileOn;
    const inside = [];
    for (let k = at + 1; k < this.polys.length; k++) {
      const q = this.polys[k];
      // A drop of the same colour inside it has merged with it: that's more of its own ink.
      if (q.group || !q.n || q.color === poly.color) continue;
      const c = box(q);
      const shifts = tiled
        ? latticeShifts(b[0] - c[2], b[2] - c[0], b[1] - c[3], b[3] - c[1], this.width, this.height, this.tileOffset)
        : NO_SHIFT;
      for (const [sx, sy] of shifts) {
        if (c[0] + sx < b[0] || c[2] + sx > b[2] || c[1] + sy < b[1] || c[3] + sy > b[3]) continue;
        if (holds(poly, q.xy[0] + sx, q.xy[1] + sy)) {
          inside.push({ q, sx, sy });
          break;
        }
      }
    }
    let covered = 0;
    for (const item of inside) {
      if (!inside.some((r) => r !== item && holds(r.q, item.q.xy[0] + item.sx - r.sx, item.q.xy[1] + item.sy - r.sy))) {
        covered += outlineArea(item.q);
      }
    }
    return Math.max(0, area - covered);
  }

  // Legacy no-op kept so old scripts and saved states calling coalesce() still load silently.
  coalesce() { return this; }

  // A drop growing inside rested films (a ring round it) adds its area to theirs: a ring's rest area
  // a0 is what its outline encloses at rest, the newcomer included, so its squeeze τ = a0/area stays
  // 1 at landing and rises only when the ring is actually pressed (research/2026-11-08-maths-and-
  // speed.md sec. 5). The films it landed in are found once, as it lands.
  _feedHosts(op, area) {
    if (!(area > 0)) return;
    op.hosts ??= this.shapesAt(op.x, op.y).map((s) => s[0]).filter((p) => p.a0 && !p.group);
    for (const h of op.hosts) if (h.a0) h.a0 += area;
  }

  // Whether this simulator draws seams yet. Simulators that don't ignore the setting.
  get seamSupported() { return true; }
  get seamsDrawn() { return this.separateOn && this.seamSupported; }

  // How close two outlines must be to count as touching (fronts that met): such edges get a hairline
  // seam, not the wide channel of a front that stopped short at bare bath.
  get touchReach() { return 2 * this.seam; }

  // Makes the tank a tile that repeats in both directions, so what leaves one edge comes back in
  // at the other. Outlines are never cut at the seam: they stay whole and are drawn at each place
  // they show. Simulators opt in with tileSupported, because all their motion has to repeat too.
  // offset 'brick' shifts each row of tiles by half a tile, and 'halfDrop' each column. See tile.js.
  tile({ on = true, offset = null, at } = {}) {
    if (on && !this.tileSupported) throw new Error('This simulator can\'t repeat yet.');
    if (offset && offset !== 'brick' && offset !== 'halfDrop') throw new Error(`Offset must be 'brick' or 'halfDrop', not '${offset}'.`);
    if (on && offset && !this.tileOffsetSupported) throw new Error('This simulator can\'t do an offset repeat yet.');
    const args = { on };
    if (offset) args.offset = offset;
    if (at !== undefined) args.at = at;
    this.tileWanted = on; // what later commands should expect, ahead of the op running
    this.tileOffsetWanted = on ? offset : null;
    return this._schedule('tile', args, { kind: 'tile', on, offset });
  }

  get tileOffsetSupported() { return true; }

  _applyTile({ on, offset }) {
    this.tileOn = on;
    this.tileOffset = on ? offset ?? null : null;
    if (on) this.wallsOn = false;
  }

  // Applies a change of setting that's waiting, without waiting for the next tick, so it shows on a
  // paused tank. Replaying the log gets to the same place, a tick later.
  applyNow() {
    const now = (o) => (o.kind === 'tile' || o.kind === 'freeze' || o.kind === 'separate' || o.kind === 'ribbonCut') && o.at <= this.time;
    for (const op of this.pending.filter(now)) {
      if (op.kind === 'tile') this._applyTile(op);
      else if (op.kind === 'separate') { this.separateOn = op.on; this.seam = op.seam; this.seamShare = op.share ?? BARE_SHARE; this.dirty = true; }
      else if (op.kind === 'ribbonCut') this.ribbonCutOn = op.on;
      else this._applyFreeze(op);
    }
    this.pending = this.pending.filter((o) => !now(o));
    return this;
  }

  // ---- Freezing --------------------------------------------------------

  // Frozen ink stays exactly where it is: no tool, drop or flow moves it, and erasers leave it alone.
  // Other ink can then cross it, so frozen ink goes to the top of the pile, and stays there.
  freeze({ x = 0, y = 0, at } = {}) {
    if (!this.freezeSupported) throw new Error('This simulator can\'t freeze ink yet.');
    const args = { x, y };
    if (at !== undefined) args.at = at;
    return this._schedule('freeze', args, { kind: 'freeze', action: 'freeze', x, y });
  }

  unfreeze({ x = 0, y = 0, at } = {}) {
    const args = { x, y };
    if (at !== undefined) args.at = at;
    return this._schedule('unfreeze', args, { kind: 'freeze', action: 'unfreeze', x, y });
  }

  unfreezeAll({ at } = {}) {
    const args = {};
    if (at !== undefined) args.at = at;
    return this._schedule('unfreezeAll', args, { kind: 'freeze', action: 'all' });
  }

  get freezeSupported() { return true; }

  // All the outlines of the topmost shape at a point: one, or all of a printed shape's loops. It
  // can look only at frozen ink. A repeating tank's copies count, wherever they show.
  shapeAt(x, y, { frozen = false } = {}) {
    return this.shapesAt(x, y, { frozen, one: true })[0] ?? null;
  }

  // Every shape whose fill covers a point, topmost first. Ink drawn later lies over earlier ink
  // without cutting it, so one point can be under several.
  shapesAt(x, y, { frozen = false, one = false } = {}) {
    const found = [];
    for (let p = this.polys.length - 1; p >= 0; p--) {
      const first = this.polys[p];
      const loops = [first];
      if (first.group) while (this.polys[p - 1]?.group === first.group) loops.unshift(this.polys[--p]);
      if (frozen && !first.frozen) continue;
      for (const [sx, sy] of this.tileShifts(loops)) {
        let winding = 0;
        let crossings = 0;
        for (const { xy, n } of loops) {
          for (let i = 0, k = n - 1; i < n; k = i++) {
            const ay = xy[k * 2 + 1] + sy, by = xy[i * 2 + 1] + sy;
            if ((ay > y) === (by > y)) continue;
            const ax = xy[k * 2] + sx, bx = xy[i * 2] + sx;
            if (x < ax + ((bx - ax) * (y - ay)) / (by - ay)) {
              crossings++;
              winding += by > ay ? 1 : -1;
            }
          }
        }
        if (first.group ? crossings % 2 : winding) {
          if (first.clear) return found;
          found.push(loops);
          if (one) return found;
          break;
        }
      }
    }
    return found;
  }

  _applyFreeze({ action, x, y }) {
    this._freezeEpoch = (this._freezeEpoch ?? 0) + 1;
    this._frozenEntriesCache = null;
    this._outlineObsCache = null;
    if (action === 'all') {
      for (const poly of this.polys) delete poly.frozen;
      return;
    }
    const loops = this.shapeAt(x, y, { frozen: action === 'unfreeze' });
    if (!loops) return;
    for (const poly of loops) {
      if (action === 'unfreeze') delete poly.frozen;
      else poly.frozen = true;
    }
    if (action === 'freeze') {
      const moved = new Set(loops);
      // Carry overlapping clear gall cutouts that sat above the frozen shape so freezing never fills holes (A-1).
      let lx0 = Infinity, lx1 = -Infinity, ly0 = Infinity, ly1 = -Infinity;
      for (const lp of loops) {
        for (let i = 0; i < lp.n; i++) {
          const px = lp.xy[i * 2], py = lp.xy[i * 2 + 1];
          if (px < lx0) lx0 = px; if (px > lx1) lx1 = px;
          if (py < ly0) ly0 = py; if (py > ly1) ly1 = py;
        }
      }
      const firstIdx = this.polys.findIndex((p) => moved.has(p));
      const carried = [];
      for (let k = Math.max(0, firstIdx); k < this.polys.length; k++) {
        const p = this.polys[k];
        if (!p.clear || moved.has(p) || !p.n) continue;
        let cx0 = Infinity, cx1 = -Infinity, cy0 = Infinity, cy1 = -Infinity;
        for (let i = 0; i < p.n; i++) {
          const px = p.xy[i * 2], py = p.xy[i * 2 + 1];
          if (px < cx0) cx0 = px; if (px > cx1) cx1 = px;
          if (py < cy0) cy0 = py; if (py > cy1) cy1 = py;
        }
        if (cx1 >= lx0 && cx0 <= lx1 && cy1 >= ly0 && cy0 <= ly1) {
          moved.add(p);
          carried.push(p);
        }
      }
      this.polys = [...this.polys.filter((p) => !moved.has(p)), ...loops, ...carried];
    }
  }

  // Classic repeats: every push and drag here has a periodic form in tile.js.
  get tileSupported() { return !this.openWaterOn; }

  // Where to draw an outline, as shifts from where it is, so that it covers the tank.
  tileShifts(polys) {
    if (!this.tileOn) return NO_SHIFT;
    let left = Infinity, right = -Infinity, low = Infinity, high = -Infinity;
    for (const { xy, n } of polys) {
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < low) low = y;
        if (y > high) high = y;
      }
    }
    const W = this.width, H = this.height;
    return latticeShifts(-W / 2 - right, W / 2 - left, -H / 2 - high, H / 2 - low, W, H, this.tileOffset);
  }

  // Prints a shape as ink that never grows but moves with everything else.
  // contours: closed loops, each a flat [x0, y0, x1, y1, ...] array in mm.
  // Together they form one even-odd shape, so inner loops become holes.
  print({ contours, color = '#1a1a1a', shimmer = 0, at } = {}) {
    if (typeof color === 'object') ({ color, shimmer = 0 } = color); // a palette ink
    const loops = contours.map((c) => Array.from(c));
    const args = { contours: loops, color, shimmer };
    if (at !== undefined) args.at = at;
    return this._schedule('print', args, { kind: 'print', contours: loops, color, shimmer });
  }

  // Lays ink along a path, like a loaded brush. See paint.js. It doesn't spread, and it sits on
  // top of what's there without pushing it, but every later tool moves it. seed fixes the wobble.
  paint({ path, width = 30, color = '#1f4e79', shimmer = 0, taper = 0, wobble = 0, swell = 0, period = 0, seed, under = false, at } = {}) {
    if (typeof color === 'object') ({ color, shimmer = 0 } = color); // a palette ink
    const fixed = seed ?? Math.floor(this.random() * 2 ** 31);
    const args = { path: path.map((p) => [...p]), width, color, shimmer, taper, wobble, swell, period, seed: fixed };
    if (under) args.under = under;
    if (at !== undefined) args.at = at;
    const outline = ribbon({ path, width, taper, wobble, swell, period, seed: fixed });
    if (!outline) return null;
    return this._schedule('paint', args, { kind: 'paint', outline, color, shimmer, under });
  }

  // Bands of colour across the whole tank, a starting point for combing.
  stripes({ angle = 0, count = 16, colors = ['#1f4e79'], variation = 0.6, wobble = null, slivers = 0.5, over = true, at } = {}) {
    // Bands running across an offset meet their own copies half a tile along. So they only span half
    // the tile, those copies do the rest, and each needs to be twice as long to come back to itself.
    const off = this.tileOffsetWanted ?? (this.tileOn ? this.tileOffset : null);
    const upright = Math.round(angle / 90) % 2 !== 0;
    const across = (off === 'brick' && upright) || (off === 'halfDrop' && !upright);
    const size = !across ? [this.width, this.height] : upright ? [this.width / 2, this.height * 2] : [this.width * 2, this.height / 2];
    const strokes = planStripes({
      width: size[0], height: size[1], angle, count: across ? Math.ceil(count / 2) : count, variation, wobble, slivers, colors, tiled: this.tileOn || off !== null, random: () => this.random(),
    });
    // Going around existing ink means going under it: it stays in sight, and every tool moves both alike.
    const under = over ? false : this.log.length + 1;
    for (const stroke of strokes) this.paint({ ...stroke, under, at });
    return strokes.length;
  }

  // Named apart from the `bath` colour it sets. null means no colour at all.
  setBath({ color = null } = {}) {
    const hex = color && typeof color === 'object' ? color.color : color;
    this.bath = hex ?? 'rgba(0,0,0,0)';
    this.log.push({ fn: 'setBath', args: { color: hex } });
    return this;
  }

  // Named apart from the `viscosity` value it sets.
  setViscosity({ value = 100 } = {}) {
    this.viscosity = Math.max(5, Math.min(20000, value));
    this.log.push({ fn: 'setViscosity', args: { value: this.viscosity } });
    return this;
  }

  // Sets the random seed for everything from here on (or draws a fresh random seed if omitted/null).
  setSeed({ value = null } = {}) {
    const s = resolveSeed(value);
    this.activeSeed = s;
    this.rngState = s >>> 0;
    this.log.push({ fn: 'setSeed', args: { value: s } });
    return s;
  }

  // Gall for the whole bath, as a marbler adds a little more with each colour: every drop that
  // doesn't set its own gall gets start + step·k, where k counts the colours thrown before its own
  // since the tank was cleared. With gall in play, a drop opens only over weaker ink; otherwise it
  // stays a dot. on: false goes back to every drop opening as before.
  // most is how far the strongest gall can spread a drop on clear water, as times its plain area.
  setGall({ on = true, start = 1, step = 0.15, most = GALL_MOST } = {}) {
    this.gallBath = { on, start, step };
    this.gallMost = Math.max(2, Math.min(50, most));
    const args = { on, start, step };
    if (this.gallMost !== GALL_MOST) args.most = this.gallMost;
    this.log.push({ fn: 'setGall', args });
    return this;
  }

  // The bath's gall for a drop of this colour, or undefined with bath gall off.
  _bathGall(color) {
    if (!this.gallBath?.on) return undefined;
    this.gallColours ??= [];
    let k = this.gallColours.indexOf(color);
    if (k < 0) k = this.gallColours.push(color) - 1;
    return this.gallBath.start + this.gallBath.step * k;
  }

  // Whether a drop opens, decided as it lands: its gall's pressure against the ink under it.
  // open is the share of the difference, 0 or less meaning it stays a dot at its plain size.
  _openDrop(op) {
    op.pressure = gallPressure(op.gall);
    const under = this.shapeAt(op.x, op.y);
    // Ink from before gall was in play counts as having the default.
    const film = under ? Math.max(...under.map((p) => p.gall ?? gallPressure(this.gallBath?.start ?? 1))) : 0;
    op.open = (op.pressure - film) / op.pressure;
    if (op.open <= 0) op.spreading = 1;
  }

  // Tunes the bath's flow. Wake and Marangoni Fluid have one; every simulator keeps the setting.
  setFlow({ preset, cell, friction, coast, push, jet } = {}) {
    const presets = {
      calm: { viscosity: 100, push: 1, friction: 0.25, coast: 25, cell: 7 },
      curling: { viscosity: 30, push: 1, friction: 0.05, coast: 120, cell: 7 },
      whorls: { viscosity: 10, push: 3, friction: 0.05, coast: 120, cell: 7 },
      storm: { viscosity: 10, push: 10, friction: 0.05, coast: 40, cell: 7 },
    };
    const p = preset ? presets[String(preset).toLowerCase()] : null;
    if (p) this.setViscosity({ value: p.viscosity });
    const cur = this.flowTuning ?? {};
    const nextJet = Boolean(jet ?? cur.jet ?? false);
    this.flowTuning = {
      cell: Math.max(1.5, Math.min(20, cell ?? p?.cell ?? cur.cell ?? 7)),
      friction: Math.max(0, Math.min(10, friction ?? p?.friction ?? cur.friction ?? 0.25)),
      coast: Math.max(1, Math.min(600, coast ?? p?.coast ?? cur.coast ?? 25)),
      push: Math.max(0, Math.min(20, push ?? p?.push ?? cur.push ?? 1)),
      jet: nextJet,
    };
    const entry = {
      cell: this.flowTuning.cell,
      friction: this.flowTuning.friction,
      coast: this.flowTuning.coast,
      push: this.flowTuning.push,
    };
    if (nextJet || cur.jet) entry.jet = nextJet;
    this.log.push({ fn: 'setFlow', args: entry });
    return this;
  }

  // ---- Inks ------------------------------------------------------------

  // Fills the surface with dots of varying size, largest holes first. See fill.js. Sizes are
  // what the dots end up as, so drops are smaller on simulators where ink spreads. Dots go around
  // ink already there or on its way, unless `over` asks for them on top.
  fillDots({ count = 150, min = 8, max = 60, gap = 3, margin = 0, tightness = 0.6, colors = ['#1f4e79'], rings = 1, dispersion = 0.8, shimmer = 0, over = false, gall, at } = {}) {
    // When scheduled after a settle() with over: false, defer hole-planning until the gate
    // releases so stacked bullseyes, rakes, stripes, and broom throws are measured at their
    // real settled positions rather than estimated at t = 0.
    if (!over && this.gates.length && !this._live) {
      const paletteCopy = colors.map((c) => (typeof c === 'object' ? { ...c } : c));
      const args = { count, min, max, gap, margin, tightness, colors: paletteCopy, rings, dispersion, shimmer, over };
      if (gall !== undefined && gall !== null) args.gall = gall;
      if (at !== undefined) args.at = at;
      return this._schedule('fillDots', args, {
        kind: 'fillDots',
        opts: { count, min, max, gap, margin, tightness, colors: paletteCopy, rings, dispersion, shimmer, over, gall },
        dots: null,
        ring: 0,
      });
    }
    const tiled = (this.tileWanted ?? this.tileOn) === true;
    const offset = tiled ? this.tileOffsetWanted ?? this.tileOffset : null;
    const dots = colourDots(planDots({
      width: this.width, height: this.height, minR: min, maxR: max, gap, margin, count, tightness, random: () => this.random(), taken: over ? null : this._takenRoom(tiled, offset), tiled, offset,
    }), colors, () => this.random(), tiled ? { width: this.width, height: this.height, offset } : null);
    const growth = this.spreadFactor;
    for (let ring = 0; ring < rings; ring++) {
      for (const dot of dots) {
        const c = colors[(dot.colorIndex + ring) % colors.length];
        const quantity = ((Math.PI * dot.r * dot.r) / growth / rings) * this.film / 1000;
        // Only the first layer can have a set time. Later ones wait for the last to settle, since
        // two inks spreading from one spot at once push each other into halves, not rings.
        this.drop({ x: dot.x, y: dot.y, quantity, dispersion, gall, color: c, shimmer: typeof c === 'object' ? c.shimmer : shimmer, at: ring ? undefined : at });
      }
      if (ring < rings - 1) this.settle();
    }
    return dots.length;
  }

  // Runs a deferred fillDots once earlier actions have settled onto the tank.
  _advanceFillDots(op) {
    const o = op.opts;
    if (!op.dots) {
      const tiled = Boolean(this.tileOn);
      const offset = tiled ? this.tileOffset : null;
      op.dots = colourDots(planDots({
        width: this.width, height: this.height, minR: o.min, maxR: o.max, gap: o.gap, margin: o.margin,
        count: o.count, tightness: o.tightness, random: () => this.random(),
        taken: o.over ? null : this._takenRoom(tiled, offset), tiled, offset,
      }), o.colors, () => this.random(), tiled ? { width: this.width, height: this.height, offset } : null);
      if (!op.dots.length) return true;
    }
    if (op.ring > 0 && this.active.some((a) => a.kind === 'drop')) return false;
    const growth = this.spreadFactor;
    const log = this.log;
    const live = this._live;
    const prevBatch = this._batchThrowId;
    if (this.nextCellId !== undefined) this._batchThrowId = this.nextCellId++;
    this.log = [];
    this._live = true;
    try {
      for (const dot of op.dots) {
        const c = o.colors[(dot.colorIndex + op.ring) % o.colors.length];
        const quantity = ((Math.PI * dot.r * dot.r) / growth / o.rings) * this.film / 1000;
        this.drop({
          x: dot.x, y: dot.y, quantity, dispersion: o.dispersion, gall: o.gall,
          color: c, shimmer: typeof c === 'object' ? c.shimmer : o.shimmer, at: this.time,
        });
      }
    } finally {
      this.log = log;
      this._live = live;
      if (this.nextCellId !== undefined) this._batchThrowId = prevBatch;
    }
    op.ring++;
    return op.ring >= o.rings;
  }

  // The room ink is using: drops still to land or growing, at the size they'll end up, and what's
  // already on the surface. It can't foresee where tools still in the queue will move anything.
  _takenRoom(tiled = false, offset = null) {
    const circles = [...this.active, ...this.queued]
      .filter((op) => op.kind === 'drop')
      .map((op) => ({ x: op.x, y: op.y, r: Math.sqrt(op.maxArea * this.spreadFactor) }));
    const { step, cols, rows } = dotGrid(this.width, this.height);
    const marked = new Uint8Array(cols * rows);
    const any = this._markInk(marked, cols, rows, step);
    return { circles, clearance: any ? clearanceFrom(marked, cols, rows, step, tiled, offset) : null };
  }

  // Marks the grid points under ink, and any point an outline passes close to, so thin threads
  // between points count too. Clear cutouts reopen bare water in painter's order.
  _markInk(marked, cols, rows, step) {
    const put = (col, row, val = 1) => {
      if (col >= 0 && col < cols && row >= 0 && row < rows) marked[row * cols + col] = val;
    };
    for (let p = 0; p < this.polys.length; p++) {
      const first = this.polys[p];
      const clear = isClearPoly(first);
      const loops = [first];
      while (first.group && this.polys[p + 1]?.group === first.group) loops.push(this.polys[++p]);
      for (const [sx, sy] of this.tileShifts(loops)) {
        const lines = new Map();
        for (const { xy, n } of loops) {
          for (let i = 0, k = n - 1; i < n; k = i++) {
            const ax = (xy[k * 2] + sx + this.width / 2) / step;
            const ay = (xy[k * 2 + 1] + sy + this.height / 2) / step;
            const bx = (xy[i * 2] + sx + this.width / 2) / step;
            const by = (xy[i * 2 + 1] + sy + this.height / 2) / step;
            if (!clear) put(Math.round(bx), Math.round(by), 1);
            const from = Math.max(0, Math.ceil(Math.min(ay, by)));
            const to = Math.min(rows - 1, Math.ceil(Math.max(ay, by)) - 1);
            for (let row = from; row <= to; row++) {
              let list = lines.get(row);
              if (!list) lines.set(row, list = []);
              list.push(ax + ((bx - ax) * (row - ay)) / (by - ay));
            }
          }
        }
        const val = clear ? 0 : 1;
        for (const [row, list] of lines) {
          list.sort((a, b) => a - b);
          for (let q = 0; q + 1 < list.length; q += 2) {
            for (let col = Math.max(0, Math.ceil(list[q])); col <= list[q + 1] && col < cols; col++) put(col, row, val);
          }
        }
      }
    }
    return marked.some(Boolean);
  }

  // A spray of many fine dots, most of them tiny, thickest in the middle like a real spray.
  // min and max are the radii the dots end up at.
  // skew shapes the mix of sizes between min and max: 3 (the default) makes most dots tiny, 1 spreads
  // them evenly on a log scale, below 1 favours big ones.
  // turpentine, evaporation, oil and bands are passed on to every drop, as drop() takes them.
  spray({ x = 0, y = 0, radius = 150, n = 150, min = 0.5, max = 6, skew = 3, colors = ['#1f4e79'], dispersion = 4, stagger = 0.4, gall, thin, turpentine = 0, evaporation = 0, oil = 0, bands = 5, at } = {}) {
    const start = at ?? this._now;
    const growth = this.spreadFactor;
    for (let i = 0; i < n; i++) {
      const angle = this.random() * 2 * Math.PI;
      const reach = radius * Math.sqrt(-Math.log(1 - this.random() * 0.98)) / 2;
      const r = min * (max / min) ** (this.random() ** skew);
      this.drop({
        x: x + reach * Math.cos(angle),
        y: y + reach * Math.sin(angle),
        quantity: ((Math.PI * r * r) / growth) * this.film / 1000,
        dispersion,
        gall,
        thin,
        turpentine,
        evaporation,
        oil,
        bands,
        color: colors[Math.floor(this.random() * colors.length)],
        at: this.orderGap !== null && at === undefined ? undefined : start + this.random() * stagger,
      });
    }
    return this;
  }

  // How many times its plain area a lone drop finally covers, at the default spreading. The same in
  // every simulator, so a drop of a given size comes out the same size whichever one is chosen.
  get spreadFactor() { return 4; }

  // The area a drop grows to in still water: its plain area times its spreading, as a lone drop does
  // in the film simulators, except a drop placed whole (dispersion Infinity) stays at its plain size.
  _stillArea(op) { return op.dispersion === Infinity ? op.maxArea : op.maxArea * op.spreading; }


  // quantity: mL. dispersion: spreading rate (1/s), larger is faster. spreading: how many
  // times its plain size the ink can stretch over water, like adding surfactant to a paint.
  // shimmer (0..1) makes the ink metallic.
  // gall: its ox gall; left out, the bath's (see setGall), or none, which opens as always.
  // oil makes a Shell: rings darker in the middle than at the edge (negative oil, the other way
  // round), in bands of equal area, thrown one after another at the same spot.
  // turpentine (0 to 1) makes a Stormont: as the colour spreads it breaks into a lace of holes,
  // more and finer with more turpentine. evaporation (seconds) lets them partly close again.
  drop({ x = 0, y = 0, quantity = 1, dispersion = 0.8, spreading = 4, gall, thin, oil = 0, bands = 5, turpentine = 0, evaporation = 0, color = '#1f4e79', shimmer = 0, at } = {}) {
    if (typeof color === 'object') ({ color, shimmer = 0 } = color); // a palette ink
    const args = { x, y, quantity, dispersion, spreading, color, shimmer };
    if (gall !== undefined && gall !== null && gall !== false) args.gall = gall;
    // Logged as given; the drop itself uses the thinned spread, speed and colour.
    if (thin !== undefined && thin !== null && thin !== THIN_NEUTRAL && color !== 'clear') {
      args.thin = thin;
      // The bath's gall is looked up by the colour as thrown, before thinning shades it.
      gall ??= this._bathGall(color);
      const paint = paintThinness(thin, gall, this.gallMost);
      if (paint) { spreading *= paint.spread; dispersion *= paint.speed; color = paintColour(color, paint.tau); }
    }
    if (turpentine > 0) Object.assign(args, { turpentine, evaporation });
    if (oil) {
      args.oil = oil;
      args.bands = bands;
      if (at !== undefined) args.at = at;
      const k = Math.max(2, Math.min(12, Math.round(bands)));
      // The halo lands first and spreads like any drop; the bands after it land in its middle at
      // their plain size, so each is exactly its share. Darkest last, so it ends in the middle.
      const tints = shellTints(color, 3 * oil, k);
      const g = gall === false ? undefined : gall ?? this._bathGall(color);
      const reach = g === undefined ? spreading : spreading * gallSpread(g, this.gallMost) / gallSpread(1);
      const op = { kind: 'shell', x, y, quantity, dispersion, spreading, reach, gall: g, shimmer, k, tints, next: 0, current: null, bands: [] };
      // Turpentine in an oiled colour (#45): once every band has landed, the whole shell breaks into
      // lace, its holes cutting through all the bands at their point.
      if (turpentine > 0) op.stormont = { turpentine: Math.min(1, turpentine), evaporation, thrown: false };
      return this._schedule('drop', args, op);
    }
    if (at !== undefined) args.at = at;
    const g = gall === false ? undefined : gall ?? this._bathGall(color);
    // 'clear' is gall water: no colour of its own. Inside ink it cuts a real hole, showing the bare
    // bath, and on open water it only pushes.
    const clear = color === 'clear';
    const maxArea = maxRadius(quantity, this.film) ** 2;
    const growTime = dispersion === Infinity ? 0 : -Math.log(GROWTH_DONE) / dispersion;
    const op = {
      kind: 'drop', x, y, color, shimmer, quantity, dispersion, maxArea, growTime, grown: 0, elapsed: 0, poly: null,
      exposure: 1, owed: 0, spreading,
      gall: g,
    };
    if (clear) { op.clear = true; op.color = 'rgba(0,0,0,0)'; }
    // More gall, further spread; gall 1 is the default spreading.
    if (g !== undefined) op.spreading = spreading * gallSpread(g, this.gallMost) / gallSpread(1);
    if (turpentine > 0) op.stormont = { turpentine: Math.min(1, turpentine), evaporation, thrown: false };
    return this._schedule('drop', args, op);
  }

  // A heart of ink, landing whole. It takes the area a lone drop of the same quantity spreads to,
  // pushes the ink round it aside as it lands, as a drop's growth does, then holds its shape: it
  // never spreads, so its fine point lasts until a tool moves it. angle turns it, 0 point down.
  // variation (0 to 1) makes each heart a little different.
  heartDrop({ x = 0, y = 0, quantity = 1, angle = 0, variation = 0.3, color = '#1f4e79', shimmer = 0, seed, at } = {}) {
    if (typeof color === 'object') ({ color, shimmer = 0 } = color); // a palette ink
    const fixed = seed ?? Math.floor(this.random() * 2 ** 31);
    const args = { x, y, quantity, angle, variation, color, shimmer, seed: fixed };
    if (at !== undefined) args.at = at;
    const area = Math.PI * maxRadius(quantity, this.film) ** 2 * this.spreadFactor;
    const op = { kind: 'heartDrop', x, y, area, angle, variation, color, shimmer, seed: fixed, duration: HEART_LAND, elapsed: 0, grown: 0, poly: null };
    return this._schedule('heartDrop', args, op, HEART_LAND);
  }

  _advanceHeartDrop(op, dt) {
    const [, p] = this._ramp(op, dt);
    const target = op.area * p;
    const da = target - op.grown;
    if (da <= 0 && op.poly) return op.elapsed >= op.duration;
    // The heart steps out of the way while everything else is pushed, then comes back larger.
    const at = op.poly ? this.polys.indexOf(op.poly) : -1;
    if (at >= 0) this.polys.splice(at, 1);
    op.grown = target;
    const place = () => {
      const heart = heartOutline({ x: op.x, y: op.y, area: Math.max(target, 1e-3), angle: op.angle, variation: op.variation, random: seeded(op.seed) });
      op.poly ??= { color: op.color, shimmer: op.shimmer, shaping: true };
      op.poly.xy = heart.xy;
      op.poly.n = heart.n;
      if (at >= 0 && at <= this.polys.length) this.polys.splice(at, 0, op.poly);
      else this.polys.push(op.poly);
    };
    if (da > 0 && this._flushGrowth === Marble.prototype._flushGrowth) {
      // Pushed in the same pass as any drops still growing, as they push each other, so none of
      // them is knocked off its own middle. The heart goes back once that pass is done.
      this.growth.push([op.x, op.y, da / Math.PI]);
      (this._afterGrowth ??= []).push(place);
    } else {
      if (da > 0) this._pushApart([[op.x, op.y, da / Math.PI]]);
      place();
    }
    if (op.elapsed < op.duration) return false;
    delete op.poly.shaping;
    return true;
  }

  // Inserts a newly landed outline into this.polys: normal drops go on top in painter's order,
  // while Stormont holes go right after the topmost family polygon so they cut it and everything
  // beneath without cutting ink dropped on top later.
  _insertPoly(op) {
    if (op.stormontHole && op.family?.length) {
      let top = -1;
      for (const f of op.family) {
        const idx = this.polys.indexOf(f);
        if (idx > top) top = idx;
      }
      if (top >= 0) {
        while (this.polys[top + 1]?.clear && this.polys[top + 1]?.stormont) top++;
        this.polys.splice(top + 1, 0, op.poly);
        return;
      }
    }
    this.polys.push(op.poly);
  }

  // Gall water is one clean surface, so gall that meets gall is one patch. When a clear drop has
  // finished spreading, it welds with adjacent clear cutouts in the same contiguous clear z-run
  // (no non-clear poly between them). Under tileOn, periodic wrapped copies across straight/brick/
  // half-drop seams are also checked.
  _weldHoles(op) {
    const poly = op.poly;
    if (!poly?.clear) return;
    const idx = this.polys.indexOf(poly);
    if (idx < 0) return;
    let lo = idx;
    while (lo > 0 && this.polys[lo - 1].clear) lo--;
    let hi = idx;
    while (hi + 1 < this.polys.length && this.polys[hi + 1].clear) hi++;
    if (lo === hi) return;
    const gone = new Set();
    const tiled = this.tileOn;
    const W = this.width, H = this.height, off = this.tileOffset;
    const boxOf = ({ xy, n }) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      return [x0, y0, x1, y1];
    };
    const shiftXy = (xy, n, sx, sy) => {
      if (!sx && !sy) return xy;
      const out = new Float64Array(n * 2);
      for (let i = 0; i < n; i++) { out[i * 2] = xy[i * 2] + sx; out[i * 2 + 1] = xy[i * 2 + 1] + sy; }
      return out;
    };
    const join = (keep, other) => { // other goes into keep; null if apart, false if it can't be joined
      if (!tiled) {
        const r = unionLoops(keep.xy, keep.n, other.xy, other.n, HOLE_TOUCH);
        if (r.kind === 'apart') return null;
        if (r.kind === 'pocket') return false;
        if (r.kind === 'joined') { keep.xy = r.xy; keep.n = r.n; }
        else if (r.kind === 'a-in-b') { keep.xy = other.xy; keep.n = other.n; }
        gone.add(other);
        return true;
      }
      const kb = boxOf(keep), ob = boxOf(other);
      const shifts = latticeShifts(kb[0] - HOLE_TOUCH - ob[2], kb[2] + HOLE_TOUCH - ob[0], kb[1] - HOLE_TOUCH - ob[3], kb[3] + HOLE_TOUCH - ob[1], W, H, off);
      for (const [sx, sy] of shifts) {
        const bxy = shiftXy(other.xy, other.n, sx, sy);
        const r = unionLoops(keep.xy, keep.n, bxy, other.n, HOLE_TOUCH);
        if (r.kind === 'apart') continue;
        if (r.kind === 'pocket') return false;
        if (r.kind === 'joined') { keep.xy = r.xy; keep.n = r.n; }
        else if (r.kind === 'a-in-b') {
          if (bxy === other.xy) { keep.xy = other.xy; keep.n = other.n; }
          else { keep.xy = new Float64Array(other.n * 4); keep.xy.set(bxy); keep.n = other.n; }
        }
        gone.add(other);
        return true;
      }
      return null;
    };
    const activePolys = new Set(this.active.map((a) => a.poly).filter(Boolean));
    let merged = true;
    while (merged) {
      merged = false;
      for (let k = lo; k <= hi; k++) {
        const d = this.polys[k];
        if (d === poly || !d.clear || gone.has(d) || activePolys.has(d)) continue;
        if (join(poly, d) === true) merged = true;
      }
    }
    if (gone.size) this.polys = this.polys.filter((p) => !gone.has(p));
  }

  // Stormont. Turpentine in the colour reaches the surface as tiny spots of low tension, each of
  // which thins the film until it punctures, so the colour breaks into a lace of holes and "flies out".
  // Moderate, well-spaced hole count (<= 75) with turpentine driving stretch into organic lace.
  _throwHoles(op, s = op.stormont, family = [op.poly]) {
    s.thrown = true;
    const { xy, n } = op.poly;
    let twice = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0, k = n - 1; i < n; k = i++) {
      twice += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
      x0 = Math.min(x0, xy[i * 2]); x1 = Math.max(x1, xy[i * 2]);
      y0 = Math.min(y0, xy[i * 2 + 1]); y1 = Math.max(y1, xy[i * 2 + 1]);
    }
    const area = Math.abs(twice) / 2;
    const t = Math.max(0, Math.min(1, s.turpentine));
    // Keep lattice pitch fine even on very large drops, while preserving small-drop scaling.
    const rawSpacing = Math.sqrt(area / Math.PI) / (3.2 + 2.3 * t);
    const maxPitch = 26 - 14 * t; // at t=1, holes stay <= 12 mm apart even on huge drops
    const spacing = Math.min(rawSpacing, maxPitch);
    const inside = (px, py) => {
      let c = false;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const yi = xy[i * 2 + 1], yk = xy[k * 2 + 1];
        if ((yi > py) !== (yk > py) && px < ((xy[k * 2] - xy[i * 2]) * (py - yi)) / (yk - yi) + xy[i * 2]) c = !c;
      }
      return c;
    };
    const spots = [];
    // Scale the hole cap up for large drops (> 500 cm^2) so big drops still form a fine latticework.
    const cap = area > 50000 ? Math.min(180, Math.round(75 * Math.sqrt(area / 50000))) : 75;
    const most = Math.min(cap, Math.ceil(area / (0.9 * spacing * spacing)));
    for (let tries = 0; tries < most * 30 && spots.length < most; tries++) {
      const px = x0 + this.random() * (x1 - x0);
      const py = y0 + this.random() * (y1 - y0);
      if (!inside(px, py) || spots.some(([qx, qy]) => (qx - px) ** 2 + (qy - py) ** 2 < spacing * spacing)) continue;
      spots.push([px, py]);
    }
    if (!spots.length) return;
    // Clamped log-normal weights with a minimum hole area floor, renormalized to total share.
    const gauss = () => Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random());
    const weights = spots.map(() => Math.exp(0.55 * Math.max(-1.4, Math.min(1.6, gauss()))));
    const rawTotal = weights.reduce((a, b) => a + b, 0);
    const phi = Math.min(0.88, 0.32 + 0.56 * t);
    let share = (phi / (1 - phi)) * area;
    if (this.wallsOn || this.tileOn) {
      let existingInk = 0;
      for (const p of this.polys) {
        if (p.clear || p.hole || !p.n) continue;
        let s2 = 0;
        for (let i = 0, k = p.n - 1; i < p.n; k = i++) s2 += p.xy[k * 2] * p.xy[i * 2 + 1] - p.xy[i * 2] * p.xy[k * 2 + 1];
        existingInk += Math.abs(s2) / 2;
      }
      // Keep a real Stormont lattice floor even on a nearly full walled/repeating tank.
      const minFloor = area * (0.25 + 1.75 * t);
      const freeRoom = Math.max(minFloor, 0.9 * this.width * this.height - existingInk);
      share = Math.min(share, freeRoom);
    }
    if (!(share > 0)) return;
    const minArea = Math.max(4, 0.25 * (share / spots.length));
    const areas = weights.map((w) => Math.max(minArea, (share * w) / rawTotal));
    const areaSum = areas.reduce((a, b) => a + b, 0);
    const norm = areaSum > 0 ? share / areaSum : 0;
    // Protect Stormont lace and adjacent squeezed veins (0.17–0.34 mm) from premature THINNEST cuts.
    for (const p of family) if (p) p.stormont = true;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const flyR = Math.hypot((x1 - x0) / 2, (y1 - y0) / 2) + Math.sqrt((area + share) / Math.PI) * 1.5;
    for (const p of this.polys) {
      if (p.frozen || p.stormont || !p.n) continue;
      for (let i = 0; i < p.n; i++) {
        if (Math.hypot(p.xy[i * 2] - cx, p.xy[i * 2 + 1] - cy) <= flyR) { p.stormont = true; break; }
      }
    }
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    const holes = spots.map(([hx, hy], i) => {
      const a = areas[i] * norm;
      const hole = this.drop({ x: hx, y: hy, quantity: (a * this.film) / 1000 / 8, dispersion: 6, spreading: 8, gall: false, color: 'clear', at: this.time });
      hole.stormontHole = true;
      hole.family = family;
      return { hole, area: a };
    });
    this.log = log;
    this._live = live;
    // Through pending, since this runs while the active list is being filtered.
    if (s.evaporation > 0) {
      this.pending.push({ kind: 'stormont', holes, evaporation: s.evaporation, elapsed: 0, prev: 0, at: this.time });
      this.pending.sort((a, b) => a.at - b.at);
    }
  }

  // Model choice calibrated to research/2026-11-09-turpentine-physics.md: as the turpentine
  // evaporates over op.evaporation seconds, holes exponentially contract by HOLES_CLOSE of their
  // peak area using a single batched _pushApart contraction per tick (not per-hole erase sweeps).
  _advanceStormont(op, dt) {
    if (!op.started) {
      if (op.holes.some(({ hole }) => this.pending.includes(hole) || this.active.includes(hole))) return false;
      op.started = true;
      op.elapsed = 0;
      op.prev = 0;
    }
    op.elapsed += dt;
    const u = Math.min(1, op.elapsed / op.evaporation);
    const k = 3;
    const p = (1 - Math.exp(-k * u)) / (1 - Math.exp(-k));
    const dp = p - op.prev;
    op.prev = p;
    if (dp > 0) {
      const batch = [];
      for (const { hole, area } of op.holes) {
        const da = HOLES_CLOSE * area * dp;
        if (!(da > 0)) continue;
        batch.push([hole.x, hole.y, -da / Math.PI]);
        if (hole.hosts) {
          for (const h of hole.hosts) if (h.a0) h.a0 = Math.max(1, h.a0 - da);
        }
      }
      if (batch.length) {
        if (this._flushGrowth === Marble.prototype._flushGrowth) {
          for (const src of batch) this.growth.push(src);
        } else {
          this._pushApart(batch);
        }
      }
    }
    if (op.elapsed < op.evaporation) return false;
    if (this._flushGrowth === Marble.prototype._flushGrowth) {
      (this._afterGrowth ??= []).push(() => this._dropCollapsed());
    } else {
      this._dropCollapsed();
    }
    return true;
  }

  // Throws a shell's next band once the last is half grown. The bands aren't logged: the shell's
  // own drop() is, and replaying it throws them again the same way.
  _advanceShell(op) {
    const c = op.current;
    const growing = c && (this.pending.includes(c) || this.active.includes(c));
    if (growing && c.elapsed < 0.5 * c.growTime) return false;
    if (op.next >= op.k) {
      if (growing) return false;
      const halo = op.bands[0];
      if (op.stormont && !op.stormont.thrown && halo?.poly && this.polys.includes(halo.poly)) {
        this._throwHoles(halo, op.stormont, op.bands.map((b) => b.poly).filter((p) => p && this.polys.includes(p)));
      }
      return true;
    }
    const j = op.k - 1 - op.next; // outermost band first
    const halo = op.next === 0;
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    // Each band lands where the last one's middle has been pushed to, so the rings stay centred.
    if (c) { op.x = c.x; op.y = c.y; }
    op.current = this.drop({
      x: op.x, y: op.y,
      quantity: halo ? op.quantity / op.k : (op.quantity * op.reach) / op.k,
      dispersion: op.dispersion * 2,
      spreading: halo ? op.spreading : 1,
      gall: op.gall,
      color: op.tints[j], shimmer: op.shimmer, at: this.time,
    });
    op.bands.push(op.current);
    this.log = log;
    this._live = live;
    op.next++;
    return false;
  }

  _advanceHeartBend(op, dt) {
    const [p0, p] = this._ramp(op, dt);
    // Ink beyond each heart makes room for it first, ray by ray. Along a ray r² grows by the same
    // amount everywhere past the old loop, which keeps every area. The hearts are drawn after.
    for (const { field, pushes } of op.bends) {
      if (!pushes || p <= p0) continue;
      const { x: cx, y: cy, reach, push } = field;
      const dp = p - p0;
      const move = (x, y, out) => {
        const dx = x - cx;
        const dy = y - cy;
        const r2 = dx * dx + dy * dy;
        let t = Math.atan2(dy, dx);
        if (t < 0) t += 2 * Math.PI;
        const f = (t / (2 * Math.PI)) * PUSH_RAYS;
        const k = Math.floor(f) % PUSH_RAYS;
        const w = f - Math.floor(f);
        const r0 = reach[k] * (1 - w) + reach[(k + 1) % PUSH_RAYS] * w;
        const e = push[k] * (1 - w) + push[(k + 1) % PUSH_RAYS] * w;
        if (e <= 0 || r2 <= r0 * r0 * 0.98) { out[0] = x; out[1] = y; return; }
        const a = Math.sqrt(1 + (e * dp) / r2);
        out[0] = cx + dx * a;
        out[1] = cy + dy * a;
      };
      this._map(move);
      // Other hearts still bending move whole, with their middles.
      const out = [0, 0];
      for (const other of op.bends) {
        if (!other.pushes || other.field === field) continue;
        move(other.field.x, other.field.y, out);
        other.field.x = out[0];
        other.field.y = out[1];
      }
    }
    for (const { poly, from, to, n, field } of op.bends) {
      if (poly.frozen) continue;
      // A fresh outline each tick, so refining or thinning in between can't throw the points out of step.
      const xy = new Float64Array(n * 4);
      const sx = field.x - field.cx;
      const sy = field.y - field.cy;
      for (let i = 0; i < n * 2; i += 2) {
        xy[i] = from[i] + (to[i] - from[i]) * p + sx;
        xy[i + 1] = from[i + 1] + (to[i + 1] - from[i + 1]) * p + sy;
      }
      poly.xy = xy;
      poly.n = n;
    }
    if (op.elapsed < op.duration) return false;
    for (const { poly } of op.bends) delete poly.shaping;
    return true;
  }

  // A broom-straw throw: many drops of one colour at once, of very different sizes (log-normal,
  // spread is σ), landing over w x h within a third of a second. It's only a way of putting ink down:
  // the drops are ordinary drops, and what they do (spread, push, keep separate) is the simulator's.
  // seam is kept for older logs and the Cells simulator.
  // turpentine, evaporation, oil and bands are passed on to every drop, as drop() takes them (a whole
  // flick of turpentined colour, as in neftli battal; an oiled flick of Shells).
  // seam is no longer a broom option (row 62: Tank's seam is the one place); sessions logged with it
  // replay the same, and the broom's own bare seam stays 1.5 mm.
  broom({ n = 60, x = 0, y = 0, w = this.width, h = this.height, size = 0.15, spread = 1, spreading = 25, dispersion = 1.5, gall, thin, color = '#1f4e79', shimmer = 0, colors = null, turpentine = 0, evaporation = 0, oil = 0, bands = 5, at } = {}) {
    if (typeof color === 'object') ({ color, shimmer = 0 } = color);
    const palette = Array.isArray(colors) && colors.length
      ? colors.map((c) => (typeof c === 'object' ? { color: c.color, shimmer: c.shimmer ?? shimmer } : { color: c, shimmer }))
      : null;
    if (palette) ({ color, shimmer } = palette[0]);
    const seam = arguments[0]?.seam ?? 1.5;
    const args = { n, x, y, w, h, size, spread, spreading, dispersion, seam, color, shimmer };
    if (palette) args.colors = palette.map((c) => (c.shimmer ? { ...c } : c.color));
    if (gall !== undefined && gall !== null) args.gall = gall;
    if (turpentine > 0) Object.assign(args, { turpentine, evaporation });
    if (oil) Object.assign(args, { oil, bands });
    if (at !== undefined) args.at = at;
    // Paint thick ↔ thin (row 62): every drop of the flick alike (or per colour when multi-colour).
    let shaded = null;
    if (thin !== undefined && thin !== null && thin !== THIN_NEUTRAL) {
      args.thin = thin;
      if (palette && palette.length > 1) {
        shaded = palette.map((entry) => {
          const g = gall ?? (entry.color === 'clear' ? undefined : this._bathGall(entry.color));
          const paint = entry.color === 'clear' ? null : paintThinness(thin, g, this.gallMost);
          return {
            color: paint ? paintColour(entry.color, paint.tau) : entry.color,
            shimmer: entry.shimmer,
            ...(paint ? { spreading: spreading * paint.spread, dispersion: dispersion * paint.speed } : {}),
            ...(g !== undefined ? { gall: g } : {}),
          };
        });
      } else if (color !== 'clear') {
        gall ??= this._bathGall(color); // by the colour as thrown, before thinning shades it
        const paint = paintThinness(thin, gall, this.gallMost);
        if (paint) { spreading *= paint.spread; dispersion *= paint.speed; color = paintColour(color, paint.tau); }
      }
    }
    // Where the drops land and how much ink each carries are drawn now, so a replay matches.
    const gauss = () => Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random());
    const drops = Array.from({ length: n }, () => ({
      x: x + (this.random() - 0.5) * w,
      y: y + (this.random() - 0.5) * h,
      quantity: size * Math.exp(spread * Math.max(-2.5, Math.min(2.5, gauss()))), // no freak giants
    }));
    if (palette && palette.length > 1) {
      const source = shaded ?? palette;
      const m = source.length;
      const kNear = Math.min(3, m - 1);
      const tiled = (this.tileWanted ?? this.tileOn) === true;
      const offset = tiled ? (this.tileOffsetWanted ?? this.tileOffset) : null;
      const used = new Float64Array(m);
      const assigned = new Int32Array(n);
      const radii = Float64Array.from(drops, (d) => Math.sqrt(Math.max(1e-6, d.quantity)));
      const q0 = Math.max(1e-6, drops[0]?.quantity ?? 1);
      const nearD = new Float64Array(kNear);
      const nearC = new Int32Array(kNear);
      // Avoid placing the same colour on neighbouring drops, matching fillDots' colourDots (A-7).
      for (let i = 0; i < n; i++) {
        const di = drops[i];
        const ri = radii[i];
        nearD.fill(Infinity);
        nearC.fill(-1);
        for (let j = 0; j < i; j++) {
          const dj = drops[j];
          const dx = tiled ? wrapX(di.x - dj.x, di.y - dj.y, this.width, this.height, offset) : di.x - dj.x;
          const dy = tiled ? wrapY(di.x - dj.x, di.y - dj.y, this.width, this.height, offset) : di.y - dj.y;
          const gap = Math.hypot(dx, dy) - ri - radii[j];
          if (gap < nearD[kNear - 1]) {
            let slot = kNear - 1;
            while (slot > 0 && gap < nearD[slot - 1]) {
              nearD[slot] = nearD[slot - 1];
              nearC[slot] = nearC[slot - 1];
              slot--;
            }
            nearD[slot] = gap;
            nearC[slot] = assigned[j];
          }
        }
        let best = 0;
        let bestScore = -Infinity;
        for (let c = 0; c < m; c++) {
          let blocked = false;
          for (let s = 0; s < kNear; s++) if (nearC[s] === c) { blocked = true; break; }
          const score = (blocked ? -100 : 0) - used[c] + this.random() * 2;
          if (score > bestScore) { bestScore = score; best = c; }
        }
        assigned[i] = best;
        used[best] += di.quantity / q0;
        const pick = source[best];
        di.color = pick.color;
        di.shimmer = pick.shimmer;
        if (pick.spreading !== undefined) di.spreading = pick.spreading;
        if (pick.dispersion !== undefined) di.dispersion = pick.dispersion;
        if (pick.gall !== undefined) di.gall = pick.gall;
      }
    }
    return this._schedule('broom', args, { kind: 'broom', drops, spreading, dispersion, gall, seam, color, shimmer, turpentine, evaporation, oil, bands }, 0.5);
  }

  // The throw's drops land as ordinary drops, each within BROOM_LANDING seconds of the throw. Their
  // order comes from a fixed sequence rather than the random numbers, so where the drops fall
  // matches logs from before. They're scheduled live and unlogged: the throw is what's logged.
  _placeBroom(op) {
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    try {
      op.drops.forEach((d, i) => {
        this.drop({
          x: d.x, y: d.y, quantity: d.quantity,
          spreading: d.spreading ?? op.spreading, dispersion: d.dispersion ?? op.dispersion, gall: d.gall ?? op.gall,
          color: d.color ?? op.color, shimmer: d.shimmer ?? op.shimmer,
          turpentine: op.turpentine ?? 0, evaporation: op.evaporation ?? 0, oil: op.oil ?? 0, bands: op.bands ?? 5,
          at: this.time + BROOM_LANDING * ((i * 0.6180339887) % 1),
        });
      });
    } finally {
      this.log = log;
      this._live = live;
    }
    return true;
  }

  // In the Cells simulator, the throw lands as its settled layout (stone.js). Cells form a tree, a Voronoi treemap
  // (Nocaj & Brandes 2012): a drop falling in an earlier colour's cell becomes its child, one on bare
  // bath is a top-level cell, and one in a cell of its own colour joins it. Each throw re-solves the
  // whole tree of cells that haven't been combed yet, top down: every cell gets its own ink plus its
  // children's, cells on bare bath share straight walls and leave bare size where they don't reach,
  // and children are laid out inside their parent, whose own ink is left as a rim squeezed no
  // thinner than its cap, so it darkens (τ). A drop on combed or ordinary ink falls back to a drop.
  _landBroom(op) {
    const plain = (q) => Math.PI * maxRadius(q, this.film) ** 2;
    // Keep cells separate off: cells of a throw share walls with no seam or channel between them.
    const apart = this.separateOn !== false;
    // Still as laid out? Refining and thinning points keep a cell's area, middle and perimeter;
    // combing moves the middle or stretches the perimeter.
    const shape = (p) => {
      let twice = 0, cx = 0, cy = 0, perimeter = 0;
      for (let i = 0, k = p.n - 1; i < p.n; k = i++) {
        const cross = p.xy[k * 2] * p.xy[i * 2 + 1] - p.xy[i * 2] * p.xy[k * 2 + 1];
        twice += cross;
        cx += (p.xy[k * 2] + p.xy[i * 2]) * cross;
        cy += (p.xy[k * 2 + 1] + p.xy[i * 2 + 1]) * cross;
        perimeter += Math.hypot(p.xy[i * 2] - p.xy[k * 2], p.xy[i * 2 + 1] - p.xy[k * 2 + 1]);
      }
      return { area: Math.abs(twice) / 2, x: cx / (3 * twice), y: cy / (3 * twice), perimeter };
    };
    const laid = (p) => {
      if (!p.cell || !p.laid || !this.polys.includes(p)) return false;
      const now = shape(p);
      const was = p.laid;
      // Loose enough for the small drift a neighbour's landing or the bath gives (under a mm, or 2%
      // of area); a combed cell moves many millimetres and stretches its perimeter far more. Tighter,
      // drops landing in drifted cells fell back to ordinary drops, whose push un-laid more cells.
      return Math.abs(now.area - was.area) < 0.03 * was.area && Math.hypot(now.x - was.x, now.y - was.y) < Math.max(2, 0.05 * Math.sqrt(was.area))
        && Math.abs(now.perimeter - was.perimeter) < 0.03 * was.perimeter;
    };
    // The first tick sorts the drops into the tree; every tick after re-solves it as they grow.
    if (!op.top) {
    op.top = this.polys.filter((p) => laid(p) && !(p.parentCell && laid(p.parentCell)));
    const laidBefore = op.top.length > 0;
    op.start = this.time;
    op.firstTick = this.tick; // the tick the new drops join the layout: the law converges on it

    const top = op.top;
    const log = this.log;
    const live = this._live;
    for (const d of op.drops) {
      // Each drop its own colour and spread (a Cells batch can mix them); a broom throw's are all one.
      const color = d.color ?? op.color, shimmer = d.shimmer ?? op.shimmer;
      // A simulator's cap on spreading (Cells) rises with the drop's gall, as the gall rule makes a
      // gallier colour spread further, up to the bath's Strongest spread.
      const g = d.gall ?? op.gall ?? this._bathGall(color);
      const gallier = g === undefined ? 1 : gallSpread(g, this.gallMost) / gallSpread(1);
      // A broom throw's spreading is the bare ask; a drop's own already carries its gall.
      const asked = d.spreading ?? op.spreading * gallier;
      const spreading = Math.min(asked, (this.cellSpreadMax ?? Infinity) * gallier);
      const area = plain(d.quantity) * spreading;
      const under = this.shapesAt(d.x, d.y)[0]?.[0] ?? null;
      // A drop centred on a cell of its own colour joins it (#1: "one drop of the same color onto
      // another drop ... should combine"). One centred on bath or on another colour that comes to press
      // on a cell of its colour stays a cell of its own, with a dark seam where they meet (#33).
      // Under the pressure law it lands as a cell of its own beside its host (a sibling), as a drop's
      // radial map pushes the old film into a ring "independent of colour" (Jaffer 2017; Lu 2012):
      // merged into the host's rest ink it made the host a giant that the next drop was likelier to
      // hit, one cell taking 17 drops (research/2026-11-09-cells-size-spread.md, fix 1). The host's
      // site moves off the drop, to the middle of its outline beyond the drop's rest radius, or two
      // near-coincident sites leave the newcomer nothing.
      let host = null;
      if (under && laid(under) && under.color === color) {
        if (!this.cellsPressure) { under.own += area; continue; }
        host = under;
      }
      if (under && !laid(under)) {
        // Lands on ink the layout can't hold: an ordinary drop, unlogged.
        this.log = [];
        this._live = true;
        // (Marked so the Cells simulator lets it grow as a drop instead of laying it out again.)
        this.drop({ x: d.x, y: d.y, quantity: d.quantity, spreading, color, shimmer, at: this.time }).cellBatched = false;
        this.log = log;
        this._live = live;
        continue;
      }
      const parent = host ? host.parentCell ?? null : under;
      const cell = { xy: new Float64Array(0), n: 0, color, shimmer, cell: true, landed: op.start, site: [d.x, d.y], own: area, kids: [], tauMax: Math.min(spreading, this.cellTauMax ?? BROOM_TAU_MAX), parentCell: parent, fresh: true };
      if (host) {
        const r = Math.sqrt(area / Math.PI);
        let sx = 0, sy = 0, k = 0;
        for (let i = 0; i < host.n; i++) {
          const x = host.xy[i * 2], y = host.xy[i * 2 + 1];
          if (Math.hypot(x - d.x, y - d.y) > r) { sx += x; sy += y; k++; }
        }
        if (k) {
          const away = [sx / k, sy / k];
          host.site = holdsPoint(host.xy, host.n, away) ? away : keepInside(Array.from(host.xy.subarray(0, host.n * 2)), away);
        }
      }
      if (parent) {
        const under = parent;
        // Where it landed in its parent, relative to the parent's centre and size, so it moves
        // with the parent when the parent is laid out again.
        const c0 = centreOf(Array.from(under.xy.subarray(0, under.n * 2)));
        cell.rel = { dx: d.x - c0.x, dy: d.y - c0.y, area: c0.area };
        under.kids.push(cell);
      } else {
        // A later colour landing on bare bath spreads as a disc until it meets ink, so its corners
        // stay rounder than a first throw's packed cells.
        if (laidBefore && !host) cell.roundShare = NEST_ROUND_SHARE;
        top.push(cell);
      }
    }
    // Settled cells the new drops can't reach stay where they are, as fixed walls, instead of
    // re-solving every cell on the tank (which made far cells jump and was slow). A cell is reached
    // when a new drop lands within its final radius of the cell's outline, or in the cell; never
    // farther than a sixth of the tank, so a heavy throw in a full tank squeezes what's near it
    // instead of the whole tank at once.
    const most = Math.min(this.width, this.height) / 6;
    const reach = op.drops.map((d) => ({ x: d.x, y: d.y, r: Math.min(most, Math.sqrt((plain(d.quantity) * op.spreading) / Math.PI)) }));
    op.fixed = new Set();
    for (const c of top) {
      if (c.fresh) continue;
      const o = centreOf(Array.from(c.xy.subarray(0, c.n * 2)));
      let size = 0;
      for (let k = 0; k < c.n; k++) size = Math.max(size, Math.hypot(c.xy[k * 2] - o.x, c.xy[k * 2 + 1] - o.y));
      // Under the pressure law every cell is re-laid: a settled neighbour held as a fixed wall can't
      // push back, so cells pressed against it found no balance and the solve emptied them (bare holes
      // on the walled stone sheet). Slower, about tenfold on a full walled tank.
      if (!this.cellsPressure && !reach.some((d) => Math.hypot(d.x - o.x, d.y - o.y) < size + d.r)) op.fixed.add(c);
      // A cell that moves again starts from where it lies now, not where its drop first landed
      // (which may by now be under a neighbour that stays put), with its weight solved afresh.
      // Under the pressure law a weight is R0² + κΠ, thousands of mm² apart from cell to cell, and
      // means something only beside its own site: a cold restart handed out area by rest size and
      // crushed small cells past their cap (research/2026-11-08-cells-shatter-analysis.md). So there
      // a cell keeps both; a site that has slipped outside its drawn outline is pulled just inside.
      else if (this.cellsPressure && c.site && Number.isFinite(c.psi)) {
        if (!holdsPoint(c.xy, c.n, c.site)) c.site = keepInside(Array.from(c.xy.subarray(0, c.n * 2)), c.site);
      } else if (o.area > 0) { c.site = [o.x, o.y]; c.psi = 0; }
    }
    }
    const top = op.top;
    // New cells grow as fronts spread on a deep layer (radius ∝ t^(3/8), so area ∝ t^¾: Jensen 1995, a fixed mass on a deep layer), each tick a
    // settled layout (the films' pressure evens out far faster than the fronts move).
    const e = (this.time - op.start) / BROOM_SPREAD;
    // Under the pressure law cells go on drifting after they've grown, until the pressures have
    // evened out (or for at most as long again).
    const done = e >= 1 && (!this.cellsPressure || !this.cellDrift || op.settled || e >= 2);
    const grown = e >= 1 ? 1 : Math.max(0.02, e ** 0.75);
    const ownNow = (c) => (c.fresh ? c.own * grown : c.own);
    const W = this.width, H = this.height;
    const total = (c) => ownNow(c) + c.kids.filter((k) => !k.gone).reduce((sum, k) => sum + total(k), 0);
    const placed = [];
    const hasFresh = (c) => c.fresh || c.kids.some(hasFresh);
    // Within a hundredth of a millimetre, point for point.
    const sameOutline = (a, b) => a.length === b.length && a.every((v, k) => Math.abs(v - b[k]) < 0.01);
    // The pressure law (Cells): cells take the area at which their pressures balance, instead of
    // asked-for areas shared out by rules. Each cell's ink at rest (its own and its children's) is
    // its rest disc; packed cells press flat at equal pressure Π(τ); a squeezed cell never passes its
    // cap; inside a parent, children press against the parent's own ink at the parent's pressure, and
    // what they leave is the parent's rim, as squeezed as the law says. research/2026-11-07-broom-
    // pressure-math.md sec. 3.1.
    // A cell squeezed out of this tick's layout keeps its last outline and its children, and is laid
    // out again next tick: its ink is still on the bath (a solve not yet converged can empty it).
    // A cell's channel: half the gap in from each edge, plus the corner rounding. Where it meets a
    // cell of its own colour the two keep only a hairline (op.seam) between them, drawn as a dark band
    // (#33: "not a big white seam ... a slight darkening around the edge of the loop where it touches
    // the same color"), when they landed in different throws; those edges are kept as contacts for
    // drawing it (see cellContacts).
    const channel = (cells, k, tags, outer, gap, round) => {
      if (outer.length < 6) return { core: [], contacts: null };
      const n = outer.length / 2;
      // Cells of one throw keep their channel of bare bath (photo 26); a later drop meeting an earlier
      // cell of its colour is what row 33 describes. One throw is drops landing within a moment of each
      // other (a spray's land over 0.4 s, in several batches; a broom's within 0.3 s).
      const meets = (o) => o && o !== cells[k] && o.color === cells[k].color && Math.abs(o.landed - cells[k].landed) > CELL_ONE_THROW;
      const same = apart && tags?.length === n ? tags.map((t) => t >= 0 && meets(cells[t])) : null;
      if (!same?.some(Boolean)) return { core: erode(outer, gap / 2 + round), contacts: null };
      const contacts = [];
      same.forEach((on, i) => { if (on) contacts.push(outer[i * 2], outer[i * 2 + 1], outer[((i + 1) % n) * 2], outer[((i + 1) % n) * 2 + 1]); });
      return { core: erode(outer, same.map((on) => (on ? op.seam : gap) / 2 + round)), contacts: { seg: contacts, reach: op.seam / 2 + round + 0.25 } };
    };
    const keepLast = (c) => { if (c.gone || !(c.n >= 3 && c.laid)) return false; placed.push(c); c.kids.forEach(keepLast); return true; };
    const layoutLaw = (cells, domain, background = 0, nested = false, obstacles = []) => {
      if (!cells.length || domain.length < 6) { for (const c of cells) if (!keepLast(c)) c.gone = true; return; }
      const gapOf = (a) => (apart ? Math.max(op.seam, (nested ? 0 : SEAM_SHARE) * Math.sqrt(a)) : 0);
      // Each cell is drawn eroded by half its channel, so its rest area carries that much more.
      const A0 = cells.map((c) => { const a = Math.max(total(c), 1e-6); return a + 1.1 * 2 * Math.sqrt(Math.PI * a) * (gapOf(a) / 2); });
      if (nested) {
        const now = centreOf(domain);
        for (const c of cells) {
          const k = c.rel ? Math.sqrt(now.area / c.rel.area) : 0;
          c.site = keepInside(domain, c.rel ? [now.x + c.rel.dx * k, now.y + c.rel.dy * k] : c.site);
        }
      }
      const kappa = CELL_STIFFNESS * A0.reduce((a, b) => a + b, 0) / A0.length / Math.PI;
      // How full this solve's room is with ink at its caps: the collapse plateau's weight (cellPressure).
      const room = A0.reduce((a, v, k) => a + v / cells[k].tauMax, 0) / Math.max(1e-9, polygonArea(domain));
      const u = Math.min(1, Math.max(0, (room - 0.85) / 0.15));
      const w = u * u * (3 - 2 * u);
      const Pi = (tau, cap) => cellPressure(tau, cap, w);
      const dPi = (tau, cap) => cellPressureSlope(tau, cap, w);
      const solved = partialTransport(cells.map((c) => c.site), A0, domain, {
        // Converged on the tick new drops join (and once they're done); 20 rounds a tick between.
        // Stopped at 4, the first tick's iterate was drawn half-solved and its crushed cells stayed so.
        weights: cells.map((c) => c.psi), iterations: done || this.tick === op.firstTick ? 80 : 20, obstacles,
        law: { A0, tauMax: cells.map((c) => c.tauMax), kappa, background, Pi, dPi },
      });
      cells.forEach((c, k) => { c.psi = solved.weights[k]; });
      // Sites drift down pressure differences (research note sec. 3.2): the net push on a cell is its
      // pressure against what's outside each edge (a neighbour's pressure, 0 at bare bath; a wall or
      // a settled cell pushes back as hard as it's pushed), so a squeezed cell moves into free room.
      // Overdamped, scaled by the cell's size over its perimeter, and at most a tenth of its size a
      // tick, so neighbours never swap.
      if (!nested && this.cellDrift) {
        const P = cells.map((c, k) => Pi(A0[k] / Math.max(1e-9, solved.areas[k]), c.tauMax));
        let most = 0;
        cells.forEach((c, k) => {
          const poly = solved.cells[k], tags = solved.tags[k];
          const m = poly.length / 2;
          if (m < 3 || !tags) return;
          let fx = 0, fy = 0, perimeter = 0;
          for (let i = 0; i < m; i++) {
            const j = (i + 1) % m;
            const ex = poly[j * 2] - poly[i * 2], ey = poly[j * 2 + 1] - poly[i * 2 + 1];
            const outside = tags[i] >= 0 ? P[tags[i]] : tags[i] === -2 ? 0 : P[k];
            // Counter-clockwise: the outward normal times the edge's length is (ey, −ex).
            fx += (P[k] - outside) * ey;
            fy -= (P[k] - outside) * ex;
            perimeter += Math.hypot(ex, ey);
          }
          const R = Math.sqrt(Math.max(solved.areas[k], 1e-9) / Math.PI);
          const rate = CELL_DRIFT * this.dt;
          let dx = (rate * fx * R) / Math.max(perimeter, 1e-9), dy = (rate * fy * R) / Math.max(perimeter, 1e-9);
          // At most a tenth of its size a tick (so neighbours never swap), whatever the time step.
          const len = Math.hypot(dx, dy), cap = 0.1 * R;
          if (len > cap) { dx *= cap / len; dy *= cap / len; }
          // Never out of its own cell: a site past a wall or inside a settled neighbour loses its cell.
          const moved = keepInside(poly, [c.site[0] + dx, c.site[1] + dy]);
          most = Math.max(most, Math.hypot(moved[0] - c.site[0], moved[1] - c.site[1]));
          c.site = moved;
        });
        op.settled = e >= 1 && most < 1.5 * this.dt; // slower than 1.5 mm/s: settled
      }
      cells.forEach((c, k) => {
        const outer = solved.cells[k];
        const size = outer.length >= 6 ? Math.sqrt(polygonArea(outer)) : 0;
        const pressure = Pi(A0[k] / Math.max(1e-9, solved.areas[k]), c.tauMax);
        const gap = !apart ? 0 : nested ? op.seam : Math.max(op.seam, SEAM_SHARE * size);
        const round = (c.roundShare ?? (nested ? NEST_ROUND_SHARE : ROUND_SHARE)) * size;
        const { core, contacts } = channel(cells, k, solved.tags?.[k], outer, gap, round);
        const pts = core.length >= 6 ? grow(core, round) : [];
        c.contacts = contacts;
        c.edgeFaces = null;
        if (pts.length < 6) {
          // Squeezed out of this tick's layout. Its ink is still on the bath: under the law a cell
          // that drops out for a tick (a solve not yet converged) keeps its last outline and its
          // children, and is laid out again next tick, instead of vanishing with all it holds.
          if (!keepLast(c)) c.gone = true;
          return;
        }
        const m = pts.length / 2;
        c.xy = new Float64Array(m * 4);
        c.xy.set(pts);
        c.n = m;
        c.laid = shape(c);
        placed.push(c);
        const area = polygonArea(pts);
        const kids = c.kids.filter((x) => !x.gone);
        let kidsArea = 0;
        if (kids.length) {
          const inside = round >= op.seam ? grow(core, round - op.seam) : erode(core, op.seam - round);
          layoutLaw(kids, inside, pressure, true);
          for (const x of kids) if (!x.gone && x.n) kidsArea += polygonArea(Array.from(x.xy.subarray(0, x.n * 2)));
        }
        // The parent's own ink lies in what its children leave; its thickness follows from that.
        c.share = Math.max(1e-6, area - kidsArea);
        const tau = Math.min(c.tauMax, Math.max(1, ownNow(c) / c.share));
        c.a0 = tau * area;
      });
    };
    const layout = (cells, domain, most = Infinity, nested = false, obstacles = []) => {
      if (this.cellsPressure) return layoutLaw(cells, domain, 0, nested, obstacles);
      if (!cells.length || domain.length < 6) { for (const c of cells) c.gone = true; return; }
      const room = Math.min(most, 0.97 * polygonArea(domain));
      // No room at all (a parent squeezed to its cap): its children are hidden this tick, rather than
      // asking the transport for cells of no area, which has no solution.
      if (!(room > 1)) { for (const c of cells) c.gone = true; return; }
      // New ink spreads in full and squeezes the older: each cell's own ink gives first, down to
      // its cap, and only then do the children inside it give too.
      const own = cells.map(ownNow);
      const inner = cells.map((c) => total(c) - ownNow(c));
      const sumOwn = own.reduce((a, b) => a + b, 0);
      const sumInner = inner.reduce((a, b) => a + b, 0);
      // Ink thrown just now doesn't give; it's what does the squeezing.
      const give = (c) => (c.fresh ? 1 : c.tauMax);
      const least = cells.reduce((a, c) => a + ownNow(c) / give(c), 0);
      // share: the area each cell's own ink is left with at this level, which sets its thickness.
      let share;
      if (sumOwn + sumInner <= room) share = own.slice();
      else if (least + sumInner <= room) {
        const f = (room - sumInner - least) / (sumOwn - least);
        share = cells.map((c, k) => own[k] / give(c) + (own[k] - own[k] / give(c)) * f);
      } else {
        // Older ink is at its cap; the new ink inside takes whatever room is left. Only if even the
        // capped ink can't fit does everything shrink together.
        share = cells.map((c, k) => own[k] / give(c));
        const left = room - least;
        if (left > 0) for (let k = 0; k < cells.length; k++) inner[k] *= left / sumInner;
        else {
          const g = room / least;
          for (let k = 0; k < cells.length; k++) { share[k] *= g; inner[k] = 0; }
        }
      }
      // Squeezed ink doesn't spread back out: an older cell never gets more room than it had.
      // (A cell that has taken in more ink of its own colour gets room in proportion.)
      cells.forEach((c, k) => { if (!c.fresh && c.share > 0 && c.shareOf > 0) share[k] = Math.min(share[k], (c.share * own[k]) / c.shareOf); });
      const want = cells.map((c, k) => share[k] + inner[k]);
      cells.forEach((c, k) => { c.share = share[k]; c.shareOf = own[k]; });
      // Each cell is drawn eroded by half its channel, so it asks the solve for that much more:
      // its drawn area is then what it was allotted, and the ink between cells is what's left.
      const gapOf = (a) => (apart ? Math.max(op.seam, (nested ? 0 : SEAM_SHARE) * Math.sqrt(a)) : 0);
      let ask = want.map((a) => a + 1.1 * 2 * Math.sqrt(Math.PI * a) * (gapOf(a) / 2));
      // Never more than the domain holds, or the transport has no solution.
      const askSum = ask.reduce((a, b) => a + b, 0);
      const holds = 0.995 * Math.min(polygonArea(domain), most / 0.97);
      if (askSum > holds) ask = ask.map((a) => (a * holds) / askSum);
      // A parent's cell moves when it's laid out again; its children's sites stay inside it.
      if (nested) {
        const now = centreOf(domain);
        for (const c of cells) {
          const k = c.rel ? Math.sqrt(now.area / c.rel.area) : 0;
          c.site = keepInside(domain, c.rel ? [now.x + c.rel.dx * k, now.y + c.rel.dy * k] : c.site);
        }
      }
      let solved = partialTransport(cells.map((c) => c.site), ask, domain, { weights: cells.map((c) => c.psi), iterations: done ? 60 : 4, obstacles });
      // Cells hemmed in by settled ones that stay put can't all have what they ask: the pocket they
      // share is smaller than the room counted. Asked for more than fits, the solve lets the biggest
      // win and squeezes small cells to nothing, so settled dots vanished under a spray (#31). Share
      // the shortfall instead: every ask scaled by what the pocket held, and solved again.
      const got = solved.cells.reduce((a, c) => a + (c.length >= 6 ? polygonArea(c) : 0), 0);
      const asked = ask.reduce((a, b) => a + b, 0);
      if (got < 0.95 * asked) {
        ask = ask.map((a) => (a * got) / asked);
        // From scratch: the weights the failed solve left are inflated, and would swallow small cells.
        solved = partialTransport(cells.map((c) => c.site), ask, domain, { iterations: done ? 60 : 8, obstacles });
      }
      const shapes = solved.cells;
      cells.forEach((c, k) => { c.psi = solved.weights[k]; });
      cells.forEach((c, k) => {
        const outer = shapes[k];
        // A channel of bare size between cells, wider for bigger cells, with rounded corners.
        const size = outer.length >= 6 ? Math.sqrt(polygonArea(outer)) : 0;
        // Inside a parent, the gap between siblings is the parent's own ink, squeezed into a net as
        // thin as its share allows: a hairline seam, the rest of its ink lying as the rim.
        const gap = !apart ? 0 : nested ? op.seam : Math.max(op.seam, SEAM_SHARE * size);
        const round = (c.roundShare ?? (nested ? NEST_ROUND_SHARE : ROUND_SHARE)) * size;
        const { core, contacts } = channel(cells, k, solved.tags?.[k], outer, gap, round);
        const pts = core.length >= 6 ? grow(core, round) : [];
        c.contacts = contacts;
        c.edgeFaces = null;
        if (pts.length < 6) { c.gone = true; return; }
        const m = pts.length / 2;
        c.xy = new Float64Array(m * 4);
        c.xy.set(pts);
        c.n = m;
        c.laid = shape(c);
        placed.push(c);
        const kids = c.kids.filter((x) => !x.gone);
        // Ink thrown just now is what squeezes; it isn't squeezed itself.
        // Thickness from what the layout allotted the cell's own ink, not from the gaps drawn
        // around it: a rim round children is as squeezed as its share says.
        const tauOf = () => (c.fresh ? 1 : Math.min(c.tauMax, Math.max(1, ownNow(c) / Math.max(1e-9, c.share))));
        if (!kids.length) { c.a0 = tauOf() * polygonArea(pts); return; }
        // Children inside, leaving the parent's own ink as a rim no thinner than its cap allows.
        // The rounded cell pulled in by a seam: for a convex core that's the core grown by round − seam.
        const inside = round >= op.seam ? grow(core, round - op.seam) : erode(core, op.seam - round);
        const area = polygonArea(pts);
        // Children fill what the parent's own share leaves (never squeezing it past its cap).
        // New ink spreads in full and squeezes the older: the children may take everything but what
        // the parent's own ink needs at its cap (fresh ink doesn't give), whatever share the layout
        // above left it. The rim is what they don't take, and its thickness follows.
        // Within one throw (a spray lands over a fraction of a second), a later drop can land in an
        // earlier one that is still spreading: that parent gives to it too, or its children never
        // grew at all in a packed spray (#31, the empty-tank case).
        const least = ownNow(c) / (c.fresh && !kids.some((k) => k.fresh) ? 1 : c.tauMax);
        const kidRoom = Math.max(0, area - least);
        const kidsWant = kids.reduce((sum, k) => sum + total(k), 0);
        c.share = Math.max(least, area - Math.min(kidRoom, kidsWant));
        // Children with no new ink inside a parent that hasn't moved come out as they did last
        // tick: reuse that, instead of re-solving every nest on the tank each tick of every throw.
        const was = c.nest;
        if (was && !kids.some(hasFresh) && Math.abs(was.room - kidRoom) <= 1e-6 * kidRoom && sameOutline(was.inside, inside)) {
          for (const d of was.placed) placed.push(d);
          for (const d of was.gone) d.gone = true;
        } else {
          const from = placed.length;
          layout(kids, inside, kidRoom, true);
          const gone = [];
          const walk = (k) => { if (k.gone) gone.push(k); for (const x of k.kids) walk(x); };
          for (const k of c.kids) walk(k);
          c.nest = { inside, room: kidRoom, placed: placed.slice(from), gone };
        }
        c.a0 = tauOf() * area;
      });
    };
    // Whether a cell fits is re-decided every tick: a drop too small to show at first still grows.
    const clear = (c) => { delete c.gone; for (const k of c.kids ?? []) clear(k); };
    const moving = top.filter((c) => !op.fixed.has(c));
    for (const c of moving) clear(c);
    // The tank's walls bound the cells only with Hard edges (or a repeating tank, where the cells
    // must stay within one tile). On open water, cells near an edge carry on past it, rounded, as
    // any drop does, instead of pressing flat against an edge that isn't there.
    const pad = this.wallsOn || this.tileOn ? 0 : Math.max(W, H);
    const X = W / 2 + pad, Y = H / 2 + pad;
    const tank = [-X, -Y, X, -Y, X, Y, -X, Y];
    const walls = [...op.fixed].map((c) => Array.from(c.xy.subarray(0, c.n * 2)));
    // The room left is the tank less what the settled cells hold.
    const free = polygonArea(tank) - walls.reduce((a, w) => a + polygonArea(w), 0);
    layout(moving, tank, 0.97 * free, false, walls);
    if (done) for (const c of placed) delete c.fresh;
    // The laid-out cells replace their old outlines, parents before their children so children
    // draw on top; everything else keeps its place.
    const keep = this.polys.filter((p) => !placed.includes(p) && !(p.cell && p.laid && p.gone));
    const ordered = [];
    const add = (c) => { if (c.gone || !placed.includes(c)) return; ordered.push(c); for (const k of c.kids) add(k); };
    for (const c of moving) add(c);
    this.polys = [...keep, ...ordered];
    this.dirty = true;
    return done;
  }

  // Pulls a cell's edge in by half a seam, once it has stopped spreading, so the bath shows between
  // it and its neighbours. Each point moves along the outline's inward normal there.
  _insetCell(poly, seam) {
    const { xy, n } = poly;
    if (n < 3 || !seam) return;
    let twice = 0;
    for (let i = 0, k = n - 1; i < n; k = i++) twice += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
    const inward = twice > 0 ? 1 : -1; // counter-clockwise outlines have the inside to the left
    const d = seam / 2;
    const out = new Float64Array(xy.length);
    for (let i = 0; i < n; i++) {
      const a = (i + n - 1) % n, b = (i + 1) % n;
      const tx = xy[b * 2] - xy[a * 2], ty = xy[b * 2 + 1] - xy[a * 2 + 1];
      const len = Math.hypot(tx, ty) || 1;
      out[i * 2] = xy[i * 2] - (ty / len) * d * inward;
      out[i * 2 + 1] = xy[i * 2 + 1] + (tx / len) * d * inward;
    }
    poly.xy = out;
  }

  // n drops scattered in a w x h box, each with a random start within `stagger` seconds.
  drops({ n = 20, x = 0, y = 0, w = this.width, h = this.height, quantity = 0.5, spread = 0.3,
          dispersion = 0.8, spreading = 4, gall, colors = ['#1f4e79'], stagger = 0, at } = {}) {
    const start = at ?? this._now;
    for (let i = 0; i < n; i++) {
      this.drop({
        x: x + (this.random() - 0.5) * w,
        y: y + (this.random() - 0.5) * h,
        quantity: quantity * (1 + (this.random() * 2 - 1) * spread),
        dispersion,
        spreading,
        gall,
        color: colors[i % colors.length],
        at: this.orderGap !== null && at === undefined ? undefined : start + this.random() * stagger,
      });
    }
    return this;
  }

  // ---- Tools -----------------------------------------------------------

  // A rake: `teeth` tines `spacing` mm apart (or explicit `offsets`), moving along
  // from -> to (or a `path`). waveAmp/waveLength make it weave as it travels.
  // reach: how far each tine's pull may reach, as a share of the gap between neighbouring tines. Not a
  // user setting (#60): left out, the simulator's own rule (reachShare); scripts may still set it.
  // 0.5 (the default) keeps tines from reaching through each other and moving the sheet as one
  // paddle; more lets a fine or wavy comb drag further (column grounds, Peacock's fans).
  // ease: seconds the comb takes to come up to speed at the start and to slow to a stop at the end
  // (0, the default, starts and stops at full speed). It covers the same path, ease seconds longer.
  // fullSpan (set by fullRake): straight teeth across the whole tank. A fine one, whose tines' drag
  // would reach past each other (see _combAuto), moves ink by a comb shear instead of tine by tine.
  rake({ from, to, path, teeth = 10, spacing = 50, offsets, speed = 100, D = 10,
         waveAmp = 0, waveLength = 100, waveShape = 'sine', width = 0, reach, ease = 0, angle,
         at, fullSpan = false } = {}) {
    const points = path ?? [from, to];
    const offs = offsets ?? Array.from({ length: teeth }, (_, i) => (i - (teeth - 1) / 2) * spacing);
    const args = { path: points, offsets: offs, speed, D, waveAmp, waveLength, waveShape, width };
    if (reach !== undefined && reach !== null) args.reach = reach;
    reach ??= this.reachShare;
    if (ease > 0) args.ease = ease;
    if (fullSpan) args.fullSpan = true; // set by fullRake: the teeth cover the tank
    const facing = angle === undefined || angle === null ? null : Number(angle);
    if (facing !== null) args.angle = facing;
    if (at !== undefined) args.at = at;

    const segs = [];
    let total = 0;
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1];
      const [bx, by] = points[i];
      const len = Math.hypot(bx - ax, by - ay);
      if (len > 0) { segs.push({ ax, ay, bx, by, len, start: total }); total += len; }
    }
    if (!segs.length) return null;
    const s0 = segs[0];
    // The row of teeth lies across the way the comb faces: the first direction it moves, or `angle`
    // (as fullRake's: 0 right, 90 up), whichever way it is then dragged.
    const perp = facing === null ? [-(s0.by - s0.ay) / s0.len, (s0.bx - s0.ax) / s0.len]
      : [-Math.sin(facing * DEG), Math.cos(facing * DEG)];
    const op = {
      kind: 'rake', segs, total, offs, perp, speed, waveAmp, waveLength, waveShape, width, dist: 0,
      L: Math.max((speed * D * D) / this.viscosity, 0.25),
    };
    // A tine's pull reaches about seven times L. It must fit in the tank (in a repeating tank's
    // tile), or a thin bath lets one small comb drag the whole sheet; and a comb's tines mustn't
    // reach through each other, or they move the sheet as one paddle.
    op.L = Math.min(op.L, Math.min(this.width, this.height) / 14);
    const L0 = op.L; // before the reach cap: how far the tines' drag would reach on its own
    if (offs.length > 1) {
      const sorted = [...offs].sort((a, b) => a - b);
      let gap = Infinity;
      for (let k = 1; k < sorted.length; k++) gap = Math.min(gap, sorted[k] - sorted[k - 1]);
      if (gap > 0) op.L = Math.max(0.25, Math.min(op.L, gap * Math.max(0.05, reach)));
    }
    if (fullSpan) {
      op.shear = this._combAuto(segs, offs, waveAmp, width, L0, reach);
      if (op.shear) op.shear.whole = !!(this.tileWanted ?? this.tileOn);
    }
    // Too short a stroke to reach full speed eases over all of it.
    op.ease = Math.max(0, Math.min(ease, total / speed));
    op.elapsed = 0;
    return this._schedule('rake', args, op, total / speed + op.ease, true);
  }

  // A single tine dragged along a path.
  stylus({ path, speed = 100, D = 10, waveAmp = 0, waveLength = 100, waveShape = 'sine', width = 0, at } = {}) {
    return this.rake({ path, offsets: [0], speed, D, waveAmp, waveLength, waveShape, width, at });
  }

  // Sinusoidal shear across the whole tank: waves travel along `angle`.
  jiggle({ angle = 0, period = 200, amplitude = 30, compression = 0, offset = 0,
           duration = 2, at } = {}) {
    const args = { angle, period, amplitude, compression, offset, duration };
    if (at !== undefined) args.at = at;
    const op = {
      kind: 'jiggle', nx: Math.cos(angle * DEG), ny: Math.sin(angle * DEG),
      period, amplitude, compression, offset, duration, elapsed: 0,
    };
    if (this.tileWanted ?? this.tileOn) {
      const kx = (2 * Math.PI * op.nx) / period;
      const ky = (2 * Math.PI * op.ny) / period;
      let mx = Math.round((kx * this.width) / (2 * Math.PI));
      let my = Math.round((ky * this.height) / (2 * Math.PI));
      if (!mx && !my) { if (Math.abs(kx) * this.width >= Math.abs(ky) * this.height) mx = Math.sign(kx) || 1; else my = Math.sign(ky) || 1; }
      // An offset allows half waves along the doubled side, as long as mx + my is even.
      const off = this.tileOffsetWanted ?? this.tileOffset;
      const [wide, tall] = doubled(off);
      if (off) {
        const exactX = (kx * this.width * wide) / (2 * Math.PI);
        const exactY = (ky * this.height * tall) / (2 * Math.PI);
        mx = Math.round(exactX);
        my = Math.round(exactY);
        if ((mx + my) % 2) {
          if (Math.abs(exactX - mx) > Math.abs(exactY - my)) mx += exactX > mx ? 1 : -1;
          else my += exactY > my ? 1 : -1;
        }
        if (!mx && !my) { if (off === 'brick') my = 2; else mx = 2; }
      }
      const fx = (2 * Math.PI * mx) / (this.width * wide);
      const fy = (2 * Math.PI * my) / (this.height * tall);
      const k = Math.hypot(fx, fy);
      Object.assign(op, { period: (2 * Math.PI) / k, nx: fx / k, ny: fy / k });
    }
    return this._schedule('jiggle', args, op, duration, true);
  }

  // Concentric oscillation: rings rotate back and forth by up to `degrees`.
  wriggle({ x = 0, y = 0, period = 150, degrees = 20, radial = 0, duration = 2, at } = {}) {
    const args = { x, y, period, degrees, radial, duration };
    if (at !== undefined) args.at = at;
    const op = { kind: 'wriggle', x, y, period, degrees, radial, duration, elapsed: 0 };
    return this._schedule('wriggle', args, op, duration, true);
  }

  // Circular tines at the given radii turning by `degrees` at `rate` deg/s.
  // A negative radius turns the opposite way.
  stir({ x = 0, y = 0, radii = [100, 200, 300], degrees = 180, rate = 60, D = 30, at } = {}) {
    const args = { x, y, radii, degrees, rate, D };
    if (at !== undefined) args.at = at;
    const omega = Math.abs(rate) * DEG;
    const op = {
      kind: 'stir', x, y, radii, degrees, duration: Math.abs(degrees / rate), elapsed: 0,
      Linv: this.viscosity / (omega * D * D),
    };
    return this._schedule('stir', args, op, op.duration, true);
  }

  // An irrotational vortex; circulation in mm^2/s, positive is counter-clockwise.
  vortex({ x = 0, y = 0, circulation = 300000, duration = 3, at } = {}) {
    const args = { x, y, circulation, duration };
    if (at !== undefined) args.at = at;
    const op = { kind: 'vortex', x, y, circulation, duration, elapsed: 0 };
    return this._schedule('vortex', args, op, duration, true);
  }

  get eraseSupported() { return true; }

  // Drains ink away at a point: the opposite of a drop, by the same formula read backwards. Everything
  // inside radius goes to the centre and is gone, and the rest of the surface slides in to fill the
  // space, so the area lost is exactly the disc's.
  // With mode 'lift', only the ink goes: it's cut out at once, and the water and everything else stay put.
  erase({ x = 0, y = 0, radius = 10, duration = 1, mode = 'drain', at } = {}) {
    const args = { x, y, radius, duration, mode };
    if (at !== undefined) args.at = at;
    if (mode === 'lift') return this._schedule('erase', args, { kind: 'lift', x, y, radius }, 0, false);
    return this._schedule('erase', args, { kind: 'erase', x, y, radius, duration, elapsed: 0 }, duration, true);
  }

  // A breath of air: a smooth random flow over the whole bath that stretches ink without
  // changing its area. The same seed gives the same breath, and a fresh one is drawn otherwise.
  // strength was called speed until 2026-11-09 (row 62); saved sessions logged with speed still replay.
  air({ scale = 200, strength, octaves = 2, duration = 2, seed, at } = {}) {
    const speed = strength ?? arguments[0]?.speed ?? 50;
    if (seed === undefined || seed === null) seed = Math.floor(this.random() * 2 ** 31);
    const args = { scale, strength: speed, octaves, duration, seed };
    if (at !== undefined) args.at = at;
    const op = { kind: 'air', scale, speed, octaves: Math.max(1, Math.min(4, Math.round(octaves))), duration, seed, elapsed: 0 };
    return this._schedule('air', args, op, duration, true);
  }

  // The breath's velocity field. Ops are copied into saved states, so the field lives apart from them.
  _airField(op) {
    const tiled = this.tileOn;
    const off = tiled ? this.tileOffset : null;
    const key = `${op.seed}/${op.scale}/${op.speed}/${op.octaves}/${tiled ? `tiled${off}` : 'plain'}`;
    this._airs ??= new Map();
    let field = this._airs.get(key);
    if (!field) {
      // On a repeating tank the eddies tile the sheet: a whole number of them each way.
      const [wide, tall] = doubled(off);
      const W = this.width * wide, H = this.height * tall;
      const period = tiled ? [Math.max(1, Math.round(W / op.scale)), Math.max(1, Math.round(H / op.scale))] : null;
      const scale = tiled ? [W / period[0], H / period[1]] : op.scale;
      const copy = off === 'brick' ? [this.width / 2, this.height] : off === 'halfDrop' ? [this.width, this.height / 2] : null;
      field = makeAir({ seed: op.seed, scale, speed: op.speed, octaves: op.octaves, period, copy });
      this._airs.set(key, field);
    }
    return field;
  }

  shift({ dx = 0, dy = 0, duration = 1, at } = {}) {
    const args = { dx, dy, duration };
    if (at !== undefined) args.at = at;
    return this._schedule('shift', args, { kind: 'shift', dx, dy, duration, elapsed: 0 }, duration, true);
  }

  turn({ x = 0, y = 0, degrees = 90, duration = 1, at } = {}) {
    // A rotation can't repeat across the seams of a repeating tank.
    if (this.tileWanted ?? this.tileOn) throw new Error('A repeating tank can\'t be turned. Use shift, stir or air instead.');
    const args = { x, y, degrees, duration };
    if (at !== undefined) args.at = at;
    return this._schedule('turn', args, { kind: 'turn', x, y, degrees, duration, elapsed: 0 }, duration, true);
  }

  // ---- Simulation ------------------------------------------------------

  // A straight full rake starts past the tank's corners. On a repeating tank there's no such place: those
  // tines' copies are already inside, in the middle of the page, and come back in on new rows. So here
  // each tooth starts where its path crosses a seam, and travels one lap, ending where it began. Teeth
  // run as far apart as they would on a tank that doesn't repeat.
  _fullRakeLaps(lap, { teeth, offset, speed, D, waveAmp, waveLength, waveShape, width, overhang = 0, at }) {
    const { width: W, height: H } = this;
    const off = this.tileOffsetWanted ?? this.tileOffset;
    const c = lap.x / lap.length;
    const s = lap.y / lap.length;
    const across = Math.abs(s) * W + Math.abs(c) * H;
    const count = Math.max(1, Math.round((lap.gap * teeth) / across));
    const firstAt = at ?? this._now;
    const ops = [];
    // A lap along the tank's own sides (half-drop going across, brick going up or down) crosses the
    // tile a whole number of times in a straight line.
    const straight = Math.abs(lap.x) < 1e-9 || Math.abs(lap.y) < 1e-9;
    const parts = Math.round(lap.length / (Math.abs(lap.y) < 1e-9 ? W : H));
    const wrapped = (t, sideways) => {
      const x = c * t - s * sideways;
      const y = s * t + c * sideways;
      return [wrapX(x, y, W, H, off), wrapY(x, y, W, H, off)];
    };
    for (let k = 0; k < count; k++) {
      const sideways = ((((k + 0.5) * lap.gap) / count + offset) % lap.gap + lap.gap) % lap.gap - lap.gap / 2;
      // Walk along the path until it jumps across the seam it mostly runs at.
      const axis = Math.abs(c) >= Math.abs(s) ? 0 : 1;
      const size = axis ? H : W;
      let from = null;
      let last = wrapped(0, sideways);
      for (let t = 1; t <= lap.length && !from; t++) {
        const here = wrapped(t, sideways);
        if (Math.abs(here[axis] - last[axis]) > size / 2) from = here;
        last = here;
      }
      from ??= wrapped(0, sideways);
      if (straight) {
        // Each tile-width of the lap is its own tine, and they all go at once, as on a tank with no
        // offset. One long tine would sweep the tile's rows one after another.
        for (let p = 0; p < parts; p++) {
          const x = from[0] + c * size * p;
          const y = from[1] + s * size * p;
          const start = [wrapX(x, y, W, H, off) - c * overhang, wrapY(x, y, W, H, off) - s * overhang];
          const end = [start[0] + c * (size + 2 * overhang), start[1] + s * (size + 2 * overhang)];
          ops.push(this.rake({ from: start, to: end, offsets: [0], speed, D, waveAmp, waveLength, waveShape, width, at: ops.length ? firstAt : at }));
        }
        continue;
      }
      const to = [from[0] + lap.x, from[1] + lap.y];
      ops.push(this.rake({ from, to, offsets: [0], speed, D, waveAmp, waveLength, waveShape, width, at: k ? firstAt : at }));
    }
    const op = ops.at(-1);
    op.together = ops;
    return op;
  }

  // A small tine through the middle of every loop that isn't frozen, which pulls round dots into hearts.
  // above and below are how far it starts and ends from the middle, as a percentage of the way from
  // there to the loop's edge, so 100 is the edge. pull is its reach, as a percentage of the loop's radius.
  // Loops are found when this starts, so it works on ink still to land. Loops sharing a middle, like
  // the rings of a target, are one shape and get one tine. min and max limit it to loops of that radius.
  //
  // style 'bend' (the default) instead bends every loop that is already round (roundness, 4πA/P², at
  // least 0.95) into a heart of the same area and middle, over duration seconds, pointing the way
  // angle says. The rings of a target bend together and stay nested. variation (0 to 1) makes each
  // heart a little different. Odd shapes are left alone.
  hearts({ angle = 270, style = 'bend', variation = 0.3, above = 130, below = 130, pull = 25, min = 0, max = 1e6, speed = 200, duration = 1.5, seed, at } = {}) {
    if (!this.freezeSupported) throw new Error('This simulator can\'t find loops to rake yet.');
    // Logged, so a replay bends the same hearts whatever else has used the random sequence.
    const fixed = seed ?? Math.floor(this.random() * 2 ** 31);
    const args = { angle, style, variation, above, below, pull, min, max, speed, duration, seed: fixed };
    if (at !== undefined) args.at = at;
    return this._schedule('hearts', args, { kind: 'hearts', ...args, elapsed: 0 }, style === 'bend' ? duration : 0, true);
  }

  // The loops Heart strike's bend would change, grouped by shared middle, biggest first:
  // { cx, cy, r, loops }. Prints and frozen ink are left out, and so is anything not round enough.
  roundBodies({ min = 0, max = 1e6 } = {}) {
    const measured = [];
    for (const poly of this.polys) {
      if (poly.frozen || poly.group || isClearPoly(poly) || poly.n < 8) continue;
      const { xy, n } = poly;
      let twice = 0, cx = 0, cy = 0, perimeter = 0;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const cross = xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
        twice += cross;
        cx += (xy[k * 2] + xy[i * 2]) * cross;
        cy += (xy[k * 2 + 1] + xy[i * 2 + 1]) * cross;
        perimeter += Math.hypot(xy[i * 2] - xy[k * 2], xy[i * 2 + 1] - xy[k * 2 + 1]);
      }
      const area = Math.abs(twice) / 2;
      if (area < 1e-6 || (4 * Math.PI * area) / (perimeter * perimeter) < ROUND_ENOUGH) continue;
      measured.push({ poly, area, cx: cx / (3 * twice), cy: cy / (3 * twice), r: Math.sqrt(area / Math.PI) });
    }
    measured.sort((a, b) => b.area - a.area);
    const bodies = [];
    for (const m of measured) {
      const home = bodies.find((b) => Math.hypot(b.cx - m.cx, b.cy - m.cy) < 0.2 * b.r);
      if (home) home.loops.push(m);
      else bodies.push({ cx: m.cx, cy: m.cy, r: m.r, loops: [m] });
    }
    return bodies.filter(({ r }) => r >= min && r <= max);
  }

  // What each round loop becomes: its outline now and its heart, with the same points, so the bend
  // can move each point straight along its ray from the middle. { poly, from, to, n } per loop.
  heartBends({ angle = 270, variation = 0.3, min = 0, max = 1e6, seed = 1 } = {}) {
    const bends = [];
    const random = seeded(seed);
    for (const body of this.roundBodies({ min, max })) {
      // One set of proportions for the whole body, so its rings stay nested.
      const bodySeed = Math.floor(random() * 2 ** 31);
      // How much further out the heart reaches than the old outer loop, ray by ray, as a difference
      // of squared radii: what the ink beyond it is pushed by, so it makes room as a drop's growth does.
      const outer = body.loops[0];
      const outerHeart = heartOutline({ x: body.cx, y: body.cy, area: outer.area, angle: angle + 90, variation, random: seeded(bodySeed) });
      const reach = new Float64Array(PUSH_RAYS);
      const push = new Float64Array(PUSH_RAYS);
      for (let k = 0; k < PUSH_RAYS; k++) {
        const t = (2 * Math.PI * k) / PUSH_RAYS;
        const r0 = rayReach(outer.poly, body.cx, body.cy, Math.cos(t), Math.sin(t));
        const r1 = rayReach(outerHeart, body.cx, body.cy, Math.cos(t), Math.sin(t));
        reach[k] = r0;
        push[k] = Math.max(0, r1 * r1 - r0 * r0);
      }
      // x, y is where the body's middle has been pushed to by other hearts as they bend.
      const field = { cx: body.cx, cy: body.cy, x: body.cx, y: body.cy, reach, push };
      for (const { poly, area } of body.loops) {
        const heart = heartOutline({ x: body.cx, y: body.cy, area, angle: angle + 90, variation, random: seeded(bodySeed) });
        const from = new Float64Array(heart.n * 4);
        for (let i = 0; i < heart.n; i++) {
          const dx = heart.xy[i * 2] - body.cx;
          const dy = heart.xy[i * 2 + 1] - body.cy;
          const len = Math.hypot(dx, dy) || 1;
          const r = rayReach(poly, body.cx, body.cy, dx / len, dy / len);
          from[i * 2] = body.cx + (dx / len) * r;
          from[i * 2 + 1] = body.cy + (dy / len) * r;
        }
        bends.push({ poly, from, to: heart.xy, n: heart.n, field, pushes: poly === outer.poly });
      }
    }
    return bends;
  }

  // The line of each heart's tine, for what's on the tank now: { from, to, L, loops }.
  heartPaths({ angle = 270, above = 130, below = 130, pull = 25, min = 0, max = 1e6 } = {}) {
    const c = Math.cos(angle * DEG);
    const s = Math.sin(angle * DEG);
    const bodies = [];
    for (let p = 0; p < this.polys.length; p++) {
      const first = this.polys[p];
      const loops = [first];
      while (first.group && this.polys[p + 1]?.group === first.group) loops.push(this.polys[++p]);
      if (first.frozen || isClearPoly(first)) continue;
      let twice = 0, cx = 0, cy = 0;
      for (const { xy, n } of loops) {
        for (let i = 0, k = n - 1; i < n; k = i++) {
          const cross = xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
          twice += cross;
          cx += (xy[k * 2] + xy[i * 2]) * cross;
          cy += (xy[k * 2 + 1] + xy[i * 2 + 1]) * cross;
        }
      }
      if (Math.abs(twice) < 1e-6) continue;
      cx /= 3 * twice;
      cy /= 3 * twice;
      let back = 0, ahead = 0;
      for (const { xy, n } of loops) {
        for (let i = 0; i < n; i++) {
          const d = (xy[i * 2] - cx) * c + (xy[i * 2 + 1] - cy) * s;
          if (d < back) back = d;
          if (d > ahead) ahead = d;
        }
      }
      bodies.push({ cx, cy, back: -back, ahead, r: Math.sqrt(Math.abs(twice) / 2 / Math.PI), loops });
    }
    bodies.sort((a, b) => b.r - a.r);
    const kept = [];
    for (const b of bodies) {
      if (kept.some((o) => Math.hypot(o.cx - b.cx, o.cy - b.cy) < 0.2 * o.r)) continue;
      kept.push(b);
    }
    return kept.filter(({ r }) => r >= min && r <= max).map(({ cx, cy, back, ahead, r, loops }) => ({
      from: [cx - c * back * (above / 100), cy - s * back * (above / 100)],
      to: [cx + c * ahead * (below / 100), cy + s * ahead * (below / 100)],
      L: Math.max(0.25, (r * pull) / 100),
      loops,
    }));
  }

  // Each tine is an ordinary rake, except that only the hearts command itself is in the log.
  _startHearts(op) {
    if (op.style === 'bend') {
      op.bends = this.heartBends(op);
      for (const { poly, from, n } of op.bends) { poly.xy = Float64Array.from(from); poly.n = n; poly.shaping = true; }
      this.active.push(op);
      return;
    }
    const log = this.log;
    const live = this._live;
    this.log = [];
    this._live = true;
    for (const { from, to, L } of this.heartPaths(op)) {
      const rake = this.rake({ from, to, offsets: [0], speed: op.speed, D: 10, at: this.time });
      if (rake) rake.L = this.tileOn ? Math.min(L, Math.min(this.width, this.height) / 14) : L;
    }
    this.log = log;
    this._live = live;
  }

  // A rake across the whole tank: teeth spread evenly, travelling along angle
  // (0 is +x, 90 is +y, 180 is -x, 270 is -y). offset slides the teeth sideways in mm, wrapping at the edges.
  fullRake({ angle = 0, teeth = 10, offset = 0, speed = 200, D = 10, waveAmp = 0, waveLength = 100, waveShape = 'sine', width = 0, overhang, reach, ease = 0, at } = {}) {
    // How far the teeth start and end past the tank's edges. On a repeating tank anything past one
    // edge is raked again at the other, so there it defaults to none.
    overhang ??= (this.tileWanted ?? this.tileOn) ? 0 : 20;
    // On a repeating tank a slanted rake goes round in laps. See _fullRakeLaps.
    if (this.tileWanted ?? this.tileOn) {
      const lap = closedDirection(angle, this.width, this.height, this.tileOffsetWanted ?? this.tileOffset);
      const clean = Math.abs(lap.y) < 1e-9 ? lap.length === this.width : Math.abs(lap.x) < 1e-9 && lap.length === this.height;
      if (!clean) return this._fullRakeLaps(lap, { teeth, offset, speed, D, waveAmp, waveLength, waveShape, width, overhang, at });
      angle = lap.angle;
    }
    const c = Math.cos(angle * DEG);
    const s = Math.sin(angle * DEG);
    const along = (Math.abs(c) * this.width + Math.abs(s) * this.height) / 2 + overhang;
    const across = Math.abs(s) * this.width + Math.abs(c) * this.height;
    const spacing = across / teeth;
    // Teeth that slide off one edge come back in on the other, so the page stays covered.
    const wrap = (v) => ((v % across) + across) % across;
    const offsets = Array.from({ length: teeth }, (_, i) => wrap((i + 0.5) * spacing + offset) - across / 2);
    return this.rake({
      from: [-c * along, -s * along], to: [c * along, s * along],
      offsets, speed, D, waveAmp, waveLength, waveShape, width, reach, ease, at, fullSpan: true,
    });
  }

  // Two bars of teeth fastened together, the hind bar's teeth in the middle of the front bar's gaps and
  // gap behind it (Woolnough's Antique zigzag, Nos. 18-19; Peacock's double comb): two full rakes, the
  // second half a pitch over and starting gap / speed later, so with a weave its tines follow the
  // front ones' loops. Logged as the two rakes; follow it with settle().
  doubleComb({ angle = 0, teeth = 10, offset = 0, speed = 200, D = 10, waveAmp = 0, waveLength = 100, waveShape = 'sine', width = 0, overhang, ease = 0, gap = 25, at } = {}) {
    const c = Math.cos(angle * DEG), s = Math.sin(angle * DEG);
    const pitch = (Math.abs(s) * this.width + Math.abs(c) * this.height) / teeth;
    const start = at ?? this._now;
    const bar = { angle, teeth, speed, D, waveAmp, waveLength, waveShape, width, overhang, ease };
    const front = this.fullRake({ ...bar, offset: offset - pitch / 4, at });
    this.fullRake({ ...bar, offset: offset + pitch / 4, at: start + gap / speed });
    return front;
  }

  // Outline points past which fine detail starts to reduce.
  get detailBudget() { return this.pointBudget ?? DETAIL_BUDGET; }

  // With this false, ink only slows when moving towards a wall. Back-and-forth flow beside a wall
  // then walks the ink away from it, because the moves away are bigger than the moves towards.
  get evenWalls() { return false; }

  // Applies f(x, y, out) to every outline vertex and every landed drop's centre.
  _frozenEntries() {
    const ep = this._freezeEpoch ?? 0;
    const c = this._frozenEntriesCache;
    if (c && c.epoch === ep && c.empty) return c.entries;
    const key = `${ep}|${this.tileOn ? this.tileOffset ?? 'straight' : 'plain'}|${this.width}x${this.height}`;
    if (c?.key === key) return c.entries;
    const frozenPolys = this.polys.filter((p) => p.frozen && p.n >= 3);
    const entries = frozenPolys.length
      ? prepareFrozenPolys(frozenPolys, { tiled: this.tileOn, offset: this.tileOffset, W: this.width, H: this.height })
      : [];
    this._frozenEntriesCache = { key, epoch: ep, empty: entries.length === 0, entries };
    return entries;
  }

  _isPointFrozenPoly(x, y) {
    const entries = this._frozenEntries();
    if (!entries.length) return false;
    return isPointInFrozenEntries(x, y, entries, { tiled: this.tileOn, offset: this.tileOffset, W: this.width, H: this.height });
  }

  // Shared lightweight ~10mm 7-smooth obstacle context used by Classic (tools + drops) and Film (tools).
  // Wake overrides this to reuse its own 7mm _flowGrid and DST/FFT solver.
  _obstacleContext() {
    const frozenPolys = this.polys.filter((p) => p.frozen && p.n >= 3);
    if (!frozenPolys.length) return null;
    const tiled = Boolean(this.tileOn);
    const offset = tiled ? (this.tileOffset ?? null) : null;
    const walled = !tiled && Boolean(this.wallsOn);
    const key = `${this._freezeEpoch ?? 0}|${tiled}|${offset}|${walled}|${this.width}x${this.height}`;
    if (this._outlineObsCache?.key === key) return this._outlineObsCache;

    const W = this.width, H = this.height;
    const cell = 10;
    let nx, ny, gW, gH, x0, y0;
    if (tiled) {
      nx = offset === 'brick' ? 2 * smooth7(Math.max(4, Math.round(W / (2 * cell)))) : smooth7(Math.max(8, Math.round(W / cell)));
      ny = offset === 'halfDrop' ? 2 * smooth7(Math.max(4, Math.round(H / (2 * cell)))) : smooth7(Math.max(8, Math.round(H / cell)));
      gW = W; gH = H; x0 = -W / 2; y0 = -H / 2;
    } else {
      const margin = walled ? 0 : 120;
      gW = W + 2 * margin; gH = H + 2 * margin;
      nx = smooth7(Math.max(8, Math.round(gW / cell)));
      ny = smooth7(Math.max(8, Math.round(gH / cell)));
      x0 = -gW / 2; y0 = -gH / 2;
    }
    const hx = gW / nx, hy = gH / ny;
    const g = { nx, ny, hx, hy, x0, y0, W: gW, H: gH, tiled, offset, walled };

    let solveG, greenFn;
    if (tiled) {
      const wide = offset === 'halfDrop' ? 2 : 1;
      const tall = offset === 'brick' ? 2 : 1;
      const fx = nx * wide, fy = ny * tall;
      const fSize = fx * fy;
      const lambda = new Float64Array(fSize);
      for (let l = 0; l < fy; l++) {
        const ky = (2 * Math.PI * (l < fy / 2 ? l : l - fy)) / (gH * tall);
        for (let k = 0; k < fx; k++) {
          const kx = (2 * Math.PI * (k < fx / 2 ? k : k - fx)) / (gW * wide);
          lambda[l * fx + k] = kx * kx + ky * ky;
        }
      }
      const re = new Float64Array(fSize), im = new Float64Array(fSize);
      const invArea = 1 / fSize;
      solveG = (srcW) => {
        for (let l = 0; l < fy; l++) for (let k = 0; k < fx; k++) {
          re[l * fx + k] = srcW[tileCell(l, k, nx, ny, offset)];
        }
        im.fill(0);
        fft2(re, im, fx, fy, false);
        for (let q = 0; q < fSize; q++) {
          const lam = lambda[q];
          if (lam === 0) { re[q] = 0; im[q] = 0; } else { re[q] /= lam; im[q] = im[q] / lam; }
        }
        fft2(re, im, fx, fy, true);
        const out = new Float64Array(nx * ny);
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) out[j * nx + i] = re[j * fx + i] * invArea;
        return out;
      };
      re.fill(0); im.fill(0);
      re[0] = 1;
      if (offset === 'brick') re[ny * fx + (nx >> 1)] = 1;
      else if (offset === 'halfDrop') re[(ny >> 1) * fx + nx] = 1;
      fft2(re, im, fx, fy, false);
      for (let q = 0; q < fSize; q++) {
        const lam = lambda[q];
        if (lam === 0) { re[q] = 0; im[q] = 0; } else { re[q] /= lam; im[q] /= lam; }
      }
      fft2(re, im, fx, fy, true);
      for (let q = 0; q < fSize; q++) re[q] *= invArea;
      greenFn = greenPeriodicLookup(Float64Array.from(re), fx, fy);
    } else {
      const px = sinePlan(nx), py = sinePlan(ny);
      const lambda = new Float64Array(nx * ny);
      for (let l = 0; l < ny; l++) for (let k = 0; k < nx; k++) {
        lambda[l * nx + k] = (Math.PI * (k + 1) / gW) ** 2 + (Math.PI * (l + 1) / gH) ** 2;
      }
      const a = new Float64Array(nx * ny), hat = new Float64Array(nx * ny);
      solveG = (srcW) => {
        for (let y = 0; y < ny; y++) px.forward(srcW, y * nx, 1, a, y * nx, 1);
        for (let k = 0; k < nx; k++) py.forward(a, k, nx, hat, k, nx);
        for (let q = 0; q < nx * ny; q++) hat[q] /= lambda[q];
        for (let k = 0; k < nx; k++) py.inverse(hat, k, nx, a, k, nx);
        const psiOut = new Float64Array(nx * ny);
        for (let y = 0; y < ny; y++) px.inverse(a, y * nx, 1, psiOut, y * nx, 1);
        return psiOut;
      };
      const fx = 2 * nx, fy = 2 * ny;
      const re = new Float64Array(fx * fy), im = new Float64Array(fx * fy);
      for (let nyIdx = 1; nyIdx <= ny; nyIdx++) {
        for (let nxIdx = 1; nxIdx <= nx; nxIdx++) {
          const val = 1 / lambda[(nyIdx - 1) * nx + (nxIdx - 1)];
          const xs = nxIdx < nx ? [nxIdx, fx - nxIdx] : [nx];
          const ys = nyIdx < ny ? [nyIdx, fy - nyIdx] : [ny];
          for (const y of ys) for (const x of xs) re[y * fx + x] = val;
        }
      }
      fft2(re, im, fx, fy, true);
      const invArea = 1 / (fx * fy);
      for (let q = 0; q < re.length; q++) re[q] *= invArea;
      greenFn = greenWalledLookup(re, fx, fy);
    }

    const mask = rasterizeFrozenPolys(frozenPolys, { x0, y0, hx, hy, nx, ny, tiled, offset, W, H });
    const an = analyzeObstacleMask(mask, nx, ny, { tiled, offset, walled });
    const obs = buildObstacleSolver(an, greenFn, { maxDense: 2048 });
    this._outlineObsCache = { key, g, obs, solveG };
    return this._outlineObsCache;
  }

  _applyGridVelocityToOutlines(ux, uy, g) {
    const { nx, ny, hx, hy, x0, y0, tiled, offset } = g;
    let maxU = 0;
    for (let i = 0; i < ux.length; i++) {
      const sp = Math.hypot(ux[i], uy[i]);
      if (sp > maxU) maxU = sp;
    }
    if (!(maxU > 1e-9)) return;
    const hMin = Math.min(hx, hy);
    const nSub = Math.min(10, Math.max(1, Math.ceil(maxU / (0.35 * hMin))));
    const subDt = 1 / nSub;
    const mod = (a, n) => ((a % n) + n) % n;
    const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
    const prev = this._inObstacleCorr;
    this._inObstacleCorr = true;
    try {
      for (let s = 0; s < nSub; s++) {
        this._map((x, y, out) => {
          const rx = (x - x0) / hx - 0.5;
          const ry = (y - y0) / hy - 0.5;
          const fx = tiled ? rx : clamp(rx, 0, nx - 1.000001);
          const fy = tiled ? ry : clamp(ry, 0, ny - 1.000001);
          const i0 = Math.floor(fx), j0 = Math.floor(fy);
          const a = fx - i0, b = fy - j0;
          let q00, q10, q01, q11;
          if (tiled) {
            q00 = tileCell(j0, i0, nx, ny, offset);
            q10 = tileCell(j0, i0 + 1, nx, ny, offset);
            q01 = tileCell(j0 + 1, i0, nx, ny, offset);
            q11 = tileCell(j0 + 1, i0 + 1, nx, ny, offset);
          } else {
            const ci0 = mod(clamp(i0, 0, nx - 1), nx), ci1 = mod(clamp(i0 + 1, 0, nx - 1), nx);
            const cj0 = mod(clamp(j0, 0, ny - 1), ny), cj1 = mod(clamp(j0 + 1, 0, ny - 1), ny);
            q00 = cj0 * nx + ci0; q10 = cj0 * nx + ci1;
            q01 = cj1 * nx + ci0; q11 = cj1 * nx + ci1;
          }
          const w00 = (1 - a) * (1 - b), w10 = a * (1 - b), w01 = (1 - a) * b, w11 = a * b;
          out[0] = x + subDt * (ux[q00] * w00 + ux[q10] * w10 + ux[q01] * w01 + ux[q11] * w11);
          out[1] = y + subDt * (uy[q00] * w00 + uy[q10] * w10 + uy[q01] * w01 + uy[q11] * w11);
        }, { slowNearWalls: false });
      }
      const entries = this._frozenEntries();
      if (entries.length) pushOutOfFrozenPolys(this.polys, entries, { eps: 0.05 });
    } finally {
      this._inObstacleCorr = prev;
    }
  }

  _deflectToolGrid(evalDispFn) {
    const ctx = this._obstacleContext();
    if (!ctx || !ctx.obs || ctx.obs.m === 0) return;
    const { g, obs, solveG } = ctx;
    const { nx, ny, hx, hy, x0, y0, tiled, offset, walled } = g;
    const N = nx * ny;
    const uxTool = new Float64Array(N);
    const uyTool = new Float64Array(N);
    const corrUx = new Float64Array(N);
    const corrUy = new Float64Array(N);
    const tmp = [0, 0];
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const x = x0 + (i + 0.5) * hx;
        evalDispFn(x, y, tmp);
        const q = j * nx + i;
        uxTool[q] = tmp[0];
        uyTool[q] = tmp[1];
      }
    }
    computeToolCorrection({
      obs, uxTool, uyTool, applyGFn: solveG,
      nx, ny, hx, hy, tiled, offset, walled,
      outUx: corrUx, outUy: corrUy,
    });
    this._applyGridVelocityToOutlines(corrUx, corrUy, g);
  }

  get _shouldDeflectDrops() { return true; }

  // Drops that haven't landed yet are unaffected. With hard edges nothing crosses the walls.
  _map(f, { slowNearWalls = true, clamp = true } = {}) {
    const out = [0, 0];
    const walls = this.wallsOn && clamp;
    const hw = this.width / 2;
    const hh = this.height / 2;
    // Hard edges resist: ink slows as it nears a wall and compresses against it, rather
    // than being cut off there.
    const resist = walls && slowNearWalls;
    const band = Math.min(this.width, this.height) * 0.1;
    const apply = (x, y) => {
      f(x, y, out);
      if (resist) {
        const dx = out[0] - x;
        const dy = out[1] - y;
        const roomX = this.evenWalls ? hw - Math.abs(x) : dx > 0 ? hw - x : x + hw;
        const roomY = this.evenWalls ? hh - Math.abs(y) : dy > 0 ? hh - y : y + hh;
        if (roomX < band) out[0] = x + dx * Math.max(roomX, 0) / band;
        if (roomY < band) out[1] = y + dy * Math.max(roomY, 0) / band;
      }
      if (walls) {
        out[0] = Math.max(-hw, Math.min(hw, out[0]));
        out[1] = Math.max(-hh, Math.min(hh, out[1]));
      }
    };
    for (const poly of this.polys) {
      if (poly.frozen) continue;
      const { xy, n } = poly;
      for (let i = 0; i < n * 2; i += 2) {
        apply(xy[i], xy[i + 1]);
        xy[i] = out[0];
        xy[i + 1] = out[1];
      }
    }
    for (const op of this.sources) {
      if (op.poly?.frozen) continue;
      apply(op.x, op.y);
      op.x = out[0];
      op.y = out[1];
    }
    if (!this._inObstacleCorr && !this._skipMapDeflect && !this._inTineSweep && this._frozenEntries().length) {
      this._deflectToolGrid((x, y, res) => {
        f(x, y, res);
        res[0] -= x;
        res[1] -= y;
      });
    }
  }

  // Pushes everything away from [x, y, area] sources, all together in one pass.
  // Displacements are summed at the original point: applying them one after another
  // would knock a drop's centre off its own source and fling its ink outward.
  // With walls, mirror images in the nearest walls stop most flow through them, and a
  // uniform contraction removes the added area from the bare bath.
  // A push of `a` (as a share of the offset) stops at the ink's edge when the drop has a limit.
  _limitedPush(a, dx, dy, d2, limit) {
    if (!limit) return a;
    const d = Math.sqrt(d2);
    if (d > limit.farthest + PUSH_FADE * 5) return 0;
    const u = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) * PUSH_DIRECTIONS;
    const k = Math.floor(u);
    const t = u - k;
    const R = limit[k % PUSH_DIRECTIONS] * (1 - t) + limit[(k + 1) % PUSH_DIRECTIONS] * t;
    // Past the ink's edge is water, which carries no pressure.
    if (d > R) {
      const beyond = d - R;
      if (beyond > PUSH_FADE * 5) return 0;
      a *= Math.exp(-beyond / PUSH_FADE);
    }
    return a;
  }

  _pushApart(sources) {
    const hasObs = this._shouldDeflectDrops && this._frozenEntries().length > 0;
    const prevSkip = this._skipMapDeflect;
    if (hasObs) this._skipMapDeflect = true;
    try {
      this._pushApartRaw(sources);
    } finally {
      this._skipMapDeflect = prevSkip;
    }
    if (hasObs && sources.length) {
      const ctx = this._obstacleContext();
      if (ctx && ctx.obs && ctx.obs.m > 0) {
        const { g, obs, solveG } = ctx;
        const { nx, ny, hx, hy, x0, y0, tiled, offset, walled } = g;
        const sealed = obs.analysis.sealedFluidMask;
        const outside = [];
        for (const [cx, cy, s] of sources) {
          const ci = tiled ? ((Math.floor((cx - x0) / hx) % nx) + nx) % nx : Math.max(0, Math.min(nx - 1, Math.floor((cx - x0) / hx)));
          const cj = tiled ? ((Math.floor((cy - y0) / hy) % ny) + ny) % ny : Math.max(0, Math.min(ny - 1, Math.floor((cy - y0) / hy)));
          const q = tiled ? tileCell(cj, ci, nx, ny, offset) : cj * nx + ci;
          if (!sealed[q] && !obs.analysis.solidMask[q]) outside.push([cx, cy, s]);
        }
        if (outside.length) {
          const corrUx = new Float64Array(nx * ny);
          const corrUy = new Float64Array(nx * ny);
          computeDropObstacleCorrection({
            obs, sources: outside, applyGFn: solveG,
            x0, y0, nx, ny, hx, hy, W: this.width, H: this.height,
            tiled, offset, walled, outUx: corrUx, outUy: corrUy,
          });
          this._applyGridVelocityToOutlines(corrUx, corrUy, g);
        }
      } else {
        const entries = this._frozenEntries();
        if (entries.length) pushOutOfFrozenPolys(this.polys, entries, { eps: 0.05 });
      }
    }
  }

  _pushApartRaw(sources) {
    if (this.tileOn) {
      if (sources.length * this.vertexCount > 1.5e5 && !sources.some((s) => s[3])) {
        return this._pushFieldTiled(sources);
      }
      return pushApartTiled(this, sources);
    }
    const { width: W, height: H } = this;
    // Mirror images stop a push flowing through the walls, which only matters for a push that
    // doesn't fade. A spreading drop's images would hold its ink back from the wall like water
    // pressure, so it just meets the wall and flattens there.
    const fading = sources.some((src) => src[3]);
    const walled = this.wallsOn && !fading;
    const per = walled ? 4 : 1;
    const count = sources.length * per;
    const sx = new Float64Array(count);
    const sy = new Float64Array(count);
    const sa = new Float64Array(count);
    const limits = new Array(count); // where each push stops by direction, or nothing if it doesn't
    let total = 0;
    sources.forEach(([cx, cy, da, limit], k) => {
      const mx = cx >= 0 ? W - cx : -W - cx;
      const my = cy >= 0 ? H - cy : -H - cy;
      const spots = walled ? [[cx, cy], [mx, cy], [cx, my], [mx, my]] : [[cx, cy]];
      spots.forEach(([ix, iy], m) => {
        sx[k * per + m] = ix;
        sy[k * per + m] = iy;
        sa[k * per + m] = da;
        limits[k * per + m] = limit;
      });
      total += da;
    });
    // Open water gives way by itself, so a fading push needs no contraction.
    const scale = walled && !fading ? Math.sqrt((W * H) / (W * H + total)) : 1;
    if (!fading && count * this.vertexCount > this.fieldAbove) this._pushField(sx, sy, sa, count, scale);
    else {
      this._map((x0, y0, out) => {
        let x = x0;
        let y = y0;
        for (let i = 0; i < count; i++) {
          const dx = x0 - sx[i];
          const dy = y0 - sy[i];
          const d2 = dx * dx + dy * dy;
          if (d2 < 1e-12) continue;
          const s = sa[i];
          const raw = d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1;
          const a = this._limitedPush(raw, dx, dy, d2, limits[i]);
          if (!a) continue;
          x += dx * a;
          y += dy * a;
        }
        out[0] = x * scale;
        out[1] = y * scale;
      }, { slowNearWalls: !fading });
    }
  }

  // The same push for heavy scenes. A source's effect varies slowly far away, so far
  // effects are computed on a coarse grid and interpolated; only sources close to a
  // point are computed exactly. A smooth blend hides the join between the two.
  _pushField(sx, sy, sa, count, scale) {
    const cell = Math.max(this.width, this.height) / 40;
    const near = cell * 3;
    const inner = near / 2;
    const near2 = near * near;
    const inner2 = inner * inner;
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const poly of this.polys) {
      if (poly.frozen) continue;
      const { xy, n } = poly;
      for (let i = 0; i < n * 2; i += 2) {
        const x = xy[i], y = xy[i + 1];
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
        if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
    }
    for (const op of this.sources) {
      if (op.poly?.frozen) continue;
      if (op.x < bx0) bx0 = op.x; if (op.x > bx1) bx1 = op.x;
      if (op.y < by0) by0 = op.y; if (op.y > by1) by1 = op.y;
    }
    if (!Number.isFinite(bx0)) return;
    const x0 = Math.max(-this.width * 0.75, bx0 - cell);
    const y0 = Math.max(-this.height * 0.75, by0 - cell);
    const x1 = Math.min(this.width * 0.75, Math.max(x0 + cell, bx1 + cell));
    const y1 = Math.min(this.height * 0.75, Math.max(y0 + cell, by1 + cell));
    const cols = Math.ceil((x1 - x0) / cell) + 1;
    const rows = Math.ceil((y1 - y0) / cell) + 1;
    const blend = (d) => {
      if (d <= inner) return 1;
      if (d >= near) return 0;
      const u = (near - d) / (near - inner);
      return u * u * (3 - 2 * u);
    };
    const gridSize = cols * rows;
    const cache = this._pushGrid?.size >= gridSize ? this._pushGrid
      : (this._pushGrid = { size: gridSize, gx: new Float64Array(gridSize), gy: new Float64Array(gridSize) });
    const { gx, gy } = cache;
    for (let r = 0; r < rows; r++) {
      const py = y0 + r * cell;
      for (let c = 0; c < cols; c++) {
        const px = x0 + c * cell;
        let ux = 0;
        let uy = 0;
        for (let i = 0; i < count; i++) {
          const dx = px - sx[i];
          const dy = py - sy[i];
          const d2 = dx * dx + dy * dy;
          if (d2 <= inner2) continue;
          const w = d2 >= near2 ? 1 : 1 - blend(Math.sqrt(d2));
          const s = sa[i];
          const a = (d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1) * w;
          ux += dx * a;
          uy += dy * a;
        }
        gx[r * cols + c] = ux;
        gy[r * cols + c] = uy;
      }
    }
    // Buckets of nearby sources, each listed in every bucket its reach touches.
    const bw = Math.ceil((x1 - x0) / near) + 1;
    const bh = Math.ceil((y1 - y0) / near) + 1;
    const buckets = new Array(bw * bh);
    for (let i = 0; i < count; i++) {
      const bc = Math.floor((sx[i] - x0) / near);
      const br = Math.floor((sy[i] - y0) / near);
      if (br + 1 < 0 || br - 1 >= bh || bc + 1 < 0 || bc - 1 >= bw) continue;
      for (let r = Math.max(0, br - 1); r <= Math.min(bh - 1, br + 1); r++) {
        for (let c = Math.max(0, bc - 1); c <= Math.min(bw - 1, bc + 1); c++) {
          (buckets[r * bw + c] ??= []).push(i);
        }
      }
    }
    this._map((x, y, out) => {
      const fc = Math.max(0, Math.min(cols - 1.001, (x - x0) / cell));
      const fr = Math.max(0, Math.min(rows - 1.001, (y - y0) / cell));
      const c = Math.floor(fc);
      const r = Math.floor(fr);
      const tc = fc - c;
      const tr = fr - r;
      const i00 = r * cols + c;
      const i10 = i00 + 1;
      const i01 = i00 + cols;
      const i11 = i01 + 1;
      let nx = x + (gx[i00] * (1 - tc) + gx[i10] * tc) * (1 - tr) + (gx[i01] * (1 - tc) + gx[i11] * tc) * tr;
      let ny = y + (gy[i00] * (1 - tc) + gy[i10] * tc) * (1 - tr) + (gy[i01] * (1 - tc) + gy[i11] * tc) * tr;
      const bc = Math.floor((x - x0) / near);
      const br = Math.floor((y - y0) / near);
      const list = bc >= 0 && bc < bw && br >= 0 && br < bh ? buckets[br * bw + bc] : undefined;
      if (list) {
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          const dx = x - sx[i];
          const dy = y - sy[i];
          const d2 = dx * dx + dy * dy;
          if (d2 >= near2 || d2 < 1e-12) continue;
          const s = sa[i];
          const a = (d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1) * blend(Math.sqrt(d2));
          nx += dx * a;
          ny += dy * a;
        }
      }
      out[0] = nx * scale;
      out[1] = ny * scale;
    });
  }

  // Periodic torus counterpart to _pushField: smooth torus correction and far plane pushes are
  // tabulated on a tileCell-periodic coarse grid, while only nearby sources within `near` are summed
  // directly per vertex via periodic tileCell source buckets.
  _pushFieldTiled(sources) {
    const { width: W, height: H } = this;
    const offset = this.tileOffset ?? null;
    if (this._tileField?.offset !== offset || this._tileField?.W !== W || this._tileField?.H !== H) this._tileField = null;
    const field = this._tileField ??= makeTileField(W, H, offset);
    const cell = Math.max(W, H) / 48;
    let cols = Math.max(8, Math.round(W / cell));
    let rows = Math.max(8, Math.round(H / cell));
    if (offset === 'brick' && cols % 2) cols += 1;
    if (offset === 'halfDrop' && rows % 2) rows += 1;
    const hx = W / cols;
    const hy = H / rows;
    const near = Math.min(3 * Math.max(hx, hy), Math.min(W, H) / 4.2);
    const inner = near / 2;
    const near2 = near * near;
    const inner2 = inner * inner;
    const blend = (d) => {
      if (d <= inner) return 1;
      if (d >= near) return 0;
      const u = (near - d) / (near - inner);
      return u * u * (3 - 2 * u);
    };
    const count = sources.length;
    const sx = new Float64Array(count);
    const sy = new Float64Array(count);
    const sa = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      sx[i] = sources[i][0];
      sy[i] = sources[i][1];
      sa[i] = sources[i][2];
    }
    const gridSize = cols * rows;
    const cache = this._pushTileGrid?.size === gridSize ? this._pushTileGrid
      : (this._pushTileGrid = { size: gridSize, gx: new Float64Array(gridSize), gy: new Float64Array(gridSize) });
    const { gx, gy } = cache;
    const corr = [0, 0];
    for (let r = 0; r < rows; r++) {
      const py = -H / 2 + (r + 0.5) * hy;
      for (let c = 0; c < cols; c++) {
        const px = -W / 2 + (c + 0.5) * hx;
        let ux = 0, uy = 0;
        for (let i = 0; i < count; i++) {
          const dx = wrapX(px - sx[i], py - sy[i], W, H, offset);
          const dy = wrapY(px - sx[i], py - sy[i], W, H, offset);
          const d2 = dx * dx + dy * dy;
          field.correction(dx, dy, corr);
          const piS = Math.PI * sa[i];
          ux += piS * corr[0];
          uy += piS * corr[1];
          if (d2 > inner2) {
            const w = d2 >= near2 ? 1 : 1 - blend(Math.sqrt(d2));
            const a = (d2 + sa[i] > 0 ? Math.sqrt(1 + sa[i] / d2) - 1 : -1) * w;
            ux += dx * a;
            uy += dy * a;
          }
        }
        gx[r * cols + c] = ux;
        gy[r * cols + c] = uy;
      }
    }
    let bcols = Math.max(4, Math.floor(W / near));
    let brows = Math.max(4, Math.floor(H / near));
    if (offset === 'brick' && bcols % 2) bcols = Math.max(4, bcols - 1);
    if (offset === 'halfDrop' && brows % 2) brows = Math.max(4, brows - 1);
    const bhx = W / bcols;
    const bhy = H / brows;
    const buckets = new Array(bcols * brows);
    for (let i = 0; i < count; i++) {
      const b = tileCell(Math.floor((sy[i] + H / 2) / bhy), Math.floor((sx[i] + W / 2) / bhx), bcols, brows, offset);
      (buckets[b] ??= []).push(i);
    }
    this._map((x0, y0, out) => {
      const fx = (x0 + W / 2) / hx - 0.5;
      const fy = (y0 + H / 2) / hy - 0.5;
      const i0 = Math.floor(fx);
      const j0 = Math.floor(fy);
      const tx = fx - i0;
      const ty = fy - j0;
      const p00 = tileCell(j0, i0, cols, rows, offset);
      const p10 = tileCell(j0, i0 + 1, cols, rows, offset);
      const p01 = tileCell(j0 + 1, i0, cols, rows, offset);
      const p11 = tileCell(j0 + 1, i0 + 1, cols, rows, offset);
      let nx = x0 + (gx[p00] * (1 - tx) + gx[p10] * tx) * (1 - ty) + (gx[p01] * (1 - tx) + gx[p11] * tx) * ty;
      let ny = y0 + (gy[p00] * (1 - tx) + gy[p10] * tx) * (1 - ty) + (gy[p01] * (1 - tx) + gy[p11] * tx) * ty;
      const bc = Math.floor((x0 + W / 2) / bhx);
      const br = Math.floor((y0 + H / 2) / bhy);
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const list = buckets[tileCell(br + dr, bc + dc, bcols, brows, offset)];
          if (!list) continue;
          for (let k = 0; k < list.length; k++) {
            const i = list[k];
            const dx = wrapX(x0 - sx[i], y0 - sy[i], W, H, offset);
            const dy = wrapY(x0 - sx[i], y0 - sy[i], W, H, offset);
            const d2 = dx * dx + dy * dy;
            if (d2 >= near2 || d2 < 1e-12) continue;
            const s = sa[i];
            const a = (d2 + s > 0 ? Math.sqrt(1 + s / d2) - 1 : -1) * blend(Math.sqrt(d2));
            nx += dx * a;
            ny += dy * a;
          }
        }
      }
      out[0] = nx;
      out[1] = ny;
    }, { slowNearWalls: false, clamp: false });
  }

  // A coarse map of which parts of the tank hold ink.
  _inkGrid() {
    const { width: W, height: H } = this;
    const cell = Math.max(W, H) / 400;
    const cols = Math.ceil(W / cell);
    const rows = Math.ceil(H / cell);
    const inked = new Uint8Array(cols * rows);
    const crossings = Array.from({ length: rows }, () => []);
    for (const { xy, n } of this.polys) {
      let lo = rows;
      let hi = -1;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const y0 = (xy[j * 2 + 1] + H / 2) / cell - 0.5;
        const y1 = (xy[i * 2 + 1] + H / 2) / cell - 0.5;
        const from = Math.max(0, Math.ceil(Math.min(y0, y1)));
        const to = Math.min(rows - 1, Math.ceil(Math.max(y0, y1)) - 1);
        for (let r = from; r <= to; r++) {
          const t = (r - y0) / (y1 - y0);
          crossings[r].push((xy[j * 2] + (xy[i * 2] - xy[j * 2]) * t + W / 2) / cell - 0.5);
        }
        if (from <= to) {
          lo = Math.min(lo, from);
          hi = Math.max(hi, to);
        }
      }
      for (let r = lo; r <= hi; r++) {
        const c = crossings[r].sort((a, b) => a - b);
        for (let k = 0; k + 1 < c.length; k += 2) {
          const end = Math.min(cols - 1, Math.floor(c[k + 1]));
          for (let col = Math.max(0, Math.ceil(c[k])); col <= end; col++) inked[r * cols + col] = 1;
        }
        c.length = 0;
      }
    }
    return { inked, cell, cols, rows };
  }

  // Looks just outside a drop's edge to see how much of it faces open water.
  _updateExposure(op, grid) {
    const { inked, cell, cols, rows } = grid;
    // A drop about to land has no outline yet, so look around its landing spot instead.
    const ring = () => Float64Array.from({ length: 32 }, (_, i) => {
      const a = (Math.floor(i / 2) / 16) * 2 * Math.PI;
      return i % 2 ? op.y + 2 * cell * Math.sin(a) : op.x + 2 * cell * Math.cos(a);
    });
    const { xy, n } = op.poly ?? { xy: ring(), n: 16 };
    const step = Math.max(1, Math.floor(n / 32));
    let open = 0;
    let samples = 0;
    for (let i = 0; i < n; i += step) {
      const dx = xy[i * 2] - op.x;
      const dy = xy[i * 2 + 1] - op.y;
      const d = Math.hypot(dx, dy) || 1;
      const ux = dx / d;
      const uy = dy / d;
      const col = Math.round((xy[i * 2] + ux * cell + this.width / 2) / cell - 0.5);
      const row = Math.round((xy[i * 2 + 1] + uy * cell + this.height / 2) / cell - 0.5);
      const inside = col >= 0 && col < cols && row >= 0 && row < rows;
      const isOpen = inside ? !inked[row * cols + col] : !this.wallsOn;
      samples++;
      if (isOpen) open++;
    }
    // Smoothed, because one odd reading could otherwise end a drop's growth for good.
    const reading = open / samples;
    // It can only fall: a drop that has met ink doesn't start spreading again when a neighbour
    // gets pushed away, which would have drops shoving each other back and forth for ever.
    op.exposure = op.poly ? Math.min(op.exposure, op.exposure * 0.8 + reading * 0.2) : reading;
    this._inkRays(op, grid);
  }

  // How far solid ink extends from a spot in each direction. Ink can't compress, so a drop's
  // push has to carry through it and only stop at water. Eased over time, because the map's
  // cells would otherwise make the push's edge flicker from one reading to the next.
  _inkRays(op, { inked, cell, cols, rows }) {
    const first = !op.rays;
    op.rays ??= new Float64Array(PUSH_DIRECTIONS);
    for (let i = 0; i < PUSH_DIRECTIONS; i++) {
      const a = (i / PUSH_DIRECTIONS) * 2 * Math.PI;
      let d = 0;
      for (;;) {
        const col = Math.round((op.x + Math.cos(a) * (d + cell) + this.width / 2) / cell - 0.5);
        const row = Math.round((op.y + Math.sin(a) * (d + cell) + this.height / 2) / cell - 0.5);
        if (col < 0 || col >= cols || row < 0 || row >= rows || !inked[row * cols + col]) break;
        d += cell;
      }
      op.rays[i] = first ? d + cell : op.rays[i] + (d + cell - op.rays[i]) * 0.3;
    }
  }

  // Where this drop's push stops in each direction: its own outline, exactly, or further if
  // solid ink carries the push on.
  _pushLimits(op) {
    const limits = new Float64Array(PUSH_DIRECTIONS);
    if (op.poly) {
      const { xy, n } = op.poly;
      for (let i = 0; i < n; i++) {
        const dx = xy[i * 2] - op.x;
        const dy = xy[i * 2 + 1] - op.y;
        const k = Math.round((Math.atan2(dy, dx) / (2 * Math.PI) + 1) * PUSH_DIRECTIONS) % PUSH_DIRECTIONS;
        limits[k] = Math.max(limits[k], Math.hypot(dx, dy));
      }
      // A small outline can leave directions with no point in them.
      for (let pass = 0; pass < 2; pass++) {
        for (let k = 0; k < PUSH_DIRECTIONS; k++) {
          if (!limits[k]) limits[k] = limits[(k + PUSH_DIRECTIONS - 1) % PUSH_DIRECTIONS] || limits[(k + 1) % PUSH_DIRECTIONS];
        }
      }
    } else limits.fill(Math.sqrt(op.grown));
    let farthest = 0;
    for (let k = 0; k < PUSH_DIRECTIONS; k++) {
      if (op.rays) limits[k] = Math.max(limits[k], Math.min(op.rays[k], limits[k] + PUSH_THROUGH_INK));
      farthest = Math.max(farthest, limits[k]);
    }
    limits.farthest = farthest;
    return limits;
  }

  _advanceOpenWaterDrop(op, dt) {
    if (!op.poly || this.tick % 3 === 0) {
      if (this._exposureTick !== this.tick) {
        this._grid = this._inkGrid();
        this._exposureTick = this.tick;
      }
      this._updateExposure(op, this._grid);
    }
    const limit = op.maxArea * op.spreading;
    // Against ink a drop gets a share of its spread: with gall, its pressure's margin over the ink.
    const floor = op.open === undefined ? limit * AGAINST_INK_SHARE : Math.max(op.maxArea, limit * Math.min(1, op.open));
    const rate = 1 - Math.exp(-op.dispersion * dt);
    // A drop always reaches its floor; past that, only the edge facing water draws it on.
    const da = Math.max(floor - op.grown, (limit - op.grown) * op.exposure, 0) * rate;
    op.grown += da;
    op.owed += da;
    op.elapsed += dt;
    const resting = op.exposure < NO_WATER_LEFT || limit - op.grown < GROWTH_DONE * op.maxArea
      || op.elapsed > op.growTime * SPREAD_TIME_LIMIT;
    const done = resting && floor - op.grown < GROWTH_DONE * op.maxArea;
    if (op.poly && !done && op.owed < Math.sqrt(op.grown)) return false;
    if (op.owed > 0) {
      this.growth.push([op.x, op.y, op.owed, this._pushLimits(op)]);
      if (!op.poly) this.landing.push([op, Math.sqrt(op.owed)]);
      op.owed = 0;
    }
    return done;
  }

  _advanceDrop(op, dt) {
    if (this.openWaterOn && op.dispersion !== Infinity) return this._advanceOpenWaterDrop(op, dt);
    op.elapsed += dt;
    const frac = op.dispersion === Infinity || op.elapsed >= op.growTime
      ? 1 : 1 - Math.exp(-op.dispersion * op.elapsed);
    const target = this._stillArea(op) * frac;
    const da = target - op.grown;
    // Late growth is tiny, and every update moves every point in the tank, so save it
    // up until the edge would visibly move (about half a millimetre).
    if (op.poly && frac < 1 && da < Math.sqrt(op.grown) * 1) return false;
    op.grown = target;
    if (da <= 0) return frac >= 1;
    this.growth.push([op.x, op.y, da]);
    if (!op.poly) this.landing.push([op, Math.sqrt(da)]);
    this._feedHosts(op, Math.PI * da);
    return frac >= 1;
  }

  // Applies this tick's drop growth in one pass, then creates any newly landed ink.
  _flushGrowth() {
    if (this.growth.length) this._pushApart(this.growth);
    this.growth = [];
    for (const [op, r] of this.landing) {
      const n = op.clear ? 16 : 48; // holes are many and small; refining adds points where they grow
      const xy = new Float64Array(n * 4);
      for (let i = 0; i < n; i++) {
        xy[i * 2] = op.x + r * Math.cos((i / n) * 2 * Math.PI);
        xy[i * 2 + 1] = op.y + r * Math.sin((i / n) * 2 * Math.PI);
      }
      op.poly = { xy, n, color: op.color, shimmer: op.shimmer };
      if (op.clear) {
        op.poly.clear = true;
        op.poly.hole = true;
        if (op.stormontHole) op.poly.stormont = true;
      } else if (op.pressure !== undefined) {
        op.poly.gall = op.pressure;
      }
      if (op.cell) op.poly.cell = true;
      this._insertPoly(op);
    }
    this.landing = [];
  }

  // Moves one tine from (bx,by) to (ex,ey).
  // Modified from /stylus-deformation in pst-marble.pro, copyright Aubrey Jaffer, LPPL 1.3c: translated
  // to JavaScript, applied tick by tick, with a limited reach, and measured across a repeating tank's
  // seams. NOTICE lists the conditions on reusing this function.
  // The tank's points bucketed on a grid of `cell` mm, so a tine visits only those near it (the
  // research assistant's F3: every tine substep used to visit every point in the tank). Built once
  // per rake tick; `drift` bounds how far any point has moved since, and queries widen by it.
  _nearIndex(cell) {
    const polys = this.polys.filter((p) => !p.frozen && p.n);
    let total = 0;
    for (const { n } of polys) total += n;
    if (this.tileOn) {
      const W = this.width, H = this.height, off = this.tileOffset;
      let cols = Math.max(2, Math.min(512, Math.round(W / cell)));
      let rows = Math.max(2, Math.min(512, Math.round(H / cell)));
      if (off === 'brick') cols = Math.max(2, 2 * Math.round(cols / 2));
      if (off === 'halfDrop') rows = Math.max(2, 2 * Math.round(rows / 2));
      const hx = W / cols, hy = H / rows;
      const at = (x, y) => tileCell(Math.floor((y + H / 2) / hy), Math.floor((x + W / 2) / hx), cols, rows, off);
      const count = cols * rows;
      const start = new Int32Array(count + 1);
      for (const { xy, n } of polys) for (let i = 0; i < n * 2; i += 2) start[at(xy[i], xy[i + 1]) + 1]++;
      for (let b = 0; b < count; b++) start[b + 1] += start[b];
      const fill = start.slice(0, count);
      const which = new Int32Array(total), vertex = new Int32Array(total);
      polys.forEach(({ xy, n }, p) => {
        for (let i = 0; i < n; i++) { const b = at(xy[i * 2], xy[i * 2 + 1]); which[fill[b]] = p; vertex[fill[b]++] = i; }
      });
      return {
        tiled: true, tileOffset: off, W, H, hx, hy, seen: new Int32Array(count), stamp: 0,
        polys, cell, cols, rows, start, which, vertex, drift: 0,
        sizes: polys.map((p) => p.n), xys: polys.map((p) => p.xy), count: this.polys.length,
      };
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const { xy, n } of polys) {
      for (let i = 0; i < n * 2; i += 2) {
        const x = xy[i], y = xy[i + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
    if (!polys.length) { x0 = y0 = 0; x1 = y1 = 0; }
    const cols = Math.max(1, Math.min(2048, Math.ceil((x1 - x0) / cell) + 1));
    const rows = Math.max(1, Math.min(2048, Math.ceil((y1 - y0) / cell) + 1));
    const at = (x, y) => Math.min(rows - 1, Math.max(0, Math.floor((y - y0) / cell))) * cols + Math.min(cols - 1, Math.max(0, Math.floor((x - x0) / cell)));
    const start = new Int32Array(cols * rows + 1);
    for (const { xy, n } of polys) for (let i = 0; i < n * 2; i += 2) start[at(xy[i], xy[i + 1]) + 1]++;
    for (let b = 0; b < cols * rows; b++) start[b + 1] += start[b];
    const fill = start.slice(0, cols * rows);
    const which = new Int32Array(total), vertex = new Int32Array(total);
    polys.forEach(({ xy, n }, p) => {
      for (let i = 0; i < n; i++) { const b = at(xy[i * 2], xy[i * 2 + 1]); which[fill[b]] = p; vertex[fill[b]++] = i; }
    });
    return { tiled: false, polys, cell, x0, y0, cols, rows, start, which, vertex, drift: 0, sizes: polys.map((p) => p.n), xys: polys.map((p) => p.xy), count: this.polys.length };
  }

  // _map over only the points within (x0, y0)–(x1, y1), for a map that leaves every point outside
  // it where it is: the same result as _map, since the wall rules only move points that moved.
  _mapNear(f, x0, y0, x1, y1, cell, slot = '_near') {
    let idx = this[slot];
    let stale = !idx || idx.count !== this.polys.length || idx.drift > idx.cell
      || idx.tiled !== this.tileOn || (idx.tiled && idx.tileOffset !== this.tileOffset);
    if (!stale) {
      let k = 0;
      const ip = idx.polys, isz = idx.sizes, ixy = idx.xys;
      for (let p = 0; p < this.polys.length; p++) {
        const poly = this.polys[p];
        if (poly.frozen || !poly.n) continue;
        if (k >= ip.length || ip[k] !== poly || isz[k] !== poly.n || ixy[k] !== poly.xy) { stale = true; break; }
        k++;
      }
      if (k !== ip.length) stale = true;
    }
    if (stale) idx = this[slot] = this._nearIndex(cell);
    const out = [0, 0];
    const walls = this.wallsOn;
    const hw = this.width / 2, hh = this.height / 2;
    const band = Math.min(this.width, this.height) * 0.1;
    const apply = (x, y) => {
      f(x, y, out);
      if (walls) {
        const dx = out[0] - x, dy = out[1] - y;
        const roomX = this.evenWalls ? hw - Math.abs(x) : dx > 0 ? hw - x : x + hw;
        const roomY = this.evenWalls ? hh - Math.abs(y) : dy > 0 ? hh - y : y + hh;
        if (roomX < band) out[0] = x + dx * Math.max(roomX, 0) / band;
        if (roomY < band) out[1] = y + dy * Math.max(roomY, 0) / band;
        out[0] = Math.max(-hw, Math.min(hw, out[0]));
        out[1] = Math.max(-hh, Math.min(hh, out[1]));
      }
    };
    const grow = idx.drift + 1e-6;
    let moved = 0;
    const visitBucket = (b) => {
      for (let e = idx.start[b]; e < idx.start[b + 1]; e++) {
        const xy = idx.xys[idx.which[e]];
        const i = idx.vertex[e] * 2;
        const x = xy[i], y = xy[i + 1];
        apply(x, y);
        const d = Math.max(Math.abs(out[0] - x), Math.abs(out[1] - y));
        if (d > moved) moved = d;
        xy[i] = out[0];
        xy[i + 1] = out[1];
      }
    };
    if (idx.tiled) {
      const { W, H, hx, hy, cols, rows, tileOffset: off, seen } = idx;
      const c0 = Math.floor((x0 - grow + W / 2) / hx);
      const c1 = Math.floor((x1 + grow + W / 2) / hx);
      const r0 = Math.floor((y0 - grow + H / 2) / hy);
      const r1 = Math.floor((y1 + grow + H / 2) / hy);
      const stamp = ++idx.stamp;
      if (r1 - r0 + 1 >= rows && c1 - c0 + 1 >= cols) {
        for (let b = 0, end = cols * rows; b < end; b++) visitBucket(b);
      } else {
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            const b = tileCell(r, c, cols, rows, off);
            if (seen[b] === stamp) continue;
            seen[b] = stamp;
            visitBucket(b);
          }
        }
      }
    } else {
      const c0 = Math.max(0, Math.floor((x0 - grow - idx.x0) / idx.cell)), c1 = Math.min(idx.cols - 1, Math.floor((x1 + grow - idx.x0) / idx.cell));
      const r0 = Math.max(0, Math.floor((y0 - grow - idx.y0) / idx.cell)), r1 = Math.min(idx.rows - 1, Math.floor((y1 + grow - idx.y0) / idx.cell));
      for (let r = r0; r <= r1; r++) {
        for (let b = r * idx.cols + c0, end = r * idx.cols + c1; b <= end; b++) visitBucket(b);
      }
    }
    idx.drift += moved;
    if (slot === '_near' && this._nearBody) this._nearBody.drift += moved;
    else if (slot === '_nearBody' && this._near) this._near.drift += moved;
    for (const op of this.sources) {
      if (op.poly?.frozen) continue;
      apply(op.x, op.y);
      op.x = out[0];
      op.y = out[1];
    }
    if (!this._inObstacleCorr && !this._skipMapDeflect && !this._inTineSweep && this._frozenEntries().length) {
      this._deflectToolGrid((x, y, res) => {
        f(x, y, res);
        res[0] -= x;
        res[1] -= y;
      });
    }
  }

  _tine(bx0, by0, ex0, ey0, L) {
    const len = Math.hypot(ex0 - bx0, ey0 - by0);
    if (len < 1e-9) return;
    const rpts = Math.ceil(len / L);
    const tU = len / rpts;
    const nx = (ex0 - bx0) / len;
    const ny = (ey0 - by0) / len;
    const reach = 6 * L + tU;
    const reach2 = reach ** 2;
    const tiled = this.tileOn;
    const off = this.tileOffset;
    const { width: W, height: H } = this;
    // Simulators with their own _map (Wake feeds its flow from it) keep theirs; Marble uses
    // spatial-hashed _mapNear across open, wallsOn, and tileOn (modulo [W, H] via tileCell).
    // Unwrap profile.js wrapper so ?profile=1 keeps _mapNear enabled on Classic and Film.
    const map = (this._map?._orig ?? this._map) !== Marble.prototype._map ? (fn) => this._map(fn)
      : (fn, x0, y0, x1, y1) => this._mapNear(fn, x0 - reach, y0 - reach, x1 + reach, y1 + reach, Math.max(4, reach * 0.5));
    for (let k = 0; k < rpts; k++) {
      const bx = bx0 + nx * tU * k;
      const by = by0 + ny * tU * k;
      const ex = bx + nx * tU;
      const ey = by + ny * tU;
      map((px, py, out) => {
        out[0] = px;
        out[1] = py;
        // On a repeating tank the tine pulls from its nearest image.
        const dxB = tiled ? wrapX(bx - px, by - py, W, H, off) : bx - px;
        const dyB = tiled ? wrapY(bx - px, by - py, W, H, off) : by - py;
        const r2 = dxB * dxB + dyB * dyB;
        if (r2 > reach2 || r2 < 1e-18) return;
        const r = Math.sqrt(r2);
        const dxE = dxB + (ex - bx);
        const dyE = dyB + (ey - by);
        const s = Math.max(Math.hypot(dxE, dyE), 1e-9);
        const txB = dxB * nx + dyB * ny;
        const txE = dxE * nx + dyE * ny;
        const ty = dxB * ny - dyB * nx;
        const denR = Math.exp(r / L) * r * L * 2;
        const denS = Math.exp(s / L) * s * L * 2;
        const inx = ((r * L - ty * ty) * tU) / denR + ((s * L - ty * ty) * tU) / denS;
        const iny = (txB * ty * tU) / denR + (txE * ty * tU) / denS;
        out[0] = px + inx * nx + iny * ny;
        out[1] = py + inx * ny - iny * nx;
      }, Math.min(bx, ex), Math.min(by, ey), Math.max(bx, ex), Math.max(by, ey));
    }
  }

  // How far a tine's pull may reach, as a share of the gap to the next tine, when a rake doesn't say
  // (#60: a rule of the simulator, not a tool setting). Past about 1 the teeth move the sheet as one
  // paddle. Straight full combs past this reach switch to the comb shear (see _combAuto).
  get reachShare() { return REACH_SHARE; }

  // Simulators whose tines drive a flow of their own (Grid ink) keep their tines.
  get combShearSupported() { return true; }

  // A straight full rake's comb shear, chosen by the engine, never asked for. A tine's drag reaches about
  // L₀ = speed·D²/ν (Jaffer's stylus). While that is under reach × the gap between tines (ρ ≤ 1) the
  // tines pull as styluses, exactly as before. Past it the stylus field can only move the sheet as one
  // (its orbits are closed: off-line drag is O(L), so summed tines saturate at arches of about half the
  // gap), yet real fine combs make tall cusped nonpareil arches. There the comb moves ink by Lu's
  // kernel: EMPIRICAL, not derived. Lu et al. 2012 give α and λ no physical dependence. λ is
  // COMB_SHARPNESS × the gap; α is set so the arch stands h = gap × (COMB_ARCH_AT_SWITCH +
  // (COMB_ARCH_MOST − COMB_ARCH_AT_SWITCH)(1 − e^(1 − ρ))), the stylus comb's own arch at the switch
  // rising towards COMB_ARCH_MOST for very fine, fast or thick tines (researcher's proposal,
  // research/2026-11-09-f1-review.md). COMB_ARCH_MOST is provisional until calibrated on the 1826
  // sheet; a drag kernel derived from the physics (a 1/d tail) is a research item ("B").
  // The switch reads the bath's viscosity, which the viscosity study (#36) finds 10-60× too high at
  // ν = 1000; at a realistic ν (~100) real nonpareil combs (1-2 mm pins at moderate speed) cross it on
  // their own, as marblers see. Until #36 lands the Nonpareil example uses fat, fast tines instead,
  // and its D and speed should come back down when it does.
  // combArch = { arch, falloff } on a tank (tests only) puts Lu's kernel on any straight full rake
  // with those values, for before-and-after comparisons.
  _combAuto(segs, offs, waveAmp, width, L0, reach) {
    const test = this.combArch;
    if (test) return this._combShearFor(segs, offs, waveAmp, width, test.arch, test.falloff);
    const unit = this._combShearFor(segs, offs, waveAmp, width, 1, undefined);
    if (!unit) return null;
    const rho = L0 / (Math.max(0.05, reach) * unit.s);
    if (!(rho > 1)) return null;
    const { atSwitch, most, sharpness } = this.combCalibration;
    const share = atSwitch + (most - atSwitch) * (1 - Math.exp(1 - rho));
    // The composed height is in proportion to α.
    const shape = this._combShearFor(segs, offs, waveAmp, width, 1, sharpness * unit.s);
    return this._combShearFor(segs, offs, waveAmp, width, (share * unit.s) / shape.height, sharpness * unit.s);
  }

  // A fine comb's calibration (see _combAuto), per simulator (#59: tools may carry physics rules,
  // tuned per simulator; never a user setting): the arch at the switch and at most, as shares of the
  // gap between tines, and Lu's falloff λ as a share of it. Provisional: most = 1.5 read by eye off the
  // 1826 sheet and confirmed by the researcher's fit of 11 arches (median 1.5-1.6, range 1.2-2.2; tips
  // give λ/gap 0.13-0.27, so 0.15), research/2026-11-09-f1-review.md.
  get combCalibration() { return { atSwitch: COMB_ARCH_AT_SWITCH, most: COMB_ARCH_MOST, sharpness: COMB_SHARPNESS }; }

  // Lu et al. 2012's comb (Eq. 1, p. 3): one tine moves a point at distance d from its line along
  // the stroke by f(d) = α·λ/(d + λ). A comb is every tine's stroke composed; the shifts add, as they
  // depend only on d. Only for a straight full rake with evenly spaced point tines; anything else (a
  // path, a weave, wide tines, one tine) keeps _tine.
  // Lu's cheaper rigid comb keeps only the nearest tine, which puts a kink halfway between tines (a
  // pointed arch back); the full sum is smooth there. Summed over an endless comb it grows without
  // bound, so each pair of tines (one each side) is counted from its value halfway, which converges.
  // The mean over a pitch is taken away, so the comb carries no net ink along the tank, as in a tank
  // with end walls (the paper's plane has none). Arches then stand h = G(0) above the lines halfway
  // between tines, a little under Lu's nearest-tine α·(s/2)/(s/2 + λ).
  _combShearFor(segs, offs, waveAmp, width, arch, falloff) {
    if (!this.combShearSupported || segs.length !== 1 || waveAmp || width > 0 || offs.length < 2) return null;
    const sorted = [...offs].sort((a, b) => a - b);
    const s = sorted[1] - sorted[0];
    if (!(s > 0)) return null;
    for (let k = 2; k < sorted.length; k++) if (Math.abs(sorted[k] - sorted[k - 1] - s) > s * 1e-6) return null;
    const alpha = arch;
    const lambda = Math.max(falloff ?? COMB_SHARPNESS * s, 1e-3);
    const sh = { alpha, lambda, s, phase: ((sorted[0] % s) + s) % s };
    // G(d) for d from 0 to s/2 (d is the distance to the nearest tine) is f(d) + rest(d); rest is smooth,
    // so it comes from a table. Its terms fall off as 1/k³.
    const f = (x) => (alpha * lambda) / (x + lambda);
    const M = COMB_TABLE;
    const rest = new Float64Array(M + 1);
    // combNearestTine (tests only): Lu's cheaper rigid comb, the nearest tine alone, for comparison.
    for (let i = 0; i <= M && !this.combNearestTine; i++) {
      const d = (i / M) * (s / 2);
      let sum = f(s - d) - 2 * f(s / 2);
      for (let k = 1; k <= COMB_TERMS; k++) sum += f(d + k * s) + f(s - d + k * s) - 2 * f(s / 2 + k * s);
      rest[i] = sum;
    }
    sh.rest = rest;
    // The mean of G over half a pitch: f's in closed form, rest's by the trapezoid rule.
    let restMean = (rest[0] + rest[M]) / 2;
    for (let i = 1; i < M; i++) restMean += rest[i];
    restMean /= M;
    sh.mean = ((2 * alpha * lambda) / s) * Math.log(1 + s / (2 * lambda)) + restMean;
    sh.height = f(0) + rest[0] - (f(s / 2) + rest[M]);
    sh.most = Math.max(f(0) + rest[0] - sh.mean, sh.mean - f(s / 2) - rest[M]);
    // The shift comes in over a ramp of length w centred on the comb line. It must be over 1.5 times
    // the largest shift for the ramp to be undone exactly (see _combShear); 3 times keeps the passing
    // squeeze to at most half.
    sh.w = Math.max(3 * sh.most, s);
    // The teeth span this band across the stroke (with margin for off-tank end-caps); past it nothing needs refining.
    sh.span = [sorted[0] - 2 * s, sorted[sorted.length - 1] + 2 * s];
    return sh;
  }

  // The comb's shift for a point at distance d across the comb (from the stroke's line).
  _combShift(sh, d) {
    const m = (((d - sh.phase) % sh.s) + sh.s) % sh.s;
    const near = Math.min(m, sh.s - m);
    const u = (near / (sh.s / 2)) * COMB_TABLE;
    const i = Math.min(COMB_TABLE - 1, Math.floor(u));
    const rest = sh.rest[i] + (sh.rest[i + 1] - sh.rest[i]) * (u - i);
    return (sh.alpha * sh.lambda) / (near + sh.lambda) + rest - sh.mean;
  }

  // Where the comb shear's line is when the rake has gone dist along its path. The line runs
  // pad = w/2 + most further at each end than the teeth do, so that it starts where nothing has
  // moved yet and ends where everything has moved all of its shift, however short the overhang.
  _combLine(op, dist) {
    const pad = op.shear.w / 2 + op.shear.most;
    return -pad + (dist * (op.total + 2 * pad)) / op.total;
  }

  // Moves the comb from dist d0 to d1 along its path. A point whose start (before this comb) was a0
  // along the stroke sits at a0 + Δ·g((F − a0)/w + ½), F the line (_combLine), g a smoothstep, so it
  // has moved all of Δ once the line is w/2 past it. Each tick undoes the ramp at F0 by Newton (the
  // slope is ≥ ½) and applies it at F1, so the stroke's total is exactly the comb's shift whatever the
  // ticks.
  // On a repeating tank a point the comb has passed can wrap round onto one it hasn't reached, so
  // where a point started can't be told from where it is. There the whole sheet shears together as
  // the comb goes (Δ·g(d/total)): a shear along the stroke, the same in every tile, with no seam.
  _combShear(op, d0, d1) {
    const sh = op.shear;
    const g = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
    const { ax, ay, bx, by, len } = op.segs[0];
    const mx = (bx - ax) / len, my = (by - ay) / len;
    const [nx, ny] = op.perp;
    if (sh.whole) {
      const p0 = g(d0 / op.total), p1 = g(d1 / op.total);
      if (!sh.lined) {
        this._combBudget(op);
        this._combRefine(op, -Infinity, Infinity, (a, D) => D * (1 - p1));
      } else if (this.active.length > 1) {
        this._combRefine(op, -Infinity, Infinity, (a, D) => D * (1 - p1));
      }
      this._map((px, py, out) => {
        const move = this._combShift(sh, (px - ax) * nx + (py - ay) * ny) * (p1 - p0);
        out[0] = px + mx * move;
        out[1] = py + my * move;
      });
      return;
    }
    const F0 = this._combLine(op, d0), F1 = this._combLine(op, d1);
    const { w } = sh;
    // First, a point on every line the comb will make a tip or back on, all along the stroke, before
    // anything else can use up the room left under the point limit.
    if (!sh.lined) this._combBudget(op);
    const lo = F0 - w / 2 - sh.most - 1e-9;
    const hi = F1 + w / 2 + sh.most + 1e-9;
    const dg = (u) => (u <= 0 || u >= 1 ? 0 : 6 * u * (1 - u));
    // Where a point at a, with shift D, was before this comb (the ramp at F0 undone).
    const start = (a, D) => {
      let a0 = a - D * g((F0 - a) / w + 0.5);
      for (let it = 0; it < 8; it++) {
        const u = (F0 - a0) / w + 0.5;
        const f = a0 + D * g(u) - a;
        if (Math.abs(f) < 1e-10) break;
        a0 -= f / (1 - (D * dg(u)) / w);
      }
      return a0;
    };
    // What the comb has still to move a point: all of D less what the ramp at F0 has given it.
    this._combRefine(op, lo, hi + w, (a, D) => D * (1 - g((F0 - start(a, D)) / w + 0.5)));
    this._map((px, py, out) => {
      out[0] = px;
      out[1] = py;
      const rx = px - ax, ry = py - ay;
      const a = rx * mx + ry * my;
      if (a < lo || a > hi) return;
      const D = this._combShift(sh, rx * nx + ry * ny);
      const a0 = start(a, D);
      const move = a0 + D * g((F1 - a0) / w + 0.5) - a;
      out[0] = px + mx * move;
      out[1] = py + my * move;
    });
  }

  // While a comb shear runs, where a point (x, y) lies: 2 where the shear is still to move it, or has
  // refined it ahead of the line, or on a tine line or halfway between two (an arch's tip or back,
  // put there before the stroke); 1 where the comb has been;
  // 0 elsewhere. Null when no comb shear is running.
  // Simplifying keeps every point marked 2: ahead of the line they look straight (the shear hasn't
  // reached them yet), and simplifying one point after another can take a cusp for a straight run
  // when the last point kept is far down a flank. Where the comb has been it simplifies as it would
  // with no detail budget, which would otherwise flatten the arches' backs; _compact thins at rest.
  // The thin-ink cut (Ilse's Ribbon cut setting) leaves both alone while the comb runs: an arch's tip
  // is a needle under THINNEST wide, and cutting it tangles the tip. Once the comb stops it cuts as
  // before, whenever another tool moves ink.
  _combBands() {
    const bands = [];
    for (const op of this.active) {
      const sh = op.kind === 'rake' && op.shear;
      if (!sh) continue;
      const { ax, ay, bx, by, len } = op.segs[0];
      const mx = (bx - ax) / len, my = (by - ay) / len;
      const [nx, ny] = op.perp;
      const F = this._combLine(op, op.dist);
      if (sh.whole) bands.push([ax, ay, mx, my, nx, ny, -Infinity, Infinity, sh]);
      else bands.push([ax, ay, mx, my, nx, ny, F - sh.w / 2 - sh.most, F + (3 * sh.w) / 2 + sh.most, sh]);
    }
    if (!bands.length) return null;
    return (x, y) => {
      let where = 0;
      for (const [ax, ay, mx, my, nx, ny, lo, hi, sh] of bands) {
        const d = (x - ax) * nx + (y - ay) * ny;
        const h = sh.s / 2;
        if (Math.abs(d - (sh.phase + Math.round((d - sh.phase) / h) * h)) < 1e-9 * sh.s) return 2;
        const a = (x - ax) * mx + (y - ay) * my;
        if (a > hi) continue;
        if (a >= lo) return 2;
        where = 1;
      }
      return where;
    };
  }

  // Point spacing where the comb is (F2): edges near the comb line are split so that, where the
  // comb will put them, no piece is longer than an eighth of the pitch, and every edge that crosses
  // a tine line gets a point on it, which the shear keeps on the line: the arch's tip.
  // Inside the comb's band this ignores the detail budget, though not maxVertices.
  // The comb's first tick: a point on every line it will make a tip or back on, all along the stroke,
  // before anything else can use up the room under the point limit; then the spacing between them.
  // pitch/8 where it fits; otherwise as fine as the room left allows, the same everywhere, so a
  // ground of many fine stripes gets even, coarser arches from wall to wall instead of fine ones
  // that stop where the points run out. The points a spacing needs are counted, not estimated: the
  // same pass, over the whole stroke, with every point where the comb will put it.
  _combBudget(op) {
    const sh = op.shear;
    sh.lined = true;
    this._combRefinePass(op, -Infinity, Infinity, () => 0, true);
    let total = 0;
    for (const poly of this.polys) total += poly.n;
    const room = COMB_ROOM * this.maxVertices - total;
    const all = (a, D) => D;
    const need = (lim) => { sh.lim = lim; return this._combRefinePass(op, -Infinity, Infinity, all, false, true); };
    const fine = sh.s / 8;
    if (need(fine) <= room) { sh.lim = fine; return; }
    if (room <= 0) { sh.lim = Infinity; return; }
    let lo = fine, hi = fine;
    while (need(hi) > room && hi < 1e4) hi *= 2;
    for (let k = 0; k < 12; k++) { const mid = Math.sqrt(lo * hi); if (need(mid) > room) lo = mid; else hi = mid; }
    sh.lim = hi;
  }

  _combRefine(op, lo, hi, remaining) {
    // Near the point limit the lines come first: a tip or back left without its point is lost.
    this._combRefinePass(op, lo, hi, remaining, true);
    this._combRefinePass(op, lo, hi, remaining, false);
  }

  // With count, only says how many points it would add.
  _combRefinePass(op, lo, hi, remaining, linesOnly, count = false) {
    const sh = op.shear;
    const { ax: ox, ay: oy, bx, by, len } = op.segs[0];
    const mx = (bx - ox) / len, my = (by - oy) / len;
    const [nx, ny] = op.perp;
    const lim = sh.lim ?? sh.s / 8;
    const { s, phase } = sh;
    let total = 0;
    for (const poly of this.polys) total += poly.n;
    let room = count ? Infinity : this.maxVertices - total;
    let counted = 0;
    const extra = [];
    const run = new Float64Array(COMB_SAMPLES + 1);
    const ts = [];
    for (const poly of this.polys) {
      if (room <= 0) { this.capped = true; break; }
      if (poly.frozen) continue;
      const { xy, n } = poly;
      let out = null;
      let wr = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const pax = xy[i * 2], pay = xy[i * 2 + 1], pbx = xy[j * 2], pby = xy[j * 2 + 1];
        const aa = (pax - ox) * mx + (pay - oy) * my, ab = (pbx - ox) * mx + (pby - oy) * my;
        let cuts = null;
        const da = (pax - ox) * nx + (pay - oy) * ny, db = (pbx - ox) * nx + (pby - oy) * ny;
        if (room > 0 && Math.max(aa, ab) >= lo && Math.min(aa, ab) <= hi && Math.max(da, db) >= sh.span[0] && Math.min(da, db) <= sh.span[1]) {
          // The tine lines this edge crosses, and the lines halfway between them (the shift has a
          // kink there too: the arch's back), as fractions along it.
          ts.length = 0;
          if (Math.abs(db - da) > 1e-12) {
            const h = s / 2;
            const k0 = Math.ceil((Math.min(da, db) - phase) / h), k1 = Math.floor((Math.max(da, db) - phase) / h);
            for (let k = k0; k <= k1 && ts.length < 4096; k++) {
              const t = (phase + k * h - da) / (db - da);
              if (t > 1e-6 && t < 1 - 1e-6) ts.push(t);
            }
          }
          if (ts.length > 1) ts.sort((a, b) => a - b);
          ts.push(1);
          let t0 = 0;
          for (let ti = 0; ti < ts.length; ti++) {
            const t1 = ts[ti];
            if (!linesOnly) {
              // The piece's length where the comb will put it, along the curve it will make.
              const d0 = da + (db - da) * t0, a0 = aa + (ab - aa) * t0;
              let px0 = a0 + remaining(a0, this._combShift(sh, d0));
              let py0 = d0;
              run[0] = 0;
              for (let k = 1; k <= COMB_SAMPLES; k++) {
                const tk = t0 + ((t1 - t0) * k) / COMB_SAMPLES;
                const dk = da + (db - da) * tk, ak = aa + (ab - aa) * tk;
                const x = ak + remaining(ak, this._combShift(sh, dk));
                run[k] = run[k - 1] + Math.hypot(x - px0, dk - py0);
                px0 = x;
                py0 = dk;
              }
              const length = run[COMB_SAMPLES];
              const parts = length <= 1.5 * lim ? 1 : Math.min(4096, Math.ceil(length / lim));
              for (let k = 1, q = 0; k < parts; k++) {
                const want = (length * k) / parts;
                while (run[q + 1] < want) q++;
                const f = (want - run[q]) / Math.max(1e-12, run[q + 1] - run[q]);
                (cuts ??= []).push(t0 + ((t1 - t0) * (q + f)) / COMB_SAMPLES);
              }
            }
            if (t1 < 1) (cuts ??= []).push(t1);
            t0 = t1;
          }
          if (cuts && cuts.length > room) cuts = null;
        }
        if (count) { counted += cuts?.length ?? 0; continue; }
        if (cuts && !out) {
          out = new Float64Array(n * 4 + 128);
          out.set(xy.subarray(0, i * 2 + 2));
          wr = i * 2 + 2;
        } else if (out) {
          if (wr + 2 + (cuts?.length ?? 0) * 2 > out.length) { const big = new Float64Array((wr + (cuts?.length ?? 0) * 2) * 2 + 64); big.set(out.subarray(0, wr)); out = big; }
          out[wr++] = pax;
          out[wr++] = pay;
        }
        if (cuts) {
          if (wr + cuts.length * 2 > out.length) { const big = new Float64Array((wr + cuts.length * 2) * 2 + 64); big.set(out.subarray(0, wr)); out = big; }
          for (const t of cuts) { out[wr++] = pax + (pbx - pax) * t; out[wr++] = pay + (pby - pay) * t; }
          room -= cuts.length;
        }
      }
      if (out) extra.push([poly, out, wr / 2]);
    }
    if (count) return counted;
    let added = 0;
    for (const [poly, out, m] of extra) { added += m - poly.n; poly.xy = out; poly.n = m; }
    return added;
  }

  // Evaluates the unit-speed incompressible tine-body velocity field from streamfunction
  // psi = y * F_body(r). When L > 0 (stylus pull active), F_body is screened by (1 - e^(-r/L))
  // so F_total = e^(-r/L) + F_body <= 1 everywhere and never traps a bubble ahead of the tip.
  _evalTineBodyVel(rx, ry, nx, ny, a2, near, far, L, out) {
    const r2 = rx * rx + ry * ry;
    if (r2 >= far * far) { out[0] = 0; out[1] = 0; return false; }
    const along = nx * rx + ny * ry;
    const across = ny * rx - nx * ry;
    const s = r2 + a2;
    const r = Math.sqrt(r2);
    const fade = r <= near ? 1 : (far - r) / (far - near);
    const dfade = r <= near ? 0 : -1 / (far - near);
    let F, dF;
    if (L > 0) {
      if (r < 1e-9) { out[0] = 0; out[1] = 0; return false; }
      const eL = Math.exp(-r / L);
      const wL = -Math.expm1(-r / L);
      const base = (TINE_SLIP * a2) / s;
      const dBase = base * (-2 * r / s);
      const dw = eL / L;
      F = base * wL * fade;
      dF = (dBase * wL + base * dw) * fade + base * wL * dfade;
    } else {
      const base = (TINE_SLIP * a2) / s;
      const dBase = base * (-2 * r / s);
      F = base * fade;
      dF = dBase * fade + base * dfade;
    }
    let vAlong, vAcross;
    if (r < 1e-9) {
      vAlong = F;
      vAcross = 0;
    } else {
      const invR = 1 / r;
      const dFr = dF * invR;
      vAlong = F + across * across * dFr;
      vAcross = -along * across * dFr;
    }
    out[0] = vAlong * nx + vAcross * ny;
    out[1] = vAlong * ny - vAcross * nx;
    return true;
  }

  // A tine that takes up space: ink ahead of it bulges aside and closes up behind it, by the
  // flow around a moving cylinder of radius a.
  _tineBody(bx, by, ex, ey, a, L = 0) {
    const len = Math.hypot(ex - bx, ey - by);
    if (len < 1e-9) return;
    const steps = Math.max(1, Math.ceil(len / a));
    const ds = len / steps;
    const nx = (ex - bx) / len;
    const ny = (ey - by) / len;
    const a2 = a * a;
    const near = a * 6;
    const far = a * 12;
    const tiled = this.tileOn;
    const off = this.tileOffset;
    const { width: W, height: H } = this;
    const map = (this._map?._orig ?? this._map) !== Marble.prototype._map
      ? (fn) => this._map(fn)
      : (fn, x0, y0, x1, y1) => this._mapNear(fn, x0 - far, y0 - far, x1 + far, y1 + far, Math.max(4, far), '_nearBody');
    const v1 = [0, 0], v2 = [0, 0];
    for (let k = 0; k < steps; k++) {
      const cx = bx + nx * ds * (k + 0.5);
      const cy = by + ny * ds * (k + 0.5);
      map((px, py, out) => {
        out[0] = px;
        out[1] = py;
        const rx = tiled ? wrapX(px - cx, py - cy, W, H, off) : px - cx;
        const ry = tiled ? wrapY(px - cx, py - cy, W, H, off) : py - cy;
        if (!this._evalTineBodyVel(rx, ry, nx, ny, a2, near, far, L, v1)) return;
        const mx = px + 0.5 * ds * v1[0];
        const my = py + 0.5 * ds * v1[1];
        const rx2 = tiled ? wrapX(mx - cx, my - cy, W, H, off) : mx - cx;
        const ry2 = tiled ? wrapY(mx - cx, my - cy, W, H, off) : my - cy;
        if (this._evalTineBodyVel(rx2, ry2, nx, ny, a2, near, far, L, v2)) {
          out[0] = px + ds * v2[0];
          out[1] = py + ds * v2[1];
        } else {
          out[0] = px + ds * v1[0];
          out[1] = py + ds * v1[1];
        }
      }, cx, cy, cx, cy);
    }
  }

  _rakePoint(op, dist, offset) {
    let along = 0;
    let weave = 0;
    if (op.waveAmp) {
      const turns = dist / op.waveLength;
      const [a, across] = (WEAVE_SHAPES[op.waveShape] ?? WEAVE_SHAPES.sine)(turns - Math.floor(turns));
      along = a * op.waveLength;
      weave = op.waveAmp * across;
    }
    const at = dist + along;
    let seg = op.segs[op.segs.length - 1];
    for (const s of op.segs) { if (at <= s.start + s.len) { seg = s; break; } }
    const t = (at - seg.start) / seg.len;
    return [
      seg.ax + (seg.bx - seg.ax) * t + op.perp[0] * (offset + weave),
      seg.ay + (seg.by - seg.ay) * t + op.perp[1] * (offset + weave),
    ];
  }

  // How far an easing comb has gone after t seconds: its speed rises smoothly (smoothstep) over the
  // first ease seconds and falls the same way over the last, so it covers its path in total/speed +
  // ease seconds. A ramp covers speed x ease / 2.
  _easedDistance(op, t) {
    const { total, speed, ease: e } = op;
    const T = total / speed + e;
    const ramp = (u) => u * u * u - (u * u * u * u) / 2; // ∫₀ᵘ (3x² − 2x³) dx
    if (t <= 0) return 0;
    if (t >= T) return total;
    if (t < e) return speed * e * ramp(t / e);
    if (t > T - e) return total - speed * e * ramp((T - t) / e);
    return (speed * e) / 2 + speed * (t - e);
  }

  _advanceRake(op, dt) {
    this._near = null; // the tines' point indices live for this tick only
    this._nearBody = null;
    let next;
    if (op.ease > 0) {
      op.elapsed = (op.elapsed ?? 0) + dt;
      next = Math.min(this._easedDistance(op, op.elapsed), op.total);
    } else next = Math.min(op.dist + op.speed * dt, op.total);
    if (op.shear) {
      this._combShear(op, op.dist, next);
      op.dist = next;
      return next >= op.total;
    }
    const prevSweep = this._inTineSweep;
    this._inTineSweep = true;
    // A weave is a curve, so it needs short straight pieces however fast the rake goes.
    const pieces = op.waveAmp ? Math.max(1, Math.ceil(((next - op.dist) * WEAVE_POINTS) / op.waveLength)) : 1;
    const hasPull = op.width / 2 <= op.L;
    const allSegs = this._frozenEntries().length ? [] : null;
    try {
      for (let k = 0; k < pieces; k++) {
        const from = op.dist + ((next - op.dist) * k) / pieces;
        const to = op.dist + ((next - op.dist) * (k + 1)) / pieces;
        for (const off of op.offs) {
          const [bx, by] = this._rakePoint(op, from, off);
          const [ex, ey] = this._rakePoint(op, to, off);
          if (allSegs) allSegs.push([bx, by, ex, ey]);
          // A tine wider than its drag has only its body: the drag's core would catch ink at the
          // centre line and carry it the whole way.
          if (hasPull) this._tine(bx, by, ex, ey, op.L);
          if (op.width) this._tineBody(bx, by, ex, ey, op.width / 2, hasPull ? op.L : 0);
        }
      }
    } finally {
      this._inTineSweep = prevSweep;
    }
    this._near = null;
    this._nearBody = null;
    if (allSegs && allSegs.length && !this._skipRakeDeflect) {
      const a = op.width / 2;
      const tiled = this.tileOn, off = this.tileOffset, W = this.width, H = this.height;
      const farBody = a * 12, nearBody = a * 6, a2 = a * a, bodyL = hasPull ? op.L : 0;
      const bVel = [0, 0];
      this._deflectToolGrid((px, py, out) => {
        let x = px, y = py;
        for (let sIdx = 0; sIdx < allSegs.length; sIdx++) {
          const [bx0, by0, ex0, ey0] = allSegs[sIdx];
          const len = Math.hypot(ex0 - bx0, ey0 - by0);
          if (len < 1e-9) continue;
          const nx = (ex0 - bx0) / len, ny = (ey0 - by0) / len;
          if (hasPull) {
            const rpts = Math.max(1, Math.ceil(len / op.L));
            const tU = len / rpts;
            const reach2 = (6 * op.L + tU) * (6 * op.L + tU);
            for (let k = 0; k < rpts; k++) {
              const bx = bx0 + nx * tU * k, by = by0 + ny * tU * k;
              const ex = bx + nx * tU, ey = by + ny * tU;
              const dxB = tiled ? wrapX(bx - x, by - y, W, H, off) : bx - x;
              const dyB = tiled ? wrapY(bx - x, by - y, W, H, off) : by - y;
              const r2 = dxB * dxB + dyB * dyB;
              if (r2 > reach2 || r2 < 1e-18) continue;
              const r = Math.sqrt(r2);
              const dxE = dxB + (ex - bx), dyE = dyB + (ey - by);
              const s = Math.max(Math.hypot(dxE, dyE), 1e-9);
              const txB = dxB * nx + dyB * ny, txE = dxE * nx + dyE * ny;
              const ty = dxB * ny - dyB * nx;
              const denR = Math.exp(r / op.L) * r * op.L * 2;
              const denS = Math.exp(s / op.L) * s * op.L * 2;
              const inx = ((r * op.L - ty * ty) * tU) / denR + ((s * op.L - ty * ty) * tU) / denS;
              const iny = (txB * ty * tU) / denR + (txE * ty * tU) / denS;
              x += inx * nx + iny * ny;
              y += inx * ny - iny * nx;
            }
          }
          if (op.width > 0) {
            const steps = Math.max(1, Math.ceil(len / a));
            const ds = len / steps;
            for (let k = 0; k < steps; k++) {
              const cx = bx0 + nx * ds * (k + 0.5), cy = by0 + ny * ds * (k + 0.5);
              const rx = tiled ? wrapX(x - cx, y - cy, W, H, off) : x - cx;
              const ry = tiled ? wrapY(x - cx, y - cy, W, H, off) : y - cy;
              if (this._evalTineBodyVel(rx, ry, nx, ny, a2, nearBody, farBody, bodyL, bVel)) {
                x += ds * bVel[0];
                y += ds * bVel[1];
              }
            }
          }
        }
        out[0] = x - px;
        out[1] = y - py;
      });
    }
    op.dist = next;
    return next >= op.total;
  }

  // Smooth 0..1 progress of a timed process over this tick: returns [before, after].
  _ramp(op, dt) {
    const ease = (u) => u * u * (3 - 2 * u);
    const before = ease(Math.min(op.elapsed / op.duration, 1));
    op.elapsed += dt;
    return [before, ease(Math.min(op.elapsed / op.duration, 1))];
  }

  _rotateAbout(cx, cy, x, y, angle, out) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const dx = x - cx;
    const dy = y - cy;
    out[0] = cx + dx * c - dy * s;
    out[1] = cy + dx * s + dy * c;
  }

  _advanceTimed(op, dt) {
    const [p0, p1] = op.kind === 'vortex' ? [0, 0] : this._ramp(op, dt);
    const dp = p1 - p0;
    switch (op.kind) {
      case 'jiggle': {
        const { nx, ny, offset, period } = op;
        const k = (2 * Math.PI) / period;
        const across = op.amplitude * dp;
        const along = op.compression * dp;
        this._map((x, y, out) => {
          const w = Math.sin(k * (x * nx + y * ny + offset));
          out[0] = x + w * (-ny * across + nx * along);
          out[1] = y + w * (nx * across + ny * along);
        });
        break;
      }
      case 'wriggle': {
        const k = (2 * Math.PI) / op.period;
        const da = op.degrees * DEG * dp;
        const dr = op.radial * dp;
        if (this.tileOn) {
          // On a tile the twist repeats through a periodic flow; the in-and-out part doesn't repeat and is left out.
          swirlTiled(this, op.x, op.y, (rho, out) => { out[0] = Math.sin(k * rho); out[1] = k * Math.cos(k * rho); return out; }, { cache: op, scale: da });
          break;
        }
        this._map((x, y, out) => {
          const dx = x - op.x;
          const dy = y - op.y;
          const rho = Math.hypot(dx, dy);
          const w = Math.sin(k * rho);
          this._rotateAbout(op.x, op.y, x, y, da * w, out);
          if (dr !== 0 && rho > 1e-6) {
            const grow = (rho + dr * Math.cos(k * rho)) / rho;
            out[0] = op.x + (out[0] - op.x) * grow;
            out[1] = op.y + (out[1] - op.y) * grow;
          }
        });
        break;
      }
      case 'stir': {
        const dth = op.degrees * DEG * dp;
        if (this.tileOn) {
          swirlTiled(this, op.x, op.y, (rho, out) => {
            let a = 0, slope = 0;
            for (const r of op.radii) {
              const R = Math.abs(r);
              const e = Math.sign(r) * Math.exp((-Math.abs(rho - R) * op.Linv) / R);
              a += e;
              slope += e * (-Math.sign(rho - R) * op.Linv) / R;
            }
            out[0] = a;
            out[1] = slope;
            return out;
          }, { cache: op, scale: dth });
          break;
        }
        this._map((x, y, out) => {
          const rho = Math.hypot(x - op.x, y - op.y);
          let a = 0;
          for (const r of op.radii) {
            const R = Math.abs(r);
            a += Math.sign(r) * Math.exp((-Math.abs(rho - R) * op.Linv) / R);
          }
          this._rotateAbout(op.x, op.y, x, y, a * dth, out);
        });
        break;
      }
      case 'vortex': {
        op.elapsed += dt;
        const nu4t = 4 * this.viscosity * op.elapsed;
        const gamma = op.circulation / (2 * Math.PI);
        if (this.tileOn) {
          swirlTiled(this, op.x, op.y, (rho, out) => {
            const r2 = rho * rho;
            if (r2 < 1e-9) { out[0] = (gamma / nu4t) * dt; out[1] = 0; return out; }
            const e = Math.exp(-r2 / nu4t);
            const omega = (gamma / r2) * (1 - e);
            out[0] = omega * dt;
            // d omega / d rho
            out[1] = ((-2 * gamma / (r2 * rho)) * (1 - e) + (gamma / r2) * e * (2 * rho / nu4t)) * dt;
            return out;
          });
          break;
        }
        this._map((x, y, out) => {
          const dx = x - op.x;
          const dy = y - op.y;
          const r2 = dx * dx + dy * dy;
          if (r2 < 1e-9) { out[0] = x; out[1] = y; return; }
          const omega = (gamma / r2) * (1 - Math.exp(-r2 / nu4t));
          this._rotateAbout(op.x, op.y, x, y, omega * dt, out);
        });
        break;
      }
      case 'air': {
        // The breath blows for its duration, easing in and out, carrying ink along the flow.
        const span = op.duration * dp;
        if (span <= 0) break;
        const { velocity } = this._airField(op);
        const u = [0, 0];
        this._map((x, y, out) => {
          velocity(x, y, u);
          const mx = x + (u[0] * span) / 2;
          const my = y + (u[1] * span) / 2;
          velocity(mx, my, u);
          out[0] = x + u[0] * span;
          out[1] = y + u[1] * span;
        });
        break;
      }
      case 'fit': {
        // Only ink in a band along each wall moves, and everything further in stays exactly
        // where it is. Depth d past the band's start becomes d / (1 + c d), and because two
        // of those in a row just add their c, the steps of the animation combine exactly.
        const fold = (v, half, c) => {
          const depth = Math.abs(v) - (half - op.band);
          if (depth <= 0 || !c) return v;
          return Math.sign(v) * (half - op.band + depth / (1 + c * depth));
        };
        this._skipMapDeflect = true;
        try {
          this._map((x, y, out) => {
            out[0] = fold(x, this.width / 2, op.cx * dp);
            out[1] = fold(y, this.height / 2, op.cy * dp);
          }, { slowNearWalls: false, clamp: false });
        } finally {
          this._skipMapDeflect = false;
        }
        break;
      }
      case 'erase': {
        const s = -op.radius * op.radius * dp;
        this._skipMapDeflect = true;
        try {
          if (this.tileOn) pushApartTiled(this, [[op.x, op.y, s]]);
          else {
            this._map((x, y, out) => {
              const dx = x - op.x;
              const dy = y - op.y;
              const d2 = dx * dx + dy * dy;
              const a = d2 + s > 0 ? Math.sqrt(1 + s / d2) : 0;
              out[0] = op.x + dx * a;
              out[1] = op.y + dy * a;
            }, { slowNearWalls: false, clamp: false });
          }
        } finally {
          this._skipMapDeflect = false;
        }
        if (op.elapsed >= op.duration) this._dropCollapsed();
        break;
      }
      case 'shift': {
        const dx = op.dx * dp;
        const dy = op.dy * dp;
        this._map((x, y, out) => { out[0] = x + dx; out[1] = y + dy; });
        break;
      }
      case 'turn': {
        const a = op.degrees * DEG * dp;
        this._map((x, y, out) => this._rotateAbout(op.x, op.y, x, y, a, out));
        break;
      }
    }
    return op.elapsed >= op.duration;
  }

  // Whether any of an edge might show. Both its ends can be outside with its middle across the tank,
  // as on a long straight band, so this goes by the box around it.
  _edgeInView(ax, ay, bx, by) {
    if (this.tileOn) return true; // every point shows somewhere
    const mx = this.width / 2 + this.width * 0.1;
    const my = this.height / 2 + this.height * 0.1;
    return Math.max(ax, bx) > -mx && Math.min(ax, bx) < mx && Math.max(ay, by) > -my && Math.min(ay, by) < my;
  }

  _inView(x, y) {
    if (this.tileOn) return true; // every point shows somewhere
    const mx = this.width / 2 + this.width * 0.1;
    const my = this.height / 2 + this.height * 0.1;
    return x > -mx && x < mx && y > -my && y < my;
  }

  _edgeParts(ax, ay, bx, by, hx, hy, kx, ky, lMin, lMin2, lMaxCap, lMaxCap2, eps, eps2) {
    const vx = bx - ax, vy = by - ay;
    const len2 = vx * vx + vy * vy;
    if (len2 <= lMin2) return 1;
    let k2 = 0;
    const ux = ax - hx, uy = ay - hy;
    const lu2 = ux * ux + uy * uy;
    if (lu2 > 1e-18) {
      const wx = bx - hx, wy = by - hy;
      const lw2 = wx * wx + wy * wy;
      if (lw2 > 1e-18) {
        const c = ux * vy - uy * vx;
        k2 = (4 * c * c) / (lu2 * len2 * lw2);
      }
    }
    const tx = kx - bx, ty = ky - by;
    const lt2 = tx * tx + ty * ty;
    if (lt2 > 1e-18) {
      const wx = kx - ax, wy = ky - ay;
      const lw2 = wx * wx + wy * wy;
      if (lw2 > 1e-18) {
        const c = vx * ty - vy * tx;
        const k2b = (4 * c * c) / (len2 * lt2 * lw2);
        if (k2b > k2) k2 = k2b;
      }
    }
    if (len2 <= lMaxCap2 && len2 * len2 * k2 <= eps2) return 1;
    const len = Math.sqrt(len2);
    let lim = lMaxCap;
    if (k2 > 1e-24) {
      const lCurv = Math.sqrt(eps / Math.sqrt(k2));
      if (lCurv < lim) lim = lCurv;
    }
    if (lim < lMin) lim = lMin;
    return len > lim ? Math.ceil(len / lim) : 1;
  }

  // How many vertices each outline needs under curvature-adaptive spacing.
  // When partsOut/offsetsOut are provided, records per-edge part counts for single-pass _refine().
  _extraVertices(scale, extras, partsOut = null, offsetsOut = null) {
    const lMaxCap = 2.5 * this.maxEdge * scale;
    const lMaxCap2 = lMaxCap * lMaxCap;
    const lMin = 0.35 * this.maxEdge * scale;
    const lMin2 = lMin * lMin;
    const eps = 0.25 * this.maxEdge * scale * scale;
    const eps2 = eps * eps;
    let sum = 0;
    let off = 0;
    for (let p = 0; p < this.polys.length; p++) {
      const { xy, n } = this.polys[p];
      if (offsetsOut) offsetsOut[p] = off;
      let extra = 0;
      if (n >= 3) {
        for (let i = 0; i < n; i++) {
          const j = i + 1 < n ? i + 1 : 0;
          const ax = xy[i * 2], ay = xy[i * 2 + 1], bx = xy[j * 2], by = xy[j * 2 + 1];
          if (!this._edgeInView(ax, ay, bx, by)) {
            if (partsOut) partsOut[off + i] = 1;
            continue;
          }
          const h = i > 0 ? i - 1 : n - 1;
          const k = j + 1 < n ? j + 1 : 0;
          const parts = this._edgeParts(ax, ay, bx, by, xy[h * 2], xy[h * 2 + 1], xy[k * 2], xy[k * 2 + 1], lMin, lMin2, lMaxCap, lMaxCap2, eps, eps2);
          if (partsOut) partsOut[off + i] = parts;
          if (parts > 1) extra += parts - 1;
        }
        off += n;
      }
      extras[p] = extra;
      sum += extra;
    }
    return sum;
  }

  // Adds vertices with Dritschel curvature-adaptive refinement: straight stripes/paint stay
  // subdivided up to 2.5 * maxEdge near tools while gentle curves use fewer points and tight curls
  // keep fine detail. maxVertices is a real limit: past it, spacing scales up so everything fits.
  _refine() {
    let total = 0;
    for (const poly of this.polys) total += poly.n;
    if (total >= this.maxVertices) { this.capped = true; return; }
    this.capped = false;
    // Past the budget, trade fine detail for speed instead of slowing without limit.
    this.detail = Math.min(MAX_DETAIL, Math.max(1, total / this.detailBudget));
    let scale = this.detail;
    const count = this.polys.length;
    if (!this._refineExtras || this._refineExtras.length < count) this._refineExtras = new Int32Array(Math.max(64, count * 2));
    if (!this._refineOffsets || this._refineOffsets.length < count) this._refineOffsets = new Int32Array(Math.max(64, count * 2));
    if (!this._refineParts || this._refineParts.length < total) this._refineParts = new Uint16Array(Math.max(1024, Math.ceil(total * 1.5)));
    const extras = this._refineExtras;
    const offsets = this._refineOffsets;
    const partsBuf = this._refineParts;
    let needed = this._extraVertices(scale, extras, partsBuf, offsets);
    const room = this.maxVertices - total;
    while (needed > room) {
      this.capped = true;
      scale *= Math.max(1.1, needed / room);
      needed = this._extraVertices(scale, extras, partsBuf, offsets);
    }
    if (!needed) return;
    for (let p = 0; p < count; p++) {
      const poly = this.polys[p];
      const { xy, n } = poly;
      const extra = extras[p];
      if (!extra || n < 3) continue;
      const off = offsets[p];
      const out = xy.length >= (n + extra) * 2 ? new Float64Array(xy.length)
                                                : new Float64Array((n + extra) * 4);
      let w = 0;
      for (let i = 0; i < n; i++) {
        const j = i + 1 < n ? i + 1 : 0;
        const ax = xy[i * 2], ay = xy[i * 2 + 1];
        out[w++] = ax;
        out[w++] = ay;
        const parts = partsBuf[off + i];
        if (parts > 1) {
          const bx = xy[j * 2], by = xy[j * 2 + 1];
          for (let s = 1; s < parts; s++) {
            out[w++] = ax + ((bx - ax) * s) / parts;
            out[w++] = ay + ((by - ay) * s) / parts;
          }
        }
      }
      poly.xy = out;
      poly.n = w / 2;
    }
  }

  // Removes vertices that lie almost on the line between their neighbours, far more
  // readily outside the view, and discards ink pushed well beyond the tank.
  // Once nothing is moving, keeps only the points needed to draw each outline to within a
  // tiny fraction of a millimetre. Tools add points back where they need them.
  _compact() {
    for (const poly of this.polys) {
      const { xy, n } = poly;
      if (n < 32) continue;
      const keep = new Uint8Array(n);
      const stack = [[0, n >> 1], [n >> 1, n]];
      keep[0] = keep[n >> 1] = 1;
      while (stack.length) {
        const [from, to] = stack.pop();
        if (to - from < 2) continue;
        const ax = xy[from * 2], ay = xy[from * 2 + 1];
        const bx = xy[(to % n) * 2], by = xy[(to % n) * 2 + 1];
        const len = Math.hypot(bx - ax, by - ay);
        let worst = -1;
        let at = -1;
        // Distance to the segment, not the line through it: a thin spike running out along the
        // line and back is close to the line but far from the segment, and must not be cut off
        // as a straight chord.
        for (let i = from + 1; i < to; i++) {
          const px = xy[i * 2] - ax, py = xy[i * 2 + 1] - ay;
          const t = len > 1e-12 ? Math.max(0, Math.min(1, (px * (bx - ax) + py * (by - ay)) / (len * len))) : 0;
          const d = Math.hypot(px - t * (bx - ax), py - t * (by - ay));
          if (d > worst) { worst = d; at = i; }
        }
        if (worst > COMPACT_TOLERANCE) {
          keep[at] = 1;
          stack.push([from, at], [at, to]);
        }
      }
      let w = 0;
      for (let i = 0; i < n; i++) {
        if (keep[i]) {
          xy[w++] = xy[i * 2];
          xy[w++] = xy[i * 2 + 1];
        }
      }
      poly.n = w / 2;
    }
  }

  _simplify() {
    const tol = this.maxEdge * 0.024 * this.detail;
    const reach = this.maxEdge * 0.9 * this.detail;
    this._cullOutside();
    const combing = this._combBands();
    const tol1 = this.maxEdge * 0.024;
    const reach1 = this.maxEdge * 0.9;
    for (const poly of this.polys) {
      const { xy, n } = poly;
      if (n <= 24) continue;
      let w = 0;
      let px = xy[(n - 1) * 2], py = xy[(n - 1) * 2 + 1];
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        const nx = xy[((i + 1) % n) * 2], ny = xy[((i + 1) % n) * 2 + 1];
        const dx = nx - px, dy = ny - py;
        const len2 = dx * dx + dy * dy;
        const chord = Math.sqrt(len2);
        const u = len2 > 0 ? Math.max(0, Math.min(1, ((x - px) * dx + (y - py) * dy) / len2)) : 0;
        const off = Math.hypot((x - px) - u * dx, (y - py) - u * dy);
        const hidden = !this._inView(x, y) && !this._inView(px, py) && !this._inView(nx, ny);
        const scale = hidden ? 20 : 1;
        const combed = combing ? combing(x, y) : 0;
        const drop = combed === 2 ? false : combed === 1 ? chord < reach1 && off < tol1 : chord < reach * scale && off < tol * scale;
        if (drop) continue;
        xy[w++] = x;
        xy[w++] = y;
        px = x;
        py = y;
      }
      if (w / 2 >= 16) poly.n = w / 2;
    }
  }

  // When hard edges switch on, eases ink already past the walls back inside: everything
  // shrinks together, so nothing overlaps or gets cut. Ink fully outside was never visible.
  _fitInside() {
    const hw = this.width / 2;
    const hh = this.height / 2;
    const gone = new Set();
    let maxX = hw;
    let maxY = hh;
    for (const poly of this.polys) {
      const { xy, n } = poly;
      let bx = 0;
      let by = 0;
      let seen = false;
      for (let i = 0; i < n; i++) {
        const ax = Math.abs(xy[i * 2]);
        const ay = Math.abs(xy[i * 2 + 1]);
        bx = Math.max(bx, ax);
        by = Math.max(by, ay);
        if (ax < hw && ay < hh) seen = true;
      }
      if (seen) {
        maxX = Math.max(maxX, bx);
        maxY = Math.max(maxY, by);
      } else if (!poly.group) gone.add(poly);
    }
    if (gone.size) {
      this.polys = this.polys.filter((p) => !gone.has(p));
      this.sources = this.sources.filter((op) => !gone.has(op.poly));
      this.active = this.active.filter((op) => !gone.has(op.poly));
    }
    if (maxX > hw || maxY > hh) {
      // How hard to fold each axis so that the farthest ink ends up exactly on the wall.
      const band = Math.min(this.width, this.height) * 0.1;
      const strength = (far, half) => (far > half ? 1 / band - 1 / (far - (half - band)) : 0);
      this.active.push({ kind: 'fit', cx: strength(maxX, hw), cy: strength(maxY, hh), band, duration: 0.8, elapsed: 0 });
    }
  }

  // Without walls, ink can drift far outside the tank. Past half a tank away it can't
  // realistically return, so it stops costing anything. Printed shapes are kept whole.
  // Cuts a circle out of the ink. On a repeating tank outlines stay whole across the seams, so each
  // one is cut wherever an image of the circle reaches it.
  _liftInk({ x, y, radius }) {
    const { width: W, height: H } = this;
    const step = Math.min(1.5, radius / 6);
    const shoelace = ({ xy, n }) => {
      let sum = 0;
      for (let i = 0, k = n - 1; i < n; k = i++) sum += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
      return Math.abs(sum);
    };
    const cutAll = (poly, cx, cy) => {
      const xy = poly.xy;
      const pieces = cutDisc(xy, poly.n, cx, cy, radius, step);
      if (!pieces) return [poly];
      const left = pieces.map((p) => ({ ...poly, xy: p, n: p.length / 2, from: poly.from ?? poly }));
      // Crumbs where cuts nearly met would otherwise stay as specks and threads.
      return left.filter((p) => shoelace(p) > 2 * MIN_LEFT);
    };
    const kept = [];
    const gone = new Set();
    for (const poly of this.polys) {
      if (poly.frozen) { kept.push(poly); continue; }
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < poly.n; i++) {
        x0 = Math.min(x0, poly.xy[i * 2]);
        x1 = Math.max(x1, poly.xy[i * 2]);
        y0 = Math.min(y0, poly.xy[i * 2 + 1]);
        y1 = Math.max(y1, poly.xy[i * 2 + 1]);
      }
      let pieces = [poly];
      const images = this.tileOn
        ? latticeShifts(x0 - radius - x, x1 + radius - x, y0 - radius - y, y1 + radius - y, W, H, this.tileOffset)
        : [[0, 0]];
      for (const [sx, sy] of images) pieces = pieces.flatMap((p) => cutAll(p, x + sx, y + sy));
      if (!pieces.length) { gone.add(poly); continue; }
      if (pieces.length === 1 && pieces[0] === poly) { kept.push(poly); continue; }
      // The largest piece carries on as this outline, since drops and prints keep hold of it.
      let largest = pieces[0];
      for (const p of pieces) if (shoelace(p) > shoelace(largest)) largest = p;
      for (const p of pieces) {
        if (p === largest) {
          poly.xy = p.xy;
          poly.n = p.n;
          kept.push(poly);
        } else kept.push(p);
      }
    }
    this.polys = kept;
    this.sources = this.sources.filter((op) => !gone.has(op.poly));
    this.active = this.active.filter((op) => !gone.has(op.poly));
  }

  // Forgets ink that an eraser has taken down to a point, and the points an eraser piled up at its
  // centre on outlines that survive.
  _dropCollapsed() {
    const gone = new Set();
    for (const poly of this.polys) {
      const { xy, n } = poly;
      let w = 0;
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        if (w && Math.abs(x - xy[w * 2 - 2]) < 1e-9 && Math.abs(y - xy[w * 2 - 1]) < 1e-9) continue;
        xy[w * 2] = x;
        xy[w * 2 + 1] = y;
        w++;
      }
      poly.n = w;
      let sum = 0;
      for (let i = 0, k = w - 1; i < w; k = i++) sum += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
      if (w < 3 || Math.abs(sum) < 0.02) gone.add(poly); // less than a hundredth of a square millimetre
    }
    if (!gone.size) return;
    this.polys = this.polys.filter((p) => !gone.has(p));
    this.sources = this.sources.filter((op) => !gone.has(op.poly));
    this.active = this.active.filter((op) => !gone.has(op.poly));
  }

  _cullOutside() {
    if (this.wallsOn || this.tileOn) return;
    const mx = this.width;
    const my = this.height;
    const gone = new Set();
    for (const poly of this.polys) {
      if (poly.group) continue;
      const { xy, n } = poly;
      let out = true;
      for (let i = 0; i < n && out; i++) {
        out = Math.abs(xy[i * 2]) > mx || Math.abs(xy[i * 2 + 1]) > my;
      }
      if (out) gone.add(poly);
    }
    if (!gone.size) return;
    this.polys = this.polys.filter((p) => !gone.has(p));
    this.sources = this.sources.filter((op) => !gone.has(op.poly));
    this.active = this.active.filter((op) => !gone.has(op.poly));
  }

  step() {
    const wasMoving = this.busy;
    const dt = this.dt;
    this._releaseGates();
    while (this.pending.length && this.pending[0].at <= this.time + 1e-9) {
      const op = this.pending.shift();
      if (op.kind === 'openWater') {
        this.openWaterOn = op.on;
        continue;
      }
      if (op.kind === 'coalesce') continue;
      if (op.kind === 'ribbonCut') {
        this.ribbonCutOn = op.on;
        continue;
      }
      if (op.kind === 'separate') {
        this.separateOn = op.on;
        this.seam = op.seam;
        this.seamShare = op.share ?? BARE_SHARE;
        this.dirty = true;
        continue;
      }
      if (op.kind === 'walls') {
        this.wallsOn = op.on;
        if (op.on) { this.tileOn = false; this._fitInside(); }
        continue;
      }
      if (op.kind === 'tile') {
        this._applyTile(op);
        continue;
      }
      if (op.kind === 'freeze') {
        this._applyFreeze(op);
        continue;
      }
      if (op.kind === 'hearts') {
        this._startHearts(op);
        continue;
      }
      if (op.kind === 'calm') {
        this._calmInk();
        continue;
      }
      if (op.kind === 'recordStart') {
        this._recordActive = true;
        this._recordOptions = op.options ?? {};
        this._recordEvents.push({ kind: 'start', tick: this.tick, time: this.time, options: this._recordOptions });
        continue;
      }
      if (op.kind === 'recordStop') {
        this._recordActive = false;
        this._recordEvents.push({ kind: 'stop', tick: this.tick, time: this.time });
        continue;
      }
      if (op.kind === 'lift') {
        this._liftInk(op);
        continue;
      }
      if (op.kind === 'paint') {
        const poly = { xy: Float64Array.from(op.outline), n: op.outline.length / 2, color: op.color, shimmer: op.shimmer };
        if (op.under) {
          // Beneath everything already there, but above the rest of the same batch.
          poly.under = op.under;
          let at = 0;
          this.polys.forEach((p, i) => { if (p.under === op.under) at = i + 1; });
          this.polys.splice(at, 0, poly);
        } else this.polys.push(poly);
        continue;
      }
      if (op.kind === 'print') {
        const group = this.nextGroup++;
        for (const c of op.contours) {
          this.polys.push({ xy: Float64Array.from(c), n: c.length / 2, color: op.color, shimmer: op.shimmer, group });
        }
        continue;
      }
      if (op.kind === 'drop') {
        if (this._isPointFrozenPoly(op.x, op.y)) { op.dropped = true; continue; }
        op.at = this.time;
        if (op.gall !== undefined) this._openDrop(op);
        if (op.clear) {
          // Gall water too weak to open over the ink just sinks (Woolnough: "will just sink").
          if (op.open !== undefined && op.open <= 0) continue;
        }
        this.sources.push(op);
      }
      this.active.push(op);
    }
    const welds = [];
    this.active = this.active.filter((op) => {
      if (op.kind === 'drop') {
        const done = this._advanceDrop(op, dt);
        if (op.stormont && !op.stormont.thrown && op.poly && done) this._throwHoles(op); // once it has spread, so no solid core is left
        if (done && op.cell && op.poly) this._insetCell(op.poly, op.cell);
        if (done && op.clear && op.poly && !op.stormontHole) welds.push(op);
        if (done && op.poly && !op.poly.a0 && !op.poly.group && !op.poly.clear) {
          op.poly.a0 = outlineArea(op.poly);
          op.poly.tauMax = Math.max(1, op.spreading ?? TAU_MAX);
        }
        return !done;
      }
      if (op.kind === 'stormont') return !this._advanceStormont(op, dt);
      if (op.kind === 'heartDrop') return !this._advanceHeartDrop(op, dt);
      if (op.kind === 'shell') return !this._advanceShell(op);
      // (In Cells a turpentined or oiled flick goes down as drops, which land as Stormont or Shell do.)
      if (op.kind === 'broom') return !(this.cellsLayout && !op.turpentine && !op.oil ? this._landBroom(op) : this._placeBroom(op));
      if (op.kind === 'fillDots') return !this._advanceFillDots(op);
      if (op.kind === 'hearts') return !this._advanceHeartBend(op, dt);
      if (op.kind === 'rake') return !this._advanceRake(op, dt);
      return !this._advanceTimed(op, dt);
    });
    this._flushRakeSegments?.();
    for (const op of welds) if (this.polys.includes(op.poly)) this._weldHoles(op);
    this._flushGrowth();
    if (this._afterGrowth) {
      const waiting = this._afterGrowth;
      this._afterGrowth = null;
      for (const fn of waiting) fn();
    }
    this.tick++;
    if (wasMoving) {
      const entries = this._frozenEntries();
      if (entries.length) pushOutOfFrozenPolys(this.polys, entries, { eps: 0.05 });
      this._refine();
      if (this.tick % 15 === 0) this._simplify();
    }
    this.time += dt;
    if (wasMoving && !this.busy) {
      this._cullOutside();
      this._compact();
    }
    if (this.ribbonCutOn !== false && this.tick % CUT_EVERY === 0 && this.polys.length && this._wantsCut()) this._cutFilaments();
  }

  // Whether to cut thin ribbons this tick: while a tool is moving ink, but not while a drop is
  // still growing, whose fresh outline is all close points.
  _wantsCut() { return this.active.length > 0 && !this.active.some((op) => op.kind === 'drop'); }

  // Contour surgery: stretching makes ribbons of ink ever longer and thinner, and each needs more
  // points to draw, though past a certain width it can't be seen. So where an outline comes within
  // THINNEST of itself, its thin end is cut off, or if both sides are large it becomes two outlines.
  _cutFilaments() {
    // Cover lMaxCap (2.5 * maxEdge * detail) so a 3x3 bucket lookup never misses a long opposite edge.
    const cell = Math.max(4, this.maxEdge * this.detail * 2.6);
    const key = (x, y) => (Math.floor(x / cell) + 2048) * 4096 + Math.floor(y / cell) + 2048;
    const out = [];
    const combed = this._combBands();
    for (const poly of this.polys) {
      if (poly.group || poly.clear || poly.n < 64 || poly.shaping) { out.push(poly); continue; } // shaping: a heart landing or bending
      const pieces = this._cutOutline(poly, cell, key, combed);
      for (const piece of pieces) out.push(piece);
    }
    if (out.length !== this.polys.length || out.some((p, i) => p !== this.polys[i])) this.polys = out;
  }

  _cutOutline(poly, cell, key, combed = null) {
    const { xy, n } = poly;
    const tau = thickness(poly);
    const baseThin = this.thinnestCut ?? THINNEST;
    const thinnest = poly.stormont ? Math.min(STORMONT_THINNEST, baseThin) : baseThin;
    const buckets = new Map();
    let yMin = Infinity, yMax = -Infinity;
    let twiceArea = 0;
    for (let i = 0, k = n - 1; i < n; k = i++) {
      const x = xy[i * 2], y = xy[i * 2 + 1];
      twiceArea += xy[k * 2] * y - x * xy[k * 2 + 1];
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
      const bk = key(x, y);
      const list = buckets.get(bk);
      if (list) list.push(i);
      else buckets.set(bk, [i]);
    }
    const polySign = twiceArea >= 0 ? 1 : -1;
    // Account for squeeze factor tau so ribbons with width * tau >= thinnest aren't falsely split.
    const near = thinnest / tau;
    const near2 = near * near;
    const clearEdgeMarks = (p) => {
      delete p.edgeFaces;
      delete p.edgeTau;
      delete p.edgeGap;
      delete p.edgeThick;
    };
    const pushPt = (arr, x, y) => {
      const len = arr.length;
      if (len >= 2) {
        const dx = x - arr[len - 2], dy = y - arr[len - 1];
        if (dx * dx + dy * dy < 1e-9) return;
      }
      arr.push(x, y);
    };
    // Lazy y-slab segment buckets keep ray-in-polygon O(1) amortized on dense folded ribbons.
    let slabIndex = null;
    const buildSlabs = () => {
      const slabs = Math.min(256, Math.max(16, Math.floor(Math.sqrt(n))));
      const span = yMax - yMin;
      const invDy = span > 1e-9 ? slabs / span : 0;
      const lists = Array.from({ length: slabs }, () => []);
      const longEdges = [];
      for (let a = 0, b = n - 1; a < n; b = a++) {
        const ay = xy[b * 2 + 1], cy = xy[a * 2 + 1];
        if (ay === cy) continue;
        const loY = ay < cy ? ay : cy, hiY = ay > cy ? ay : cy;
        const lo = invDy ? Math.max(0, Math.min(slabs - 1, Math.floor((loY - yMin) * invDy))) : 0;
        const hi = invDy ? Math.max(0, Math.min(slabs - 1, Math.floor((hiY - yMin) * invDy))) : 0;
        if (hi - lo > 16) longEdges.push(a);
        else for (let s = lo; s <= hi; s++) lists[s].push(a);
      }
      return { slabs, invDy, lists, longEdges };
    };
    const inkAt = (px, py) => {
      if (py < yMin || py > yMax) return false;
      slabIndex ??= buildSlabs();
      const { slabs, invDy, lists, longEdges } = slabIndex;
      const s = invDy ? Math.max(0, Math.min(slabs - 1, Math.floor((py - yMin) * invDy))) : 0;
      let w = false;
      const test = (list) => {
        for (let idx = 0; idx < list.length; idx++) {
          const a = list[idx];
          const b = a === 0 ? n - 1 : a - 1;
          const ay = xy[b * 2 + 1], cy = xy[a * 2 + 1];
          if ((ay > py) !== (cy > py)) {
            const bx = xy[b * 2], ax = xy[a * 2];
            if ((bx > px || ax > px) && px < bx + ((py - ay) * (ax - bx)) / (cy - ay)) w = !w;
          }
        }
      };
      test(lists[s]);
      if (longEdges.length) test(longEdges);
      return w;
    };
    const segsProperCross = (ax, ay, bx, by, cx, cy, dx, dy) => {
      const o1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      const o2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
      if (o1 * o2 >= 0) return false;
      const o3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
      const o4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
      return o3 * o4 < 0;
    };
    const tipSafe = (xi, yi, vx, vy, px, py, i, j) => {
      if (((vx - xi) * (py - yi) - (vy - yi) * (px - xi)) * polySign <= 1e-9) return false;
      if (!inkAt(vx, vy)) return false;
      const iPrev = i === 0 ? n - 1 : i - 1;
      const jNext = j + 1 < n ? j + 1 : 0;
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          const list = buckets.get(key(vx + a * cell, vy + b * cell));
          if (!list) continue;
          for (let m = 0; m < list.length; m++) {
            const k = list[m];
            if (k === i || k === iPrev || k === j || k === jNext) continue;
            const kn = k + 1 < n ? k + 1 : 0;
            const cx = xy[k * 2], cy = xy[k * 2 + 1];
            const dx = xy[kn * 2], dy = xy[kn * 2 + 1];
            if (segsProperCross(xi, yi, vx, vy, cx, cy, dx, dy)
              || segsProperCross(vx, vy, px, py, cx, cy, dx, dy)) {
              return false;
            }
          }
        }
      }
      return true;
    };
    const marchForward = (from, to, targetDist) => {
      let rem = targetDist;
      for (let k = from; k < to; k++) {
        const ax = xy[k * 2], ay = xy[k * 2 + 1];
        const bx = xy[(k + 1) * 2], by = xy[(k + 1) * 2 + 1];
        const seg = Math.hypot(bx - ax, by - ay);
        if (seg >= rem && seg > 1e-12) {
          const f = rem / seg;
          return [ax + (bx - ax) * f, ay + (by - ay) * f];
        }
        rem -= seg;
      }
      return [xy[to * 2], xy[to * 2 + 1]];
    };
    const marchBackward = (px, py, j, i, targetDist) => {
      let rem = targetDist;
      let ax = px, ay = py;
      for (let k = j; k >= i; k--) {
        const bx = xy[k * 2], by = xy[k * 2 + 1];
        const seg = Math.hypot(bx - ax, by - ay);
        if (seg >= rem && seg > 1e-12) {
          const f = rem / seg;
          return [ax + (bx - ax) * f, ay + (by - ay) * f];
        }
        rem -= seg;
        ax = bx;
        ay = by;
      }
      return [xy[i * 2], xy[i * 2 + 1]];
    };
    const closest = (i) => {
      const x = xy[i * 2];
      const y = xy[i * 2 + 1];
      let best = null;
      let bestD2 = near2;
      if (combed && combed(x, y)) return best;
      for (let a = -1; a <= 1; a++) {
        for (let b = -1; b <= 1; b++) {
          const list = buckets.get(key(x + a * cell, y + b * cell));
          if (!list) continue;
          for (const j of list) {
            // Points just along the outline from here are close because they're neighbours.
            if (j <= i + MIN_CUT || n - (j - i) <= MIN_CUT) continue;
            const jNext = j + 1 < n ? j + 1 : 0;
            const ax = xy[j * 2];
            const ay = xy[j * 2 + 1];
            if (combed && combed(ax, ay)) continue;
            const dx = xy[jNext * 2] - ax;
            const dy = xy[jNext * 2 + 1] - ay;
            const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
            const px = ax + dx * t;
            const py = ay + dy * t;
            const ex = px - x;
            const ey = py - y;
            const d2 = ex * ex + ey * ey;
            // Only across a thin neck of ink: halfway between the two sides must be ink. Across a thin
            // inlet of water (the outline folding round bare bath) it isn't, and that's left open.
            // (A ribbon of no width has its two sides on top of each other: that's ink too.)
            if (d2 < bestD2 && (d2 < 1e-6 || inkAt(x + ex / 2, y + ey / 2))) {
              bestD2 = d2;
              best = { j, t, px, py, d2 };
            }
          }
        }
      }
      return best;
    };
    const pieceExact = (from, to, px, py, t) => {
      const pts = [];
      for (let k = from; k <= to; k++) pushPt(pts, xy[k * 2], xy[k * 2 + 1]);
      if (t > 1e-4) pushPt(pts, px, py);
      if (pts.length >= 4) {
        const dx = pts[pts.length - 2] - pts[0], dy = pts[pts.length - 1] - pts[1];
        if (dx * dx + dy * dy < 1e-9) pts.length -= 2;
      }
      const count = pts.length / 2;
      const copy = new Float64Array(count * 4);
      copy.set(pts);
      const outP = { ...poly, xy: copy, n: count, from: poly.from ?? poly };
      clearEdgeMarks(outP);
      return outP;
    };
    const areaLength = (from, to, px, py) => {
      let area = 0;
      let length = 0;
      for (let k = from; k < to; k++) {
        area += xy[k * 2] * xy[k * 2 + 3] - xy[k * 2 + 2] * xy[k * 2 + 1];
        length += Math.hypot(xy[k * 2 + 2] - xy[k * 2], xy[k * 2 + 3] - xy[k * 2 + 1]);
      }
      area += xy[to * 2] * py - px * xy[to * 2 + 1];
      length += Math.hypot(px - xy[to * 2], py - xy[to * 2 + 1]);
      area += px * xy[from * 2 + 1] - xy[from * 2] * py;
      length += Math.hypot(xy[from * 2] - px, xy[from * 2 + 1] - py);
      return [Math.abs(area) / 2, length];
    };
    const tol = this.maxEdge * 0.024 * this.detail;
    const lMin = 0.35 * this.maxEdge * this.detail;
    const keptXy = [];
    const extra = [];
    let didCut = false;
    let skipNextClosest = false;
    let i = 0;
    while (i < n) {
      const xi = xy[i * 2], yi = xy[i * 2 + 1];
      pushPt(keptXy, xi, yi);
      if (skipNextClosest) {
        skipNextClosest = false;
        i++;
        continue;
      }
      const hit = closest(i);
      if (!hit) { i++; continue; }
      const { j, t, px, py, d2 } = hit;
      const [area, length] = areaLength(i, j, px, py);
      // The piece from i to P runs down one side of the ribbon and back up the other, so its width is
      // twice its area over its length (area/length alone kept only ribbons wider than 1/τ mm).
      if (((2 * area) / length) * tau >= thinnest) {
        // Case 2: big piece behind a thin neck stands alone, split cleanly at exact projection P.
        if (j - i < n - MIN_PIECE && j - i >= MIN_PIECE) {
          extra.push(pieceExact(i, j, px, py, t));
          didCut = true;
          if (t < 1 - 1e-4) pushPt(keptXy, px, py);
          skipNextClosest = true;
          i = j + 1;
          continue;
        }
        i++;
        continue;
      }
      // Case 1: discarded thin tail gets an erosion-proof curve-following needle apex V_tip.
      didCut = true;
      const w = Math.sqrt(d2);
      if (w >= 1e-3) {
        const tailHalfLen = length / 2;
        const L0 = Math.min(Math.max(3 * w, 2.5 * tol), 0.9 * lMin, 0.4 * tailHalfLen);
        if (L0 > 1e-3) {
          for (const L of [L0, 0.5 * L0]) {
            const [ax, ay] = marchForward(i, j, L);
            const [bx, by] = marchBackward(px, py, j, i, L);
            const vx = 0.5 * (ax + bx), vy = 0.5 * (ay + by);
            if (tipSafe(xi, yi, vx, vy, px, py, i, j)) {
              pushPt(keptXy, vx, vy);
              break;
            }
          }
        }
      }
      if (t < 1 - 1e-4) pushPt(keptXy, px, py);
      skipNextClosest = true;
      i = j + 1;
    }
    if (!didCut) return [poly];
    if (keptXy.length >= 4) {
      const dx = keptXy[keptXy.length - 2] - keptXy[0], dy = keptXy[keptXy.length - 1] - keptXy[1];
      if (dx * dx + dy * dy < 1e-9) keptXy.length -= 2;
    }
    const keptCount = keptXy.length / 2;
    if (keptCount < 16) return [poly];
    const cleaned = new Float64Array(keptCount * 4);
    cleaned.set(keptXy);
    poly.xy = cleaned;
    poly.n = keptCount;
    clearEdgeMarks(poly);
    // Pieces and what's left keep the film's thickness.
    if (poly.a0) for (const p of [poly, ...extra]) p.a0 = outlineArea(p) * tau;
    return [poly, ...extra];
  }

  runUntilIdle(maxSeconds = 600) {
    const end = this.time + maxSeconds;
    while (this.busy && this.time < end) this.step();
    return this;
  }

  // ---- Output ----------------------------------------------------------

  get vertexCount() { return this.polys.reduce((sum, p) => sum + p.n, 0); }

  // Current tine positions, for drawing the tool over the tank. On a repeating tank a tine's path can run
  // tiles past the page (a slanted full rake's laps, _fullRakeLaps), where its copy in the tile is the one
  // that moves the ink, so that copy is the one shown (row 73: the dots went one by one).
  tinePositions() {
    const out = [];
    const tiled = this.tileOn;
    const { width: W, height: H } = this;
    for (const op of this.active) {
      if (op.kind !== 'rake') continue;
      for (const off of op.offs) {
        const [x, y] = this._rakePoint(op, op.dist, off);
        out.push(tiled ? [wrapX(x, y, W, H, this.tileOffset), wrapY(x, y, W, H, this.tileOffset)] : [x, y]);
      }
    }
    return out;
  }

  // A simulator can paint under all the ink, on canvas and in SVG.
  _beforeInk() {}
  _svgBeforeInk() { return ''; }

  _mergedPoints() {
    const polys = this.polys;
    const len = polys.length;
    const tileOn = this.tileOn;
    const tileOffset = tileOn ? this.tileOffset : null;
    const seam = this.seam;
    const reach = this.touchReach;
    const exact = !this.busy || Boolean(this._forceExactSeams);
    const c = this._mergedCache;
    if (c && c.seam === seam && c.reach === reach && c.tileOn === tileOn
      && c.tileOffset === tileOffset && c.polys.length === len) {
      let topoSame = true;
      let xySame = c.tick === this.tick && (!exact || !c.wasBusy);
      for (let i = 0; i < len; i++) {
        const p = polys[i];
        if (p !== c.polys[i] || p.n !== c.ns[i] || p.color !== c.colors[i] || p.group !== c.groups[i] || p.clear !== c.clears[i]) {
          topoSame = false;
          break;
        }
        if (xySame && p.xy !== c.xys[i]) xySame = false;
      }
      if (topoSame) {
        if (xySame) return c.result;
        if (!exact) {
          const tile = tileOn ? { on: true, offset: tileOffset, width: this.width, height: this.height } : null;
          const result = nearPoints(polys, c.result, reach, tile);
          c.tick = this.tick;
          c.wasBusy = true;
          for (let i = 0; i < len; i++) c.xys[i] = polys[i].xy;
          c.result = result;
          this._seamedCache = null;
          return result;
        }
      }
    }
    const tile = tileOn ? { on: true, offset: tileOffset, width: this.width, height: this.height } : null;
    const result = mergedPoints(polys, reach, tile);
    this._mergedCache = {
      tick: this.tick, wasBusy: !exact, seam, reach, tileOn, tileOffset,
      polys: polys.slice(),
      ns: polys.map((p) => p.n),
      xys: polys.map((p) => p.xy),
      colors: polys.map((p) => p.color),
      groups: polys.map((p) => p.group),
      clears: polys.map((p) => p.clear),
      result,
    };
    this._seamedCache = null;
    return result;
  }

  _seamedOutlines(half) {
    const polys = this.polys;
    const len = polys.length;
    const merged = this._mergedPoints();
    const s = this._seamedCache;
    if (s && s.half === half && s.seam === this.seam && s.share === this.seamShare
      && s.merged === merged && s.out.length === len) {
      let same = true;
      for (let i = 0; i < len; i++) {
        if (polys[i].edgeFaces !== s.edgeFaces[i]) { same = false; break; }
      }
      if (same) return s.out;
    }
    const out = new Array(len);
    const edgeFaces = new Array(len);
    for (let p = 0; p < len; p++) {
      const poly = polys[p];
      const { group, n } = poly;
      const isHole = (p > 0 && group && polys[p - 1]?.group === group) || isClearPoly(poly);
      edgeFaces[p] = poly.edgeFaces;
      out[p] = !isHole
        ? seamed(poly.xy, n, half, true, contactKeep(merged[p], poly.edgeFaces, n), group ? half : bareSeam(poly.xy, n, this.seam, this.seamShare) / 2)
        : poly.xy;
    }
    this._seamedCache = { half, seam: this.seam, share: this.seamShare, merged, edgeFaces, out };
    return out;
  }

  // Synchronous, full-quality frame draw for deterministic video recording (bypasses Wake's live worker).
  drawExact(ctx, pxPerMm) {
    this._forceExactSeams = true;
    try { this.draw(ctx, pxPerMm); } finally { this._forceExactSeams = false; }
  }

  draw(ctx, pxPerMm) {
    ctx.save();
    ctx.clearRect(0, 0, this.width * pxPerMm, this.height * pxPerMm); // the bath may be transparent
    ctx.fillStyle = this.bath;
    ctx.fillRect(0, 0, this.width * pxPerMm, this.height * pxPerMm);
    ctx.setTransform(pxPerMm, 0, 0, -pxPerMm, (this.width / 2) * pxPerMm, (this.height / 2) * pxPerMm);
    this._beforeInk(ctx);
    const half = this.seamsDrawn ? this.seam / 2 : 0;
    // Points inside another drop of the same colour aren't pulled in: those drops have merged.
    for (const poly of this.polys) if (poly.contacts) cellContacts(poly);
    const seamedXys = half ? this._seamedOutlines(half) : null;
    // Points closer than a third of a pixel can't change the picture.
    const skip = (0.33 / pxPerMm) ** 2;
    const traceLoop = (xy, n, sx, sy) => {
      ctx.moveTo(xy[0] + sx, xy[1] + sy);
      let lx = xy[0], ly = xy[1];
      for (let i = 1; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        const dx = x - lx, dy = y - ly;
        if (dx * dx + dy * dy < skip) continue;
        ctx.lineTo(x + sx, y + sy);
        lx = x;
        ly = y;
      }
      ctx.closePath();
    };
    for (let p = 0; p < this.polys.length; p++) {
      const poly = this.polys[p];
      if (isClearPoly(poly)) {
        drawClearPoly(ctx, this.bath, () => {
          for (const [sx, sy] of this.tileShifts([poly])) traceLoop(poly.xy, poly.n, sx, sy);
        });
        continue;
      }
      const { group, shimmer } = poly;
      const color = squeezedColour(poly.color, thickness(poly));
      const first = p;
      // Loops of one printed shape share a path, so inner loops become holes.
      const loops = [];
      do {
        const { n } = this.polys[p];
        // With Keep cells separate, every loop is drawn half a seam into its ink (a hole's outward).
        // A hole (a later loop of a group) is never seamed: pushed out, neighbouring holes would
        // overlap and the even-odd fill would show ink arcs in them.
        loops.push({ xy: half && p === first ? seamedXys[p] : this.polys[p].xy, n });
      } while (group && this.polys[p + 1]?.group === group && ++p);
      const trace = (sx, sy) => {
        for (const { xy, n } of loops) traceLoop(xy, n, sx, sy);
      };
      ctx.fillStyle = color;
      if (group) {
        // Each repeat is filled on its own: a shape longer than the tile overlaps its own copies, and
        // in one even-odd path the overlap would cancel, showing the ink beneath in bands (#47).
        for (const [sx, sy] of this.tileShifts(this.polys.slice(first, p + 1))) {
          ctx.beginPath();
          trace(sx, sy);
          ctx.fill('evenodd');
          // The same hairline drops get (below), so prints that share an edge (an image's cells) don't
          // show the bath along it (row 77). Every loop gets it, holes too, as a drop's edge does.
          if (!half && !isTranslucent(color)) {
            ctx.lineWidth = 1.2 / pxPerMm;
            ctx.lineJoin = 'round';
            ctx.strokeStyle = color;
            ctx.stroke();
          }
          if (shimmer > 0) this._drawShimmer(ctx, 'evenodd', shimmer);
        }
      } else {
        ctx.beginPath();
        for (const [sx, sy] of this.tileShifts([this.polys[p]])) trace(sx, sy);
        ctx.fill('nonzero');
      }
      // Plateau borders where this film presses on another: a darker band inside its edge.
      const runs = half ? contactRuns(this.polys[first].xy, this.polys[first].n, this.polys[first].edgeFaces, this.polys[first].edgeTau) : null;
      // Stroked across the edge, not clipped inside it: films that met stop a hair apart, and the band
      // covers that gap so pressed films show a dark line, never white.
      if (runs) {
        ctx.save();
        ctx.lineCap = 'round';
        for (const { tau, seg } of runs) {
          ctx.beginPath();
          for (const [sx, sy] of this.tileShifts([this.polys[first]])) {
            for (let i = 0; i < seg.length; i += 4) { ctx.moveTo(seg[i] + sx, seg[i + 1] + sy); ctx.lineTo(seg[i + 2] + sx, seg[i + 3] + sy); }
          }
          ctx.lineWidth = 2 * (bandWidth(tau) + half);
          ctx.strokeStyle = squeezedColour(this.polys[first].color, Math.max(tau, thickness(this.polys[first])));
          ctx.stroke();
        }
        ctx.restore();
      }
      // A hairline closes the sliver of water between near-touching drops, so drops of
      // one colour join. See-through ink would show it as a darker edge, so it's skipped, and
      // with Keep cells separate there's a seam to show instead.
      if (!half && !group && !this.polys[p].cell && !isTranslucent(color)) {
        ctx.lineWidth = 1.2 / pxPerMm;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = color;
        ctx.stroke();
      }
      if (shimmer > 0 && !group) this._drawShimmer(ctx, 'nonzero', shimmer);
    }
    ctx.restore();
  }

  // Paints metallic texture over the current path. Raising sheenPhase slides the
  // highlights across the ink, which reads as light moving over metal.
  _drawShimmer(ctx, rule, amount) {
    shimmerTiles ??= makeShimmerTiles();
    ctx.save();
    // On a repeating tank the textures repeat with the tile, so shimmer meets itself across the seam.
    const fit = (size, scale) => {
      if (!this.tileOn) return [scale, scale];
      const p = texturePeriod(size * scale, this.width, this.height, this.tileOffset);
      return [p.x / size, p.y / size];
    };
    const sheen = ctx.createPattern(shimmerTiles.sheen, 'repeat');
    sheen.setTransform(new DOMMatrix().translate(this.sheenPhase * 40, this.sheenPhase * 25).scale(...fit(512, 1.6)));
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = amount;
    ctx.fillStyle = sheen;
    ctx.fill(rule);
    const flakes = ctx.createPattern(shimmerTiles.flakes, 'repeat');
    flakes.setTransform(new DOMMatrix().scale(...fit(256, 0.7)));
    ctx.globalCompositeOperation = 'overlay';
    ctx.fillStyle = flakes;
    ctx.fill(rule);
    ctx.restore();
  }

  toSVG() {
    const { width: w, height: h } = this;
    const half = this.seamsDrawn ? this.seam / 2 : 0;
    for (const poly of this.polys) if (poly.contacts) cellContacts(poly);
    const seamedXys = half ? this._seamedOutlines(half) : null;
    const clearBath = isTranslucentColor(this.bath);
    let content = this._svgBeforeInk();
    const masks = [];
    let openMask = null;
    const traceLoop = ({ xy, n }, sx, sy) => {
      const pts = [];
      for (let i = 0; i < n; i++) pts.push(`${(xy[i * 2] + sx).toFixed(2)} ${(-(xy[i * 2 + 1] + sy)).toFixed(2)}`);
      return `M${pts.join('L')}Z`;
    };
    for (let p = 0; p < this.polys.length; p++) {
      const poly = this.polys[p];
      if (isClearPoly(poly)) {
        const d = this.tileShifts([poly]).map(([sx, sy]) => traceLoop(poly, sx, sy)).join('');
        if (!clearBath) {
          content += `<path fill="${this.bath}" d="${d}"/>`;
          openMask = null;
        } else if (content) {
          if (openMask) openMask.ds.push(d);
          else {
            openMask = { id: `cut${masks.length}`, ds: [d] };
            masks.push(openMask);
            content = `<g mask="url(#${openMask.id})">${content}</g>`;
          }
        }
        continue;
      }
      const { group, cell } = poly;
      const color = squeezedColour(poly.color, thickness(poly));
      const first = p;
      const loops = [];
      do {
        const { n } = this.polys[p];
        loops.push({ xy: half && p === first ? seamedXys[p] : this.polys[p].xy, n });
      } while (group && this.polys[p + 1]?.group === group && ++p);
      const trace = (sx, sy) => loops.map((l) => traceLoop(l, sx, sy)).join('');
      if (group) {
        // One path per repeat: copies of a shape longer than the tile overlap, and even-odd would cancel them (#47).
        // Stroked like a drop when cells aren't kept separate, so abutting prints match the canvas (row 77).
        const extra = isTranslucent(color) || half ? '' : ` stroke="${color}" stroke-width="0.8" stroke-linejoin="round"`;
        for (const [sx, sy] of this.tileShifts(this.polys.slice(first, p + 1))) content += `<path fill="${color}" fill-rule="evenodd"${extra} d="${trace(sx, sy)}"/>`;
      } else {
        const d = this.tileShifts([this.polys[p]]).map(([sx, sy]) => trace(sx, sy)).join('');
        const extra = isTranslucent(color) || cell || half ? '' : ` stroke="${color}" stroke-width="0.8" stroke-linejoin="round"`;
        content += `<path fill="${color}"${extra} d="${d}"/>`;
      }
      // Plateau borders (see Marble.draw).
      const runs = half ? contactRuns(this.polys[first].xy, this.polys[first].n, this.polys[first].edgeFaces, this.polys[first].edgeTau) : null;
      if (runs) {
        let bands = '';
        for (const { tau, seg } of runs) {
          let sd = '';
          for (const [sx, sy] of this.tileShifts([this.polys[first]])) {
            for (let i = 0; i < seg.length; i += 4) {
              // Segments that continue the last one join it, so a run is one polyline.
              if (!(i && seg[i] === seg[i - 2] && seg[i + 1] === seg[i - 1])) sd += `M${(seg[i] + sx).toFixed(2)} ${(-(seg[i + 1] + sy)).toFixed(2)}`;
              sd += `L${(seg[i + 2] + sx).toFixed(2)} ${(-(seg[i + 3] + sy)).toFixed(2)}`;
            }
          }
          bands += `<path data-border="1" fill="none" stroke="${squeezedColour(this.polys[first].color, Math.max(tau, thickness(this.polys[first])))}" stroke-width="${(2 * (bandWidth(tau) + half)).toFixed(2)}" stroke-linecap="round" d="${sd}"/>`;
        }
        content += bands;
      }
      openMask = null;
    }
    const defs = masks.length
      ? `<defs>${masks.map(({ id, ds }) => `<mask id="${id}" maskUnits="userSpaceOnUse" x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}"><rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="white"/>${ds.map((d) => `<path fill="black" d="${d}"/>`).join('')}</mask>`).join('')}</defs>`
      : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-w / 2} ${-h / 2} ${w} ${h}" width="${w}mm" height="${h}mm">`
      + `<rect x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}" fill="${this.bath}"/>${defs}${content}</svg>`;
  }

  // The session as a script that reproduces it exactly.
  toScript() {
    return this.log.map(({ fn, args }) => {
      if (fn === 'wait') return `wait(${args.seconds});`;
      if (fn === 'simulator') return `// The tank switched from the ${args.from} simulator to ${args.id} here. A script runs in one simulator.`;
      if (fn === 'setBath') return `bath(${JSON.stringify(args)});`;
      if (fn === 'setViscosity') return `viscosity(${JSON.stringify(args)});`;
      if (fn === 'setSeed') return `seed(${JSON.stringify(args)});`;
      if (fn === 'setFlow') return `flow(${JSON.stringify(args)});`;
      return `${fn}(${JSON.stringify(fromMm(fn, args, this))});`;
    }).join('\n');
  }
}

// The commands a script has in scope, taking page units as described in api.js.
// With fromNow, a script added to a tank already in use counts its `at` times from when it starts,
// not from when the tank began. Times after a settle() already count from that settle.
export function scriptApi(marble, extras = {}, { fromNow = false } = {}) {
  const start = marble.time;
  const timed = (o) => (fromNow && o.at !== undefined && !marble.gates.length ? { ...o, at: o.at + start } : o);
  const api = {
    wait: (s) => marble.wait(s),
    settle: () => marble.settle(),
    together: (fn) => marble.together(fn),
    allAtOnce: () => marble.allAtOnce(),
    random: () => marble.random(),
    palette,
    PALETTES,
    W: 100,
    H: 100,
    ASPECT: marble.height / marble.width,
  };
  for (const { name, engine, params } of COMMANDS) {
    if (params && name !== 'text') api[name] = (o = {}) => marble[engine ?? name](toMm(name, timed(o), marble));
  }
  api.coalesce = () => marble;
  api.seed = (o) => marble.setSeed(typeof o === 'number' || typeof o === 'string' ? { value: o } : toMm('seed', o ?? {}, marble));
  const added = Object.fromEntries(Object.entries(extras).map(([name, fn]) => [name, (o = {}) => fn(timed(o))]));
  return { ...api, ...added };
}

// Runs a user script with the tank's commands in scope.
export function runScript(marble, source, extras = {}, options = {}) {
  const api = scriptApi(marble, extras, options);
  const names = Object.keys(api);
  new Function(...names, source)(...names.map((k) => api[k]));
}
