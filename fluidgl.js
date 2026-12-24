// Marangoni Fluid WebGL2 GPU Engine (`FluidGL extends Fluid`):
//
// 100% WebGL2 GPU-accelerated physics + Retina Jacobian-AA display:
//   - Stockham radix-2 2D FFT on power-of-2 periodic/doubled/mirror domains
//     (Straight, Brick, Half-Drop, Walled DST/DCT, Open Sponge)
//   - Exact spectral NS vorticity-streamfunction integration + floor drag + curl injection
//   - Exact finite-depth Marangoni potential phi_M = IFFT(M(k) * FFT(Pi)) with overflow-safe M(k)
//   - 3-channel positivity-preserving FVM (Gamma_ink, G_weighted, Gamma_clear, frozenMask)
//   - BiMocq2 characteristic flow map (RGBA32F via texelFetch + clamped Catmull-Rom)
//   - High-res Ink/SDF Reference Atlas with batched drop stamps & GPU re-anchoring
//   - Zero per-frame gl.readPixels: single-pass Retina display blitted via ctx.drawImage()
//   - Seamless fallback to Fluid's Float64/Float32 CPU solver when WebGL2 is absent (e.g. Node)

import {
  Fluid,
  parseColor,
  parseColorRGBA,
  hermite1D,
  exactMarangoniMobility,
  torusBatchScale,
  computeRadialSteps,
  DROP_SHAPE_ANGLES,
  computePushedHoleShapes,
  makePeriodicRadialStepFn,
  sampleDropProfile,
  FILM_ALPHA,
  SMALL_PUSH,
  HOLES_CLOSE,
} from './fluid.js';
import { tileCell, latticeShifts, wrapX, wrapY } from './tile.js';
import {
  computeToolCorrection,
  computeDropObstacleCorrection,
  gridIdx,
} from './obstacles.js';
import { WEAVE_POINTS } from './engine.js';
import { PIN_CAP_EPS } from './pincap.js';

export { parseColor, parseColorRGBA, hermite1D, exactMarangoniMobility, FILM_ALPHA, SMALL_PUSH };

const BATCH_MAX = 24;
const SEG_MAX = 16;
const PUSH_MAX = 64;
const PIN_PHASE_ROWS = 8;
const TAU = Math.PI * 2;
const TOOL_GRIP = 0.6;
const REANCHOR_TICKS = 25;
const FLOW_CHAIN_MAX = 12;

// Shared GLSL inverse comb shear + flow map evaluation used by both reanchorAtlasMRT and displayRetina.
const GLSL_INVERT_POS_LIB = `
  uniform sampler2D uCombLut;
  uniform sampler2DArray uFlowChain;
  uniform int uFlowChainLen;
  uniform int uHasComb;
  uniform int uHasFlow;
  uniform vec4 uCombA;    // (ax, ay, mx, my)
  uniform vec4 uCombB;    // (nx, ny, s, phase)
  uniform vec4 uCombC;    // (alpha, lambda, mean, w)
  uniform vec4 uCombD;    // (kind: 1=whole, 2=line; p0/F0; p1/F1; tableLen)

  float gSmooth(float u) {
    if (u <= 0.0) return 0.0;
    if (u >= 1.0) return 1.0;
    return u * u * (3.0 - 2.0 * u);
  }

  float dgSmooth(float u) {
    return (u <= 0.0 || u >= 1.0) ? 0.0 : 6.0 * u * (1.0 - u);
  }

  float combShift(float d) {
    float s = uCombB.z;
    float m = mod(d - uCombB.w, s);
    if (m < 0.0) m += s;
    float near = min(m, s - m);
    float tblN = uCombD.w;
    float u = (near / (0.5 * s)) * tblN;
    int i0 = min(int(tblN) - 1, int(floor(u)));
    float t = u - float(i0);
    float r0 = texelFetch(uCombLut, ivec2(i0, 0), 0).r;
    float r1 = texelFetch(uCombLut, ivec2(i0 + 1, 0), 0).r;
    float rest = r0 + (r1 - r0) * t;
    return (uCombC.x * uCombC.y) / (near + uCombC.y) + rest - uCombC.z;
  }

  vec2 invertPos(vec2 pos) {
    vec2 p = pos;
    if (uHasComb == 1) {
      vec2 rx = p - uCombA.xy;
      float dPerp = dot(rx, uCombB.xy);
      float sh = combShift(dPerp);
      if (uCombD.x < 1.5) {
        float move = sh * (uCombD.z - uCombD.y);
        p -= uCombA.zw * move;
      } else {
        float a = dot(rx, uCombA.zw);
        float w = max(1e-6, uCombC.w);
        float F0 = uCombD.y;
        float F1 = uCombD.z;
        float a0 = a - sh * gSmooth((F1 - a) / w + 0.5);
        for (int it = 0; it < 6; it++) {
          float u = (F1 - a0) / w + 0.5;
          float f = a0 + sh * gSmooth(u) - a;
          if (abs(f) < 1e-6) break;
          a0 -= f / (1.0 - (sh * dgSmooth(u)) / w);
        }
        float aPrev = a0 + sh * gSmooth((F0 - a0) / w + 0.5);
        p += uCombA.zw * (aPrev - a);
      }
    }
    if (uHasFlow == 1) {
      vec2 d = sampleCatmullRG(uFlow, p, uFlowOrigin, uFlowCell, uFlowSize, uTileMode);
      p += d;
    }
    for (int k = 0; k < ${FLOW_CHAIN_MAX}; k++) {
      int idx = uFlowChainLen - 1 - k;
      if (idx < 0) break;
      p += sampleCatmullArrayRG(uFlowChain, idx, p, uFlowOrigin, uFlowCell, uFlowSize, uTileMode);
    }
    return p;
  }
`;

// Shared GLSL MUSCL van Leer face-flux helper used by fvmFaceAndFlux, toolFvmFluxBatch, and toolFvmFluxVel.
const GLSL_MUSCL_FLUX_LIB = `
  uniform sampler2D uFvm;

  float vl(float r) { return r > 0.0 ? (2.0 * r) / (1.0 + r) : 0.0; }

  float muscl(float cUp, float cDn, float cFar, bool hasFar) {
    if (cUp <= 0.0) return 0.0;
    if (!hasFar) return cUp;
    float d1 = cUp - cFar;
    float d2 = cDn - cUp;
    if (d1 * d2 <= 0.0) return cUp;
    return max(0.0, cUp + (d1 * d2) / (d1 + d2));
  }

  vec3 computeFaceFlux(ivec2 q, ivec2 dn, ivec2 farP, ivec2 farN, bool hasFarP, bool hasFarN, float vel) {
    vec4 fQ = texelFetch(uFvm, q, 0);
    vec4 fD = texelFetch(uFvm, dn, 0);
    vec4 fUp = vel > 0.0 ? fQ : fD;
    vec4 fDn = vel > 0.0 ? fD : fQ;
    bool hasFar = vel > 0.0 ? hasFarP : hasFarN;
    vec4 fFar = hasFar ? texelFetch(uFvm, vel > 0.0 ? farP : farN, 0) : fUp;

    float rInk = muscl(fUp.r, fDn.r, fFar.r, hasFar);
    float rClr = muscl(fUp.b, fDn.b, fFar.b, hasFar);
    float rTot = rInk + rClr;
    float rG = 0.0;
    if (rTot > 0.0) {
      float gTotUp = fUp.r + fUp.b;
      float gTotDn = fDn.r + fDn.b;
      float gTotFar = fFar.r + fFar.b;
      float gUp = gTotUp > 1e-12 ? fUp.g / gTotUp : 1.0;
      float gDn = gTotDn > 1e-12 ? fDn.g / gTotDn : gUp;
      float gFar = (hasFar && gTotFar > 1e-12) ? fFar.g / gTotFar : gUp;
      float gFace = gUp;
      float d1 = gUp - gFar;
      float d2 = gDn - gUp;
      if (d1 * d2 > 0.0) {
        gFace = clamp(gUp + (d1 * d2) / (d1 + d2), min(gUp, gDn), max(gUp, gDn));
      }
      rG = rTot * gFace;
    }
    return vec3(rInk, rG, rClr) * vel;
  }
`;

export const FLUID_GL_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
uniform int uUseAttr;
uniform vec2 uOrigin;
uniform vec2 uExtent;

void main() {
  if (uUseAttr == 1) {
    vec2 uv = (aPos - uOrigin) / uExtent;
    gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
  } else {
    vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  }
}`;

export const FLUID_GL_HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;

const float PI = 3.14159265358979323846;
const float TAU = 6.28318530717958647692;

uniform ivec2 uPhysSize;
uniform vec2 uPhysOrigin;
uniform vec2 uPhysCell;
uniform vec2 uDomainSize;
uniform vec2 uTankSize;
uniform int uTileMode; // 0 = open/walled clamp, 1 = straight, 2 = brick, 3 = halfDrop
uniform int uWalled;

int imod(int a, int m) {
  int r = a % m;
  return r < 0 ? r + m : r;
}

int floordiv(int a, int m) {
  int q = a / m;
  int r = a - q * m;
  return (r < 0) ? (q - 1) : q;
}

// Explicit lattice wrap matching tileCell(j, i, nx, ny, offset) in tile.js.
ivec2 wrapCell(ivec2 c, ivec2 n, int mode) {
  if (mode == 0) {
    return clamp(c, ivec2(0), n - 1);
  }
  int i = c.x;
  int j = c.y;
  if (mode == 2) {
    i += floordiv(j, n.y) * (n.x >> 1);
  } else if (mode == 3) {
    j += floordiv(i, n.x) * (n.y >> 1);
  }
  return ivec2(imod(i, n.x), imod(j, n.y));
}

vec2 wrapPos(vec2 p, vec2 tank, int mode) {
  if (mode == 0) return p;
  if (mode == 1) {
    return p - tank * floor(p / tank + 0.5);
  }
  if (mode == 2) {
    float row = floor(p.y / tank.y + 0.5);
    float py = p.y - row * tank.y;
    float sx = p.x - row * 0.5 * tank.x;
    float px = sx - tank.x * floor(sx / tank.x + 0.5);
    return vec2(px, py);
  }
  float col = floor(p.x / tank.x + 0.5);
  float px = p.x - col * tank.x;
  float sy = p.y - col * 0.5 * tank.y;
  float py = sy - tank.y * floor(sy / tank.y + 0.5);
  return vec2(px, py);
}

vec2 wrapRel(vec2 d, vec2 tank, int mode) {
  return wrapPos(d, tank, mode);
}

float cubicCatmull(float p0, float p1, float p2, float p3, float t) {
  return p1 + 0.5 * t * (p2 - p0 + t * (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3 + t * (3.0 * (p1 - p2) + p3 - p0)));
}

float cubicKeys(float p0, float p1, float p2, float p3, float t, float a) {
  float t2 = t * t;
  float t3 = t2 * t;
  return (a * t3 - 2.0 * a * t2 + a * t) * p0
    + ((a + 2.0) * t3 - (a + 3.0) * t2 + 1.0) * p1
    + (-(a + 2.0) * t3 + (2.0 * a + 3.0) * t2 - a * t) * p2
    + (-a * t3 + a * t2) * p3;
}

float sampleAtlasSdfKeys(sampler2D tex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode, float a, float sdfMax) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 t = f - vec2(b);
  float rows[4];
  for (int r = -1; r <= 2; r++) {
    int jj = b.y + r;
    float f0 = texelFetch(tex, wrapCell(ivec2(b.x - 1, jj), n, mode), 0).b;
    float f1 = texelFetch(tex, wrapCell(ivec2(b.x,     jj), n, mode), 0).b;
    float f2 = texelFetch(tex, wrapCell(ivec2(b.x + 1, jj), n, mode), 0).b;
    float f3 = texelFetch(tex, wrapCell(ivec2(b.x + 2, jj), n, mode), 0).b;
    rows[r + 1] = cubicKeys(f0, f1, f2, f3, t.x, a);
  }
  return clamp(cubicKeys(rows[0], rows[1], rows[2], rows[3], t.y, a), -sdfMax, sdfMax);
}

float evalCellSdf4x4(float cid16[16], float d16[16], float targetCid, vec2 t, float a, float sdfMax) {
  float rows[4];
  for (int r = 0; r < 4; r++) {
    int b = r * 4;
    float p0 = abs(cid16[b]     - targetCid) < 0.5 ? d16[b]     : -d16[b];
    float p1 = abs(cid16[b + 1] - targetCid) < 0.5 ? d16[b + 1] : -d16[b + 1];
    float p2 = abs(cid16[b + 2] - targetCid) < 0.5 ? d16[b + 2] : -d16[b + 2];
    float p3 = abs(cid16[b + 3] - targetCid) < 0.5 ? d16[b + 3] : -d16[b + 3];
    rows[r] = cubicKeys(p0, p1, p2, p3, t.x, a);
  }
  return clamp(cubicKeys(rows[0], rows[1], rows[2], rows[3], t.y, a), -sdfMax, sdfMax);
}

vec2 sampleBilinearRG(sampler2D tex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 a = f - vec2(b);
  vec2 q00 = texelFetch(tex, wrapCell(b, n, mode), 0).rg;
  vec2 q10 = texelFetch(tex, wrapCell(b + ivec2(1, 0), n, mode), 0).rg;
  vec2 q01 = texelFetch(tex, wrapCell(b + ivec2(0, 1), n, mode), 0).rg;
  vec2 q11 = texelFetch(tex, wrapCell(b + ivec2(1, 1), n, mode), 0).rg;
  return mix(mix(q00, q10, a.x), mix(q01, q11, a.x), a.y);
}

vec2 sampleTileField(sampler2D tex, vec2 d, vec2 tank, ivec2 sz) {
  vec2 maxIdx = vec2(sz - 1);
  vec2 f = clamp((d + 0.5 * tank) / tank * maxIdx, vec2(0.0), maxIdx - vec2(1e-5));
  ivec2 b = ivec2(floor(f));
  vec2 a = f - vec2(b);
  vec2 q00 = texelFetch(tex, b, 0).rg;
  vec2 q10 = texelFetch(tex, b + ivec2(1, 0), 0).rg;
  vec2 q01 = texelFetch(tex, b + ivec2(0, 1), 0).rg;
  vec2 q11 = texelFetch(tex, b + ivec2(1, 1), 0).rg;
  return mix(mix(q00, q10, a.x), mix(q01, q11, a.x), a.y);
}

vec2 sampleBilinearBA(sampler2D tex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 a = f - vec2(b);
  vec2 q00 = texelFetch(tex, wrapCell(b, n, mode), 0).ba;
  vec2 q10 = texelFetch(tex, wrapCell(b + ivec2(1, 0), n, mode), 0).ba;
  vec2 q01 = texelFetch(tex, wrapCell(b + ivec2(0, 1), n, mode), 0).ba;
  vec2 q11 = texelFetch(tex, wrapCell(b + ivec2(1, 1), n, mode), 0).ba;
  return mix(mix(q00, q10, a.x), mix(q01, q11, a.x), a.y);
}

vec2 sampleBSplineBA(sampler2D tex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 t = f - vec2(b);
  vec2 u = 1.0 - t;
  vec4 wx = vec4(u.x * u.x * u.x, 3.0 * t.x * t.x * t.x - 6.0 * t.x * t.x + 4.0,
                 -3.0 * t.x * t.x * t.x + 3.0 * t.x * t.x + 3.0 * t.x + 1.0, t.x * t.x * t.x) / 6.0;
  vec4 wy = vec4(u.y * u.y * u.y, 3.0 * t.y * t.y * t.y - 6.0 * t.y * t.y + 4.0,
                 -3.0 * t.y * t.y * t.y + 3.0 * t.y * t.y + 3.0 * t.y + 1.0, t.y * t.y * t.y) / 6.0;
  vec2 sum = vec2(0.0);
  for (int r = -1; r <= 2; r++) {
    int jj = mode == 0 ? clamp(b.y + r, 0, n.y - 1) : b.y + r;
    vec2 row = vec2(0.0);
    for (int c = -1; c <= 2; c++) {
      int ii = mode == 0 ? clamp(b.x + c, 0, n.x - 1) : b.x + c;
      vec2 v = texelFetch(tex, mode == 0 ? ivec2(ii, jj) : wrapCell(ivec2(ii, jj), n, mode), 0).ba;
      row += v * (c == -1 ? wx.x : c == 0 ? wx.y : c == 1 ? wx.z : wx.w);
    }
    sum += row * (r == -1 ? wy.x : r == 0 ? wy.y : r == 1 ? wy.z : wy.w);
  }
  return sum;
}

vec2 sampleCatmullRG(sampler2D tex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 t = f - vec2(b);
  vec2 rows[4];
  vec2 lo = vec2(1e30);
  vec2 hi = vec2(-1e30);
  for (int r = -1; r <= 2; r++) {
    int jj = b.y + r;
    vec2 f0 = texelFetch(tex, wrapCell(ivec2(b.x - 1, jj), n, mode), 0).rg;
    vec2 f1 = texelFetch(tex, wrapCell(ivec2(b.x,     jj), n, mode), 0).rg;
    vec2 f2 = texelFetch(tex, wrapCell(ivec2(b.x + 1, jj), n, mode), 0).rg;
    vec2 f3 = texelFetch(tex, wrapCell(ivec2(b.x + 2, jj), n, mode), 0).rg;
    if (r == 0 || r == 1) {
      lo = min(lo, min(f1, f2));
      hi = max(hi, max(f1, f2));
    }
    rows[r + 1] = vec2(
      cubicCatmull(f0.x, f1.x, f2.x, f3.x, t.x),
      cubicCatmull(f0.y, f1.y, f2.y, f3.y, t.x)
    );
  }
  vec2 res = vec2(
    cubicCatmull(rows[0].x, rows[1].x, rows[2].x, rows[3].x, t.y),
    cubicCatmull(rows[0].y, rows[1].y, rows[2].y, rows[3].y, t.y)
  );
  return clamp(res, lo, hi);
}

vec2 sampleCatmullArrayRG(sampler2DArray tex, int layer, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 t = f - vec2(b);
  vec2 rows[4];
  vec2 lo = vec2(1e30);
  vec2 hi = vec2(-1e30);
  for (int r = -1; r <= 2; r++) {
    int jj = b.y + r;
    vec2 f0 = texelFetch(tex, ivec3(wrapCell(ivec2(b.x - 1, jj), n, mode), layer), 0).rg;
    vec2 f1 = texelFetch(tex, ivec3(wrapCell(ivec2(b.x,     jj), n, mode), layer), 0).rg;
    vec2 f2 = texelFetch(tex, ivec3(wrapCell(ivec2(b.x + 1, jj), n, mode), layer), 0).rg;
    vec2 f3 = texelFetch(tex, ivec3(wrapCell(ivec2(b.x + 2, jj), n, mode), layer), 0).rg;
    if (r == 0 || r == 1) {
      lo = min(lo, min(f1, f2));
      hi = max(hi, max(f1, f2));
    }
    rows[r + 1] = vec2(
      cubicCatmull(f0.x, f1.x, f2.x, f3.x, t.x),
      cubicCatmull(f0.y, f1.y, f2.y, f3.y, t.x)
    );
  }
  vec2 res = vec2(
    cubicCatmull(rows[0].x, rows[1].x, rows[2].x, rows[3].x, t.y),
    cubicCatmull(rows[0].y, rows[1].y, rows[2].y, rows[3].y, t.y)
  );
  return clamp(res, lo, hi);
}

bool isPosFrozen(sampler2D frozenTex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 c = wrapCell(ivec2(floor(f)), n, mode);
  return texelFetch(frozenTex, c, 0).r > 0.5;
}

vec2 clampBacktraceFrozen(sampler2D frozenTex, vec2 sx, vec2 bx, vec2 origin, vec2 cellSz, ivec2 n, int mode, int walled, vec2 tankSz) {
  if (!isPosFrozen(frozenTex, bx, origin, cellSz, n, mode)) return bx;
  float lo = 0.0;
  float hi = 1.0;
  vec2 lastFluid = sx;
  vec2 ht = 0.5 * tankSz;
  for (int s = 0; s < 5; s++) {
    float mid = 0.5 * (lo + hi);
    vec2 mPos = mix(sx, bx, mid);
    if (walled == 1) mPos = clamp(mPos, -ht, ht);
    if (isPosFrozen(frozenTex, mPos, origin, cellSz, n, mode)) {
      hi = mid;
    } else {
      lo = mid;
      lastFluid = mPos;
    }
  }
  return lastFluid;
}

vec2 sampleFlowSafe(sampler2D flowTex, sampler2D frozenTex, vec2 posMm, vec2 selfDisp, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  bool anyFrozen = false;
  for (int r = -1; r <= 2; r++) {
    for (int col = -1; col <= 2; col++) {
      if (texelFetch(frozenTex, wrapCell(ivec2(b.x + col, b.y + r), n, mode), 0).r > 0.5) {
        anyFrozen = true;
        break;
      }
    }
    if (anyFrozen) break;
  }
  if (!anyFrozen) return sampleCatmullRG(flowTex, posMm, origin, cellSz, n, mode);
  vec2 t = f - vec2(b);
  ivec2 qs[4];
  qs[0] = wrapCell(b, n, mode);
  qs[1] = wrapCell(b + ivec2(1, 0), n, mode);
  qs[2] = wrapCell(b + ivec2(0, 1), n, mode);
  qs[3] = wrapCell(b + ivec2(1, 1), n, mode);
  float ws[4];
  ws[0] = (1.0 - t.x) * (1.0 - t.y);
  ws[1] = t.x * (1.0 - t.y);
  ws[2] = (1.0 - t.x) * t.y;
  ws[3] = t.x * t.y;
  vec2 acc = vec2(0.0);
  float wSum = 0.0;
  for (int k = 0; k < 4; k++) {
    if (texelFetch(frozenTex, qs[k], 0).r < 0.5) {
      acc += texelFetch(flowTex, qs[k], 0).rg * ws[k];
      wSum += ws[k];
    }
  }
  return wSum > 1e-6 ? acc / wSum : selfDisp;
}

float sampleCatmullR(sampler2D tex, vec2 posMm, vec2 origin, vec2 cellSz, ivec2 n, int mode) {
  vec2 f = (posMm - origin) / cellSz - 0.5;
  if (mode == 0) f = clamp(f, vec2(0.0), vec2(n) - vec2(1.00001));
  ivec2 b = ivec2(floor(f));
  vec2 t = f - vec2(b);
  float rows[4];
  float lo = 1e30;
  float hi = -1e30;
  for (int r = -1; r <= 2; r++) {
    int jj = b.y + r;
    float f0 = texelFetch(tex, wrapCell(ivec2(b.x - 1, jj), n, mode), 0).r;
    float f1 = texelFetch(tex, wrapCell(ivec2(b.x,     jj), n, mode), 0).r;
    float f2 = texelFetch(tex, wrapCell(ivec2(b.x + 1, jj), n, mode), 0).r;
    float f3 = texelFetch(tex, wrapCell(ivec2(b.x + 2, jj), n, mode), 0).r;
    if (r == 0 || r == 1) {
      lo = min(lo, min(f1, f2));
      hi = max(hi, max(f1, f2));
    }
    rows[r + 1] = cubicCatmull(f0, f1, f2, f3, t.x);
  }
  return clamp(cubicCatmull(rows[0], rows[1], rows[2], rows[3], t.y), lo, hi);
}

float exactMob(float k, float H, float eta, float KScale) {
  if (k <= 0.0 || eta <= 0.0) return 0.0;
  float x = k * H;
  if (x < 0.05) {
    float x2 = x * x;
    return KScale * (H / (4.0 * eta)) * (1.0 - (2.0 / 15.0) * x2 + (46.0 / 4725.0) * x2 * x2);
  }
  if (x <= 15.0) {
    float sh = sinh(x);
    float sh2 = sinh(2.0 * x);
    return KScale * (sh * sh - x * x) / (eta * k * (sh2 - 2.0 * x));
  }
  return KScale / (2.0 * eta * k);
}
`;

// Shared GLSL exact singular-core radial-push forward & inverse helpers (zero texture(), zero GL_REPEAT).
const GLSL_RADIAL_PUSH_LIB = `
  uniform sampler2D uTileField;
  uniform ivec2 uTileFieldSize;
  uniform int uHasTileField;
  uniform int uRadialSteps;
  uniform int uCount;
  uniform vec4 uParamA[${BATCH_MAX}]; // push: (cx, cy, s, reach); seg: (bx, by, ex, ey)

  vec2 stepRadial(vec2 p, float invN) {
    vec2 outP = p;
    float minS = min(uTankSize.x, uTankSize.y);
    float tileMaxReach = 0.48 * minS;
    float r0 = 0.25 * minS;
    float r1 = 0.45 * minS;
    for (int k = 0; k < ${BATCH_MAX}; k++) {
      if (k >= uCount) break;
      vec4 pr = uParamA[k];
      float ds = pr.z * invN;
      vec2 d = wrapRel(p - pr.xy, uTankSize, uTileMode);
      float effReach = (pr.w > 0.0 && uTileMode > 0) ? min(pr.w, tileMaxReach) : pr.w;
      float r2 = dot(d, d);
      if (effReach > 0.0 && r2 >= effReach * effReach) continue;
      if (r2 < 1e-12) {
        outP.x += sqrt(max(0.0, ds));
      } else if (effReach <= 0.0 && uTileMode > 0) {
        float fLin = ds / (2.0 * r2);
        float f = fLin;
        if (r2 < r1 * r1) {
          float fEx = sqrt(max(0.0, 1.0 + ds / r2)) - 1.0;
          if (r2 <= r0 * r0) {
            f = fEx;
          } else {
            float u = (sqrt(r2) - r0) / (r1 - r0);
            float w = cos(u * (0.5 * PI));
            w = w * w;
            f = fLin + (fEx - fLin) * w;
          }
        }
        outP += d * f;
      } else {
        float f = sqrt(max(0.0, 1.0 + ds / r2)) - 1.0;
        if (effReach > 0.0) {
          float r = sqrt(r2);
          float halfR = 0.5 * effReach;
          if (r > halfR) {
            float cf = cos(((r - halfR) / halfR) * (0.5 * PI));
            f *= cf * cf;
          }
        }
        outP += d * f;
      }
      if (effReach <= 0.0 && uHasTileField == 1) {
        outP += (PI * ds) * sampleTileField(uTileField, d, uTankSize, uTileFieldSize);
      }
    }
    return outP;
  }

  vec2 invSingleRadial(vec2 d, float ds, float effReach, float minS) {
    float r2 = dot(d, d);
    if (ds <= 0.0 || r2 < 1e-24) return vec2(0.0);
    float rp = sqrt(r2);
    if (effReach > 0.0 && rp >= effReach) return d;
    if (rp <= sqrt(ds)) return vec2(0.0);

    float rBack;
    if (uTileMode > 0 && effReach <= 0.0) {
      float r0 = 0.25 * minS;
      float r1 = 0.45 * minS;
      float rp0 = sqrt(r0 * r0 + ds);
      float rp1 = r1 + ds / (2.0 * r1);
      if (rp <= rp0) {
        rBack = sqrt(max(0.0, r2 - ds));
      } else if (rp >= rp1) {
        rBack = 0.5 * (rp + sqrt(max(0.0, r2 - 2.0 * ds)));
      } else {
        rBack = max(r0, sqrt(max(0.0, r2 - ds)));
        for (int it = 0; it < 4; it++) {
          float u = (rBack - r0) / (r1 - r0);
          float w = cos(u * (0.5 * PI));
          w = w * w;
          float rB2 = rBack * rBack;
          float fLin = ds / (2.0 * rB2);
          float fEx = sqrt(1.0 + ds / rB2) - 1.0;
          float fwd = rBack * (1.0 + fLin + (fEx - fLin) * w);
          rBack = clamp(rBack + (rp - fwd), r0, r1);
        }
      }
    } else if (effReach > 0.0) {
      float halfR = 0.5 * effReach;
      float rpHalf = sqrt(halfR * halfR + ds);
      if (rp <= rpHalf) {
        rBack = sqrt(max(0.0, r2 - ds));
      } else {
        rBack = max(halfR, sqrt(max(0.0, r2 - ds)));
        for (int it = 0; it < 4; it++) {
          float cf = cos(((rBack - halfR) / halfR) * (0.5 * PI));
          float f = (sqrt(1.0 + ds / (rBack * rBack)) - 1.0) * cf * cf;
          float fwd = rBack * (1.0 + f);
          rBack = clamp(rBack + (rp - fwd), halfR, effReach);
        }
      }
    } else {
      rBack = sqrt(max(0.0, r2 - ds));
    }
    return d * (rBack / rp);
  }

  vec2 evalOtherRadialDisp(vec2 p, float invN, int skipIdx) {
    vec2 ox = vec2(0.0);
    float minS = min(uTankSize.x, uTankSize.y);
    float tileMaxReach = 0.48 * minS;
    float r0 = 0.25 * minS;
    float r1 = 0.45 * minS;
    float r0sq = r0 * r0;
    float r1sq = r1 * r1;
    for (int k = 0; k < ${BATCH_MAX}; k++) {
      if (k >= uCount) break;
      vec4 pr = uParamA[k];
      float ds = pr.z * invN;
      if (ds <= 0.0) continue;
      vec2 d = wrapRel(p - pr.xy, uTankSize, uTileMode);
      float effReach = (pr.w > 0.0 && uTileMode > 0) ? min(pr.w, tileMaxReach) : pr.w;
      float r2 = dot(d, d);
      if (effReach > 0.0 && r2 >= effReach * effReach) continue;
      if (k != skipIdx) {
        if (r2 < 1e-12) {
          ox.x += sqrt(ds);
        } else if (uTileMode > 0 && effReach <= 0.0) {
          float fLin = ds / (2.0 * r2);
          float f = fLin;
          if (r2 < r1sq) {
            float fEx = sqrt(1.0 + ds / r2) - 1.0;
            if (r2 <= r0sq) {
              f = fEx;
            } else {
              float u = (sqrt(r2) - r0) / (r1 - r0);
              float w = cos(u * (0.5 * PI));
              w = w * w;
              f = fLin + (fEx - fLin) * w;
            }
          }
          ox += d * f;
        } else {
          float f = sqrt(1.0 + ds / r2) - 1.0;
          if (effReach > 0.0) {
            float r = sqrt(r2);
            float halfR = 0.5 * effReach;
            if (r > halfR) {
              float cf = cos(((r - halfR) / halfR) * (0.5 * PI));
              f *= cf * cf;
            }
          }
          ox += d * f;
        }
      }
      if (effReach <= 0.0 && uHasTileField == 1) {
        ox += (PI * ds) * sampleTileField(uTileField, d, uTankSize, uTileFieldSize);
      }
    }
    return ox;
  }

  vec2 invertRadialBatch(vec2 pos) {
    vec2 bx = pos;
    int steps = max(1, uRadialSteps);
    float invN = 1.0 / float(steps);
    float minS = min(uTankSize.x, uTankSize.y);
    float tileMaxReach = 0.48 * minS;
    for (int m = 0; m < 64; m++) {
      if (m >= steps) break;
      int kStar = -1;
      float bestScore = 0.0;
      vec4 prStar = vec4(0.0);
      for (int k = 0; k < ${BATCH_MAX}; k++) {
        if (k >= uCount) break;
        vec4 pr = uParamA[k];
        float ds = pr.z * invN;
        if (ds <= 0.0) continue;
        vec2 d = wrapRel(bx - pr.xy, uTankSize, uTileMode);
        float effReach = (pr.w > 0.0 && uTileMode > 0) ? min(pr.w, tileMaxReach) : pr.w;
        float r2 = dot(d, d);
        if (effReach > 0.0 && r2 >= effReach * effReach) continue;
        float sc = ds / max(1e-6, r2);
        if (sc > bestScore) {
          bestScore = sc;
          kStar = k;
          prStar = pr;
        }
      }
      if (kStar < 0) continue;
      if (bestScore <= 0.04) {
        vec2 q = bx;
        for (int it = 0; it < 4; it++) {
          vec2 allD = evalOtherRadialDisp(q, invN, -1);
          vec2 nq = bx - allD;
          vec2 err = wrapRel(nq - q, uTankSize, uTileMode);
          q = nq;
          if (dot(err, err) < 1e-8) break;
        }
        bx = q;
        continue;
      }
      float dsStar = prStar.z * invN;
      float effReachStar = (prStar.w > 0.0 && uTileMode > 0) ? min(prStar.w, tileMaxReach) : prStar.w;
      vec2 d0 = wrapRel(bx - prStar.xy, uTankSize, uTileMode);
      vec2 q = bx + (invSingleRadial(d0, dsStar, effReachStar, minS) - d0);
      if (uCount > 1 || (effReachStar <= 0.0 && uHasTileField == 1)) {
        for (int it = 0; it < 4; it++) {
          vec2 otherD = evalOtherRadialDisp(q, invN, kStar);
          vec2 tRel = wrapRel(bx - otherD - prStar.xy, uTankSize, uTileMode);
          vec2 nq = bx - otherD + (invSingleRadial(tRel, dsStar, effReachStar, minS) - tRel);
          vec2 err = wrapRel(nq - q, uTankSize, uTileMode);
          q = nq;
          if (dot(err, err) < 1e-8) break;
        }
      }
      bx = q;
    }
    if (uWalled == 1) {
      vec2 ht = 0.5 * uTankSize;
      bx = clamp(bx, -ht, ht);
    }
    return bx;
  }
`;

export const FLUID_GL_SHADERS = {
  // Packs a real grid field onto the spectral box (Straight, Brick, Half-Drop, Walled odd/even, Open).
  packFFT: `
    uniform sampler2D uSrc;
    uniform int uBoundaryMode; // 0=open, 1=straight, 2=brick, 3=halfDrop, 4=walledOdd, 5=walledEven
    uniform int uChan;         // 0=r, 1=g
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      int nx = uPhysSize.x;
      int ny = uPhysSize.y;
      ivec2 sc = c;
      float sgn = 1.0;
      if (uBoundaryMode == 2 && c.y >= ny) {
        sc = ivec2((c.x + (nx >> 1)) % nx, c.y - ny);
      } else if (uBoundaryMode == 3 && c.x >= nx) {
        sc = ivec2(c.x - nx, (c.y + (ny >> 1)) % ny);
      } else if (uBoundaryMode == 4 || uBoundaryMode == 5) {
        if (c.x >= nx) { sc.x = 2 * nx - 1 - c.x; if (uBoundaryMode == 4) sgn = -sgn; }
        if (c.y >= ny) { sc.y = 2 * ny - 1 - c.y; if (uBoundaryMode == 4) sgn = -sgn; }
      }
      vec4 v = texelFetch(uSrc, sc, 0);
      float val = (uChan == 1) ? v.g : v.r;
      outColor = vec4(sgn * val, 0.0, 0.0, 0.0);
    }
  `,

  // Radix-2 Stockham FFT butterfly stage (no bit-reversal needed); butterflies .xy and .zw independently.
  fftStage: `
    uniform sampler2D uSrc;
    uniform sampler2D uTwiddle;
    uniform int uTwiddleStride;
    uniform int uN;
    uniform int uAxis;
    uniform int uSub;
    uniform float uDir;   // +1 forward, -1 inverse
    uniform float uScale; // 1.0 except 1/(fx*fy) on final inverse stage
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      int k = (uAxis == 0) ? c.x : c.y;
      int twoSub = uSub << 1;
      int halfN = uN >> 1;
      int p = k / twoSub;
      int r = k - p * twoSub;
      int q = r < uSub ? r : r - uSub;
      int i0 = p * uSub + q;
      int i1 = i0 + halfN;
      ivec2 p0 = (uAxis == 0) ? ivec2(i0, c.y) : ivec2(c.x, i0);
      ivec2 p1 = (uAxis == 0) ? ivec2(i1, c.y) : ivec2(c.x, i1);
      vec4 a = texelFetch(uSrc, p0, 0);
      vec4 b = texelFetch(uSrc, p1, 0);
      int stepN = uN / twoSub;
      vec2 tw = texelFetch(uTwiddle, ivec2(q * stepN * uTwiddleStride, 0), 0).xy;
      float co = tw.x;
      float si = uDir > 0.0 ? tw.y : -tw.y;
      vec2 t1 = vec2(b.x * co - b.y * si, b.x * si + b.y * co);
      vec2 t2 = vec2(b.z * co - b.w * si, b.z * si + b.w * co);
      vec4 res = (r < uSub) ? vec4(a.xy + t1, a.zw + t2) : vec4(a.xy - t1, a.zw - t2);
      outColor = res * uScale;
    }
  `,

  // Spectral multiplier: mode 0 = viscous+floor-drag decay & pack (w_hat in .xy, psi_hat in .zw); mode 1 = M(k)*Pi_hat in .xy.
  spectralFilter: `
    uniform sampler2D uSrc;
    uniform ivec2 uFftSize;
    uniform vec2 uFftBox;
    uniform int uMode;       // 0 = vort+psi, 1 = marangoni phiM
    uniform int uGlideCheck; // 1 for brick/halfDrop
    uniform float uNu;
    uniform float uLambda0;
    uniform float uDt;
    uniform float uBathDepth;
    uniform float uEtaEff;
    uniform float uKScale;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      int kxInt = c.x < (uFftSize.x >> 1) ? c.x : c.x - uFftSize.x;
      int kyInt = c.y < (uFftSize.y >> 1) ? c.y : c.y - uFftSize.y;
      bool oddGlide = (uGlideCheck == 1) && (((kxInt + kyInt) & 1) != 0);
      float kx = TAU * float(kxInt) / uFftBox.x;
      float ky = TAU * float(kyInt) / uFftBox.y;
      float kk = kx * kx + ky * ky;
      if (kk <= 0.0 || oddGlide) {
        outColor = vec4(0.0, 0.0, 0.0, 0.0);
        return;
      }
      vec2 spec = texelFetch(uSrc, c, 0).xy;
      if (uMode == 0) {
        float decay = uDt > 0.0 ? exp(-(uNu * kk + uLambda0) * uDt) : 1.0;
        vec2 w = spec * decay;
        vec2 psi = w / kk;
        outColor = vec4(w.x, w.y, psi.x, psi.y);
      } else {
        float kRel = length(vec2(2.0 * float(kxInt) / float(uFftSize.x), 2.0 * float(kyInt) / float(uFftSize.y)));
        float kEx = max(0.0, kRel - 0.25);
        float dealias = exp(-14.0 * kEx * kEx * kEx * kEx);
        float m = exactMob(sqrt(kk), uBathDepth, uEtaEff, uKScale) * dealias;
        outColor = vec4(spec * m, 0.0, 0.0);
      }
    }
  `,

  // Unpacks w (sponge-damped, from .r) & psi (from .b) and computes u_inc = (d psi/dy, -d psi/dx) honoring walls/frozen.
  unpackVortAndVel: `
    uniform sampler2D uFft;
    uniform sampler2D uFvm;
    uniform sampler2D uSponge;
    uniform sampler2D uObsIdx;
    uniform int uHasObs;
    uniform int uKeepSolidW;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 sp = texelFetch(uFft, c, 0);
      float sponge = texelFetch(uSponge, c, 0).r;
      float frozen = texelFetch(uFvm, c, 0).a;
      float w = sp.r * sponge;
      float psi = sp.b;
      if (frozen > 0.5) {
        bool keepW = uKeepSolidW == 1 || (uHasObs == 1 && texelFetch(uObsIdx, c, 0).r > -0.5);
        outColor = vec4(keepW ? w : 0.0, psi, 0.0, 0.0);
        return;
      }
      float pL, pR, pD, pU;
      if (uTileMode > 0) {
        pL = texelFetch(uFft, wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode), 0).b;
        pR = texelFetch(uFft, wrapCell(c + ivec2( 1, 0), uPhysSize, uTileMode), 0).b;
        pD = texelFetch(uFft, wrapCell(c + ivec2( 0,-1), uPhysSize, uTileMode), 0).b;
        pU = texelFetch(uFft, wrapCell(c + ivec2( 0, 1), uPhysSize, uTileMode), 0).b;
      } else if (uWalled == 1) {
        pL = c.x > 0 ? texelFetch(uFft, c + ivec2(-1, 0), 0).b : -psi;
        pR = c.x < uPhysSize.x - 1 ? texelFetch(uFft, c + ivec2(1, 0), 0).b : -psi;
        pD = c.y > 0 ? texelFetch(uFft, c + ivec2(0, -1), 0).b : -psi;
        pU = c.y < uPhysSize.y - 1 ? texelFetch(uFft, c + ivec2(0, 1), 0).b : -psi;
      } else {
        pL = texelFetch(uFft, ivec2(imod(c.x - 1, uPhysSize.x), c.y), 0).b;
        pR = texelFetch(uFft, ivec2(imod(c.x + 1, uPhysSize.x), c.y), 0).b;
        pD = texelFetch(uFft, ivec2(c.x, imod(c.y - 1, uPhysSize.y)), 0).b;
        pU = texelFetch(uFft, ivec2(c.x, imod(c.y + 1, uPhysSize.y)), 0).b;
      }
      float ux = (pU - pD) / (2.0 * uPhysCell.y);
      float uy = -(pR - pL) / (2.0 * uPhysCell.x);
      outColor = vec4(w, psi, ux, uy);
    }
  `,

  // Semi-Lagrangian clamped Catmull-Rom vorticity advection (pure advection; no dynamic arrays/loops).
  advectVort: `
    uniform sampler2D uVort;
    uniform sampler2D uFvm;
    uniform sampler2D uObsIdx;
    uniform int uHasObs;
    uniform float uDt;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 cur = texelFetch(uVort, c, 0);
      float frozen = texelFetch(uFvm, c, 0).a;
      if (frozen > 0.5) {
        if (uHasObs == 1 && texelFetch(uObsIdx, c, 0).r > -0.5) {
          outColor = cur;
        } else {
          outColor = vec4(0.0, cur.gba);
        }
        return;
      }
      vec2 x = uPhysOrigin + (vec2(c) + 0.5) * uPhysCell;
      vec2 v0 = cur.ba;
      vec2 mid = x - 0.5 * uDt * v0;
      vec2 vMid = sampleBilinearBA(uVort, mid, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
      vec2 srcPos = x - uDt * vMid;
      float wNew = sampleCatmullR(uVort, srcPos, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
      outColor = vec4(wNew, cur.gba);
    }
  `,

  // Gathers psi0 on packed quartets of rim cells into a ceil(m/4) x 1 RGBA32F buffer.
  obsGatherPsi: `
    uniform sampler2D uVort;
    uniform sampler2D uRimCoords;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 qv = texelFetch(uRimCoords, c, 0);
      vec4 outPsi = vec4(0.0);
      int q0 = int(floor(qv.r + 0.5));
      int q1 = int(floor(qv.g + 0.5));
      int q2 = int(floor(qv.b + 0.5));
      int q3 = int(floor(qv.a + 0.5));
      if (q0 >= 0) outPsi.r = texelFetch(uVort, ivec2(q0 % uPhysSize.x, q0 / uPhysSize.x), 0).g;
      if (q1 >= 0) outPsi.g = texelFetch(uVort, ivec2(q1 % uPhysSize.x, q1 / uPhysSize.x), 0).g;
      if (q2 >= 0) outPsi.b = texelFetch(uVort, ivec2(q2 % uPhysSize.x, q2 / uPhysSize.x), 0).g;
      if (q3 >= 0) outPsi.a = texelFetch(uVort, ivec2(q3 % uPhysSize.x, q3 / uPhysSize.x), 0).g;
      outColor = outPsi;
    }
  `,

  // Evaluates gamma_r = -sum_c dot(invA[c, r], psiB[c]) into an m x 1 RGBA32F buffer (const-bounded loop).
  obsMatvec: `
    uniform sampler2D uInvA;
    uniform sampler2D uPsiB;
    uniform int uCols;
    void main() {
      int r = int(gl_FragCoord.x);
      float acc = 0.0;
      for (int c = 0; c < 512; c++) {
        if (c >= uCols) break;
        vec4 rowChunk = texelFetch(uInvA, ivec2(c, r), 0);
        vec4 psiChunk = texelFetch(uPsiB, ivec2(c, 0), 0);
        acc -= dot(rowChunk, psiChunk);
      }
      outColor = vec4(acc, 0.0, 0.0, 1.0);
    }
  `,

  // Adds solved deltaGamma to rim cells and zeroes strictly interior solid cells on the vorticity grid.
  obsInjectGamma: `
    uniform sampler2D uVort;
    uniform sampler2D uObsIdx;
    uniform sampler2D uGamma;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 cur = texelFetch(uVort, c, 0);
      float idx = texelFetch(uObsIdx, c, 0).r;
      if (idx >= -0.5) {
        int r = int(floor(idx + 0.5));
        float gVal = texelFetch(uGamma, ivec2(r, 0), 0).r;
        outColor = vec4(cur.r + gVal, cur.gba);
      } else {
        outColor = cur;
      }
    }
  `,

  // Smoothly infills frozen cells' Pi from neighboring fluid cells so frozen shapes stay neutral in Marangoni FFT.
  infillFrozenPi: `
    uniform sampler2D uPi;
    uniform sampler2D uFvm;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      float frozen = texelFetch(uFvm, c, 0).a;
      if (frozen < 0.5) {
        outColor = texelFetch(uPi, c, 0);
        return;
      }
      ivec2 offsets[4];
      offsets[0] = ivec2(-1, 0);
      offsets[1] = ivec2( 1, 0);
      offsets[2] = ivec2( 0,-1);
      offsets[3] = ivec2( 0, 1);
      float sum = 0.0;
      float cnt = 0.0;
      for (int k = 0; k < 4; k++) {
        ivec2 nc = c + offsets[k];
        if (uTileMode == 0 && (nc.x < 0 || nc.x >= uPhysSize.x || nc.y < 0 || nc.y >= uPhysSize.y)) continue;
        ivec2 wc = wrapCell(nc, uPhysSize, uTileMode);
        if (texelFetch(uFvm, wc, 0).a < 0.5) {
          sum += texelFetch(uPi, wc, 0).r;
          cnt += 1.0;
        }
      }
      float outPi = cnt > 0.5 ? sum / cnt : texelFetch(uPi, c, 0).r;
      outColor = vec4(outPi, 0.0, 0.0, 0.0);
    }
  `,

  // Impulse curl injection from texture-backed push list (ONLY run when nPush > 0; zero uniform arrays).
  injectVortPush: `
    uniform sampler2D uVort;
    uniform sampler2D uFvm;
    uniform sampler2D uPushTex; // PUSH_MAX x 2 RGBA32F: row 0 = (px, py, fx, fy), row 1 = (dWake, alpha, bodyScale, dtPiece)
    uniform float uDt;
    uniform int uPushCount;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 cur = texelFetch(uVort, c, 0);
      float frozen = texelFetch(uFvm, c, 0).a;
      if (frozen > 0.5) {
        outColor = cur;
        return;
      }
      vec2 x = uPhysOrigin + (vec2(c) + 0.5) * uPhysCell;
      float hMax = max(uPhysCell.x, uPhysCell.y);
      float wNew = cur.r;
      for (int k = 0; k < ${PUSH_MAX}; k++) {
        if (k >= uPushCount) break;
        vec4 pf = texelFetch(uPushTex, ivec2(k, 0), 0);
        if (pf.z == 0.0 && pf.w == 0.0) continue;
        vec4 pm = texelFetch(uPushTex, ivec2(k, 1), 0);
        float dWake = pm.r;
        float pDt = pm.a > 0.0 ? pm.a : uDt;
        float sigma = max(dWake * 0.5, 0.7 * hMax);
        float reach = 3.5 * sigma;
        vec2 d = wrapRel(x - pf.xy, uTankSize, uTileMode);
        float r2 = dot(d, d);
        if (r2 <= reach * reach) {
          float sig4 = sigma * sigma * sigma * sigma;
          float coef = pDt / (TAU * sig4);
          wNew += coef * (pf.z * d.y - pf.w * d.x) * exp(-r2 / (2.0 * sigma * sigma));
        }
      }
      outColor = vec4(wNew, cur.gba);
    }
  `,

  // Computes implicit relative-drag force, multi-tooth coupled alpha, and wide-tine bodyScale on GPU (PUSH_MAX x 3 RGBA32F).
  computePinDrag: `
    uniform sampler2D uVort;
    uniform sampler2D uFvm;
    uniform sampler2D uRawPush;  // PUSH_MAX x 4 RGBA32F
    uniform sampler2D uPinPhase; // PUSH_MAX x PIN_PHASE_ROWS RGBA32F
    uniform int uCount;
    uniform float uPushScale;
    uniform float uVisc;
    uniform float uEps;

    float pinLim(float r, float a, float L) {
      float rCore = a + (L > 0.0 ? -L * log(1.0 - uEps) : 0.0);
      return (r < rCore) ? 1.0 : (1.0 - uEps);
    }

    vec4 evalDragIdx(int idx, float hMax) {
      vec4 r0 = texelFetch(uRawPush, ivec2(idx, 0), 0);
      vec4 r1 = texelFetch(uRawPush, ivec2(idx, 1), 0);
      vec4 r2 = texelFetch(uRawPush, ivec2(idx, 2), 0);
      vec2 mid = 0.5 * (r0.xy + r0.zw);
      vec2 t = r1.xy;
      float U = r1.z;
      float dWake = r1.w;
      float dtP = r2.x;
      vec2 ub = sampleBilinearBA(uVort, uTileMode > 0 ? wrapPos(mid, uTankSize, uTileMode) : mid, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
      float ut = dot(ub, t);
      float r0Rel = max(0.0, U - ut);
      float sigma = max(dWake * 0.5, 0.7 * hMax);
      if (uPushScale <= 0.0 || r0Rel <= 0.0) {
        return vec4(0.0, 0.0, ut, sigma);
      }
      float vis = max(1.0, uVisc);
      float ReRel = (r0Rel * dWake) / vis;
      float Cd = uPushScale * (1.0 + 10.0 / pow(max(ReRel, 0.1), 2.0 / 3.0));
      float cDrag = 0.5 * dWake * Cd;
      float kImp = (cDrag * dtP) / (4.0 * PI * sigma * sigma);
      float rRel = (2.0 * r0Rel) / (1.0 + sqrt(1.0 + 4.0 * kImp * r0Rel));
      float Fn = cDrag * rRel * rRel;
      float dPhase = TAU * 0.2 * ((rRel * dtP) / max(0.5, dWake));
      return vec4(rRel, Fn, dPhase, ut);
    }

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      int k = c.x;
      int row = c.y;
      vec4 r0 = texelFetch(uRawPush, ivec2(k, 0), 0);
      vec4 r1 = texelFetch(uRawPush, ivec2(k, 1), 0);
      vec4 r2 = texelFetch(uRawPush, ivec2(k, 2), 0);
      vec4 r3 = texelFetch(uRawPush, ivec2(k, 3), 0);
      vec2 mid = 0.5 * (r0.xy + r0.zw);
      vec2 t = r1.xy;
      float U = r1.z;
      float dWake = r1.w;
      float dtP = r2.x;
      float L = r2.y;
      float width = r2.z;
      float tauK = r2.w;
      float hMax = max(uPhysCell.x, uPhysCell.y);
      float sigma = max(dWake * 0.5, 0.7 * hMax);

      if (row == 2) {
        vec4 dg = evalDragIdx(k, hMax);
        float dPh = (uPushScale > 0.0 && dg.x > 0.0) ? dg.z : 0.0;
        outColor = vec4(t.x, t.y, dtP, dPh);
        return;
      }

      if (row == 0) {
        vec2 fp = ( (uTileMode > 0 ? wrapPos(r0.zw, uTankSize, uTileMode) : r0.zw) - uPhysOrigin ) / uPhysCell;
        ivec2 fi = uTileMode > 0 ? wrapCell(ivec2(floor(fp)), uPhysSize, uTileMode) : clamp(ivec2(floor(fp)), ivec2(0), uPhysSize - 1);
        if (uPushScale <= 0.0 || texelFetch(uFvm, fi, 0).a > 0.5) {
          outColor = vec4(r0.zw, 0.0, 0.0);
          return;
        }
        vec4 dg = evalDragIdx(k, hMax);
        float rRel = dg.x;
        float Fn = dg.y;
        float dPhase = dg.z;
        float dAcc = 0.0;
        for (int m = 0; m < ${PUSH_MAX}; m++) {
          if (m >= k) break;
          if (abs(texelFetch(uRawPush, ivec2(m, 3), 0).x - r3.x) < 0.25) {
            vec4 dm = evalDragIdx(m, hMax);
            if (dm.x > 0.0) dAcc += dm.z;
          }
        }
        int phIdx = int(r3.w + 0.5);
        int phTooth = phIdx & 63;
        int phRow = phIdx >> 6;
        float basePhase = texelFetch(uPinPhase, ivec2(phTooth, phRow), 0).r;
        float phase = basePhase + dAcc + dPhase;
        float ReShed = (rRel * dWake) / max(1.0, uVisc);
        float sideways = 0.6 * clamp((ReShed - 40.0) / 200.0, 0.0, 1.0);
        float side = 0.5 * rRel * rRel * dWake * sideways * sin(phase);
        vec2 fRaw = vec2(t.x * Fn - t.y * side, t.y * Fn + t.x * side);
        outColor = vec4(r0.zw, fRaw);
        return;
      }

      // row == 1: coupled multi-tooth/multi-rake alpha and wide-tine bodyScale
      float a = 0.5 * width;
      float S = max(L, a);
      vec2 ubMid = sampleBilinearBA(uVort, uTileMode > 0 ? wrapPos(mid, uTankSize, uTileMode) : mid, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
      float utMid = dot(ubMid, t);
      float alpha = 1.0;
      int nearJ[${PUSH_MAX}];
      int nNear = 0;
      if (U > 1e-6 && S > 1e-9) {
        for (int j = 0; j < ${PUSH_MAX}; j++) {
          if (j >= uCount) break;
          vec4 jr0 = texelFetch(uRawPush, ivec2(j, 0), 0);
          vec4 jr1 = texelFetch(uRawPush, ivec2(j, 1), 0);
          vec4 jr2 = texelFetch(uRawPush, ivec2(j, 2), 0);
          vec4 jr3 = texelFetch(uRawPush, ivec2(j, 3), 0);
          bool sameOp = abs(jr3.x - r3.x) < 0.25;
          if (sameOp && j != k) continue;
          if (!sameOp && int(floor(tauK * jr3.z)) != int(jr3.y + 0.5)) continue;
          if (0.5 * jr2.z > jr2.y || jr1.z <= 1e-6) continue;
          vec2 jMid = 0.5 * (jr0.xy + jr0.zw);
          vec2 dkj = uTileMode > 0 ? wrapRel(mid - jMid, uTankSize, uTileMode) : (mid - jMid);
          float totReach = 3.5 * S + (6.0 * jr2.y + jr1.z * jr2.x);
          if (dot(dkj, dkj) <= totReach * totReach) nearJ[nNear++] = j;
        }
      }
      if (nNear > 0) {
        float stepSz = S / 6.0;
        vec2 nPerp = vec2(-t.y, t.x);
        int st = (uCount > 24) ? 3 : (uCount > 8) ? 2 : 1;
        int niLim = (st == 2) ? 8 : 9;
        for (int si = -18; si <= 12; si += st) {
          float sc = float(si) * stepSz;
          for (int ni = -niLim; ni <= niLim; ni += st) {
            float nc = float(ni) * stepSz;
            float rk = length(vec2(sc, nc));
            if (rk < a) continue;
            vec2 rawP = mid + sc * t + nc * nPerp;
            if (uWalled == 1 && (abs(rawP.x) > 0.5 * uTankSize.x || abs(rawP.y) > 0.5 * uTankSize.y)) continue;
            vec2 wp = uTileMode > 0 ? wrapPos(rawP, uTankSize, uTileMode) : rawP;
            vec2 ub = sampleBilinearBA(uVort, wp, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
            float q = dot(ub, t) / U;
            float fTot = 0.0;
            for (int nj = 0; nj < ${PUSH_MAX}; nj++) {
              if (nj >= nNear) break;
              int j = nearJ[nj];
              vec4 jr0 = texelFetch(uRawPush, ivec2(j, 0), 0);
              vec4 jr1 = texelFetch(uRawPush, ivec2(j, 1), 0);
              vec4 jr2 = texelFetch(uRawPush, ivec2(j, 2), 0);
              vec2 jMid = 0.5 * (jr0.xy + jr0.zw);
              vec2 dv = uTileMode > 0 ? wrapRel(wp - jMid, uTankSize, uTileMode) : (wp - jMid);
              float rj2 = dot(dv, dv);
              float reachJ = 6.0 * jr2.y + jr1.z * jr2.x;
              if (rj2 > reachJ * reachJ) continue;
              if (rj2 < 1e-12) {
                fTot += (jr1.z * dot(jr1.xy, t)) / U;
              } else {
                float rj = sqrt(rj2);
                float eR = exp(-rj / jr2.y);
                float invRL = 1.0 / (rj * jr2.y);
                float rPar = dot(dv, jr1.xy);
                float rPerp = -jr1.y * dv.x + jr1.x * dv.y;
                float vPar = eR * (1.0 - rPerp * rPerp * invRL);
                float vPerp = eR * (rPar * rPerp * invRL);
                vec2 vW = vPar * jr1.xy + vPerp * vec2(-jr1.y, jr1.x);
                fTot += (jr1.z * dot(vW, t)) / U;
              }
            }
            if (fTot > 0.05) {
              alpha = min(alpha, max(0.0, pinLim(rk, a, L) - q) / fTot);
            }
          }
        }
      }
      alpha = clamp(alpha, 0.0, 1.0);
      float bodyScale = 1.0;
      if (width > 0.0 && U > 1e-6) {
        if (a <= L) {
          float eAL = exp(-a / max(L, 1e-6));
          bodyScale = clamp((U - utMid - alpha * U * eAL) / max(1e-6, U * (1.0 - eAL)), 0.0, 1.0);
        } else {
          bodyScale = clamp((U - utMid) / max(1e-6, U), 0.0, 1.0);
        }
      }
      outColor = vec4(dWake, alpha, bodyScale, sigma);
    }
  `,

  // Accumulates Karman shedding phase deltas into persistent GPU phase table without readPixels.
  updatePinPhase: `
    uniform sampler2D uPinPhase;
    uniform sampler2D uRawPush;
    uniform sampler2D uPinDrag;
    uniform int uCount;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      float p = texelFetch(uPinPhase, c, 0).r;
      int target = c.y * 64 + c.x;
      for (int k = 0; k < ${PUSH_MAX}; k++) {
        if (k >= uCount) break;
        if (int(texelFetch(uRawPush, ivec2(k, 3), 0).w + 0.5) == target) {
          p += texelFetch(uPinDrag, ivec2(k, 2), 0).w;
        }
      }
      outColor = vec4(mod(p, TAU), 0.0, 0.0, 0.0);
    }
  `,

  // Per-stencil positive-sum push limiter beta_k (PUSH_MAX x 1 RGBA32F).
  computePinBeta: `
    uniform sampler2D uVort;
    uniform sampler2D uRawPush;
    uniform sampler2D uPinDrag;
    uniform int uCount;
    uniform float uEps;

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      int k = c.x;
      vec4 pd0 = texelFetch(uPinDrag, ivec2(k, 0), 0);
      vec4 rr1 = texelFetch(uRawPush, ivec2(k, 1), 0);
      vec4 rr2 = texelFetch(uRawPush, ivec2(k, 2), 0);
      float U = rr1.z;
      float L = rr2.y;
      float a = 0.5 * rr2.z;
      float S = max(L, a);
      vec2 t = rr1.xy;
      if (U <= 1e-6 || S <= 1e-9) {
        outColor = vec4(1.0, pd0.xy, S);
        return;
      }
      int nearJ[${PUSH_MAX}];
      int nNear = 0;
      for (int j = 0; j < ${PUSH_MAX}; j++) {
        if (j >= uCount) break;
        vec4 j0 = texelFetch(uPinDrag, ivec2(j, 0), 0);
        if (j0.z == 0.0 && j0.w == 0.0) continue;
        vec4 j1 = texelFetch(uPinDrag, ivec2(j, 1), 0);
        float totReach = 3.5 * S + max(120.0, 8.0 * j1.w);
        vec2 dkj = uTileMode > 0 ? wrapRel(pd0.xy - j0.xy, uTankSize, uTileMode) : (pd0.xy - j0.xy);
        if (dot(dkj, dkj) <= totReach * totReach) nearJ[nNear++] = j;
      }
      if (nNear == 0) {
        outColor = vec4(1.0, pd0.xy, S);
        return;
      }
      float stepSz = S / 6.0;
      vec2 nPerp = vec2(-t.y, t.x);
      float rCore = a + (L > 0.0 ? -L * log(1.0 - uEps) : 0.0);
      float betaK = 1.0;
      int st = (uCount > 24) ? 3 : (uCount > 8) ? 2 : 1;
      int niLim = (st == 2) ? 8 : 9;
      for (int si = -18; si <= 12; si += st) {
        float sc = float(si) * stepSz;
        for (int ni = -niLim; ni <= niLim; ni += st) {
          float nc = float(ni) * stepSz;
          float rk = length(vec2(sc, nc));
          if (rk < a) continue;
          vec2 rawP = pd0.xy + sc * t + nc * nPerp;
          if (uWalled == 1 && (abs(rawP.x) > 0.5 * uTankSize.x || abs(rawP.y) > 0.5 * uTankSize.y)) continue;
          vec2 wp = uTileMode > 0 ? wrapPos(rawP, uTankSize, uTileMode) : rawP;
          vec2 ub = sampleBilinearBA(uVort, wp, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
          float q = dot(ub, t);
          float sPlus = 0.0;
          for (int nj = 0; nj < ${PUSH_MAX}; nj++) {
            if (nj >= nNear) break;
            int j = nearJ[nj];
            vec4 j0 = texelFetch(uPinDrag, ivec2(j, 0), 0);
            vec4 j1 = texelFetch(uPinDrag, ivec2(j, 1), 0);
            vec4 j2 = texelFetch(uPinDrag, ivec2(j, 2), 0);
            float reach = max(120.0, 8.0 * j1.w);
            vec2 Xv = uTileMode > 0 ? wrapRel(wp - j0.xy, uTankSize, uTileMode) : (wp - j0.xy);
            float r2 = dot(Xv, Xv);
            if (r2 > reach * reach) continue;
            float s2 = j1.w * j1.w;
            float E = exp(-r2 / (2.0 * s2));
            float A = r2 < 1e-6 ? 1.0 / (2.0 * s2) : (1.0 - E) / r2;
            float B = r2 < 1e-6 ? 0.0 : (E / s2 - 2.0 * A) / r2;
            float FX = dot(j0.zw, Xv);
            vec2 uInd = j0.zw * (A + r2 * B) - Xv * (FX * B);
            float du = (j2.z / TAU) * dot(uInd, t);
            if (du > 0.0) sPlus += du;
          }
          if (sPlus > 1e-9) {
            float lim = (rk < rCore) ? 1.0 : (1.0 - uEps);
            betaK = min(betaK, max(0.0, lim * U - q) / sPlus);
          }
        }
      }
      outColor = vec4(clamp(betaK, 0.0, 1.0), pd0.xy, S);
    }
  `,

  // Couples per-stencil beta_k onto each push j into pushTex (PUSH_MAX x 2 RGBA32F).
  finalizePinPush: `
    uniform sampler2D uPinDrag;
    uniform sampler2D uPinBeta;
    uniform int uCount;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      int j = c.x;
      if (c.y == 0) {
        vec4 jd0 = texelFetch(uPinDrag, ivec2(j, 0), 0);
        vec4 jd1 = texelFetch(uPinDrag, ivec2(j, 1), 0);
        float rPush = max(120.0, 8.0 * jd1.w);
        float betaJ = texelFetch(uPinBeta, ivec2(j, 0), 0).r;
        for (int k = 0; k < ${PUSH_MAX}; k++) {
          if (k >= uCount) break;
          vec4 kb = texelFetch(uPinBeta, ivec2(k, 0), 0);
          if (kb.r >= betaJ) continue;
          vec2 d = uTileMode > 0 ? wrapRel(jd0.xy - kb.yz, uTankSize, uTileMode) : (jd0.xy - kb.yz);
          float reach = rPush + 4.0 * kb.w;
          if (dot(d, d) <= reach * reach) betaJ = min(betaJ, kb.r);
        }
        outColor = vec4(jd0.xy, jd0.zw * betaJ);
      } else {
        vec4 jd1 = texelFetch(uPinDrag, ivec2(j, 1), 0);
        vec4 jd2 = texelFetch(uPinDrag, ivec2(j, 2), 0);
        outColor = vec4(jd1.r, jd1.g, jd1.b, jd2.z);
      }
    }
  `,

  // Distributed curl injection from continuous tool velocity feed (stir/vortex/jiggle/wriggle/air).
  injectVortFeed: `
    uniform sampler2D uVort;
    uniform sampler2D uFvm;
    uniform sampler2D uFeed;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 cur = texelFetch(uVort, c, 0);
      float frozen = texelFetch(uFvm, c, 0).a;
      if (frozen > 0.5) {
        outColor = cur;
        return;
      }
      ivec2 cE = uTileMode > 0 ? wrapCell(c + ivec2(1, 0), uPhysSize, uTileMode) : ivec2(min(uPhysSize.x - 1, c.x + 1), c.y);
      ivec2 cW = uTileMode > 0 ? wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode) : ivec2(max(0, c.x - 1), c.y);
      ivec2 cN = uTileMode > 0 ? wrapCell(c + ivec2(0, 1), uPhysSize, uTileMode) : ivec2(c.x, min(uPhysSize.y - 1, c.y + 1));
      ivec2 cS = uTileMode > 0 ? wrapCell(c + ivec2(0, -1), uPhysSize, uTileMode) : ivec2(c.x, max(0, c.y - 1));
      float fyE = texelFetch(uFeed, cE, 0).y;
      float fyW = texelFetch(uFeed, cW, 0).y;
      float fxN = texelFetch(uFeed, cN, 0).x;
      float fxS = texelFetch(uFeed, cS, 0).x;
      float curl = (fyE - fyW) / (2.0 * uPhysCell.x) - (fxN - fxS) / (2.0 * uPhysCell.y);
      outColor = vec4(cur.r + ${TOOL_GRIP.toFixed(2)} * curl, cur.gba);
    }
  `,

  // Computes surface pressure Pi(Gamma, G) into velTex.r (phiM packed into .g after IFFT).
  computePressure: `
    uniform sampler2D uFvm;
    uniform float uGammaMax;
    uniform int uMarangoniOn;
    uniform int uEosMode; // 0=volmer, 1=linear, 2=soft (p=1/2)
    uniform float uLinearAlpha;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 f = texelFetch(uFvm, c, 0);
      float pi = 0.0;
      if (f.a > 0.5) {
        outColor = vec4(0.0, 0.0, 0.0, 0.0);
        return;
      }
      if (uMarangoniOn == 1) {
        float gTot = f.r + f.b;
        if (gTot > 1e-12) {
          if (uEosMode == 1) {
            pi = uLinearAlpha * gTot;
          } else {
            if (uEosMode == 2) {
              // Boundary-neutral ideal-area-mixing law: Q = sum_i g_i * Gamma_i, Pi = 2.5 * max(0, sqrt(Q) - 1.0)
              pi = 2.5 * max(0.0, sqrt(max(0.0, f.g)) - 1.0);
            } else {
              float phi = gTot / uGammaMax;
              float pi0 = 1.0 / (1.0 - 1.0 / uGammaMax);
              float pRaw;
              if (phi <= 0.95) {
                pRaw = f.g / (1.0 - phi);
              } else {
                float km = 0.05;
                pRaw = (f.g / phi) * ((phi - 0.95 * 0.95) / (km * km));
              }
              pi = max(0.0, pRaw - pi0);
            }
            if (uTileMode == 0 && uWalled == 0 && pi > 0.0) {
              vec2 posMm = uPhysOrigin + (vec2(c) + 0.5) * uPhysCell;
              vec2 margin = (uDomainSize - uTankSize) * 0.5;
              vec2 sStart = uTankSize * 0.5 + margin * 0.35;
              vec2 span = max(vec2(1e-6), margin * 0.65);
              vec2 dVec = max(vec2(0.0), abs(posMm) - sStart) / span;
              float d = min(1.0, length(dVec));
              if (d > 0.0) {
                float sp = cos(0.5 * PI * d);
                pi *= sp * sp;
              }
            }
          }
        }
      }
      outColor = vec4(pi, 0.0, 0.0, 0.0);
    }
  `,

  // Computes East/North face velocities and MUSCL van Leer fluxes via MRT -> (fluxX, fluxY).
  fvmFaceAndFlux: `
    ${GLSL_MUSCL_FLUX_LIB}
    uniform sampler2D uVort;
    uniform sampler2D uFft;
    uniform sampler2D uPiTex;
    uniform float uGammaMax;
    uniform int uUseJamming;
    uniform int uUseSpeedCap;
    uniform int uMarangoniOn;
    uniform int uIncludeBath;
    uniform float uSpeedCap;

    layout(location = 0) out vec4 outFluxX;
    layout(location = 1) out vec4 outFluxY;

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 fQ = texelFetch(uFvm, c, 0);
      float phiQ = texelFetch(uFft, c, 0).r;
      vec2 incQ = texelFetch(uVort, c, 0).ba;

      vec3 fluxX = vec3(0.0);
      float uFace = 0.0;
      if (fQ.a < 0.5 && (uTileMode > 0 || c.x < uPhysSize.x - 1)) {
        ivec2 e = uTileMode > 0 ? wrapCell(c + ivec2(1, 0), uPhysSize, uTileMode) : c + ivec2(1, 0);
        vec4 fE = texelFetch(uFvm, e, 0);
        if (fE.a < 0.5) {
          float um = 0.0;
          if (uMarangoniOn == 1) {
            float phiE = texelFetch(uFft, e, 0).r;
            float phiFace = (fQ.r + fQ.b + fE.r + fE.b) * 0.5 / uGammaMax;
            float jam = uUseJamming == 1 ? max(0.05, 1.0 - min(phiFace, 0.95)) : 1.0;
            um = -(phiE - phiQ) / uPhysCell.x * jam;
            if (uUseSpeedCap == 1) um /= sqrt(1.0 + (um / uSpeedCap) * (um / uSpeedCap));
          }
          float ui = uIncludeBath == 1 ? 0.5 * (incQ.x + texelFetch(uVort, e, 0).b) : 0.0;
          uFace = um + ui;
          if (uFace != 0.0) {
            bool hasFarP = uTileMode > 0 || c.x > 0;
            bool hasFarN = uTileMode > 0 || c.x + 2 < uPhysSize.x;
            ivec2 farP = uTileMode > 0 ? wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode) : c + ivec2(-1, 0);
            ivec2 farN = uTileMode > 0 ? wrapCell(c + ivec2(2, 0), uPhysSize, uTileMode) : c + ivec2(2, 0);
            fluxX = computeFaceFlux(c, e, farP, farN, hasFarP, hasFarN, uFace);
          }
        }
      }

      vec3 fluxY = vec3(0.0);
      float vFace = 0.0;
      if (fQ.a < 0.5 && (uTileMode > 0 || c.y < uPhysSize.y - 1)) {
        ivec2 n = uTileMode > 0 ? wrapCell(c + ivec2(0, 1), uPhysSize, uTileMode) : c + ivec2(0, 1);
        vec4 fN = texelFetch(uFvm, n, 0);
        if (fN.a < 0.5) {
          float vm = 0.0;
          if (uMarangoniOn == 1) {
            float phiN = texelFetch(uFft, n, 0).r;
            float phiFace = (fQ.r + fQ.b + fN.r + fN.b) * 0.5 / uGammaMax;
            float jam = uUseJamming == 1 ? max(0.05, 1.0 - min(phiFace, 0.95)) : 1.0;
            vm = -(phiN - phiQ) / uPhysCell.y * jam;
            if (uUseSpeedCap == 1) vm /= sqrt(1.0 + (vm / uSpeedCap) * (vm / uSpeedCap));
          }
          float vi = uIncludeBath == 1 ? 0.5 * (incQ.y + texelFetch(uVort, n, 0).a) : 0.0;
          vFace = vm + vi;
          if (vFace != 0.0) {
            bool hasFarP = uTileMode > 0 || c.y > 0;
            bool hasFarN = uTileMode > 0 || c.y + 2 < uPhysSize.y;
            ivec2 farP = uTileMode > 0 ? wrapCell(c + ivec2(0, -1), uPhysSize, uTileMode) : c + ivec2(0, -1);
            ivec2 farN = uTileMode > 0 ? wrapCell(c + ivec2(0, 2), uPhysSize, uTileMode) : c + ivec2(0, 2);
            fluxY = computeFaceFlux(c, n, farP, farN, hasFarP, hasFarN, vFace);
          }
        }
      }

      outFluxX = vec4(fluxX, uFace);
      outFluxY = vec4(fluxY, vFace);
    }
  `,

  // Computes conservative FVM East/North face fluxes for batched radial pushes (uMode==0) or tine segments (uMode==1).
  toolFvmFluxBatch: `
    ${GLSL_MUSCL_FLUX_LIB}
    uniform sampler2D uPinDrag;
    uniform sampler2D uRawPush;
    uniform sampler2D uTileField;
    uniform ivec2 uTileFieldSize;
    uniform int uHasTileField;
    uniform int uRadialSteps;
    uniform int uMode; // 0 = radialPushBatch, 1 = tineSegments
    uniform int uCount;
    uniform int uPinBase;
    uniform int uUsePinScale;
    uniform float uSpeedCap;
    uniform vec4 uParamA[${BATCH_MAX}]; // push: (cx, cy, s, reach); seg: (bx, by, ex, ey)
    uniform vec4 uParamB;               // seg: (L, width, 0, 0)

    layout(location = 0) out vec4 outFluxX;
    layout(location = 1) out vec4 outFluxY;

    float psiPt(vec2 d, vec2 n, float L) {
      float rPerp = -n.y * d.x + n.x * d.y;
      return rPerp * exp(-length(d) / L);
    }

    float tineBodyWeight(float r, float bodyL) {
      if (bodyL <= 0.0) return 1.0;
      float u = r / bodyL;
      return u < 1e-4 ? u * (1.0 - 0.5 * u) : (1.0 - exp(-u));
    }

    vec2 evalFaceRadial(vec2 p) {
      vec2 v = vec2(0.0);
      float minS = min(uTankSize.x, uTankSize.y);
      float tileMaxReach = 0.48 * minS;
      float r0 = 0.25 * minS;
      float r1 = 0.45 * minS;
      float fN = float(max(1, uRadialSteps));
      for (int k = 0; k < ${BATCH_MAX}; k++) {
        if (k >= uCount) break;
        vec4 pr = uParamA[k];
        vec2 d = wrapRel(p - pr.xy, uTankSize, uTileMode);
        float effReach = (pr.w > 0.0 && uTileMode > 0) ? min(pr.w, tileMaxReach) : pr.w;
        float r2 = dot(d, d);
        if (effReach > 0.0 && r2 >= effReach * effReach) continue;
        if (effReach <= 0.0 && uHasTileField == 1) {
          if (r2 >= 1e-12) {
            float ds = pr.z / fN;
            float fLin = ds / (2.0 * r2);
            float fStep = fLin;
            if (r2 < r1 * r1) {
              float fEx = sqrt(max(0.0, 1.0 + ds / r2)) - 1.0;
              if (r2 <= r0 * r0) {
                fStep = fEx;
              } else {
                float u = (sqrt(r2) - r0) / (r1 - r0);
                float w = cos(u * (0.5 * PI));
                w = w * w;
                fStep = fLin + (fEx - fLin) * w;
              }
            }
            v += d * (fN * fStep);
          }
          v += (PI * pr.z) * sampleTileField(uTileField, d, uTankSize, uTileFieldSize);
        } else {
          if (r2 < 1e-12) continue;
          float f = sqrt(max(0.0, 1.0 + pr.z / r2)) - 1.0;
          if (effReach > 0.0) {
            float r = sqrt(r2);
            float halfR = 0.5 * effReach;
            if (r > halfR) {
              float cf = cos(((r - halfR) / halfR) * (0.5 * PI));
              f *= cf * cf;
            }
          }
          v += d * f;
        }
      }
      return v;
    }

    float evalTineFaceVel(vec2 faceMid, vec2 dHi, vec2 dLo, float invH) {
      float dPsi = 0.0;
      float hPad = length(dHi - dLo);
      for (int sIdx = 0; sIdx < ${SEG_MAX}; sIdx++) {
        if (sIdx >= uCount) break;
        vec4 seg = uParamA[sIdx];
        vec2 b = seg.xy;
        vec2 e = seg.zw;
        vec2 delta = e - b;
        float len = length(delta);
        if (len < 1e-9) continue;
        float L = uParamB.x;
        float width = uParamB.y;
        float alpha = 1.0;
        float bodyScale = 1.0;
        if (uUsePinScale == 1) {
          vec4 rr2 = texelFetch(uRawPush, ivec2(uPinBase + sIdx, 2), 0);
          vec4 pd1 = texelFetch(uPinDrag, ivec2(uPinBase + sIdx, 1), 0);
          L = rr2.y;
          width = rr2.z;
          alpha = pd1.g;
          bodyScale = pd1.b;
        }
        float a = 0.5 * width;
        float a2 = a * a;
        bool hasPull = a <= L && alpha > 1e-6;
        float farBody = a * 12.0;
        float nearBody = a * 6.0;
        vec2 n = delta / len;

        if (hasPull) {
          int rpts = max(1, min(16, int(ceil(len / L))));
          float tU = len / float(rpts);
          float reach = 6.0 * L + tU + hPad;
          float reach2 = reach * reach;
          for (int k = 0; k < 16; k++) {
            if (k >= rpts) break;
            vec2 bk = b + n * (tU * float(k));
            vec2 d0 = wrapRel(faceMid - bk, uTankSize, uTileMode);
            if (dot(d0, d0) > reach2) continue;
            vec2 d1 = d0 - n * tU;
            float psiHi = psiPt(d0 + dHi, n, L) + psiPt(d1 + dHi, n, L);
            float psiLo = psiPt(d0 + dLo, n, L) + psiPt(d1 + dLo, n, L);
            dPsi += 0.5 * alpha * tU * (psiHi - psiLo);
          }
        }

        if (width > 0.0 && bodyScale > 1e-6) {
          float bodyL = a <= L ? L : 0.0;
          int steps = max(1, min(24, int(ceil(len / max(0.25, a * 0.5)))));
          float ds = len / float(steps);
          float farPad = farBody + hPad;
          float farPad2 = farPad * farPad;
          float nearBody2 = nearBody * nearBody;
          float farBody2 = farBody * farBody;
          for (int k = 0; k < 24; k++) {
            if (k >= steps) break;
            vec2 cPt = b + n * (ds * (float(k) + 0.5));
            vec2 dMid = wrapRel(faceMid - cPt, uTankSize, uTileMode);
            if (dot(dMid, dMid) >= farPad2) continue;
            vec2 dh = dMid + dHi;
            vec2 dl = dMid + dLo;
            float r2h = dot(dh, dh);
            float r2l = dot(dl, dl);
            float psiH = 0.0;
            if (r2h < farBody2) {
              float rh = sqrt(r2h);
              float fh = (r2h <= nearBody2) ? 1.0 : (farBody - rh) / (farBody - nearBody);
              float wh = tineBodyWeight(rh, bodyL);
              psiH = bodyScale * (0.8 * a2 * ds * fh * wh / (r2h + a2)) * (-n.y * dh.x + n.x * dh.y);
            }
            float psiL = 0.0;
            if (r2l < farBody2) {
              float rl = sqrt(r2l);
              float fl = (r2l <= nearBody2) ? 1.0 : (farBody - rl) / (farBody - nearBody);
              float wl = tineBodyWeight(rl, bodyL);
              psiL = bodyScale * (0.8 * a2 * ds * fl * wl / (r2l + a2)) * (-n.y * dl.x + n.x * dl.y);
            }
            dPsi += (psiH - psiL);
          }
        }
      }
      return dPsi * invH;
    }

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 fQ = texelFetch(uFvm, c, 0);

      vec3 fluxX = vec3(0.0);
      float uFace = 0.0;
      if (fQ.a < 0.5 && (uTileMode > 0 || c.x < uPhysSize.x - 1)) {
        ivec2 e = uTileMode > 0 ? wrapCell(c + ivec2(1, 0), uPhysSize, uTileMode) : c + ivec2(1, 0);
        if (texelFetch(uFvm, e, 0).a < 0.5) {
          vec2 pE = uPhysOrigin + vec2(float(c.x + 1), float(c.y) + 0.5) * uPhysCell;
          if (uMode == 0) {
            uFace = evalFaceRadial(pE).x;
          } else {
            uFace = evalTineFaceVel(pE, vec2(0.0, 0.5 * uPhysCell.y), vec2(0.0, -0.5 * uPhysCell.y), 1.0 / uPhysCell.y);
          }
          uFace = clamp(uFace, -uSpeedCap, uSpeedCap);
          if (uFace != 0.0) {
            bool hasFarP = uTileMode > 0 || c.x > 0;
            bool hasFarN = uTileMode > 0 || c.x + 2 < uPhysSize.x;
            ivec2 farP = uTileMode > 0 ? wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode) : c + ivec2(-1, 0);
            ivec2 farN = uTileMode > 0 ? wrapCell(c + ivec2(2, 0), uPhysSize, uTileMode) : c + ivec2(2, 0);
            fluxX = computeFaceFlux(c, e, farP, farN, hasFarP, hasFarN, uFace);
          }
        }
      }

      vec3 fluxY = vec3(0.0);
      float vFace = 0.0;
      if (fQ.a < 0.5 && (uTileMode > 0 || c.y < uPhysSize.y - 1)) {
        ivec2 n = uTileMode > 0 ? wrapCell(c + ivec2(0, 1), uPhysSize, uTileMode) : c + ivec2(0, 1);
        if (texelFetch(uFvm, n, 0).a < 0.5) {
          vec2 pN = uPhysOrigin + vec2(float(c.x) + 0.5, float(c.y + 1)) * uPhysCell;
          if (uMode == 0) {
            vFace = evalFaceRadial(pN).y;
          } else {
            vFace = evalTineFaceVel(pN, vec2(-0.5 * uPhysCell.x, 0.0), vec2(0.5 * uPhysCell.x, 0.0), 1.0 / uPhysCell.x);
          }
          vFace = clamp(vFace, -uSpeedCap, uSpeedCap);
          if (vFace != 0.0) {
            bool hasFarP = uTileMode > 0 || c.y > 0;
            bool hasFarN = uTileMode > 0 || c.y + 2 < uPhysSize.y;
            ivec2 farP = uTileMode > 0 ? wrapCell(c + ivec2(0, -1), uPhysSize, uTileMode) : c + ivec2(0, -1);
            ivec2 farN = uTileMode > 0 ? wrapCell(c + ivec2(0, 2), uPhysSize, uTileMode) : c + ivec2(0, 2);
            fluxY = computeFaceFlux(c, n, farP, farN, hasFarP, hasFarN, vFace);
          }
        }
      }

      outFluxX = vec4(fluxX, uFace);
      outFluxY = vec4(fluxY, vFace);
    }
  `,

  // Computes conservative FVM East/North face fluxes from precomputed displacement/velocity in uDisp.ba.
  toolFvmFluxVel: `
    ${GLSL_MUSCL_FLUX_LIB}
    uniform sampler2D uDisp;
    uniform float uSpeedCap;

    layout(location = 0) out vec4 outFluxX;
    layout(location = 1) out vec4 outFluxY;

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 fQ = texelFetch(uFvm, c, 0);
      vec2 vQ = texelFetch(uDisp, c, 0).ba;

      vec3 fluxX = vec3(0.0);
      float uFace = 0.0;
      if (fQ.a < 0.5 && (uTileMode > 0 || c.x < uPhysSize.x - 1)) {
        ivec2 e = uTileMode > 0 ? wrapCell(c + ivec2(1, 0), uPhysSize, uTileMode) : c + ivec2(1, 0);
        if (texelFetch(uFvm, e, 0).a < 0.5) {
          uFace = clamp(0.5 * (vQ.x + texelFetch(uDisp, e, 0).b), -uSpeedCap, uSpeedCap);
          if (uFace != 0.0) {
            bool hasFarP = uTileMode > 0 || c.x > 0;
            bool hasFarN = uTileMode > 0 || c.x + 2 < uPhysSize.x;
            ivec2 farP = uTileMode > 0 ? wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode) : c + ivec2(-1, 0);
            ivec2 farN = uTileMode > 0 ? wrapCell(c + ivec2(2, 0), uPhysSize, uTileMode) : c + ivec2(2, 0);
            fluxX = computeFaceFlux(c, e, farP, farN, hasFarP, hasFarN, uFace);
          }
        }
      }

      vec3 fluxY = vec3(0.0);
      float vFace = 0.0;
      if (fQ.a < 0.5 && (uTileMode > 0 || c.y < uPhysSize.y - 1)) {
        ivec2 n = uTileMode > 0 ? wrapCell(c + ivec2(0, 1), uPhysSize, uTileMode) : c + ivec2(0, 1);
        if (texelFetch(uFvm, n, 0).a < 0.5) {
          vFace = clamp(0.5 * (vQ.y + texelFetch(uDisp, n, 0).a), -uSpeedCap, uSpeedCap);
          if (vFace != 0.0) {
            bool hasFarP = uTileMode > 0 || c.y > 0;
            bool hasFarN = uTileMode > 0 || c.y + 2 < uPhysSize.y;
            ivec2 farP = uTileMode > 0 ? wrapCell(c + ivec2(0, -1), uPhysSize, uTileMode) : c + ivec2(0, -1);
            ivec2 farN = uTileMode > 0 ? wrapCell(c + ivec2(0, 2), uPhysSize, uTileMode) : c + ivec2(0, 2);
            fluxY = computeFaceFlux(c, n, farP, farN, hasFarP, hasFarN, vFace);
          }
        }
      }

      outFluxX = vec4(fluxX, uFace);
      outFluxY = vec4(fluxY, vFace);
    }
  `,

  // Computes Zalesak positivity outflow scale and cell-centered total velocity (uTotX, uTotY),
  // storing (maxFaceSpeed, capRatio, uTotX, uTotY) for non-blocking GPU speed reduction.
  fvmOutScaleAndVel: `
    uniform sampler2D uFvm;
    uniform sampler2D uFluxX;
    uniform sampler2D uFluxY;
    uniform float uSubDt;
    uniform float uSpeedCap;

    layout(location = 0) out vec4 outScale;
    layout(location = 1) out vec4 outVel;

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 f = texelFetch(uFvm, c, 0);
      vec4 fxE = texelFetch(uFluxX, c, 0);
      vec4 fyN = texelFetch(uFluxY, c, 0);

      bool hasW = uTileMode > 0 || c.x > 0;
      bool hasS = uTileMode > 0 || c.y > 0;
      vec4 fxW = hasW ? texelFetch(uFluxX, uTileMode > 0 ? wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode) : c + ivec2(-1, 0), 0) : vec4(0.0);
      vec4 fyS = hasS ? texelFetch(uFluxY, uTileMode > 0 ? wrapCell(c + ivec2(0, -1), uPhysSize, uTileMode) : c + ivec2(0, -1), 0) : vec4(0.0);

      float sx = uSubDt / uPhysCell.x;
      float sy = uSubDt / uPhysCell.y;

      vec3 outSum = vec3(0.0);
      if (fxE.a > 0.0) outSum += abs(fxE.rgb) * sx;
      if (fxW.a < 0.0) outSum += abs(fxW.rgb) * sx;
      if (fyN.a > 0.0) outSum += abs(fyN.rgb) * sy;
      if (fyS.a < 0.0) outSum += abs(fyS.rgb) * sy;

      vec3 scale = vec3(1.0);
      if (outSum.x > f.r && outSum.x > 1e-15) scale.x = (0.98 * f.r) / outSum.x;
      if (outSum.y > f.g && outSum.y > 1e-15) scale.y = (0.98 * f.g) / outSum.y;
      if (outSum.z > f.b && outSum.z > 1e-15) scale.z = (0.98 * f.b) / outSum.z;
      float sMin = min(scale.x, min(scale.y, scale.z));
      scale = vec3(sMin);

      float uL = hasW ? fxW.a : 0.0;
      float uR = (uTileMode > 0 || c.x < uPhysSize.x - 1) ? fxE.a : 0.0;
      float vD = hasS ? fyS.a : 0.0;
      float vU = (uTileMode > 0 || c.y < uPhysSize.y - 1) ? fyN.a : 0.0;
      float maxF = max(max(abs(uL), abs(uR)), max(abs(vD), abs(vU)));
      float capR = uSpeedCap > 0.0 ? maxF / uSpeedCap : 0.0;

      outScale = vec4(scale, 1.0);
      outVel = vec4(maxF, capR, 0.5 * (uL + uR), 0.5 * (vD + vU));
    }
  `,

  // Updates (Gamma_ink, G_weighted, Gamma_clear) conservatively with Zalesak-scaled fluxes.
  fvmUpdate: `
    uniform sampler2D uFvm;
    uniform sampler2D uFluxX;
    uniform sampler2D uFluxY;
    uniform sampler2D uScaleTex;
    uniform float uSubDt;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 f = texelFetch(uFvm, c, 0);
      if (f.a > 0.5) {
        outColor = f;
        return;
      }
      vec3 sSelf = texelFetch(uScaleTex, c, 0).rgb;
      vec4 fxE = texelFetch(uFluxX, c, 0);
      vec4 fyN = texelFetch(uFluxY, c, 0);

      bool hasW = uTileMode > 0 || c.x > 0;
      bool hasE = uTileMode > 0 || c.x < uPhysSize.x - 1;
      bool hasS = uTileMode > 0 || c.y > 0;
      bool hasN = uTileMode > 0 || c.y < uPhysSize.y - 1;

      ivec2 cW = uTileMode > 0 ? wrapCell(c + ivec2(-1, 0), uPhysSize, uTileMode) : c + ivec2(-1, 0);
      ivec2 cE = uTileMode > 0 ? wrapCell(c + ivec2( 1, 0), uPhysSize, uTileMode) : c + ivec2( 1, 0);
      ivec2 cS = uTileMode > 0 ? wrapCell(c + ivec2( 0,-1), uPhysSize, uTileMode) : c + ivec2( 0,-1);
      ivec2 cN = uTileMode > 0 ? wrapCell(c + ivec2( 0, 1), uPhysSize, uTileMode) : c + ivec2( 0, 1);

      vec3 fluxE = vec3(0.0);
      if (hasE) {
        vec3 sD = (fxE.r + fxE.b >= 0.0) ? sSelf : texelFetch(uScaleTex, cE, 0).rgb;
        fluxE = fxE.rgb * sD;
      }
      vec3 fluxW = vec3(0.0);
      if (hasW) {
        vec4 fxW = texelFetch(uFluxX, cW, 0);
        vec3 sD = (fxW.r + fxW.b >= 0.0) ? texelFetch(uScaleTex, cW, 0).rgb : sSelf;
        fluxW = fxW.rgb * sD;
      }
      vec3 fluxN = vec3(0.0);
      if (hasN) {
        vec3 sD = (fyN.r + fyN.b >= 0.0) ? sSelf : texelFetch(uScaleTex, cN, 0).rgb;
        fluxN = fyN.rgb * sD;
      }
      vec3 fluxS = vec3(0.0);
      if (hasS) {
        vec4 fyS = texelFetch(uFluxY, cS, 0);
        vec3 sD = (fyS.r + fyS.b >= 0.0) ? texelFetch(uScaleTex, cS, 0).rgb : sSelf;
        fluxS = fyS.rgb * sD;
      }

      float sx = uSubDt / uPhysCell.x;
      float sy = uSubDt / uPhysCell.y;
      vec3 next = max(vec3(0.0), f.rgb - (fluxE - fluxW) * sx - (fluxN - fluxS) * sy);
      outColor = vec4(next, f.a);
    }
  `,

  // Stamps batched surfactant mass disks directly into GPU FVM texture.
  stampFvmDrops: `
    uniform sampler2D uFvm;
    uniform sampler2D uDropShapeTex;
    uniform int uHasDropShape;
    uniform int uCount;
    uniform vec4 uPosRad[${BATCH_MAX}]; // (cx, cy, rEff, scaleFactor)
    uniform vec4 uMass[${BATCH_MAX}];   // (massInk, massG, massClr, 0)

    float sampleDropRadius(int k, vec2 d, float fallbackR, float minFloor, float rimPad) {
      if (uHasDropShape == 0) return fallbackR;
      vec4 t0 = texelFetch(uDropShapeTex, ivec2(0, k), 0);
      if (t0.a < 0.5) return fallbackR;
      float rVal = t0.r;
      if (dot(d, d) >= 1e-12) {
        float ang = atan(d.y, d.x);
        if (ang < 0.0) ang += TAU;
        float f = ang * (float(${DROP_SHAPE_ANGLES}) / TAU);
        int i0 = imod(int(floor(f)), ${DROP_SHAPE_ANGLES});
        int i1 = imod(i0 + 1, ${DROP_SHAPE_ANGLES});
        rVal = mix(
          texelFetch(uDropShapeTex, ivec2(i0, k), 0).r,
          texelFetch(uDropShapeTex, ivec2(i1, k), 0).r,
          f - floor(f)
        );
      }
      return max(rVal + rimPad, minFloor);
    }

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 f = texelFetch(uFvm, c, 0);
      if (f.a > 0.5) { outColor = f; return; }
      vec2 x = uPhysOrigin + (vec2(c) + 0.5) * uPhysCell;
      if (uWalled == 1 && (abs(x.x) > 0.5 * uTankSize.x || abs(x.y) > 0.5 * uTankSize.y)) {
        outColor = f;
        return;
      }
      float hMin = min(uPhysCell.x, uPhysCell.y);
      float rFloor = 0.55 * max(uPhysCell.x, uPhysCell.y);
      vec3 add = vec3(0.0);
      for (int k = 0; k < ${BATCH_MAX}; k++) {
        if (k >= uCount) break;
        vec4 pr = uPosRad[k];
        vec2 d = wrapRel(x - pr.xy, uTankSize, uTileMode);
        float rEff = sampleDropRadius(k, d, pr.z, rFloor, 0.0);
        float w = clamp((rEff - length(d)) / hMin + 0.5, 0.0, 1.0);
        if (w > 0.0) {
          add += uMass[k].rgb * (w * pr.w);
        }
      }
      outColor = vec4(f.rgb + add, f.a);
    }
  `,

  // 2-stage midpoint flow-map backtrack along velocity grid.
  advectFlow: `
    uniform sampler2D uFlow;
    uniform sampler2D uVelTex;
    uniform sampler2D uFlowFrozen;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform float uDt;
    uniform int uUseBA; // 1 = vel in .ba, 0 = vel in .rg
    uniform int uSmoothVel; // 1 = C2 cubic B-spline vel filter (suppresses FVM grid ripples)
    uniform int uHasFrozen;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec2 disp = texelFetch(uFlow, c, 0).rg;
      if (uHasFrozen == 1 && texelFetch(uFlowFrozen, c, 0).r > 0.5) {
        outColor = vec4(disp, 0.0, 1.0);
        return;
      }
      vec2 x = uFlowOrigin + (vec2(c) + 0.5) * uFlowCell;
      vec2 v1 = (uUseBA == 1)
        ? (uSmoothVel == 1
          ? sampleBSplineBA(uVelTex, x, uPhysOrigin, uPhysCell, uPhysSize, uTileMode)
          : sampleBilinearBA(uVelTex, x, uPhysOrigin, uPhysCell, uPhysSize, uTileMode))
        : sampleBilinearRG(uVelTex, x, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
      vec2 mid = x - 0.5 * uDt * v1;
      if (uWalled == 1) {
        vec2 ht = 0.5 * uTankSize;
        mid = clamp(mid, -ht, ht);
      }
      vec2 bx;
      if (uHasFrozen == 1 && isPosFrozen(uFlowFrozen, mid, uFlowOrigin, uFlowCell, uFlowSize, uTileMode)) {
        bx = clampBacktraceFrozen(uFlowFrozen, x, x - uDt * v1, uFlowOrigin, uFlowCell, uFlowSize, uTileMode, uWalled, uTankSize);
      } else {
        vec2 v2 = (uUseBA == 1)
          ? (uSmoothVel == 1
            ? sampleBSplineBA(uVelTex, mid, uPhysOrigin, uPhysCell, uPhysSize, uTileMode)
            : sampleBilinearBA(uVelTex, mid, uPhysOrigin, uPhysCell, uPhysSize, uTileMode))
          : sampleBilinearRG(uVelTex, mid, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
        bx = x - uDt * v2;
        if (uWalled == 1) {
          vec2 ht = 0.5 * uTankSize;
          bx = clamp(bx, -ht, ht);
        }
        if (uHasFrozen == 1) {
          bx = clampBacktraceFrozen(uFlowFrozen, x, bx, uFlowOrigin, uFlowCell, uFlowSize, uTileMode, uWalled, uTankSize);
        }
      }
      vec2 oldD = uHasFrozen == 1
        ? sampleFlowSafe(uFlow, uFlowFrozen, bx, disp, uFlowOrigin, uFlowCell, uFlowSize, uTileMode)
        : sampleCatmullRG(uFlow, bx, uFlowOrigin, uFlowCell, uFlowSize, uTileMode);
      vec2 relBack = uTileMode > 0 ? wrapRel(bx - x, uTankSize, uTileMode) : (bx - x);
      outColor = vec4(relBack + oldD, 0.0, 1.0);
    }
  `,

  // Composes a precomputed inverse tool displacement grid (nx x ny) onto flowA on GPU (zero readPixels, B2).
  composeToolDisp: `
    uniform sampler2D uFlow;
    uniform sampler2D uDisp;
    uniform sampler2D uFlowFrozen;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform int uHasFrozen;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec2 disp = texelFetch(uFlow, c, 0).rg;
      if (uHasFrozen == 1 && texelFetch(uFlowFrozen, c, 0).r > 0.5) {
        outColor = vec4(disp, 0.0, 1.0);
        return;
      }
      vec2 x = uFlowOrigin + (vec2(c) + 0.5) * uFlowCell;
      vec2 dBack = sampleBilinearRG(uDisp, x, uPhysOrigin, uPhysCell, uPhysSize, uTileMode);
      vec2 bx = x + dBack;
      if (uWalled == 1) {
        vec2 ht = 0.5 * uTankSize;
        bx = clamp(bx, -ht, ht);
      }
      if (uHasFrozen == 1) {
        bx = clampBacktraceFrozen(uFlowFrozen, x, bx, uFlowOrigin, uFlowCell, uFlowSize, uTileMode, uWalled, uTankSize);
      }
      vec2 oldD = uHasFrozen == 1
        ? sampleFlowSafe(uFlow, uFlowFrozen, bx, disp, uFlowOrigin, uFlowCell, uFlowSize, uTileMode)
        : sampleCatmullRG(uFlow, bx, uFlowOrigin, uFlowCell, uFlowSize, uTileMode);
      vec2 relBack = uTileMode > 0 ? wrapRel(bx - x, uTankSize, uTileMode) : (bx - x);
      outColor = vec4(relBack + oldD, 0.0, 1.0);
    }
  `,

  // Batched analytical tool-map forward composition onto BiMocq2 displacement (exact singular-core inverse for radial pushes).
  applyToolBatch: `
    uniform sampler2D uFlow;
    uniform sampler2D uFlowFrozen;
    uniform sampler2D uPinDrag;
    uniform sampler2D uRawPush;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform int uHasFrozen;
    uniform int uMode; // 0 = radialPushBatch, 1 = tineSegments
    uniform int uPinBase;
    uniform int uUsePinScale;
    uniform vec4 uParamB;               // seg: (L, width, 0, 0)
${GLSL_RADIAL_PUSH_LIB}

    bool evalTineBodyVel(vec2 rx, vec2 n, float a2, float nearBody, float farBody, float bodyL, out vec2 vOut) {
      float r2 = dot(rx, rx);
      if (r2 >= farBody * farBody) { vOut = vec2(0.0); return false; }
      float along = dot(n, rx);
      float across = n.y * rx.x - n.x * rx.y;
      float s = r2 + a2;
      float r = sqrt(r2);
      float fade = (r <= nearBody) ? 1.0 : (farBody - r) / (farBody - nearBody);
      float dfade = (r <= nearBody) ? 0.0 : -1.0 / (farBody - nearBody);
      float F, dF;
      if (bodyL > 0.0) {
        if (r < 1e-9) { vOut = vec2(0.0); return false; }
        float u = r / bodyL;
        float eL = exp(-u);
        float wL = u < 1e-4 ? u * (1.0 - 0.5 * u) : (1.0 - eL);
        float base = (0.8 * a2) / s;
        float dBase = base * (-2.0 * r / s);
        float dw = eL / bodyL;
        F = base * wL * fade;
        dF = (dBase * wL + base * dw) * fade + base * wL * dfade;
      } else {
        float base = (0.8 * a2) / s;
        float dBase = base * (-2.0 * r / s);
        F = base * fade;
        dF = dBase * fade + base * dfade;
      }
      float vAlong = F;
      float vAcross = 0.0;
      if (r >= 1e-9) {
        float dFr = dF / r;
        vAlong = F + across * across * dFr;
        vAcross = -along * across * dFr;
      }
      vOut = vec2(vAlong * n.x + vAcross * n.y, vAlong * n.y - vAcross * n.x);
      return true;
    }

    vec2 forwardFn(vec2 p) {
      if (uMode == 0) return stepRadial(p, 1.0);

      // uMode == 1: tine segments
      vec2 cur = p;
      for (int sIdx = 0; sIdx < ${SEG_MAX}; sIdx++) {
        if (sIdx >= uCount) break;
        vec4 seg = uParamA[sIdx];
        vec2 b = seg.xy;
        vec2 e = seg.zw;
        vec2 delta = e - b;
        float len = length(delta);
        if (len < 1e-9) continue;
        float L = uParamB.x;
        float width = uParamB.y;
        float alpha = 1.0;
        float bodyScale = 1.0;
        if (uUsePinScale == 1) {
          vec4 rr2 = texelFetch(uRawPush, ivec2(uPinBase + sIdx, 2), 0);
          vec4 pd1 = texelFetch(uPinDrag, ivec2(uPinBase + sIdx, 1), 0);
          L = rr2.y;
          width = rr2.z;
          alpha = pd1.g;
          bodyScale = pd1.b;
        }
        float a = 0.5 * width;
        float a2 = a * a;
        bool hasPull = a <= L && alpha > 1e-6;
        float farBody = a * 12.0;
        float nearBody = a * 6.0;
        vec2 n = delta / len;
        if (hasPull) {
          int rpts = max(1, min(16, int(ceil(len / L))));
          float tU = len / float(rpts);
          float reach = 6.0 * L + tU;
          float reach2 = reach * reach;
          for (int k = 0; k < 16; k++) {
            if (k >= rpts) break;
            vec2 bk = b + n * (tU * float(k));
            vec2 dB = wrapRel(bk - cur, uTankSize, uTileMode);
            float r2 = dot(dB, dB);
            if (r2 > reach2 || r2 < 1e-18) continue;
            float r = sqrt(r2);
            vec2 dE = dB + n * tU;
            float s = max(length(dE), 1e-9);
            float txB = dot(dB, n);
            float txE = dot(dE, n);
            float ty = dB.x * n.y - dB.y * n.x;
            float denR = exp(r / L) * r * L * 2.0;
            float denS = exp(s / L) * s * L * 2.0;
            float inx = ((r * L - ty * ty) * tU) / denR + ((s * L - ty * ty) * tU) / denS;
            float iny = (txB * ty * tU) / denR + (txE * ty * tU) / denS;
            cur += alpha * vec2(inx * n.x + iny * n.y, inx * n.y - iny * n.x);
          }
        }
        if (width > 0.0 && bodyScale > 1e-6) {
          float bodyL = a <= L ? L : 0.0;
          int steps = max(1, min(24, int(ceil(len / max(0.25, a * 0.5)))));
          float ds = len / float(steps);
          for (int k = 0; k < 24; k++) {
            if (k >= steps) break;
            vec2 cPt = b + n * (ds * (float(k) + 0.5));
            vec2 rx = wrapRel(cur - cPt, uTankSize, uTileMode);
            vec2 v1;
            if (!evalTineBodyVel(rx, n, a2, nearBody, farBody, bodyL, v1)) continue;
            vec2 midPt = cur + 0.5 * ds * bodyScale * v1;
            vec2 rx2 = wrapRel(midPt - cPt, uTankSize, uTileMode);
            vec2 v2;
            if (evalTineBodyVel(rx2, n, a2, nearBody, farBody, bodyL, v2)) {
              cur += ds * bodyScale * v2;
            } else {
              cur += ds * bodyScale * v1;
            }
          }
        }
      }
      return cur;
    }

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec2 disp = texelFetch(uFlow, c, 0).rg;
      if (uHasFrozen == 1 && texelFetch(uFlowFrozen, c, 0).r > 0.5) {
        outColor = vec4(disp, 0.0, 1.0);
        return;
      }
      vec2 x = uFlowOrigin + (vec2(c) + 0.5) * uFlowCell;
      vec2 bx = x;
      if (uMode == 0) {
        bx = invertRadialBatch(x);
      } else {
        for (int it = 0; it < 3; it++) {
          vec2 fx = forwardFn(bx);
          vec2 nbx = x - (fx - bx);
          vec2 d = nbx - bx;
          bx = nbx;
          if (dot(d, d) < 1e-6) break;
        }
      }
      if (uWalled == 1) {
        vec2 ht = 0.5 * uTankSize;
        bx = clamp(bx, -ht, ht);
      }
      if (uHasFrozen == 1) {
        bx = clampBacktraceFrozen(uFlowFrozen, x, bx, uFlowOrigin, uFlowCell, uFlowSize, uTileMode, uWalled, uTankSize);
      }
      vec2 oldD = uHasFrozen == 1
        ? sampleFlowSafe(uFlow, uFlowFrozen, bx, disp, uFlowOrigin, uFlowCell, uFlowSize, uTileMode)
        : sampleCatmullRG(uFlow, bx, uFlowOrigin, uFlowCell, uFlowSize, uTileMode);
      vec2 relBack = uTileMode > 0 ? wrapRel(bx - x, uTankSize, uTileMode) : (bx - x);
      outColor = vec4(relBack + oldD, 0.0, 1.0);
    }
  `,

  // Stamps batched analytical circles directly into GPU Reference Atlas MRT (inkTex + metaTex).
  stampAtlasDropsMRT: `
    uniform sampler2D uInk;
    uniform sampler2D uMeta;
    uniform sampler2D uEdge;
    uniform sampler2D uDropShapeTex;
    uniform int uHasDropShape;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasOrigin;
    uniform vec2 uAtlasCell;
    uniform int uCount;
    uniform vec4 uDropGeo[${BATCH_MAX}];  // (cx, cy, r, cellId)
    uniform vec4 uDropCol[${BATCH_MAX}];  // (r01, g01, b01, a01)
    uniform vec4 uDropMeta[${BATCH_MAX}]; // (shimmer, tauCkpt, clear, onlyCellId)

    layout(location = 0) out vec4 outInk;
    layout(location = 1) out vec4 outMeta;
    layout(location = 2) out vec4 outEdge;

    float sampleDropRadius(int k, vec2 d, float fallbackR, float rimPad) {
      if (uHasDropShape == 0) return fallbackR;
      vec4 t0 = texelFetch(uDropShapeTex, ivec2(0, k), 0);
      if (t0.a < 0.5) return fallbackR;
      float rVal = t0.r;
      if (dot(d, d) >= 1e-12) {
        float ang = atan(d.y, d.x);
        if (ang < 0.0) ang += TAU;
        float f = ang * (float(${DROP_SHAPE_ANGLES}) / TAU);
        int i0 = imod(int(floor(f)), ${DROP_SHAPE_ANGLES});
        int i1 = imod(i0 + 1, ${DROP_SHAPE_ANGLES});
        rVal = mix(
          texelFetch(uDropShapeTex, ivec2(i0, k), 0).r,
          texelFetch(uDropShapeTex, ivec2(i1, k), 0).r,
          f - floor(f)
        );
      }
      return rVal + rimPad;
    }

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 ink = texelFetch(uInk, c, 0);
      vec4 meta = texelFetch(uMeta, c, 0);
      float edge = texelFetch(uEdge, c, 0).r;
      if (meta.r < 0.0) {
        outInk = ink;
        outMeta = meta;
        outEdge = vec4(edge, 0.0, 0.0, 0.0);
        return;
      }
      vec2 x = uAtlasOrigin + (vec2(c) + 0.5) * uAtlasCell;
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;

      for (int k = 0; k < ${BATCH_MAX}; k++) {
        if (k >= uCount) break;
        vec4 geo = uDropGeo[k];
        vec2 d = wrapRel(x - geo.xy, uTankSize, uTileMode);
        float rLocal = sampleDropRadius(k, d, geo.z, 0.0);
        float sd = clamp(length(d) - rLocal, -sdfMax, sdfMax);
        if (sd < sdfMax) {
          float isClr = uDropMeta[k].b;
          if (isClr > 0.5) {
            float onlyCid = uDropMeta[k].a;
            if (onlyCid > 0.5 && meta.r > 0.5 && abs(meta.r - onlyCid) > 0.5) continue;
            meta.b = clamp(max(meta.b, -sd), -sdfMax, sdfMax);
            if (sd <= -0.5 * hMin) {
              meta.r = 0.0;
              meta.g = 1.0;
              meta.a = 0.0;
              ink = vec4(0.0);
            } else if (sd < 0.5 * hMin && meta.r > 0.5) {
              meta.a = min(meta.a, clamp(sd / hMin + 0.5, 0.0, 1.0));
              if (meta.a <= 1e-4) {
                meta.r = 0.0;
                meta.g = 1.0;
                meta.a = 0.0;
                ink = vec4(0.0);
              }
            }
            if (abs(meta.r) < 0.5) edge = clamp(meta.b, 0.0, sdfMax);
            else if (sd > 0.0) edge = min(edge, sd);
          } else {
            float prevCid = meta.r;
            bool sameCell = abs(prevCid) > 0.5 && abs(abs(prevCid) - abs(geo.w)) < 0.5;
            meta.b = clamp(min(meta.b, sd), -sdfMax, sdfMax);
            if (sd <= -0.5 * hMin) {
              vec4 col = uDropCol[k];
              meta.r = geo.w;
              meta.g = uDropMeta[k].g;
              meta.a = col.a;
              ink = vec4(col.rgb, uDropMeta[k].r);
            } else if (sd < 0.5 * hMin) {
              vec4 col = uDropCol[k];
              float aa = clamp(0.5 - sd / hMin, 0.0, 1.0) * col.a;
              if (meta.r < 0.5) {
                if (aa > meta.a) {
                  meta.r = geo.w;
                  meta.g = uDropMeta[k].g;
                  meta.a = aa;
                  ink = vec4(col.rgb, uDropMeta[k].r);
                }
              } else if (sd <= 0.0) {
                meta.r = geo.w;
                meta.g = uDropMeta[k].g;
                meta.a = max(meta.a, aa);
                ink = vec4(col.rgb, uDropMeta[k].r);
              }
            }
            if (abs(meta.r) < 0.5) {
              edge = clamp(meta.b, 0.0, sdfMax);
            } else if (sd <= 0.0) {
              if (abs(meta.r - geo.w) < 0.5) {
                edge = sameCell ? max(edge, clamp(-sd, 0.0, sdfMax)) : clamp(-sd, 0.0, sdfMax);
              } else if (!sameCell) {
                edge = min(edge, abs(sd));
              }
            } else if (abs(prevCid) < 0.5 && sd < 0.5 * hMin && abs(meta.r - geo.w) < 0.5) {
              edge = 0.0;
            } else if (!sameCell) {
              edge = min(edge, sd);
            }
          }
        }
      }
      outInk = ink;
      outMeta = meta;
      outEdge = vec4(edge, 0.0, 0.0, 0.0);
    }
  `,

  // Re-anchors high-res Atlas through flow map + active comb shears using clamped Keys(-0.53) SDF & multi-label cell SDF.
  reanchorAtlasMRT: `
    uniform sampler2D uInk;
    uniform sampler2D uMeta;
    uniform sampler2D uEdge;
    uniform sampler2D uFlow;
    uniform sampler2D uFvm;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasOrigin;
    uniform vec2 uAtlasCell;

    layout(location = 0) out vec4 outInk;
    layout(location = 1) out vec4 outMeta;
    layout(location = 2) out vec4 outEdge;
${GLSL_INVERT_POS_LIB}

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 curInk = texelFetch(uInk, c, 0);
      vec4 curMeta = texelFetch(uMeta, c, 0);
      float curEdge = texelFetch(uEdge, c, 0).r;
      if (curMeta.r < 0.0) {
        outInk = curInk;
        outMeta = curMeta;
        outEdge = vec4(curEdge, 0.0, 0.0, 0.0);
        return;
      }
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;
      vec2 x = uAtlasOrigin + (vec2(c) + 0.5) * uAtlasCell;
      float eps = 0.5 * hMin;
      vec2 inv = invertPos(x);
      vec2 invR = invertPos(x + vec2(eps, 0.0));
      vec2 invL = invertPos(x - vec2(eps, 0.0));
      vec2 invU = invertPos(x + vec2(0.0, eps));
      vec2 invD = invertPos(x - vec2(0.0, eps));
      vec2 ab = wrapRel(invR - invL, uTankSize, uTileMode) / (2.0 * eps);
      vec2 cd = wrapRel(invU - invD, uTankSize, uTileMode) / (2.0 * eps);
      float det = clamp(ab.x * cd.y - ab.y * cd.x, 0.25, 8.0);
      float frob = max(1.0, sqrt((dot(ab, ab) + dot(cd, cd)) * 0.5));

      vec2 sx = uTileMode > 0 ? wrapPos(inv, uTankSize, uTileMode) : inv;
      vec2 f = (sx - uAtlasOrigin) / uAtlasCell - 0.5;
      if (uTileMode == 0) f = clamp(f, vec2(0.0), vec2(uAtlasSize) - vec2(1.00001));
      ivec2 b = ivec2(floor(f));
      vec2 t = f - vec2(b);

      ivec2 qs[4];
      qs[0] = wrapCell(b, uAtlasSize, uTileMode);
      qs[1] = wrapCell(b + ivec2(1, 0), uAtlasSize, uTileMode);
      qs[2] = wrapCell(b + ivec2(0, 1), uAtlasSize, uTileMode);
      qs[3] = wrapCell(b + ivec2(1, 1), uAtlasSize, uTileMode);
      float ws[4];
      ws[0] = (1.0 - t.x) * (1.0 - t.y);
      ws[1] = t.x * (1.0 - t.y);
      ws[2] = (1.0 - t.x) * t.y;
      ws[3] = t.x * t.y;

      vec4 ms[4];
      ms[0] = texelFetch(uMeta, qs[0], 0);
      ms[1] = texelFetch(uMeta, qs[1], 0);
      ms[2] = texelFetch(uMeta, qs[2], 0);
      ms[3] = texelFetch(uMeta, qs[3], 0);

      float dKeys = sampleAtlasSdfKeys(uMeta, sx, uAtlasOrigin, uAtlasCell, uAtlasSize, uTileMode, -0.53, sdfMax);
      bool deepInterior = dKeys <= -3.5 * hMin
        && ms[0].b <= -3.5 * hMin && ms[1].b <= -3.5 * hMin
        && ms[2].b <= -3.5 * hMin && ms[3].b <= -3.5 * hMin;
      vec2 gradSdf = vec2(
        texelFetch(uMeta, wrapCell(b + ivec2(1, 0), uAtlasSize, uTileMode), 0).b -
        texelFetch(uMeta, wrapCell(b + ivec2(-1, 0), uAtlasSize, uTileMode), 0).b,
        texelFetch(uMeta, wrapCell(b + ivec2(0, 1), uAtlasSize, uTileMode), 0).b -
        texelFetch(uMeta, wrapCell(b + ivec2(0, -1), uAtlasSize, uTileMode), 0).b
      ) / (2.0 * uAtlasCell);
      float gLen = length(gradSdf);
      vec2 nX = gLen > 1e-3 ? gradSdf / gLen : vec2(1.0, 0.0);
      float sNorm = gLen > 1e-3
        ? clamp(length(vec2(dot(ab, nX), dot(cd, nX))), 0.15, 32.0)
        : frob;
      float dScaled = deepInterior ? -sdfMax : clamp(dKeys / sNorm, -sdfMax, sdfMax);
      float covRaw = clamp(0.5 - dScaled / hMin, 0.0, 1.0);

      // Collect unique non-frozen positive cellIds in the 2x2 neighborhood.
      float uCids[4];
      int uIdx[4];
      float uGroupW[4];
      float uTapW[4];
      int nUnique = 0;
      for (int k = 0; k < 4; k++) {
        float ck = (ms[k].a > 0.0 && ms[k].r > 0.5) ? ms[k].r : 0.0;
        if (ck < 0.5) continue;
        int found = -1;
        for (int m = 0; m < 4; m++) {
          if (m >= nUnique) break;
          if (abs(uCids[m] - ck) < 0.5) { found = m; break; }
        }
        if (found >= 0) {
          uGroupW[found] += ws[k];
          if (ws[k] > uTapW[found]) { uTapW[found] = ws[k]; uIdx[found] = k; }
        } else {
          uCids[nUnique] = ck;
          uIdx[nUnique] = k;
          uGroupW[nUnique] = ws[k];
          uTapW[nUnique] = ws[k];
          nUnique++;
        }
      }

      if (covRaw <= 1e-4 || nUnique == 0) {
        float dBath = max(0.5 * hMin, dScaled);
        outInk = vec4(0.0);
        outMeta = vec4(0.0, 1.0, dBath, 0.0);
        outEdge = vec4(clamp(dBath, 0.0, sdfMax), 0.0, 0.0, 0.0);
        return;
      }

      float winCid = uCids[0];
      int winIdx = uIdx[0];
      float bathLimit = max(0.0, -dScaled);
      float dCellOut = 0.0;
      float es[4];
      es[0] = texelFetch(uEdge, qs[0], 0).r;
      es[1] = texelFetch(uEdge, qs[1], 0).r;
      es[2] = texelFetch(uEdge, qs[2], 0).r;
      es[3] = texelFetch(uEdge, qs[3], 0).r;
      bool allSameDeep = nUnique == 1
        && abs(ms[0].r - winCid) < 0.5 && abs(ms[1].r - winCid) < 0.5
        && abs(ms[2].r - winCid) < 0.5 && abs(ms[3].r - winCid) < 0.5
        && es[0] >= 3.5 * hMin && es[1] >= 3.5 * hMin
        && es[2] >= 3.5 * hMin && es[3] >= 3.5 * hMin;
      if (allSameDeep) {
        dCellOut = min(sdfMax, bathLimit);
      } else {
        float cid16[16];
        float d16[16];
        int idx = 0;
        for (int r = -1; r <= 2; r++) {
          for (int cc = -1; cc <= 2; cc++) {
            ivec2 tc = wrapCell(b + ivec2(cc, r), uAtlasSize, uTileMode);
            cid16[idx] = abs(texelFetch(uMeta, tc, 0).r);
            d16[idx] = texelFetch(uEdge, tc, 0).r;
            idx++;
          }
        }
        int bestU = 0;
        float phi1 = -1e9;
        float secondPhi = -1e9;
        for (int m = 0; m < 4; m++) {
          if (m >= nUnique) break;
          float ph = evalCellSdf4x4(cid16, d16, uCids[m], t, -0.53, sdfMax);
          if (m == 0) {
            phi1 = ph;
            bestU = 0;
          } else {
            bool better = ph > phi1
              || (ph == phi1 && (uGroupW[m] > uGroupW[bestU] || (uGroupW[m] == uGroupW[bestU] && uCids[m] > uCids[bestU])));
            if (better) {
              secondPhi = phi1;
              phi1 = ph;
              bestU = m;
            } else if (ph > secondPhi) {
              secondPhi = ph;
            }
          }
        }
        winCid = uCids[bestU];
        winIdx = uIdx[bestU];
        float s5  = abs(cid16[5]  - winCid) < 0.5 ? d16[5]  : -d16[5];
        float s6  = abs(cid16[6]  - winCid) < 0.5 ? d16[6]  : -d16[6];
        float s9  = abs(cid16[9]  - winCid) < 0.5 ? d16[9]  : -d16[9];
        float s10 = abs(cid16[10] - winCid) < 0.5 ? d16[10] : -d16[10];
        vec2 gPhi = vec2(((s6 - s5) + (s10 - s9)) / (2.0 * uAtlasCell.x), ((s9 - s5) + (s10 - s6)) / (2.0 * uAtlasCell.y));
        float gLenC = length(gPhi);
        vec2 nC = gLenC > 1e-3 ? gPhi / gLenC : vec2(1.0, 0.0);
        float sNormCell = gLenC > 1e-3 ? clamp(length(vec2(dot(ab, nC), dot(cd, nC))), 0.04, 32.0) : frob;
        float dRaw = nUnique >= 2
          ? (phi1 > 0.0 ? min(phi1, 0.5 * (phi1 - secondPhi)) : max(0.0, 0.5 * (phi1 - secondPhi)))
          : max(0.0, phi1);
        dCellOut = min(clamp(dRaw / sNormCell, 0.0, sdfMax), bathLimit);
      }

      vec4 winMeta = ms[winIdx];
      vec4 winInk = texelFetch(uInk, qs[winIdx], 0);
      float tauI = ms[0].g * ws[0] + ms[1].g * ws[1] + ms[2].g * ws[2] + ms[3].g * ws[3];
      float baseAlpha = (winMeta.b < -0.5 * hMin && winMeta.a < 0.999) ? winMeta.a : 1.0;
      outInk = winInk;
      outMeta = vec4(
        winCid,
        clamp(tauI * det, 0.25, 16.0),
        dScaled,
        covRaw * baseAlpha
      );
      outEdge = vec4(dCellOut, 0.0, 0.0, 0.0);
    }
  `,

  // Direct atlas-resolution exact radial-push reanchor (bypasses coarse flow grid for landing drop pushes).
  reanchorRadialAtlasMRT: `
    uniform sampler2D uInk;
    uniform sampler2D uMeta;
    uniform sampler2D uEdge;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasOrigin;
    uniform vec2 uAtlasCell;

    layout(location = 0) out vec4 outInk;
    layout(location = 1) out vec4 outMeta;
    layout(location = 2) out vec4 outEdge;
${GLSL_RADIAL_PUSH_LIB}

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 curInk = texelFetch(uInk, c, 0);
      vec4 curMeta = texelFetch(uMeta, c, 0);
      float curEdge = texelFetch(uEdge, c, 0).r;
      if (curMeta.r < 0.0) {
        outInk = curInk;
        outMeta = curMeta;
        outEdge = vec4(curEdge, 0.0, 0.0, 0.0);
        return;
      }
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;
      vec2 x = uAtlasOrigin + (vec2(c) + 0.5) * uAtlasCell;
      float eps = 0.5 * hMin;
      vec2 inv = invertRadialBatch(x);
      vec2 sx = uTileMode > 0 ? wrapPos(inv, uTankSize, uTileMode) : inv;
      vec2 f = (sx - uAtlasOrigin) / uAtlasCell - 0.5;
      if (uTileMode == 0) f = clamp(f, vec2(0.0), vec2(uAtlasSize) - vec2(1.00001));
      ivec2 b = ivec2(floor(f));
      vec2 t = f - vec2(b);

      ivec2 qs[4];
      qs[0] = wrapCell(b, uAtlasSize, uTileMode);
      qs[1] = wrapCell(b + ivec2(1, 0), uAtlasSize, uTileMode);
      qs[2] = wrapCell(b + ivec2(0, 1), uAtlasSize, uTileMode);
      qs[3] = wrapCell(b + ivec2(1, 1), uAtlasSize, uTileMode);
      float ws[4];
      ws[0] = (1.0 - t.x) * (1.0 - t.y);
      ws[1] = t.x * (1.0 - t.y);
      ws[2] = (1.0 - t.x) * t.y;
      ws[3] = t.x * t.y;

      vec4 ms[4];
      ms[0] = texelFetch(uMeta, qs[0], 0);
      ms[1] = texelFetch(uMeta, qs[1], 0);
      ms[2] = texelFetch(uMeta, qs[2], 0);
      ms[3] = texelFetch(uMeta, qs[3], 0);

      // Fast path 1: deep bare bath (skip 4 finite-difference invertRadialBatch calls).
      if (ms[0].a <= 0.0 && ms[1].a <= 0.0 && ms[2].a <= 0.0 && ms[3].a <= 0.0
        && ms[0].b >= 3.5 * hMin && ms[1].b >= 3.5 * hMin
        && ms[2].b >= 3.5 * hMin && ms[3].b >= 3.5 * hMin) {
        outInk = vec4(0.0);
        outMeta = vec4(0.0, 1.0, sdfMax, 0.0);
        outEdge = vec4(sdfMax, 0.0, 0.0, 0.0);
        return;
      }

      // Fast path 2: deep single-cell interior (skip 4 finite-difference invertRadialBatch calls).
      float c00 = ms[0].r;
      if (c00 > 0.5
        && abs(ms[1].r - c00) < 0.5 && abs(ms[2].r - c00) < 0.5 && abs(ms[3].r - c00) < 0.5
        && ms[0].b <= -3.5 * hMin && ms[1].b <= -3.5 * hMin
        && ms[2].b <= -3.5 * hMin && ms[3].b <= -3.5 * hMin) {
        float e0 = texelFetch(uEdge, qs[0], 0).r;
        float e1 = texelFetch(uEdge, qs[1], 0).r;
        float e2 = texelFetch(uEdge, qs[2], 0).r;
        float e3 = texelFetch(uEdge, qs[3], 0).r;
        if (e0 >= 3.5 * hMin && e1 >= 3.5 * hMin && e2 >= 3.5 * hMin && e3 >= 3.5 * hMin) {
          float tauI = ms[0].g * ws[0] + ms[1].g * ws[1] + ms[2].g * ws[2] + ms[3].g * ws[3];
          float baseAlpha = ms[0].a < 0.999 ? ms[0].a : 1.0;
          outInk = texelFetch(uInk, qs[0], 0);
          outMeta = vec4(c00, clamp(tauI, 0.25, 16.0), -sdfMax, baseAlpha);
          outEdge = vec4(sdfMax, 0.0, 0.0, 0.0);
          return;
        }
      }

      vec2 invR = invertRadialBatch(x + vec2(eps, 0.0));
      vec2 invL = invertRadialBatch(x - vec2(eps, 0.0));
      vec2 invU = invertRadialBatch(x + vec2(0.0, eps));
      vec2 invD = invertRadialBatch(x - vec2(0.0, eps));
      vec2 ab = wrapRel(invR - invL, uTankSize, uTileMode) / (2.0 * eps);
      vec2 cd = wrapRel(invU - invD, uTankSize, uTileMode) / (2.0 * eps);
      float det = clamp(ab.x * cd.y - ab.y * cd.x, 0.25, 8.0);
      float frob = max(1.0, sqrt((dot(ab, ab) + dot(cd, cd)) * 0.5));

      float dKeys = sampleAtlasSdfKeys(uMeta, sx, uAtlasOrigin, uAtlasCell, uAtlasSize, uTileMode, -0.53, sdfMax);
      bool deepInterior = dKeys <= -3.5 * hMin
        && ms[0].b <= -3.5 * hMin && ms[1].b <= -3.5 * hMin
        && ms[2].b <= -3.5 * hMin && ms[3].b <= -3.5 * hMin;
      vec2 gradSdf = vec2(
        texelFetch(uMeta, wrapCell(b + ivec2(1, 0), uAtlasSize, uTileMode), 0).b -
        texelFetch(uMeta, wrapCell(b + ivec2(-1, 0), uAtlasSize, uTileMode), 0).b,
        texelFetch(uMeta, wrapCell(b + ivec2(0, 1), uAtlasSize, uTileMode), 0).b -
        texelFetch(uMeta, wrapCell(b + ivec2(0, -1), uAtlasSize, uTileMode), 0).b
      ) / (2.0 * uAtlasCell);
      float gLen = length(gradSdf);
      vec2 nX = gLen > 1e-3 ? gradSdf / gLen : vec2(1.0, 0.0);
      float sNorm = gLen > 1e-3
        ? clamp(length(vec2(dot(ab, nX), dot(cd, nX))), 0.15, 32.0)
        : frob;
      vec2 pushDisp = wrapRel(x - inv, uTankSize, uTileMode);
      float sNormEff = (dKeys < 0.0 && gLen > 1e-3 && sNorm > 1.0 && dot(nX, pushDisp) < 0.0) ? 1.0 : sNorm;
      float dScaled = deepInterior ? -sdfMax : clamp(dKeys / sNormEff, -sdfMax, sdfMax);
      float covRaw = clamp(0.5 - dScaled / hMin, 0.0, 1.0);

      float uCids[4];
      int uIdx[4];
      float uGroupW[4];
      float uTapW[4];
      int nUnique = 0;
      for (int k = 0; k < 4; k++) {
        float ck = (ms[k].a > 0.0 && ms[k].r > 0.5) ? ms[k].r : 0.0;
        if (ck < 0.5) continue;
        int found = -1;
        for (int m = 0; m < 4; m++) {
          if (m >= nUnique) break;
          if (abs(uCids[m] - ck) < 0.5) { found = m; break; }
        }
        if (found >= 0) {
          uGroupW[found] += ws[k];
          if (ws[k] > uTapW[found]) { uTapW[found] = ws[k]; uIdx[found] = k; }
        } else {
          uCids[nUnique] = ck;
          uIdx[nUnique] = k;
          uGroupW[nUnique] = ws[k];
          uTapW[nUnique] = ws[k];
          nUnique++;
        }
      }

      if (covRaw <= 1e-4 || nUnique == 0) {
        float dBath = max(0.5 * hMin, dScaled);
        outInk = vec4(0.0);
        outMeta = vec4(0.0, 1.0, dBath, 0.0);
        outEdge = vec4(clamp(dBath, 0.0, sdfMax), 0.0, 0.0, 0.0);
        return;
      }

      float winCid = uCids[0];
      int winIdx = uIdx[0];
      float bathLimit = max(0.0, -dScaled);
      float dCellOut = 0.0;
      float es[4];
      es[0] = texelFetch(uEdge, qs[0], 0).r;
      es[1] = texelFetch(uEdge, qs[1], 0).r;
      es[2] = texelFetch(uEdge, qs[2], 0).r;
      es[3] = texelFetch(uEdge, qs[3], 0).r;
      bool allSameDeep = nUnique == 1
        && abs(ms[0].r - winCid) < 0.5 && abs(ms[1].r - winCid) < 0.5
        && abs(ms[2].r - winCid) < 0.5 && abs(ms[3].r - winCid) < 0.5
        && es[0] >= 3.5 * hMin && es[1] >= 3.5 * hMin
        && es[2] >= 3.5 * hMin && es[3] >= 3.5 * hMin;
      if (allSameDeep) {
        dCellOut = min(sdfMax, bathLimit);
      } else {
        float cid16[16];
        float d16[16];
        int idx = 0;
        for (int r = -1; r <= 2; r++) {
          for (int cc = -1; cc <= 2; cc++) {
            ivec2 tc = wrapCell(b + ivec2(cc, r), uAtlasSize, uTileMode);
            cid16[idx] = abs(texelFetch(uMeta, tc, 0).r);
            d16[idx] = texelFetch(uEdge, tc, 0).r;
            idx++;
          }
        }
        int bestU = 0;
        float phi1 = -1e9;
        float secondPhi = -1e9;
        for (int m = 0; m < 4; m++) {
          if (m >= nUnique) break;
          float ph = evalCellSdf4x4(cid16, d16, uCids[m], t, -0.53, sdfMax);
          if (m == 0) {
            phi1 = ph;
            bestU = 0;
          } else {
            bool better = ph > phi1
              || (ph == phi1 && (uGroupW[m] > uGroupW[bestU] || (uGroupW[m] == uGroupW[bestU] && uCids[m] > uCids[bestU])));
            if (better) {
              secondPhi = phi1;
              phi1 = ph;
              bestU = m;
            } else if (ph > secondPhi) {
              secondPhi = ph;
            }
          }
        }
        winCid = uCids[bestU];
        winIdx = uIdx[bestU];
        float s5  = abs(cid16[5]  - winCid) < 0.5 ? d16[5]  : -d16[5];
        float s6  = abs(cid16[6]  - winCid) < 0.5 ? d16[6]  : -d16[6];
        float s9  = abs(cid16[9]  - winCid) < 0.5 ? d16[9]  : -d16[9];
        float s10 = abs(cid16[10] - winCid) < 0.5 ? d16[10] : -d16[10];
        vec2 gPhi = vec2(((s6 - s5) + (s10 - s9)) / (2.0 * uAtlasCell.x), ((s9 - s5) + (s10 - s6)) / (2.0 * uAtlasCell.y));
        float gLenC = length(gPhi);
        vec2 nC = gLenC > 1e-3 ? gPhi / gLenC : vec2(1.0, 0.0);
        float sNormCell = gLenC > 1e-3 ? clamp(length(vec2(dot(ab, nC), dot(cd, nC))), 0.04, 32.0) : frob;
        float dRaw = nUnique >= 2
          ? (phi1 > 0.0 ? min(phi1, 0.5 * (phi1 - secondPhi)) : max(0.0, 0.5 * (phi1 - secondPhi)))
          : max(0.0, phi1);
        dCellOut = min(clamp(dRaw / sNormCell, 0.0, sdfMax), bathLimit);
      }

      vec4 winMeta = ms[winIdx];
      vec4 winInk = texelFetch(uInk, qs[winIdx], 0);
      float tauI = ms[0].g * ws[0] + ms[1].g * ws[1] + ms[2].g * ws[2] + ms[3].g * ws[3];
      float baseAlpha = (winMeta.b < -0.5 * hMin && winMeta.a < 0.999) ? winMeta.a : 1.0;
      outInk = winInk;
      outMeta = vec4(
        winCid,
        clamp(tauI * det, 0.25, 16.0),
        dScaled,
        covRaw * baseAlpha
      );
      outEdge = vec4(dCellOut, 0.0, 0.0, 0.0);
    }
  `,

  // Polygon stencil cover into Atlas MRT (paint / print / heartDrop / hearts bend).
  coverMaskMRT: `
    uniform sampler2D uInk;
    uniform sampler2D uMeta;
    uniform sampler2D uEdge;
    uniform sampler2D uMaskTex;
    uniform ivec2 uAtlasSize;
    uniform vec4 uPolyCol;  // rgb, alpha
    uniform vec4 uPolyMeta; // cellId, shimmer, under, clear
    uniform vec2 uAtlasCell;

    layout(location = 0) out vec4 outInk;
    layout(location = 1) out vec4 outMeta;
    layout(location = 2) out vec4 outEdge;

    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 ink = texelFetch(uInk, c, 0);
      vec4 meta = texelFetch(uMeta, c, 0);
      float oldEdge = texelFetch(uEdge, c, 0).r;
      float hit = texelFetch(uMaskTex, c, 0).r;
      if (meta.r < 0.0) {
        outInk = ink;
        outMeta = meta;
        outEdge = vec4(oldEdge, 0.0, 0.0, 0.0);
        return;
      }
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;
      float hL = texelFetch(uMaskTex, wrapCell(c + ivec2(-1, 0), uAtlasSize, uTileMode), 0).r;
      float hR = texelFetch(uMaskTex, wrapCell(c + ivec2( 1, 0), uAtlasSize, uTileMode), 0).r;
      float hD = texelFetch(uMaskTex, wrapCell(c + ivec2( 0,-1), uAtlasSize, uTileMode), 0).r;
      float hU = texelFetch(uMaskTex, wrapCell(c + ivec2( 0, 1), uAtlasSize, uTileMode), 0).r;
      if (hit < 0.5 || (uPolyMeta.z > 0.5 && meta.a > 0.5)) {
        outInk = ink;
        outMeta = meta;
        bool anyIn = (hL >= 0.5 || hR >= 0.5 || hD >= 0.5 || hU >= 0.5);
        outEdge = vec4(anyIn ? min(oldEdge, 0.5 * hMin) : oldEdge, 0.0, 0.0, 0.0);
        return;
      }
      bool anyOut = (hL < 0.5 || hR < 0.5 || hD < 0.5 || hU < 0.5);
      outEdge = vec4(anyOut ? 0.5 * hMin : sdfMax, 0.0, 0.0, 0.0);
      if (uPolyMeta.w > 0.5) {
        outInk = vec4(0.0);
        outMeta = vec4(0.0, 1.0, sdfMax, 0.0);
      } else {
        outInk = vec4(uPolyCol.rgb, uPolyMeta.y);
        outMeta = vec4(uPolyMeta.x, 1.0, -hMin, uPolyCol.a);
      }
    }
  `,

  // Initialize clamped SDF in meta.b from the 0.5 mask boundary after polygon stamps.
  initAtlasSdfFromMask: `
    uniform sampler2D uMeta;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasCell;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 cur = texelFetch(uMeta, c, 0);
      float m = cur.a;
      float mL = texelFetch(uMeta, wrapCell(c + ivec2(-1, 0), uAtlasSize, uTileMode), 0).a;
      float mR = texelFetch(uMeta, wrapCell(c + ivec2( 1, 0), uAtlasSize, uTileMode), 0).a;
      float mD = texelFetch(uMeta, wrapCell(c + ivec2( 0,-1), uAtlasSize, uTileMode), 0).a;
      float mU = texelFetch(uMeta, wrapCell(c + ivec2( 0, 1), uAtlasSize, uTileMode), 0).a;
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;
      bool cross = (m >= 0.5) != (mL >= 0.5) || (m >= 0.5) != (mR >= 0.5)
                || (m >= 0.5) != (mD >= 0.5) || (m >= 0.5) != (mU >= 0.5);
      float d;
      if (cross || (m > 0.01 && m < 0.99)) {
        float gx = max(abs(mR - m), max(abs(m - mL), 0.5 * abs(mR - mL))) / uAtlasCell.x;
        float gy = max(abs(mU - m), max(abs(m - mD), 0.5 * abs(mU - mD))) / uAtlasCell.y;
        float g = max(0.5 / hMin, length(vec2(gx, gy)));
        d = clamp((0.5 - m) / g, -sdfMax, sdfMax);
      } else {
        d = m >= 0.5 ? -sdfMax : sdfMax;
      }
      outColor = vec4(cur.r, cur.g, d, cur.a);
    }
  `,

  // Single 3x3 Chamfer-Euclidean SDF relaxation pass on meta.b.
  stepAtlasSdfChamfer: `
    uniform sampler2D uMeta;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasCell;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 cur = texelFetch(uMeta, c, 0);
      float dC = cur.b;
      float sgn = dC < 0.0 ? -1.0 : 1.0;
      float best = abs(dC);
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;
      float diag = length(uAtlasCell);
      ivec2 d4[4] = ivec2[4](ivec2(-1,0), ivec2(1,0), ivec2(0,-1), ivec2(0,1));
      float s4[4] = float[4](uAtlasCell.x, uAtlasCell.x, uAtlasCell.y, uAtlasCell.y);
      for (int k = 0; k < 4; k++) {
        float v = texelFetch(uMeta, wrapCell(c + d4[k], uAtlasSize, uTileMode), 0).b;
        best = min(best, ((v < 0.0) == (dC < 0.0)) ? abs(v) + s4[k] : max(0.0, s4[k] - abs(v)));
      }
      ivec2 d8[4] = ivec2[4](ivec2(-1,-1), ivec2(1,-1), ivec2(-1,1), ivec2(1,1));
      for (int k = 0; k < 4; k++) {
        float v = texelFetch(uMeta, wrapCell(c + d8[k], uAtlasSize, uTileMode), 0).b;
        best = min(best, ((v < 0.0) == (dC < 0.0)) ? abs(v) + diag : max(0.0, diag - abs(v)));
      }
      outColor = vec4(cur.r, cur.g, sgn * min(sdfMax, best), cur.a);
    }
  `,

  // Single 3x3 cell-aware Chamfer-Euclidean distance pass on uEdge (R32F).
  stepCellEdgeChamfer: `
    uniform sampler2D uMeta;
    uniform sampler2D uEdge;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasCell;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      float cId = abs(texelFetch(uMeta, c, 0).r);
      float best = texelFetch(uEdge, c, 0).r;
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfMax = 4.0 * hMin;
      float diag = length(uAtlasCell);
      ivec2 d4[4] = ivec2[4](ivec2(-1,0), ivec2(1,0), ivec2(0,-1), ivec2(0,1));
      float s4[4] = float[4](uAtlasCell.x, uAtlasCell.x, uAtlasCell.y, uAtlasCell.y);
      for (int k = 0; k < 4; k++) {
        ivec2 tc = wrapCell(c + d4[k], uAtlasSize, uTileMode);
        float nId = abs(texelFetch(uMeta, tc, 0).r);
        float nb = texelFetch(uEdge, tc, 0).r;
        float cand = abs(nId - cId) < 0.5 ? nb + s4[k] : max(0.0, s4[k] - nb);
        best = min(best, cand);
      }
      ivec2 d8[4] = ivec2[4](ivec2(-1,-1), ivec2(1,-1), ivec2(-1,1), ivec2(1,1));
      for (int k = 0; k < 4; k++) {
        ivec2 tc = wrapCell(c + d8[k], uAtlasSize, uTileMode);
        float nId = abs(texelFetch(uMeta, tc, 0).r);
        float nb = texelFetch(uEdge, tc, 0).r;
        float cand = abs(nId - cId) < 0.5 ? nb + diag : max(0.0, diag - nb);
        best = min(best, cand);
      }
      outColor = vec4(min(sdfMax, best), 0.0, 0.0, 0.0);
    }
  `,

  // Solid color pass for stencil fan mask rasterization.
  maskSolid: `
    void main() {
      outColor = vec4(1.0);
    }
  `,

  // Zero-white-crack single-pass Retina GPU display with Jacobian Beer-Lambert darkening & Plateau-border darkening.
  displayRetina: `
    uniform sampler2D uInk;
    uniform sampler2D uMeta;
    uniform sampler2D uEdge;
    uniform sampler2D uFlow;
    uniform sampler2D uFvm;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasOrigin;
    uniform vec2 uAtlasCell;
    uniform vec2 uOutSize;
    uniform vec4 uBathRGBA;
    uniform int uSeamsDrawn;
    uniform float uRibbonCut;
    uniform float uSheenPhase;
${GLSL_INVERT_POS_LIB}

    void main() {
      vec2 uv = gl_FragCoord.xy / uOutSize;
      vec2 xm = (uv - 0.5) * uTankSize;
      vec2 pxStep = uTankSize / uOutSize;

      // 4-tap Rotated-Grid Supersampling (RGSS) eliminates diagonal staircases and stylus-tip speckles
      // while computing the local Jacobian frob from the same 4 invertPos calls (faster than 5-tap FD).
      vec2 rgss[4];
      rgss[0] = vec2(-0.375, -0.125) * pxStep;
      rgss[1] = vec2( 0.125, -0.375) * pxStep;
      rgss[2] = vec2( 0.375,  0.125) * pxStep;
      rgss[3] = vec2(-0.125,  0.375) * pxStep;

      vec2 invs[4];
      for (int s = 0; s < 4; s++) invs[s] = invertPos(xm + rgss[s]);
      vec2 ab = wrapRel(invs[2] - invs[0], uTankSize, uTileMode) / max(1e-5, 0.75 * pxStep.x);
      vec2 cd = wrapRel(invs[3] - invs[1], uTankSize, uTileMode) / max(1e-5, 0.75 * pxStep.y);
      float frob = max(1.0, sqrt((dot(ab, ab) + dot(cd, cd)) * 0.5));

      // Smooth physical squeeze thickness from conserved FVM Gamma_ink (once per screen pixel).
      vec2 fp = (xm - uPhysOrigin) / uPhysCell - 0.5;
      ivec2 bp = ivec2(floor(fp));
      vec2 tp = fp - vec2(bp);
      float g00 = texelFetch(uFvm, wrapCell(bp, uPhysSize, uTileMode), 0).r;
      float g10 = texelFetch(uFvm, wrapCell(bp + ivec2(1, 0), uPhysSize, uTileMode), 0).r;
      float g01 = texelFetch(uFvm, wrapCell(bp + ivec2(0, 1), uPhysSize, uTileMode), 0).r;
      float g11 = texelFetch(uFvm, wrapCell(bp + ivec2(1, 1), uPhysSize, uTileMode), 0).r;
      float gInk = mix(mix(g00, g10, tp.x), mix(g01, g11, tp.x), tp.y);
      float tau = clamp(gInk, 1.0, 4.0);
      float beer = 1.0 / sqrt(max(1.0, tau));

      ivec2 ofs[4];
      ofs[0] = ivec2(0, 0); ofs[1] = ivec2(1, 0); ofs[2] = ivec2(0, 1); ofs[3] = ivec2(1, 1);
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float pxMm = min(pxStep.x, pxStep.y) * frob;

      vec4 accum = vec4(0.0);
      for (int s = 0; s < 4; s++) {
        vec2 sx = uTileMode > 0 ? wrapPos(invs[s], uTankSize, uTileMode) : invs[s];
        vec2 rel = sx - uAtlasOrigin;
        if (uTileMode == 0 && (rel.x < 0.0 || rel.x >= uDomainSize.x || rel.y < 0.0 || rel.y >= uDomainSize.y)) {
          accum += vec4(uBathRGBA.rgb * uBathRGBA.a, uBathRGBA.a);
          continue;
        }

        vec2 f = rel / uAtlasCell - 0.5;
        ivec2 b = ivec2(floor(f));
        vec2 t = f - vec2(b);
        float ws[4];
        ws[0] = (1.0 - t.x) * (1.0 - t.y);
        ws[1] = t.x * (1.0 - t.y);
        ws[2] = (1.0 - t.x) * t.y;
        ws[3] = t.x * t.y;

        float cov = 0.0;
        vec3 colSum = vec3(0.0);
        float shimSum = 0.0;
        float sdfSum = 0.0;
        bool sdfValid = true;
        bool hasInterior = false;
        float interiorAlpha = 0.0;
        vec4 ms[4];
        float uCids[4];
        float uW[4];
        vec3 uCol[4];
        float uShim[4];
        float uIntAlpha[4];
        bool uHasInt[4];
        int nUnique = 0;

        for (int k = 0; k < 4; k++) {
          ivec2 tap = wrapCell(b + ofs[k], uAtlasSize, uTileMode);
          vec4 m = texelFetch(uMeta, tap, 0);
          ms[k] = m;
          if (abs(m.b) > 4.0 * hMin) sdfValid = false;
          sdfSum += ws[k] * m.b;
          float cid = abs(m.r);
          if (cid > 0.5 && m.a > 0.0) {
            float wk = ws[k] * m.a;
            vec4 ik = texelFetch(uInk, tap, 0);
            cov += wk;
            colSum += ik.rgb * wk;
            shimSum += ik.a * wk;
            bool isInt = m.b < -0.5 * hMin;
            if (isInt) {
              hasInterior = true;
              interiorAlpha = max(interiorAlpha, m.a);
            }
            int found = -1;
            for (int u = 0; u < 4; u++) {
              if (u >= nUnique) break;
              if (abs(uCids[u] - cid) < 0.5) { found = u; break; }
            }
            if (found < 0) {
              found = nUnique;
              uCids[found] = cid;
              uW[found] = 0.0;
              uCol[found] = vec3(0.0);
              uShim[found] = 0.0;
              uIntAlpha[found] = 0.0;
              uHasInt[found] = false;
              nUnique++;
            }
            uW[found] += wk;
            uCol[found] += ik.rgb * wk;
            uShim[found] += ik.a * wk;
            if (isInt) {
              uHasInt[found] = true;
              uIntAlpha[found] = max(uIntAlpha[found], m.a);
            }
          }
        }

        if (cov <= 1e-4) {
          accum += vec4(uBathRGBA.rgb * uBathRGBA.a, uBathRGBA.a);
          continue;
        }

        vec3 rgb = colSum / cov;
        float shim = shimSum / cov;
        float baseAlpha = (hasInterior && interiorAlpha < 0.999) ? interiorAlpha : 1.0;
        float border = 0.0;

        if (nUnique >= 2) {
          float sdfMax = 4.0 * hMin;
          float cid16[16];
          float d16[16];
          int idx = 0;
          for (int r = -1; r <= 2; r++) {
            for (int cc = -1; cc <= 2; cc++) {
              ivec2 tc = wrapCell(b + ivec2(cc, r), uAtlasSize, uTileMode);
              cid16[idx] = abs(texelFetch(uMeta, tc, 0).r);
              d16[idx] = texelFetch(uEdge, tc, 0).r;
              idx++;
            }
          }
          float phis[4];
          int bestU = 0;
          float phi1 = -1e9;
          float phi2 = -1e9;
          for (int u = 0; u < 4; u++) {
            if (u >= nUnique) break;
            float ph = evalCellSdf4x4(cid16, d16, uCids[u], t, -0.53, sdfMax);
            phis[u] = ph;
            if (u == 0) {
              phi1 = ph;
              bestU = 0;
            } else if (ph > phi1) {
              phi2 = phi1;
              phi1 = ph;
              bestU = u;
            } else if (ph > phi2) {
              phi2 = ph;
            }
          }
          float winCid = uCids[bestU];
          float s5  = abs(cid16[5]  - winCid) < 0.5 ? d16[5]  : -d16[5];
          float s6  = abs(cid16[6]  - winCid) < 0.5 ? d16[6]  : -d16[6];
          float s9  = abs(cid16[9]  - winCid) < 0.5 ? d16[9]  : -d16[9];
          float s10 = abs(cid16[10] - winCid) < 0.5 ? d16[10] : -d16[10];
          vec2 gPhi = vec2(
            ((s6 - s5) + (s10 - s9)) / (2.0 * uAtlasCell.x),
            ((s9 - s5) + (s10 - s6)) / (2.0 * uAtlasCell.y)
          );
          float dPhi1px = length(vec2(dot(ab * pxStep.x, gPhi), dot(cd * pxStep.y, gPhi)));
          if (dPhi1px < 1e-4) dPhi1px = max(1e-4, pxMm);
          float phiMid = 0.5 * (phi1 + phi2);
          float hw = max(1e-4, 0.60 * dPhi1px);
          vec3 rB = vec3(0.0);
          float sB = 0.0;
          float aB = 0.0;
          float wTot = 0.0;
          for (int u = 0; u < 4; u++) {
            if (u >= nUnique) break;
            float wc = smoothstep(-hw, hw, phis[u] - phiMid);
            if (wc > 0.0 && uW[u] > 0.0) {
              float invW = 1.0 / uW[u];
              float cellA = (uHasInt[u] && uIntAlpha[u] < 0.999) ? uIntAlpha[u] : 1.0;
              rB += (uCol[u] * invW) * wc;
              sB += (uShim[u] * invW) * wc;
              aB += cellA * wc;
              wTot += wc;
            }
          }
          if (wTot > 0.0) {
            rgb = rB / wTot;
            shim = sB / wTot;
            baseAlpha = aB / wTot;
          } else {
            float invW = 1.0 / max(1e-9, uW[bestU]);
            rgb = uCol[bestU] * invW;
            shim = uShim[bestU] * invW;
            baseAlpha = (uHasInt[bestU] && uIntAlpha[bestU] < 0.999) ? uIntAlpha[bestU] : 1.0;
          }
          if (uSeamsDrawn == 1) {
            border = 1.0 - smoothstep(0.0, 1.4, (0.5 * (phi1 - phi2)) / max(1e-4, dPhi1px));
          }
        }

        rgb = vec3(
          1.0 - pow(max(0.0, 1.0 - rgb.r), beer),
          1.0 - pow(max(0.0, 1.0 - rgb.g), beer),
          1.0 - pow(max(0.0, 1.0 - rgb.b), beer)
        );

        if (uSeamsDrawn == 1 && border > 0.0) {
          rgb *= (1.0 - 0.18 * border);
        }

        if (shim > 0.0) {
          float glint = 0.5 + 0.5 * sin(uSheenPhase * 2.0 + sx.x * 0.09 + sx.y * 0.07);
          rgb = mix(rgb, vec3(1.0, 0.96, 0.86), shim * glint * 0.22);
        }

        float a = clamp(cov, 0.0, 1.0);
        if (sdfValid && abs(sdfSum) < 2.5 * hMin) {
          float dSdf = sampleAtlasSdfKeys(uMeta, sx, uAtlasOrigin, uAtlasCell, uAtlasSize, uTileMode, -0.53, 4.0 * hMin);
          vec2 gSdf = vec2(
            (ms[1].b - ms[0].b) + (ms[3].b - ms[2].b),
            (ms[2].b - ms[0].b) + (ms[3].b - ms[1].b)
          ) / (2.0 * uAtlasCell);
          float gLen = length(gSdf);
          vec2 nX = gLen > 1e-3 ? gSdf / gLen : vec2(1.0, 0.0);
          float sNorm = gLen > 1e-3
            ? clamp(length(vec2(dot(ab, nX), dot(cd, nX))), 0.15, 32.0)
            : frob;
          float pxSdf = gLen > 1e-3
            ? max(1e-4, length(vec2(dot(ab * pxStep.x, nX), dot(cd * pxStep.y, nX))))
            : pxMm;
          float cutShift = uRibbonCut > 0.0 ? uRibbonCut * smoothstep(2.0, 5.0, sNorm) * sNorm : 0.0;
          a = smoothstep(0.60 * pxSdf, -0.60 * pxSdf, dSdf + cutShift) * baseAlpha;
        }
        float outA = a + uBathRGBA.a * (1.0 - a);
        if (outA > 0.0) {
          vec3 pre = rgb * a + uBathRGBA.rgb * uBathRGBA.a * (1.0 - a);
          accum += vec4(pre, outA);
        }
      }
      outColor = accum * 0.25;
    }
  `,

  // Phase 1 batched host readback: row 0 = FVM texel, row 1 = flow displacement texel.
  gatherHostPhase1: `
    uniform sampler2D uCoords;
    uniform sampler2D uFvm;
    uniform sampler2D uFlow;
    uniform int uHasFlow;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 idx = texelFetch(uCoords, ivec2(c.x, 0), 0);
      if (c.y == 0) {
        outColor = texelFetch(uFvm, ivec2(round(idx.xy)), 0);
      } else {
        outColor = uHasFlow == 1 ? texelFetch(uFlow, ivec2(round(idx.zw)), 0) : vec4(0.0);
      }
    }
  `,

  // Phase 2 batched host readback: Atlas meta texel for hits where gTot > 1e-4.
  gatherHostPhase2: `
    uniform sampler2D uCoords;
    uniform sampler2D uMeta;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      vec4 idx = texelFetch(uCoords, ivec2(c.x, 0), 0);
      outColor = texelFetch(uMeta, ivec2(round(idx.xy)), 0);
    }
  `,

  // Pass 1 of GPU max-speed & cap-ratio reduction (16x16 tiles), with NaN/Inf detection.
  // uMode == 0: velTex (r=maxFaceSpeed, g=capRatio); uMode == 1: vortA (ba=vel, r=w).
  reduceSpeedMax16: `
    uniform sampler2D uSrc;
    uniform ivec2 uSrcSize;
    uniform int uMode;
    void main() {
      ivec2 base = ivec2(gl_FragCoord.xy) * 16;
      float maxSp = 0.0;
      float maxCap = 0.0;
      float hasBad = 0.0;
      for (int dy = 0; dy < 16; dy++) {
        int y = base.y + dy;
        if (y >= uSrcSize.y) break;
        for (int dx = 0; dx < 16; dx++) {
          int x = base.x + dx;
          if (x >= uSrcSize.x) break;
          vec4 v = texelFetch(uSrc, ivec2(x, y), 0);
          float sp = 0.0;
          float cap = 0.0;
          if (uMode == 1) {
            if (isnan(v.r) || isinf(v.r) || isnan(v.b) || isinf(v.b) || isnan(v.a) || isinf(v.a)) {
              hasBad = 1.0;
              continue;
            }
            sp = length(v.ba);
            cap = abs(v.r);
          } else {
            if (isnan(v.r) || isinf(v.r) || isnan(v.g) || isinf(v.g)) {
              hasBad = 1.0;
              continue;
            }
            sp = v.r;
            cap = v.g;
          }
          maxSp = max(maxSp, sp);
          maxCap = max(maxCap, cap);
        }
      }
      outColor = vec4(maxSp, maxCap, hasBad, 0.0);
    }
  `,

  // Pass 2 of GPU max-speed reduction (<= 16x16 -> 1x1), propagating any NaN/Inf flag in .b.
  reduceSpeedMax1: `
    uniform sampler2D uSrc;
    uniform ivec2 uSrcSize;
    void main() {
      float maxSp = 0.0;
      float maxCap = 0.0;
      float maxBad = 0.0;
      for (int y = 0; y < 64; y++) {
        if (y >= uSrcSize.y) break;
        for (int x = 0; x < 64; x++) {
          if (x >= uSrcSize.x) break;
          vec3 v = texelFetch(uSrc, ivec2(x, y), 0).rgb;
          if (isnan(v.x) || isinf(v.x) || isnan(v.y) || isinf(v.y) || v.z > 0.5) {
            maxBad = 1.0;
          } else {
            maxSp = max(maxSp, v.x);
            maxCap = max(maxCap, v.y);
          }
        }
      }
      outColor = vec4(maxSp, maxCap, maxBad, 0.0);
    }
  `,
  // Copies the active displacement flow map into one layer of the flow-map chain TEXTURE_2D_ARRAY.
  copyFlowToLayer: `
    uniform sampler2D uFlow;
    void main() {
      ivec2 c = ivec2(gl_FragCoord.xy);
      outColor = vec4(texelFetch(uFlow, c, 0).rg, 0.0, 1.0);
    }
  `,

  // 1x1 GPU hover/click cell picker matching _sampleAtlas without a full-atlas readPixels sync.
  pickCellAt: `
    uniform sampler2D uMeta;
    uniform sampler2D uFlow;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasOrigin;
    uniform vec2 uAtlasCell;
    uniform vec2 uPickPos;
${GLSL_INVERT_POS_LIB}

    void main() {
      vec2 sx = invertPos(uPickPos);
      if (uTileMode > 0) sx = wrapPos(sx, uTankSize, uTileMode);
      vec2 rel = sx - uAtlasOrigin;
      if (uTileMode == 0 && (rel.x < 0.0 || rel.x >= uDomainSize.x || rel.y < 0.0 || rel.y >= uDomainSize.y)) {
        outColor = vec4(0.0, 0.0, 0.0, 0.0);
        return;
      }

      vec2 f = rel / uAtlasCell - 0.5;
      ivec2 b = ivec2(floor(f));
      vec2 t = f - vec2(b);
      float ws[4];
      ws[0] = (1.0 - t.x) * (1.0 - t.y);
      ws[1] = t.x * (1.0 - t.y);
      ws[2] = (1.0 - t.x) * t.y;
      ws[3] = t.x * t.y;
      ivec2 ofs[4];
      ofs[0] = ivec2(0, 0); ofs[1] = ivec2(1, 0); ofs[2] = ivec2(0, 1); ofs[3] = ivec2(1, 1);

      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfLim = 4.0 * hMin + 1e-5;
      float maskSum = 0.0;
      float sdfSum = 0.0;
      bool sdfValid = true;
      float ids[4];
      for (int k = 0; k < 4; k++) {
        vec4 m = texelFetch(uMeta, wrapCell(b + ofs[k], uAtlasSize, uTileMode), 0);
        ids[k] = m.r;
        maskSum += ws[k] * m.a;
        sdfSum += ws[k] * m.b;
        if (abs(m.b) > sdfLim) sdfValid = false;
      }
      if (maskSum < 0.05 || (sdfValid ? sdfSum > 0.0 : maskSum < 0.5)) {
        outColor = vec4(0.0, 0.0, 0.0, 0.0);
        return;
      }

      ivec2 nearC = wrapCell(ivec2(round(f.x), round(f.y)), uAtlasSize, uTileMode);
      float rawId = texelFetch(uMeta, nearC, 0).r;
      if (abs(rawId) < 0.5) {
        if (maskSum < 0.5) {
          outColor = vec4(0.0, 0.0, 0.0, 0.0);
          return;
        }
        float bestW = -1.0;
        for (int k = 0; k < 4; k++) {
          if (abs(ids[k]) > 0.5 && ws[k] > bestW) {
            bestW = ws[k];
            rawId = ids[k];
          }
        }
      }
      if (abs(rawId) < 0.5) {
        outColor = vec4(0.0, 0.0, 0.0, 0.0);
      } else {
        outColor = vec4(rawId, 1.0, 0.0, 0.0);
      }
    }
  `,

  // GPU overlay for frozen ink masks, dashed borders, and hover pick outlines (premultiplied alpha).
  frozenOverlay: `
    uniform sampler2D uMeta;
    uniform sampler2D uFlow;
    uniform ivec2 uFlowSize;
    uniform vec2 uFlowOrigin;
    uniform vec2 uFlowCell;
    uniform ivec2 uAtlasSize;
    uniform vec2 uAtlasOrigin;
    uniform vec2 uAtlasCell;
    uniform vec2 uOutSize;
    uniform int uMasked;
    uniform float uHoverId;
    uniform int uHoverUnfreeze;
    uniform float uDpr;
${GLSL_INVERT_POS_LIB}

    float sampleRawId(vec2 posMm) {
      vec2 sx = invertPos(posMm);
      if (uTileMode > 0) sx = wrapPos(sx, uTankSize, uTileMode);
      vec2 rel = sx - uAtlasOrigin;
      if (uTileMode == 0 && (rel.x < 0.0 || rel.x >= uDomainSize.x || rel.y < 0.0 || rel.y >= uDomainSize.y)) {
        return 0.0;
      }
      vec2 f = rel / uAtlasCell - 0.5;
      ivec2 b = ivec2(floor(f));
      vec2 t = f - vec2(b);
      float ws[4];
      ws[0] = (1.0 - t.x) * (1.0 - t.y);
      ws[1] = t.x * (1.0 - t.y);
      ws[2] = (1.0 - t.x) * t.y;
      ws[3] = t.x * t.y;
      ivec2 ofs[4];
      ofs[0] = ivec2(0, 0); ofs[1] = ivec2(1, 0); ofs[2] = ivec2(0, 1); ofs[3] = ivec2(1, 1);
      float hMin = min(uAtlasCell.x, uAtlasCell.y);
      float sdfLim = 4.0 * hMin + 1e-5;
      float maskSum = 0.0;
      float sdfSum = 0.0;
      bool sdfValid = true;
      float ids[4];
      for (int k = 0; k < 4; k++) {
        vec4 m = texelFetch(uMeta, wrapCell(b + ofs[k], uAtlasSize, uTileMode), 0);
        ids[k] = m.r;
        maskSum += ws[k] * m.a;
        sdfSum += ws[k] * m.b;
        if (abs(m.b) > sdfLim) sdfValid = false;
      }
      if (maskSum < 0.05 || (sdfValid ? sdfSum > 0.0 : maskSum < 0.5)) return 0.0;
      ivec2 nearC = wrapCell(ivec2(round(f.x), round(f.y)), uAtlasSize, uTileMode);
      float rawId = texelFetch(uMeta, nearC, 0).r;
      if (abs(rawId) < 0.5) {
        if (maskSum < 0.5) return 0.0;
        float bestW = -1.0;
        for (int k = 0; k < 4; k++) {
          if (abs(ids[k]) > 0.5 && ws[k] > bestW) {
            bestW = ws[k];
            rawId = ids[k];
          }
        }
      }
      return rawId;
    }

    void main() {
      vec2 uv = gl_FragCoord.xy / uOutSize;
      vec2 xm = (uv - 0.5) * uTankSize;
      vec2 pxStep = uTankSize / uOutSize;
      float cId = sampleRawId(xm);
      bool isFrozen = cId < -0.5;
      bool isHover = uHoverId > 0.5 && abs(abs(cId) - uHoverId) < 0.5;
      if (!isFrozen && !isHover) {
        outColor = vec4(0.0);
        return;
      }

      float dpr = max(1.0, uDpr);
      vec4 col = vec4(0.0);
      if (isFrozen) {
        if (uMasked == 1) col = vec4(1.0, 0.188, 0.345, 0.40);
        float dF = max(1.0, round(dpr));
        vec2 dx = vec2(dF * pxStep.x, 0.0);
        vec2 dy = vec2(0.0, dF * pxStep.y);
        bool edge = abs(sampleRawId(xm - dx) - cId) > 0.5
          || abs(sampleRawId(xm + dx) - cId) > 0.5
          || abs(sampleRawId(xm - dy) - cId) > 0.5
          || abs(sampleRawId(xm + dy) - cId) > 0.5;
        if (edge) {
          float dash = mod(gl_FragCoord.x + gl_FragCoord.y, 9.0 * dpr);
          col = dash < 4.5 * dpr
            ? vec4(0.0, 0.0, 0.0, 0.85)
            : vec4(1.0, 1.0, 1.0, 0.88);
        }
      }

      if (isHover) {
        float dH = max(1.5, round(1.8 * dpr));
        bool edge = false;
        for (int oy = -1; oy <= 1 && !edge; oy++) {
          for (int ox = -1; ox <= 1; ox++) {
            if (ox == 0 && oy == 0) continue;
            float nId = sampleRawId(xm + vec2(float(ox), float(oy)) * dH * pxStep);
            if (abs(abs(nId) - uHoverId) > 0.5) {
              edge = true;
              break;
            }
          }
        }
        if (edge) {
          col = uHoverUnfreeze == 1
            ? vec4(1.0, 1.0, 1.0, 0.96)
            : vec4(1.0, 0.188, 0.345, 0.96);
        }
      }

      outColor = vec4(col.rgb * col.a, col.a);
    }
  `,
};

function makeTexArray(gl, internalFormat, format, type, w, h, layers) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, internalFormat, w, h, layers, 0, format, type, null);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  return tex;
}

function makeTex(gl, internalFormat, format, type, w, h, data = null) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, data);
  return tex;
}

// Precompute Stockham FFT twiddles in JS Float64 -> Float32 LUT so low-precision GLSL sin/cos cannot leak across channels.
function makeFftTwiddleTex(gl, maxN) {
  const data = new Float32Array(maxN * 4);
  const tau = Math.PI * 2;
  for (let m = 0; m < maxN; m++) {
    const ang = (tau * m) / maxN;
    data[m * 4] = Math.cos(ang);
    data[m * 4 + 1] = -Math.sin(ang);
  }
  return makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, maxN, 1, data);
}

// Fast 16x16 WebGL2 FBO + Taylor-Green & 1000mm mode-(1,0) Vorticity-FFT self-test run once at context creation.
// Catches buggy mobile GPU float/FFT/loop compilers (e.g. PowerVR D-Series) before trusting GPU state.
function verifyFluidGLDriver(gl, fbo, programs) {
  const n = 16;
  const dt = 1 / 30;
  const box = 100;
  const h = box / n;
  const x0 = -box / 2;
  const y0 = -box / 2;
  const bindCommon = (u, bx = box) => {
    const bh = bx / n;
    const bx0 = -bx / 2;
    if (u.uUseAttr !== undefined) gl.uniform1i(u.uUseAttr, 0);
    if (u.uPhysSize !== undefined) gl.uniform2i(u.uPhysSize, n, n);
    if (u.uPhysOrigin !== undefined) gl.uniform2f(u.uPhysOrigin, bx0, bx0);
    if (u.uPhysCell !== undefined) gl.uniform2f(u.uPhysCell, bh, bh);
    if (u.uDomainSize !== undefined) gl.uniform2f(u.uDomainSize, bx, bx);
    if (u.uTankSize !== undefined) gl.uniform2f(u.uTankSize, bx, bx);
    if (u.uTileMode !== undefined) gl.uniform1i(u.uTileMode, 1);
    if (u.uWalled !== undefined) gl.uniform1i(u.uWalled, 0);
  };

  const vortData = new Float32Array(n * n * 4);
  const spongeData = new Float32Array(n * n * 4);
  for (let j = 0; j < n; j++) {
    const sy = Math.sin((2 * Math.PI * (j + 0.5)) / n);
    for (let i = 0; i < n; i++) {
      const q = (j * n + i) * 4;
      vortData[q] = Math.sin((2 * Math.PI * (i + 0.5)) / n) * sy;
      spongeData[q] = 1;
    }
  }

  const temps = [];
  const mk = (data = null) => {
    const t = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, n, n, data);
    temps.push(t);
    return t;
  };
  let vortA = mk(vortData);
  let vortB = mk();
  let fftA = mk();
  let fftB = mk();
  const fvm = mk();
  const sponge = mk(spongeData);
  const twiddle = makeFftTwiddleTex(gl, n);
  temps.push(twiddle);

  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vortB, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      return 'RGBA32F FBO incomplete';
    }
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, fvm, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    const mrtOk = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    if (!mrtOk) return 'RGBA32F MRT FBO incomplete';

    const { advectVort, packFFT, fftStage, spectralFilter, unpackVortAndVel } = programs;
    const readBuf = new Float32Array(n * n * 4);
    const stats = [];

    for (let step = 0; step < 2; step++) {
      gl.viewport(0, 0, n, n);
      gl.useProgram(advectVort.prog);
      bindCommon(advectVort.uniforms);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, vortA); gl.uniform1i(advectVort.uniforms.uVort, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, fvm); gl.uniform1i(advectVort.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, fvm); gl.uniform1i(advectVort.uniforms.uObsIdx, 2);
      gl.uniform1i(advectVort.uniforms.uHasObs, 0);
      gl.uniform1f(advectVort.uniforms.uDt, dt);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [vortA, vortB] = [vortB, vortA];

      gl.useProgram(packFFT.prog);
      bindCommon(packFFT.uniforms);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, vortA); gl.uniform1i(packFFT.uniforms.uSrc, 0);
      gl.uniform1i(packFFT.uniforms.uBoundaryMode, 1);
      gl.uniform1i(packFFT.uniforms.uChan, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fftA, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      let curA = fftA, curB = fftB;
      const runStages = (axis, dir, normalize) => {
        gl.useProgram(fftStage.prog);
        if (fftStage.uniforms.uUseAttr !== undefined) gl.uniform1i(fftStage.uniforms.uUseAttr, 0);
        gl.uniform1i(fftStage.uniforms.uN, n);
        gl.uniform1i(fftStage.uniforms.uAxis, axis);
        gl.uniform1f(fftStage.uniforms.uDir, dir);
        gl.uniform1i(fftStage.uniforms.uTwiddleStride, 1);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, twiddle); gl.uniform1i(fftStage.uniforms.uTwiddle, 1);
        for (let s = 0; s < 4; s++) {
          gl.uniform1i(fftStage.uniforms.uSub, 1 << s);
          gl.uniform1f(fftStage.uniforms.uScale, normalize && s === 3 ? 1 / (n * n) : 1);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curA); gl.uniform1i(fftStage.uniforms.uSrc, 0);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, curB, 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          [curA, curB] = [curB, curA];
        }
      };
      runStages(0, 1, false);
      runStages(1, 1, false);

      gl.useProgram(spectralFilter.prog);
      bindCommon(spectralFilter.uniforms);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curA); gl.uniform1i(spectralFilter.uniforms.uSrc, 0);
      gl.uniform2i(spectralFilter.uniforms.uFftSize, n, n);
      gl.uniform2f(spectralFilter.uniforms.uFftBox, box, box);
      gl.uniform1i(spectralFilter.uniforms.uMode, 0);
      gl.uniform1i(spectralFilter.uniforms.uGlideCheck, 0);
      gl.uniform1f(spectralFilter.uniforms.uNu, 50);
      gl.uniform1f(spectralFilter.uniforms.uLambda0, 0.3);
      gl.uniform1f(spectralFilter.uniforms.uDt, dt);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, curB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [curA, curB] = [curB, curA];

      runStages(0, -1, false);
      runStages(1, -1, true);

      gl.useProgram(unpackVortAndVel.prog);
      bindCommon(unpackVortAndVel.uniforms);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curA); gl.uniform1i(unpackVortAndVel.uniforms.uFft, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, fvm); gl.uniform1i(unpackVortAndVel.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, sponge); gl.uniform1i(unpackVortAndVel.uniforms.uSponge, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, fvm); gl.uniform1i(unpackVortAndVel.uniforms.uObsIdx, 3);
      gl.uniform1i(unpackVortAndVel.uniforms.uHasObs, 0);
      gl.uniform1i(unpackVortAndVel.uniforms.uKeepSolidW, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [vortA, vortB] = [vortB, vortA];

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vortA, 0);
      gl.readPixels(0, 0, n, n, gl.RGBA, gl.FLOAT, readBuf);
      let maxW = 0, maxV = 0;
      for (let i = 0; i < readBuf.length; i += 4) {
        const w = readBuf[i], psi = readBuf[i + 1], ux = readBuf[i + 2], uy = readBuf[i + 3];
        if (!Number.isFinite(w) || !Number.isFinite(psi) || !Number.isFinite(ux) || !Number.isFinite(uy)) {
          return `non-finite FFT readback at step ${step + 1}`;
        }
        maxW = Math.max(maxW, Math.abs(w));
        maxV = Math.max(maxV, Math.hypot(ux, uy));
      }
      stats.push({ maxW, maxV });
    }

    const [s1, s2] = stats;
    if (!(s1.maxW > 0.7 && s1.maxW < 0.99 && s2.maxW > 0.5 && s2.maxW < 0.97 && s2.maxW < s1.maxW)) {
      return `unexpected vorticity decay w1=${s1.maxW} w2=${s2.maxW}`;
    }
    if (!(s2.maxV > 2.0 && s2.maxV < 20.0)) {
      return `unexpected stream velocity v2=${s2.maxV}`;
    }

    // Second check: 1000 mm box mode (1,0) where 1/k^2 = 25,330 — catches float32 w/psi cross-leakage on any GPU.
    const bigBox = 1000;
    const dtBig = 1 / 60;
    const mode1Data = new Float32Array(n * n * 4);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        mode1Data[(j * n + i) * 4] = Math.cos((2 * Math.PI * (i + 0.5)) / n);
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, vortA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, n, n, gl.RGBA, gl.FLOAT, mode1Data);
    for (let step = 0; step < 2; step++) {
      gl.viewport(0, 0, n, n);
      gl.useProgram(packFFT.prog);
      bindCommon(packFFT.uniforms, bigBox);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, vortA); gl.uniform1i(packFFT.uniforms.uSrc, 0);
      gl.uniform1i(packFFT.uniforms.uBoundaryMode, 1);
      gl.uniform1i(packFFT.uniforms.uChan, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fftA, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      let curA = fftA, curB = fftB;
      const runBig = (axis, dir, normalize) => {
        gl.useProgram(fftStage.prog);
        if (fftStage.uniforms.uUseAttr !== undefined) gl.uniform1i(fftStage.uniforms.uUseAttr, 0);
        gl.uniform1i(fftStage.uniforms.uN, n);
        gl.uniform1i(fftStage.uniforms.uAxis, axis);
        gl.uniform1f(fftStage.uniforms.uDir, dir);
        gl.uniform1i(fftStage.uniforms.uTwiddleStride, 1);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, twiddle); gl.uniform1i(fftStage.uniforms.uTwiddle, 1);
        for (let s = 0; s < 4; s++) {
          gl.uniform1i(fftStage.uniforms.uSub, 1 << s);
          gl.uniform1f(fftStage.uniforms.uScale, normalize && s === 3 ? 1 / (n * n) : 1);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curA); gl.uniform1i(fftStage.uniforms.uSrc, 0);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, curB, 0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          [curA, curB] = [curB, curA];
        }
      };
      runBig(0, 1, false);
      runBig(1, 1, false);
      gl.useProgram(spectralFilter.prog);
      bindCommon(spectralFilter.uniforms, bigBox);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curA); gl.uniform1i(spectralFilter.uniforms.uSrc, 0);
      gl.uniform2i(spectralFilter.uniforms.uFftSize, n, n);
      gl.uniform2f(spectralFilter.uniforms.uFftBox, bigBox, bigBox);
      gl.uniform1i(spectralFilter.uniforms.uMode, 0);
      gl.uniform1i(spectralFilter.uniforms.uGlideCheck, 0);
      gl.uniform1f(spectralFilter.uniforms.uNu, 108);
      gl.uniform1f(spectralFilter.uniforms.uLambda0, 0);
      gl.uniform1f(spectralFilter.uniforms.uDt, dtBig);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, curB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [curA, curB] = [curB, curA];
      runBig(0, -1, false);
      runBig(1, -1, true);
      gl.useProgram(unpackVortAndVel.prog);
      bindCommon(unpackVortAndVel.uniforms, bigBox);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, curA); gl.uniform1i(unpackVortAndVel.uniforms.uFft, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, fvm); gl.uniform1i(unpackVortAndVel.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, sponge); gl.uniform1i(unpackVortAndVel.uniforms.uSponge, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, fvm); gl.uniform1i(unpackVortAndVel.uniforms.uObsIdx, 3);
      gl.uniform1i(unpackVortAndVel.uniforms.uHasObs, 0);
      gl.uniform1i(unpackVortAndVel.uniforms.uKeepSolidW, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [vortA, vortB] = [vortB, vortA];
    }
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vortA, 0);
    gl.readPixels(0, 0, n, n, gl.RGBA, gl.FLOAT, readBuf);
    let maxWBig = 0;
    for (let i = 0; i < readBuf.length; i += 4) {
      if (!Number.isFinite(readBuf[i])) return 'non-finite 1000mm mode-(1,0) vorticity';
      maxWBig = Math.max(maxWBig, Math.abs(readBuf[i]));
    }
    const kk1 = ((2 * Math.PI) / bigBox) ** 2;
    const expWBig = Math.cos(Math.PI / n) * Math.exp(-108 * kk1 * 2 * dtBig);
    if (Math.abs(maxWBig - expWBig) > 2e-3) {
      return `1000mm mode-(1,0) FFT drift w=${maxWBig} exp=${expWBig}`;
    }

    const err = gl.getError();
    if (err !== gl.NO_ERROR) return `GL error ${err}`;
    return null;
  } finally {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (let u = 0; u <= 4; u++) {
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    for (const t of temps) gl.deleteTexture(t);
  }
}

let sharedGL;
function getFluidGLContext() {
  if (sharedGL !== undefined) return sharedGL;
  sharedGL = null;
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      depth: false,
      stencil: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    });
    if (!gl || !gl.getExtension('EXT_color_buffer_float')) return null;

    const compile = (type, src, label = '') => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(`FluidGL shader error (${label}): ${gl.getShaderInfoLog(sh)}`);
      }
      return sh;
    };

    const vert = compile(gl.VERTEX_SHADER, FLUID_GL_VERT, 'vert');
    const programs = {};
    for (const [name, src] of Object.entries(FLUID_GL_SHADERS)) {
      const prog = gl.createProgram();
      const outDecl = src.includes('layout(location') ? '' : '\nlayout(location = 0) out vec4 outColor;\n';
      gl.attachShader(prog, vert);
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FLUID_GL_HEAD + outDecl + src, name));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(`FluidGL link error (${name}): ${gl.getProgramInfoLog(prog)}`);
      }
      const uniforms = {};
      const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < count; i++) {
        const info = gl.getActiveUniform(prog, i);
        const key = info.name.replace(/\[0\]$/, '');
        uniforms[key] = gl.getUniformLocation(prog, info.name);
      }
      programs[name] = { prog, uniforms };
    }

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const polyVbo = gl.createBuffer();
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    const fbo = gl.createFramebuffer();
    const maskFbo = gl.createFramebuffer();
    const failReason = verifyFluidGLDriver(gl, fbo, programs);
    if (failReason) {
      console.warn('[FluidGL] WebGL2 float FFT self-test failed; using CPU Fluid fallback', failReason);
      gl.deleteFramebuffer(fbo);
      gl.deleteFramebuffer(maskFbo);
      gl.deleteBuffer(polyVbo);
      gl.deleteVertexArray(vao);
      sharedGL = null;
      return null;
    }

    sharedGL = {
      gl,
      canvas,
      programs,
      vao,
      polyVbo,
      fbo,
      maskFbo,
    };
  } catch (err) {
    console.error('[FluidGL init failed]', err);
    sharedGL = null;
  }
  return sharedGL;
}

export class FluidGL extends Fluid {
  constructor(options = {}) {
    super(options);
    if (options.noGpu) this.noGpu = true;
    this._gpuDisabled = false;
    this._gpuRes = { rec: null, airCache: new Map(), combKey: null, combTex: null, gatherCoordTex: null, gatherOutTex: null, gatherCap: 0 };
    this._gpuAuthoritative = false;
    this._cpuModified = false;
    this._gpuHasInk = false;
    this._flowChainCount = 0;
    if (this.gpu) {
      if (options.physMaxDim === undefined) this.physMaxDim = 256;
      if (options.flowMaxDim === undefined) this.flowMaxDim = 512;
      if (options.atlasSize === undefined) this.atlasMaxDim = 1536;
    }
  }

  get gpu() {
    if (this.noGpu || this._gpuDisabled) return null;
    return getFluidGLContext();
  }

  _tileModeInt() {
    if (!this.tileOn) return 0;
    if (this.tileOffset === 'brick') return 2;
    if (this.tileOffset === 'halfDrop') return 3;
    return 1;
  }

  _boundaryModeInt(odd = false) {
    const mode = this._ensureDomains().mode;
    if (mode === 'straight') return 1;
    if (mode === 'brick') return 2;
    if (mode === 'halfDrop') return 3;
    if (mode === 'walled') return odd ? 4 : 5;
    return 0;
  }

  _ensureGpuRec(ctx, dom) {
    const res = this._gpuRes;
    const { gl } = ctx;
    const key = `${dom.nx}x${dom.ny}|${dom.fx}x${dom.fy}|${dom.mx}x${dom.my}|${dom.ax}x${dom.ay}`;
    if (res.rec && res.rec.key === key) return res.rec;

    if (res.rec) {
      const r = res.rec;
      for (const t of [
        r.fvmA, r.fvmB, r.vortA, r.vortB, r.piTex, r.velTex, r.fluxX, r.fluxY, r.outScale,
        r.fftA, r.fftB, r.fftTwiddle, r.sponge, r.feed, r.pushTex, r.dropShapeTex,
        r.rawPushTex, r.pinDragTex, r.pinBetaTex, r.pinPhaseA, r.pinPhaseB,
        r.toolDisp, r.flowA, r.flowB, r.flowFrozen, r.flowChain,
        r.inkA, r.inkB, r.metaA, r.metaB, r.edgeA, r.edgeB, r.maskTex, r.airTex, r.speedRedA, r.speedRed1,
        r.pickTex,
        r.tileFieldTex,
        r.obsInvA, r.obsRimCoords, r.obsIdx, r.obsPsiB, r.obsGamma,
      ]) {
        if (t) gl.deleteTexture(t);
      }
      if (r.maskRb) gl.deleteRenderbuffer(r.maskRb);
      if (r.speedPbo) gl.deleteBuffer(r.speedPbo);
      if (r.speedFence) gl.deleteSync(r.speedFence);
      if (r.bathSpeedPbo) gl.deleteBuffer(r.bathSpeedPbo);
      if (r.bathSpeedFence) gl.deleteSync(r.bathSpeedFence);
    }

    const { nx, ny, fx, fy, mx, my, ax, ay } = dom;
    const speedRedW = Math.max(1, Math.ceil(nx / 16));
    const speedRedH = Math.max(1, Math.ceil(ny / 16));
    const spongeData = new Float32Array(nx * ny * 4);
    for (let i = 0; i < dom.N; i++) spongeData[i * 4] = dom.sponge[i];

    const maskTex = makeTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ax, ay);
    const maskRb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, maskRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.STENCIL_INDEX8, ax, ay);
    gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.maskFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, maskRb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const speedPbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, speedPbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 16, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

    const bathSpeedPbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, bathSpeedPbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 16, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

    const rec = {
      key,
      fvmA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      fvmB: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      vortA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      vortB: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      piTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      velTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      fluxX: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      fluxY: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      outScale: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      fftA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, fx, fy),
      fftB: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, fx, fy),
      fftTwiddle: makeFftTwiddleTex(gl, Math.max(fx, fy)),
      fftTwiddleN: Math.max(fx, fy),
      sponge: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny, spongeData),
      feed: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      pushTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, PUSH_MAX, 2),
      dropShapeTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, DROP_SHAPE_ANGLES, BATCH_MAX),
      rawPushTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, PUSH_MAX, 4),
      pinDragTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, PUSH_MAX, 3),
      pinBetaTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, PUSH_MAX, 1),
      pinPhaseA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, PUSH_MAX, PIN_PHASE_ROWS),
      pinPhaseB: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, PUSH_MAX, PIN_PHASE_ROWS),
      pinPhaseOps: new Array(PIN_PHASE_ROWS).fill(null),
      toolDisp: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      flowA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, mx, my),
      flowB: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, mx, my),
      flowFrozen: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, mx, my),
      flowChain: makeTexArray(gl, gl.RG32F, gl.RG, gl.FLOAT, mx, my, FLOW_CHAIN_MAX),
      inkA: makeTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ax, ay),
      inkB: makeTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ax, ay),
      metaA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, ax, ay),
      metaB: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, ax, ay),
      edgeA: makeTex(gl, gl.R32F, gl.RED, gl.FLOAT, ax, ay),
      edgeB: makeTex(gl, gl.R32F, gl.RED, gl.FLOAT, ax, ay),
      maskTex,
      maskRb,
      airTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny),
      speedRedW,
      speedRedH,
      speedRedA: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, speedRedW, speedRedH),
      speedRed1: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, 1, 1),
      pickTex: makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, 1, 1),
      pickBuf: new Float32Array(4),
      speedPbo,
      speedFence: null,
      speedBuf: new Float32Array(4),
      bathSpeedPbo,
      bathSpeedFence: null,
      bathSpeedBuf: new Float32Array(4),
      obsRef: null,
      tileFieldKey: null,
      tileFieldTex: null,
      tileFieldW: 0,
      tileFieldH: 0,
      obsInvA: null,
      obsRimCoords: null,
      obsIdx: null,
      obsPsiB: null,
      obsGamma: null,
      obsM: 0,
      obsCols: 0,
    };
    res.rec = rec;
    this._cpuModified = true;
    return rec;
  }

  _bindCommonUniforms(ctx, u, dom) {
    const { gl } = ctx;
    if (u.uUseAttr !== undefined) gl.uniform1i(u.uUseAttr, 0);
    if (u.uPhysSize !== undefined) gl.uniform2i(u.uPhysSize, dom.nx, dom.ny);
    if (u.uPhysOrigin !== undefined) gl.uniform2f(u.uPhysOrigin, dom.x0, dom.y0);
    if (u.uPhysCell !== undefined) gl.uniform2f(u.uPhysCell, dom.hx, dom.hy);
    if (u.uDomainSize !== undefined) gl.uniform2f(u.uDomainSize, dom.Lx, dom.Ly);
    if (u.uTankSize !== undefined) gl.uniform2f(u.uTankSize, dom.W, dom.H);
    if (u.uTileMode !== undefined) gl.uniform1i(u.uTileMode, this._tileModeInt());
    if (u.uWalled !== undefined) gl.uniform1i(u.uWalled, dom.walled ? 1 : 0);
    if (u.uFlowSize !== undefined) gl.uniform2i(u.uFlowSize, dom.mx, dom.my);
    if (u.uFlowOrigin !== undefined) gl.uniform2f(u.uFlowOrigin, dom.x0, dom.y0);
    if (u.uFlowCell !== undefined) gl.uniform2f(u.uFlowCell, dom.mhx, dom.mhy);
    if (u.uAtlasSize !== undefined) gl.uniform2i(u.uAtlasSize, dom.ax, dom.ay);
    if (u.uAtlasOrigin !== undefined) gl.uniform2f(u.uAtlasOrigin, dom.x0, dom.y0);
    if (u.uAtlasCell !== undefined) gl.uniform2f(u.uAtlasCell, dom.ahx, dom.ahy);
  }

  _uploadCpuToGpu(ctx) {
    const dom = this._ensureDomains();
    const rec = this._ensureGpuRec(ctx, dom);
    const { gl } = ctx;
    const { N, mN, aN, nx, ny, mx, my, ax, ay } = dom;

    const fvmBuf = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      fvmBuf[i * 4] = this._fvm.gammaInk[i];
      fvmBuf[i * 4 + 1] = this._fvm.gWeighted[i];
      fvmBuf[i * 4 + 2] = this._fvm.gammaClear[i];
      fvmBuf[i * 4 + 3] = this._fvm.frozenMask[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, rec.fvmA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, fvmBuf);

    const vortBuf = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) {
      vortBuf[i * 4] = this._vort.w[i];
      vortBuf[i * 4 + 1] = this._vort.psi[i];
      vortBuf[i * 4 + 2] = this._vort.ux[i];
      vortBuf[i * 4 + 3] = this._vort.uy[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, rec.vortA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, vortBuf);

    const flowBuf = new Float32Array(mN * 4);
    const ffBuf = new Float32Array(mN * 4);
    for (let i = 0; i < mN; i++) {
      flowBuf[i * 4] = this._flow.dx[i];
      flowBuf[i * 4 + 1] = this._flow.dy[i];
      ffBuf[i * 4] = this._flow.frozenMask[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, rec.flowA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, mx, my, gl.RGBA, gl.FLOAT, flowBuf);
    gl.bindTexture(gl.TEXTURE_2D, rec.flowFrozen);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, mx, my, gl.RGBA, gl.FLOAT, ffBuf);

    const chain = this._flowChain ?? [];
    const uploadCount = Math.min(FLOW_CHAIN_MAX, chain.length);
    if (uploadCount > 0 && rec.flowChain) {
      const rgBuf = new Float32Array(mN * 2);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, rec.flowChain);
      for (let k = 0; k < uploadCount; k++) {
        const l = chain[k];
        for (let i = 0; i < mN; i++) {
          rgBuf[i * 2] = l.dx[i];
          rgBuf[i * 2 + 1] = l.dy[i];
        }
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, k, mx, my, 1, gl.RG, gl.FLOAT, rgBuf);
      }
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    }
    this._flowChainCount = uploadCount;

    const inkBuf = new Uint8Array(aN * 4);
    const metaBuf = new Float32Array(aN * 4);
    for (let i = 0; i < aN; i++) {
      inkBuf[i * 4] = this._atlas.rgb[i * 3];
      inkBuf[i * 4 + 1] = this._atlas.rgb[i * 3 + 1];
      inkBuf[i * 4 + 2] = this._atlas.rgb[i * 3 + 2];
      inkBuf[i * 4 + 3] = this._atlas.shimmer[i];
      metaBuf[i * 4] = this._atlas.cellId[i];
      metaBuf[i * 4 + 1] = this._atlas.tauCkpt[i];
      metaBuf[i * 4 + 2] = this._atlas.signedDist[i];
      metaBuf[i * 4 + 3] = this._atlas.inkMask[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, rec.inkA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ax, ay, gl.RGBA, gl.UNSIGNED_BYTE, inkBuf);
    gl.bindTexture(gl.TEXTURE_2D, rec.metaA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ax, ay, gl.RGBA, gl.FLOAT, metaBuf);
    gl.bindTexture(gl.TEXTURE_2D, rec.edgeA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ax, ay, gl.RED, gl.FLOAT, this._atlas.cellSdf);

    this._cpuModified = false;
    this._gpuAuthoritative = true;
    this._gpuHasInk = this.cells.length > 0 || this._hasSurfactant();
  }

  // Explicit GPU->CPU sync ONLY called on saveState/printInk/toRGBA/toSVG/shapeAt/etc. (NEVER in step() or draw()).
  _syncGpuToCpu() {
    const ctx = this.gpu;
    if (!ctx || !this._gpuAuthoritative || !this._gpuRes.rec || !this._dom) return;
    const dom = this._dom;
    const rec = this._gpuRes.rec;
    const { gl, fbo } = ctx;
    const { N, mN, aN, nx, ny, mx, my, ax, ay } = dom;

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);

    const fvmBuf = new Float32Array(N * 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fvmA, 0);
    gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, fvmBuf);
    for (let i = 0; i < N; i++) {
      this._fvm.gammaInk[i] = fvmBuf[i * 4];
      this._fvm.gWeighted[i] = fvmBuf[i * 4 + 1];
      this._fvm.gammaClear[i] = fvmBuf[i * 4 + 2];
    }

    const vortBuf = new Float32Array(N * 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortA, 0);
    gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, vortBuf);
    for (let i = 0; i < N; i++) {
      this._vort.w[i] = vortBuf[i * 4];
      this._vort.psi[i] = vortBuf[i * 4 + 1];
      this._vort.ux[i] = vortBuf[i * 4 + 2];
      this._vort.uy[i] = vortBuf[i * 4 + 3];
    }

    const flowBuf = new Float32Array(mN * 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowA, 0);
    gl.readPixels(0, 0, mx, my, gl.RGBA, gl.FLOAT, flowBuf);
    for (let i = 0; i < mN; i++) {
      this._flow.dx[i] = flowBuf[i * 4];
      this._flow.dy[i] = flowBuf[i * 4 + 1];
    }

    const chainLen = this._flowChainCount ?? 0;
    this._flowChain = [];
    if (chainLen > 0 && rec.flowChain) {
      const layerBuf = new Float32Array(mN * 4);
      for (let k = 0; k < chainLen; k++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, rec.flowChain, 0, k);
        gl.readPixels(0, 0, mx, my, gl.RGBA, gl.FLOAT, layerBuf);
        const ldx = new Float32Array(mN);
        const ldy = new Float32Array(mN);
        for (let i = 0; i < mN; i++) {
          ldx[i] = layerBuf[i * 4];
          ldy[i] = layerBuf[i * 4 + 1];
        }
        this._flowChain.push({ dx: ldx, dy: ldy });
      }
    }

    const inkBuf = new Uint8Array(aN * 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.inkA, 0);
    gl.readPixels(0, 0, ax, ay, gl.RGBA, gl.UNSIGNED_BYTE, inkBuf);

    const metaBuf = new Float32Array(aN * 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.metaA, 0);
    gl.readPixels(0, 0, ax, ay, gl.RGBA, gl.FLOAT, metaBuf);

    const edgeRgba = new Float32Array(aN * 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.edgeA, 0);
    gl.readPixels(0, 0, ax, ay, gl.RGBA, gl.FLOAT, edgeRgba);

    for (let i = 0; i < aN; i++) {
      this._atlas.rgb[i * 3] = inkBuf[i * 4];
      this._atlas.rgb[i * 3 + 1] = inkBuf[i * 4 + 1];
      this._atlas.rgb[i * 3 + 2] = inkBuf[i * 4 + 2];
      this._atlas.shimmer[i] = inkBuf[i * 4 + 3];
      this._atlas.cellId[i] = Math.round(metaBuf[i * 4]);
      this._atlas.tauCkpt[i] = metaBuf[i * 4 + 1];
      this._atlas.signedDist[i] = metaBuf[i * 4 + 2];
      this._atlas.cellSdf[i] = edgeRgba[i * 4];
      this._atlas.inkMask[i] = metaBuf[i * 4 + 3];
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._gpuAuthoritative = false;
  }

  _run2DFftGPU(ctx, rec, dom, srcTex, specMode, oddPack, dt = 0) {
    const { gl, programs, fbo } = ctx;
    const { fx, fy, Lx, Ly, mode } = dom;
    const { packFFT, fftStage, spectralFilter } = programs;

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, fx, fy);

    // 1. Pack spatial field onto padded/mirrored/glide box
    gl.useProgram(packFFT.prog);
    this._bindCommonUniforms(ctx, packFFT.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(packFFT.uniforms.uSrc, 0);
    gl.uniform1i(packFFT.uniforms.uBoundaryMode, this._boundaryModeInt(oddPack));
    gl.uniform1i(packFFT.uniforms.uChan, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fftA, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. Forward 2D Stockham FFT (X then Y)
    let curA = rec.fftA, curB = rec.fftB;
    const runStages = (n, axis, dir, normalize) => {
      const stages = Math.round(Math.log2(n));
      gl.useProgram(fftStage.prog);
      if (fftStage.uniforms.uUseAttr !== undefined) gl.uniform1i(fftStage.uniforms.uUseAttr, 0);
      gl.uniform1i(fftStage.uniforms.uN, n);
      gl.uniform1i(fftStage.uniforms.uAxis, axis);
      gl.uniform1f(fftStage.uniforms.uDir, dir);
      gl.uniform1i(fftStage.uniforms.uTwiddleStride, rec.fftTwiddleN / n);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, rec.fftTwiddle);
      gl.uniform1i(fftStage.uniforms.uTwiddle, 1);
      for (let s = 0; s < stages; s++) {
        gl.uniform1i(fftStage.uniforms.uSub, 1 << s);
        gl.uniform1f(fftStage.uniforms.uScale, normalize && s === stages - 1 ? 1 / (fx * fy) : 1);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, curA);
        gl.uniform1i(fftStage.uniforms.uSrc, 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, curB, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        [curA, curB] = [curB, curA];
      }
    };
    runStages(fx, 0, 1, false);
    runStages(fy, 1, 1, false);

    // 3. Spectral multiply (vort+psi or M(k)*Pi)
    gl.useProgram(spectralFilter.prog);
    this._bindCommonUniforms(ctx, spectralFilter.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, curA);
    gl.uniform1i(spectralFilter.uniforms.uSrc, 0);
    gl.uniform2i(spectralFilter.uniforms.uFftSize, fx, fy);
    gl.uniform2f(spectralFilter.uniforms.uFftBox, (fx / dom.nx) * Lx, (fy / dom.ny) * Ly);
    gl.uniform1i(spectralFilter.uniforms.uMode, specMode);
    gl.uniform1i(spectralFilter.uniforms.uGlideCheck, mode === 'brick' || mode === 'halfDrop' ? 1 : 0);
    gl.uniform1f(spectralFilter.uniforms.uNu, this.viscosity);
    gl.uniform1f(spectralFilter.uniforms.uLambda0, this._floorDragRate());
    gl.uniform1f(spectralFilter.uniforms.uDt, dt);
    gl.uniform1f(spectralFilter.uniforms.uBathDepth, this.bathDepth);
    gl.uniform1f(spectralFilter.uniforms.uEtaEff, this._effectiveEta());
    gl.uniform1f(spectralFilter.uniforms.uKScale, this.KScale);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, curB, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [curA, curB] = [curB, curA];

    // 4. Inverse 2D Stockham FFT
    runStages(fx, 0, -1, false);
    runStages(fy, 1, -1, true);
    return curA;
  }

  _ensureObstacleGpuTex(ctx, rec, dom, obs) {
    if (!obs || obs.m === 0) return null;
    if (rec.obsRef === obs) return rec;
    const { gl, programs, fbo } = ctx;
    const { nx, ny } = dom;
    const m = obs.m;

    for (const t of [rec.obsInvA, rec.obsRimCoords, rec.obsIdx, rec.obsPsiB, rec.obsGamma]) {
      if (t) gl.deleteTexture(t);
    }
    rec.obsInvA = null;
    rec.obsRimCoords = null;
    rec.obsIdx = null;
    rec.obsPsiB = null;
    rec.obsGamma = null;

    // Upload per-cell obstacle index map: rim index >= 0, interior solid = -2, fluid = -1.
    const idxData = new Float32Array(nx * ny * 4);
    const { rimIndex, interiorMask, rimCells } = obs.analysis;
    for (let q = 0; q < nx * ny; q++) {
      idxData[q * 4] = rimIndex[q] >= 0 ? rimIndex[q] : (interiorMask[q] ? -2 : -1);
    }
    rec.obsIdx = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, nx, ny, idxData);
    rec.obsM = m;
    rec.obsCols = 0;

    if (obs.mode === 'dense') {
      const packed = obs.buildPackedInverseF32();
      const cols = packed.cols;
      rec.obsCols = cols;
      rec.obsInvA = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, cols, m, packed.data);

      const coordBuf = new Float32Array(cols * 4).fill(-1);
      for (let r = 0; r < m; r++) coordBuf[r] = rimCells[r];
      rec.obsRimCoords = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, cols, 1, coordBuf);
      rec.obsPsiB = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, cols, 1);
      rec.obsGamma = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, m, 1);

      // Freeze-time GPU-vs-CPU verification self-test (runs only once per freeze change, never per frame).
      const testPsi = new Float32Array(cols * 4);
      for (let r = 0; r < m; r++) testPsi[r] = Math.sin(0.31 * (r + 1));
      const cpuOut = new Float64Array(m);
      let maxMag = 1e-12;
      for (let r = 0; r < m; r++) {
        let acc = 0;
        const row = r * cols * 4;
        for (let c = 0; c < m; c++) acc -= packed.data[row + c] * testPsi[c];
        cpuOut[r] = acc;
        if (Math.abs(acc) > maxMag) maxMag = Math.abs(acc);
      }
      gl.bindTexture(gl.TEXTURE_2D, rec.obsPsiB);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, 1, gl.RGBA, gl.FLOAT, testPsi);
      const { obsMatvec } = programs;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, m, 1);
      gl.useProgram(obsMatvec.prog);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.obsInvA); gl.uniform1i(obsMatvec.uniforms.uInvA, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.obsPsiB); gl.uniform1i(obsMatvec.uniforms.uPsiB, 1);
      gl.uniform1i(obsMatvec.uniforms.uCols, cols);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.obsGamma, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const gpuOut = new Float32Array(m * 4);
      gl.readPixels(0, 0, m, 1, gl.RGBA, gl.FLOAT, gpuOut);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      let maxErr = 0;
      for (let r = 0; r < m; r++) {
        const g = gpuOut[r * 4];
        if (!Number.isFinite(g)) {
          this._abortBuggyGpu(ctx, rec, dom, 'non-finite GPU obstacle matvec self-test');
          return null;
        }
        const err = Math.abs(g - cpuOut[r]);
        if (err > maxErr) maxErr = err;
      }
      if (maxErr / maxMag > 1e-2) {
        this._abortBuggyGpu(ctx, rec, dom, `GPU obstacle matvec drift (${(maxErr / maxMag).toExponential(2)})`);
        return null;
      }
    }

    rec.obsRef = obs;
    return rec;
  }

  _stepVorticityGPU(ctx, rec, dom, dt) {
    const { gl, programs, fbo } = ctx;
    const { nx, ny, fx, fy, hx, hy } = dom;
    const { advectVort, injectVortPush, injectVortFeed, unpackVortAndVel, obsGatherPsi, obsMatvec, obsInjectGamma } = programs;
    const obs = this._ensureObstacleSolver(dom);
    const hasObs = Boolean(obs && obs.m > 0);
    if (hasObs) {
      if (!this._ensureObstacleGpuTex(ctx, rec, dom, obs) || this._gpuDisabled) {
        super._stepVorticity(dt);
        return;
      }
    }

    let hasFeed = 0;
    if (this._vort.feedX && this._fedFlow) {
      const n = dom.N;
      const buf = new Float32Array(n * 4);
      let maxFeed = 0;
      for (let i = 0; i < n; i++) {
        const fxv = this._vort.feedX[i];
        const fyv = this._vort.feedY[i];
        buf[i * 4] = fxv;
        buf[i * 4 + 1] = fyv;
        const mag = Math.hypot(fxv, fyv);
        if (mag > maxFeed) maxFeed = mag;
      }
      gl.bindTexture(gl.TEXTURE_2D, rec.feed);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, buf);
      this._vort.feedX.fill(0);
      this._vort.feedY.fill(0);
      this._fedFlow = false;
      hasFeed = 1;
      if (maxFeed > 1e-4) {
        this.flowSpeed = Math.max(this.flowSpeed, Math.min(400, (maxFeed / Math.max(dt, 1e-4)) * 0.6));
        this.flowAge = 0;
        this.flowing = true;
      }
    }

    const pushes = this._pushQueue.splice(0, this._pushQueue.length);
    const nPush = Math.min(PUSH_MAX, pushes.length);
    const gpuPushCount = !this.flowTuning?.jet ? (this._gpuPendingPushCount ?? 0) : 0;
    this._gpuPendingPushCount = 0;

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, nx, ny);

    // 1. Pure semi-Lagrangian clamped Catmull-Rom vorticity advection (zero arrays/loops)
    gl.useProgram(advectVort.prog);
    this._bindCommonUniforms(ctx, advectVort.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(advectVort.uniforms.uVort, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(advectVort.uniforms.uFvm, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.obsIdx ?? rec.fvmA); gl.uniform1i(advectVort.uniforms.uObsIdx, 2);
    gl.uniform1i(advectVort.uniforms.uHasObs, hasObs ? 1 : 0);
    gl.uniform1f(advectVort.uniforms.uDt, dt);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];

    // 2a. Texture-backed impulse curl injection ONLY on ticks with active pushes
    if (gpuPushCount > 0) {
      const { computePinBeta, finalizePinPush } = programs;
      gl.viewport(0, 0, gpuPushCount, 1);
      gl.useProgram(computePinBeta.prog);
      this._bindCommonUniforms(ctx, computePinBeta.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(computePinBeta.uniforms.uVort, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex); gl.uniform1i(computePinBeta.uniforms.uRawPush, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.pinDragTex); gl.uniform1i(computePinBeta.uniforms.uPinDrag, 2);
      gl.uniform1i(computePinBeta.uniforms.uCount, gpuPushCount);
      gl.uniform1f(computePinBeta.uniforms.uEps, PIN_CAP_EPS);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.pinBetaTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.viewport(0, 0, gpuPushCount, 2);
      gl.useProgram(finalizePinPush.prog);
      this._bindCommonUniforms(ctx, finalizePinPush.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.pinDragTex); gl.uniform1i(finalizePinPush.uniforms.uPinDrag, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.pinBetaTex); gl.uniform1i(finalizePinPush.uniforms.uPinBeta, 1);
      gl.uniform1i(finalizePinPush.uniforms.uCount, gpuPushCount);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.pushTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.viewport(0, 0, nx, ny);
      gl.useProgram(injectVortPush.prog);
      this._bindCommonUniforms(ctx, injectVortPush.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(injectVortPush.uniforms.uVort, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(injectVortPush.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.pushTex); gl.uniform1i(injectVortPush.uniforms.uPushTex, 2);
      gl.uniform1f(injectVortPush.uniforms.uDt, dt);
      gl.uniform1i(injectVortPush.uniforms.uPushCount, gpuPushCount);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];
      this.flowAge = 0;
      this.flowing = true;
    } else if (nPush > 0) {
      const pushBuf = this._pushTexBuf || (this._pushTexBuf = new Float32Array(PUSH_MAX * 2 * 4));
      pushBuf.fill(0);
      for (let k = 0; k < nPush; k++) {
        const [px, py, fvx, fvy, dW, pDt] = pushes[k];
        pushBuf[k * 4] = px;
        pushBuf[k * 4 + 1] = py;
        pushBuf[k * 4 + 2] = fvx;
        pushBuf[k * 4 + 3] = fvy;
        pushBuf[(PUSH_MAX + k) * 4] = dW;
        pushBuf[(PUSH_MAX + k) * 4 + 3] = pDt ?? dt;
        const estV = Math.min(400, (Math.hypot(fvx, fvy) * (pDt ?? dt)) / (2 * Math.PI * Math.max(4, dW * dW)));
        this.flowSpeed = Math.max(this.flowSpeed, estV);
      }
      this.flowAge = 0;
      this.flowing = true;
      gl.bindTexture(gl.TEXTURE_2D, rec.pushTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PUSH_MAX, 2, gl.RGBA, gl.FLOAT, pushBuf);
      gl.useProgram(injectVortPush.prog);
      this._bindCommonUniforms(ctx, injectVortPush.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(injectVortPush.uniforms.uVort, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(injectVortPush.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.pushTex); gl.uniform1i(injectVortPush.uniforms.uPushTex, 2);
      gl.uniform1f(injectVortPush.uniforms.uDt, dt);
      gl.uniform1i(injectVortPush.uniforms.uPushCount, nPush);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];
    }

    // 2b. Distributed curl injection ONLY on ticks with continuous tool feed
    if (hasFeed === 1) {
      gl.useProgram(injectVortFeed.prog);
      this._bindCommonUniforms(ctx, injectVortFeed.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(injectVortFeed.uniforms.uVort, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(injectVortFeed.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.feed); gl.uniform1i(injectVortFeed.uniforms.uFeed, 2);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];
    }

    // 3. FFT solve + decay
    let outFft = this._run2DFftGPU(ctx, rec, dom, rec.vortA, 0, dom.walled, dt);
    gl.viewport(0, 0, nx, ny);
    gl.useProgram(unpackVortAndVel.prog);
    this._bindCommonUniforms(ctx, unpackVortAndVel.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, outFft);
    gl.uniform1i(unpackVortAndVel.uniforms.uFft, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, rec.fvmA);
    gl.uniform1i(unpackVortAndVel.uniforms.uFvm, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, rec.sponge);
    gl.uniform1i(unpackVortAndVel.uniforms.uSponge, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, rec.obsIdx ?? rec.fvmA);
    gl.uniform1i(unpackVortAndVel.uniforms.uObsIdx, 3);
    gl.uniform1i(unpackVortAndVel.uniforms.uHasObs, hasObs ? 1 : 0);
    gl.uniform1i(unpackVortAndVel.uniforms.uKeepSolidW, hasObs ? 1 : 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];

    // 3b. Bound-vorticity solid obstacle projection (pass 2 Poisson solve without re-applying decay)
    if (hasObs) {
      if (obs.mode === 'dense') {
        gl.viewport(0, 0, rec.obsCols, 1);
        gl.useProgram(obsGatherPsi.prog);
        this._bindCommonUniforms(ctx, obsGatherPsi.uniforms, dom);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(obsGatherPsi.uniforms.uVort, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.obsRimCoords); gl.uniform1i(obsGatherPsi.uniforms.uRimCoords, 1);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.obsPsiB, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.viewport(0, 0, obs.m, 1);
        gl.useProgram(obsMatvec.prog);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.obsInvA); gl.uniform1i(obsMatvec.uniforms.uInvA, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.obsPsiB); gl.uniform1i(obsMatvec.uniforms.uPsiB, 1);
        gl.uniform1i(obsMatvec.uniforms.uCols, rec.obsCols);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.obsGamma, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.viewport(0, 0, nx, ny);
        gl.useProgram(obsInjectGamma.prog);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(obsInjectGamma.uniforms.uVort, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.obsIdx); gl.uniform1i(obsInjectGamma.uniforms.uObsIdx, 1);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.obsGamma); gl.uniform1i(obsInjectGamma.uniforms.uGamma, 2);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];
      } else if (obs.mode === 'cg') {
        const buf = new Float32Array(dom.N * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortA, 0);
        gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, buf);
        const wCpu = this._vort.w;
        const psiCpu = this._vort.psi;
        for (let i = 0; i < dom.N; i++) { wCpu[i] = buf[i * 4]; psiCpu[i] = buf[i * 4 + 1]; }
        const { rimCells } = obs.analysis;
        const deltaGamma = new Float64Array(obs.m);
        obs.solveDeltaGammaCG(psiCpu, (rc, vec) => {
          const src = new Float64Array(dom.N);
          for (let r = 0; r < obs.m; r++) src[rc[r]] = vec[r];
          return this._solvePoissonField(src, dom);
        }, deltaGamma, null, 12);
        for (let r = 0; r < obs.m; r++) wCpu[rimCells[r]] += deltaGamma[r];
        for (let i = 0; i < dom.N; i++) buf[i * 4] = wCpu[i];
        gl.bindTexture(gl.TEXTURE_2D, rec.vortA);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, buf);
      }

      outFft = this._run2DFftGPU(ctx, rec, dom, rec.vortA, 0, dom.walled, 0);
      gl.viewport(0, 0, nx, ny);
      gl.useProgram(unpackVortAndVel.prog);
      this._bindCommonUniforms(ctx, unpackVortAndVel.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, outFft); gl.uniform1i(unpackVortAndVel.uniforms.uFft, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(unpackVortAndVel.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.sponge); gl.uniform1i(unpackVortAndVel.uniforms.uSponge, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rec.obsIdx ?? rec.fvmA); gl.uniform1i(unpackVortAndVel.uniforms.uObsIdx, 3);
      gl.uniform1i(unpackVortAndVel.uniforms.uHasObs, hasObs ? 1 : 0);
      gl.uniform1i(unpackVortAndVel.uniforms.uKeepSolidW, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.vortA, rec.vortB] = [rec.vortB, rec.vortA];
    }
    this._gpuAuthoritative = true;

    const justInjected = nPush > 0 || gpuPushCount > 0 || hasFeed === 1 || this._vortSeeded;
    if (justInjected) {
      this._gpuBathSpeedValid = false;
      this._bathCoastGrowCount = 0;
      this._prevBathSpeed = Infinity;
    }

    this._vortSeeded = false;
    this._pumpBathSpeedReadbackGPU(ctx, rec, dom, justInjected);
    if (this._gpuDisabled) {
      void fx; void fy; void hx; void hy;
      return;
    }

    if (!this._gpuBathSpeedValid) {
      this.flowSpeed *= Math.exp(-this._floorDragRate() * dt);
    }
    this.flowAge += dt;
    const maxCoast = this.flowTuning?.coast ?? 30;
    if ((this.flowAge > 0.1 && !nPush && !gpuPushCount && !hasFeed && this.flowSpeed < 0.35) || this.flowAge > maxCoast) {
      this._clearVortGPU(ctx, rec, dom);
      this._stopFlow();
    } else {
      this.flowing = true;
    }
    void fx; void fy; void hx; void hy;
  }

  _abortBuggyGpu(ctx, rec, dom, reason) {
    console.warn('[FluidGL]', reason, '— falling back to CPU Fluid');
    const { gl } = ctx;
    if (rec.bathSpeedFence) { gl.deleteSync(rec.bathSpeedFence); rec.bathSpeedFence = null; }
    if (rec.speedFence) { gl.deleteSync(rec.speedFence); rec.speedFence = null; }
    this._clearVortGPU(ctx, rec, dom);
    try { this._syncGpuToCpu(); } catch {}
    this._stopFlow();
    this._gpuDisabled = true;
    this._gpuAuthoritative = false;
    this._cpuModified = false;
  }

  _maxActiveFlowToolSpeed() {
    let maxS = 0;
    for (const op of this.active) {
      if (op.kind === 'rake' && !op.shear) {
        const wFactor = op.waveAmp ? (1 + Math.PI * (op.waveAmp / Math.max(1, op.waveLength ?? 10))) : 1;
        maxS = Math.max(maxS, (op.speed ?? 0) * wFactor);
      } else if (op.kind === 'vortex') {
        maxS = Math.max(maxS, Math.abs(op.circulation ?? 0) / (2 * Math.PI * 3));
      } else if (op.kind === 'stir' || op.kind === 'jiggle' || op.kind === 'wriggle' || op.kind === 'air') {
        maxS = Math.max(maxS, op.speed ?? 200);
      }
    }
    return maxS;
  }

  _pumpBathSpeedReadbackGPU(ctx, rec, dom, justInjected) {
    const { gl, programs, fbo } = ctx;
    if (rec.bathSpeedFence) {
      const status = gl.clientWaitSync(rec.bathSpeedFence, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, rec.bathSpeedPbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, rec.bathSpeedBuf);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteSync(rec.bathSpeedFence);
        rec.bathSpeedFence = null;
        const maxV = rec.bathSpeedBuf[0];
        const maxW = rec.bathSpeedBuf[1];
        const hasBad = rec.bathSpeedBuf[2];
        if (hasBad > 0.5 || !Number.isFinite(maxV) || !Number.isFinite(maxW)) {
          this._abortBuggyGpu(ctx, rec, dom, 'non-finite GPU vorticity');
          return;
        }
        const hardCap = Math.max(3000, this._maxActiveFlowToolSpeed() * (this.flowTuning?.jet ? 40 : 15));
        if (maxV > hardCap) {
          this._abortBuggyGpu(ctx, rec, dom, `runaway GPU bath velocity (${maxV.toFixed(0)} > ${hardCap.toFixed(0)})`);
          return;
        }
        if (!justInjected) {
          this.flowSpeed = maxV;
          this._gpuBathSpeedValid = true;
          const isCoasting = !this.active.some((op) => (
            op.kind === 'rake' || op.kind === 'stir' || op.kind === 'vortex'
            || op.kind === 'jiggle' || op.kind === 'wriggle' || op.kind === 'air'
          ));
          if (isCoasting && maxV > 25 && maxV > (this._prevBathSpeed ?? Infinity) * 1.15) {
            this._bathCoastGrowCount = (this._bathCoastGrowCount ?? 0) + 1;
          } else {
            this._bathCoastGrowCount = 0;
          }
          this._prevBathSpeed = maxV;
          if (this._bathCoastGrowCount >= 8) {
            this._abortBuggyGpu(ctx, rec, dom, 'runaway GPU bath velocity');
            return;
          }
        }
      } else if (status !== gl.TIMEOUT_EXPIRED) {
        gl.deleteSync(rec.bathSpeedFence);
        rec.bathSpeedFence = null;
      }
    }
    if (!rec.bathSpeedFence) {
      const { reduceSpeedMax16, reduceSpeedMax1 } = programs;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, rec.speedRedW, rec.speedRedH);
      gl.useProgram(reduceSpeedMax16.prog);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(reduceSpeedMax16.uniforms.uSrc, 0);
      gl.uniform2i(reduceSpeedMax16.uniforms.uSrcSize, dom.nx, dom.ny);
      if (reduceSpeedMax16.uniforms.uMode !== undefined) gl.uniform1i(reduceSpeedMax16.uniforms.uMode, 1);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.speedRedA, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.viewport(0, 0, 1, 1);
      gl.useProgram(reduceSpeedMax1.prog);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.speedRedA); gl.uniform1i(reduceSpeedMax1.uniforms.uSrc, 0);
      gl.uniform2i(reduceSpeedMax1.uniforms.uSrcSize, rec.speedRedW, rec.speedRedH);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.speedRed1, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, rec.bathSpeedPbo);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      rec.bathSpeedFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    }
  }

  _clearVortGPU(ctx, rec, dom) {
    const { gl, fbo } = ctx;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, dom.nx, dom.ny);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.vortA, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  _stepFVMAndFlowGPU(ctx, rec, dom, dt, includeBath, subs) {
    const { gl, programs, fbo } = ctx;
    const { nx, ny, mx, my } = dom;
    const { computePressure, infillFrozenPi, fvmFaceAndFlux, fvmOutScaleAndVel, fvmUpdate, advectFlow } = programs;
    const subDt = dt / subs;

    for (let s = 0; s < subs; s++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, nx, ny);
      gl.useProgram(computePressure.prog);
      this._bindCommonUniforms(ctx, computePressure.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rec.fvmA);
      gl.uniform1i(computePressure.uniforms.uFvm, 0);
      gl.uniform1f(computePressure.uniforms.uGammaMax, this.gammaMax);
      gl.uniform1i(computePressure.uniforms.uMarangoniOn, this.marangoniOn ? 1 : 0);
      const eosCode = this.eosMode === 'linear' ? 1 : this.eosMode === 'soft' ? 2 : 0;
      gl.uniform1i(computePressure.uniforms.uEosMode, eosCode);
      gl.uniform1f(computePressure.uniforms.uLinearAlpha, this.linearAlpha);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.piTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (this.marangoniOn && this.frozenCells.size > 0) {
        gl.useProgram(infillFrozenPi.prog);
        this._bindCommonUniforms(ctx, infillFrozenPi.uniforms, dom);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, rec.fvmA);
        gl.uniform1i(infillFrozenPi.uniforms.uFvm, 1);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, rec.piTex);
        gl.uniform1i(infillFrozenPi.uniforms.uPi, 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fluxX, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindTexture(gl.TEXTURE_2D, rec.fluxX);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.piTex, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      const phiFft = this.marangoniOn
        ? this._run2DFftGPU(ctx, rec, dom, rec.piTex, 1, false, 0)
        : rec.piTex;

      gl.viewport(0, 0, nx, ny);
      gl.useProgram(fvmFaceAndFlux.prog);
      this._bindCommonUniforms(ctx, fvmFaceAndFlux.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(fvmFaceAndFlux.uniforms.uFvm, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(fvmFaceAndFlux.uniforms.uVort, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, phiFft); gl.uniform1i(fvmFaceAndFlux.uniforms.uFft, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rec.piTex); gl.uniform1i(fvmFaceAndFlux.uniforms.uPiTex, 3);
      gl.uniform1f(fvmFaceAndFlux.uniforms.uGammaMax, this.gammaMax);
      gl.uniform1i(fvmFaceAndFlux.uniforms.uUseJamming, this.eosMode === 'volmer' ? 1 : 0);
      gl.uniform1i(fvmFaceAndFlux.uniforms.uUseSpeedCap, this.eosMode !== 'linear' ? 1 : 0);
      gl.uniform1i(fvmFaceAndFlux.uniforms.uMarangoniOn, this.marangoniOn ? 1 : 0);
      gl.uniform1i(fvmFaceAndFlux.uniforms.uIncludeBath, includeBath ? 1 : 0);
      // Guarantee CFL <= 0.22 per GPU substep so packed/squeezed ink never develops checkerboard instability.
      const uSpeedCap = Math.min(900.0, (0.22 * Math.min(dom.hx, dom.hy)) / Math.max(subDt, 1e-6));
      gl.uniform1f(fvmFaceAndFlux.uniforms.uSpeedCap, uSpeedCap);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fluxX, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.fluxY, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.useProgram(fvmOutScaleAndVel.prog);
      this._bindCommonUniforms(ctx, fvmOutScaleAndVel.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(fvmOutScaleAndVel.uniforms.uFvm, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fluxX); gl.uniform1i(fvmOutScaleAndVel.uniforms.uFluxX, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.fluxY); gl.uniform1i(fvmOutScaleAndVel.uniforms.uFluxY, 2);
      gl.uniform1f(fvmOutScaleAndVel.uniforms.uSubDt, subDt);
      gl.uniform1f(fvmOutScaleAndVel.uniforms.uSpeedCap, uSpeedCap);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.outScale, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.velTex, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

      // Advect flow map along instantaneous velocity velTex.ba
      gl.viewport(0, 0, mx, my);
      gl.useProgram(advectFlow.prog);
      this._bindCommonUniforms(ctx, advectFlow.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(advectFlow.uniforms.uFlow, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.velTex); gl.uniform1i(advectFlow.uniforms.uVelTex, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowFrozen); gl.uniform1i(advectFlow.uniforms.uFlowFrozen, 2);
      gl.uniform1f(advectFlow.uniforms.uDt, subDt);
      gl.uniform1i(advectFlow.uniforms.uUseBA, 1);
      gl.uniform1i(advectFlow.uniforms.uSmoothVel, 0);
      gl.uniform1i(advectFlow.uniforms.uHasFrozen, this.frozenCells.size > 0 ? 1 : 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.flowA, rec.flowB] = [rec.flowB, rec.flowA];

      // Update FVM concentrations conservatively
      gl.viewport(0, 0, nx, ny);
      gl.useProgram(fvmUpdate.prog);
      this._bindCommonUniforms(ctx, fvmUpdate.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(fvmUpdate.uniforms.uFvm, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fluxX); gl.uniform1i(fvmUpdate.uniforms.uFluxX, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.fluxY); gl.uniform1i(fvmUpdate.uniforms.uFluxY, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rec.outScale); gl.uniform1i(fvmUpdate.uniforms.uScaleTex, 3);
      gl.uniform1f(fvmUpdate.uniforms.uSubDt, subDt);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fvmB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.fvmA, rec.fvmB] = [rec.fvmB, rec.fvmA];
    }
    this._pumpSpeedReadbackGPU(ctx, rec, dom);
    this._flowMoved = true;
    this._movingTicks++;
    this._gpuAuthoritative = true;
  }

  // Non-blocking 2-pass GPU max-speed reduction -> PIXEL_PACK_BUFFER + fenceSync (1 frame latency, zero pipeline stall).
  _pumpSpeedReadbackGPU(ctx, rec, dom) {
    const { gl, programs, fbo } = ctx;
    if (rec.speedFence) {
      const status = gl.clientWaitSync(rec.speedFence, 0, 0);
      if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, rec.speedPbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, rec.speedBuf);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteSync(rec.speedFence);
        rec.speedFence = null;
        if (rec.speedBuf[2] > 0.5 || !Number.isFinite(rec.speedBuf[0])) {
          this._abortBuggyGpu(ctx, rec, dom, 'non-finite GPU Marangoni velocity');
          return;
        }
        this._measuredFlowSpeedM = rec.speedBuf[0];
        this._measuredCapRatio = rec.speedBuf[1];
        this._gpuSpeedValid = true;
        this.flowSpeedM = rec.speedBuf[0];
        if (rec.speedBuf[1] >= 0.85) this._gpuSpeedCapBinds = (this._gpuSpeedCapBinds ?? 0) + 1;
      } else if (status !== gl.TIMEOUT_EXPIRED) {
        gl.deleteSync(rec.speedFence);
        rec.speedFence = null;
      }
    }
    if (!rec.speedFence) {
      const { reduceSpeedMax16, reduceSpeedMax1 } = programs;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, rec.speedRedW, rec.speedRedH);
      gl.useProgram(reduceSpeedMax16.prog);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.velTex); gl.uniform1i(reduceSpeedMax16.uniforms.uSrc, 0);
      gl.uniform2i(reduceSpeedMax16.uniforms.uSrcSize, dom.nx, dom.ny);
      if (reduceSpeedMax16.uniforms.uMode !== undefined) gl.uniform1i(reduceSpeedMax16.uniforms.uMode, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.speedRedA, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.viewport(0, 0, 1, 1);
      gl.useProgram(reduceSpeedMax1.prog);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.speedRedA); gl.uniform1i(reduceSpeedMax1.uniforms.uSrc, 0);
      gl.uniform2i(reduceSpeedMax1.uniforms.uSrcSize, rec.speedRedW, rec.speedRedH);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.speedRed1, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, rec.speedPbo);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      rec.speedFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    }
  }

  _bindCombUniforms(ctx, u) {
    const { gl } = ctx;
    const res = this._gpuRes;
    const op = this._postOps.at(-1);
    if (!op) {
      if (u.uHasComb !== undefined) gl.uniform1i(u.uHasComb, 0);
      return;
    }
    const sh = op.sh;
    const key = `${sh.s}|${sh.phase}|${sh.alpha}|${sh.lambda}|${sh.rest.length}`;
    if (res.combKey !== key) {
      if (res.combTex) gl.deleteTexture(res.combTex);
      const data = new Float32Array(sh.rest.length * 4);
      for (let i = 0; i < sh.rest.length; i++) data[i * 4] = sh.rest[i];
      res.combTex = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, sh.rest.length, 1, data);
      res.combKey = key;
    }
    gl.uniform1i(u.uHasComb, 1);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, res.combTex);
    gl.uniform1i(u.uCombLut, 3);
    gl.uniform4f(u.uCombA, op.ax, op.ay, op.mx, op.my);
    gl.uniform4f(u.uCombB, op.nx, op.ny, sh.s, sh.phase);
    gl.uniform4f(u.uCombC, sh.alpha, sh.lambda, sh.mean, sh.w ?? 1);
    gl.uniform4f(
      u.uCombD,
      op.kind === 'combShearWhole' ? 1 : 2,
      op.kind === 'combShearWhole' ? op.p0 : op.F0,
      op.kind === 'combShearWhole' ? op.p : op.F1,
      sh.rest.length - 1,
    );
  }

  _archiveFlowEpochGPU(ctx, rec, dom) {
    if (!this._flowMoved) return;
    if (this._postOps.length || this._flowChainCount >= FLOW_CHAIN_MAX) {
      this._reanchorAtlasGPU(ctx, rec, dom);
      return;
    }
    const { gl, programs, fbo } = ctx;
    const { copyFlowToLayer } = programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, dom.mx, dom.my);
    gl.useProgram(copyFlowToLayer.prog);
    if (copyFlowToLayer.uniforms.uUseAttr !== undefined) gl.uniform1i(copyFlowToLayer.uniforms.uUseAttr, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rec.flowA);
    gl.uniform1i(copyFlowToLayer.uniforms.uFlow, 0);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, rec.flowChain, 0, this._flowChainCount);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowA, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    this._flowChainCount++;
    this._flowMoved = false;
    this._movingTicks = 0;
    this._accumDisp = 0;
    this._accumDistortion = 0;
    this._gpuAuthoritative = true;
  }

  _reanchorAtlasGPU(ctx, rec, dom) {
    if (!this._flowMoved && !this._flowChainCount && !this._postOps.length) return;
    const { gl, programs, fbo } = ctx;
    const { reanchorAtlasMRT } = programs;

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, dom.ax, dom.ay);
    gl.useProgram(reanchorAtlasMRT.prog);
    this._bindCommonUniforms(ctx, reanchorAtlasMRT.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.inkA); gl.uniform1i(reanchorAtlasMRT.uniforms.uInk, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(reanchorAtlasMRT.uniforms.uMeta, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(reanchorAtlasMRT.uniforms.uFlow, 2);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D_ARRAY, rec.flowChain); gl.uniform1i(reanchorAtlasMRT.uniforms.uFlowChain, 5);
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, rec.edgeA); gl.uniform1i(reanchorAtlasMRT.uniforms.uEdge, 6);
    gl.uniform1i(reanchorAtlasMRT.uniforms.uFlowChainLen, this._flowChainCount ?? 0);
    gl.uniform1i(reanchorAtlasMRT.uniforms.uHasFlow, this._flowMoved ? 1 : 0);
    this._bindCombUniforms(ctx, reanchorAtlasMRT.uniforms);

    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.inkB, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.metaB, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, rec.edgeB, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [rec.inkA, rec.inkB] = [rec.inkB, rec.inkA];
    [rec.metaA, rec.metaB] = [rec.metaB, rec.metaA];
    [rec.edgeA, rec.edgeB] = [rec.edgeB, rec.edgeA];

    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, null, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

    // Reset displacement flow map to identity on GPU
    gl.viewport(0, 0, dom.mx, dom.my);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowA, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.activeTexture(gl.TEXTURE0);

    this._flowMoved = false;
    this._flowChainCount = 0;
    if (this._flowChain) this._flowChain.length = 0;
    this._postOps.length = 0;
    this._movingTicks = 0;
    this._accumDisp = 0;
    this._accumDistortion = 0;
    this._reanchorCount = (this._reanchorCount ?? 0) + 1;
    this._gpuAuthoritative = true;
  }

  _stampDropsGPU(ctx, rec, dom, specs, fvmOnly = false) {
    if (!specs.length) return;
    const { gl, programs, fbo } = ctx;
    const { nx, ny, hx, hy, x0, y0, ax, ay, tiled, offset, walled } = dom;
    const { stampFvmDrops, stampAtlasDropsMRT } = programs;
    const cellArea = hx * hy;
    const hMin = Math.min(hx, hy);
    const rFloor = 0.55 * Math.max(hx, hy);
    const shapeBuf = this._dropShapeTexBuf || (this._dropShapeTexBuf = new Float32Array(DROP_SHAPE_ANGLES * BATCH_MAX * 4));
    const uploadDropShapes = (start, count) => {
      let anyShape = false;
      for (let k = 0; k < count; k++) {
        const prof = specs[start + k].rProfile;
        const rowOff = k * DROP_SHAPE_ANGLES * 4;
        if (prof) {
          anyShape = true;
          for (let a = 0; a < DROP_SHAPE_ANGLES; a++) {
            shapeBuf[rowOff + a * 4] = prof[a];
            shapeBuf[rowOff + a * 4 + 3] = 1;
          }
        } else {
          shapeBuf[rowOff] = specs[start + k].rLand;
          shapeBuf[rowOff + 3] = 0;
        }
      }
      if (anyShape) {
        gl.bindTexture(gl.TEXTURE_2D, rec.dropShapeTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, DROP_SHAPE_ANGLES, count, gl.RGBA, gl.FLOAT, shapeBuf.subarray(0, DROP_SHAPE_ANGLES * count * 4));
      }
      return anyShape ? 1 : 0;
    };

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);

    // 1. Batched surfactant deposit into FVM texture
    for (let base = 0; base < specs.length; base += BATCH_MAX) {
      const n = Math.min(BATCH_MAX, specs.length - base);
      const hasShape = uploadDropShapes(base, n);
      const posRad = new Float32Array(n * 4);
      const massArr = new Float32Array(n * 4);
      for (let k = 0; k < n; k++) {
        const s = specs[base + k];
        const cx = s.stampCx ?? s.cx;
        const cy = s.stampCy ?? s.cy;
        const rMax = s.rMax ?? s.rLand;
        const rBound = Math.max(rMax, rFloor);
        const rEffCircle = Math.max(s.rLand, rFloor);
        const reach = rBound + 0.5 * Math.max(hx, hy);
        const c0 = (cx - x0) / hx - 0.5;
        const r0 = (cy - y0) / hy - 0.5;
        const spanX = Math.ceil(reach / hx) + 1;
        const spanY = Math.ceil(reach / hy) + 1;
        const iS = tiled ? Math.floor(c0) - spanX : Math.max(0, Math.floor(c0) - spanX);
        const iE = tiled ? Math.ceil(c0) + spanX : Math.min(nx - 1, Math.ceil(c0) + spanX);
        const jS = tiled ? Math.floor(r0) - spanY : Math.max(0, Math.floor(r0) - spanY);
        const jE = tiled ? Math.ceil(r0) + spanY : Math.min(ny - 1, Math.ceil(r0) + spanY);
        let wSum = 0;
        for (let j = jS; j <= jE; j++) {
          const y = y0 + (j + 0.5) * hy;
          for (let i = iS; i <= iE; i++) {
            const x = x0 + (i + 0.5) * hx;
            if (walled && (Math.abs(x) > dom.W / 2 || Math.abs(y) > dom.H / 2)) continue;
            const dx = x - cx, dy = y - cy;
            const d = Math.hypot(dx, dy);
            const rEff = s.rProfile ? Math.max(sampleDropProfile(s.rProfile, dx, dy, s.rLand), rFloor) : rEffCircle;
            const w = Math.max(0, Math.min(1, (rEff - d) / hMin + 0.5));
            if (w > 0) {
              const q = tiled ? tileCell(j, i, nx, ny, offset) : j * nx + i;
              if (!this._fvm.frozenMask[q]) wSum += w;
            }
          }
        }
        const scale = wSum > 0 ? 1 / (wSum * cellArea) : 0;
        posRad[k * 4] = cx; posRad[k * 4 + 1] = cy; posRad[k * 4 + 2] = rEffCircle; posRad[k * 4 + 3] = scale;
        massArr[k * 4] = s.massInk; massArr[k * 4 + 1] = s.massG; massArr[k * 4 + 2] = s.massClear;
      }

      gl.viewport(0, 0, nx, ny);
      gl.useProgram(stampFvmDrops.prog);
      this._bindCommonUniforms(ctx, stampFvmDrops.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(stampFvmDrops.uniforms.uFvm, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.dropShapeTex); gl.uniform1i(stampFvmDrops.uniforms.uDropShapeTex, 1);
      gl.uniform1i(stampFvmDrops.uniforms.uHasDropShape, hasShape);
      gl.uniform1i(stampFvmDrops.uniforms.uCount, n);
      gl.uniform4fv(stampFvmDrops.uniforms.uPosRad, posRad);
      gl.uniform4fv(stampFvmDrops.uniforms.uMass, massArr);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fvmB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.fvmA, rec.fvmB] = [rec.fvmB, rec.fvmA];
    }

    // 2. Batched circle / pushed-hole contour SDF stamp into GPU Ink + Meta Atlas MRT
    if (!fvmOnly) for (let base = 0; base < specs.length; base += BATCH_MAX) {
      const n = Math.min(BATCH_MAX, specs.length - base);
      const hasShape = uploadDropShapes(base, n);
      const geo = new Float32Array(n * 4);
      const col = new Float32Array(n * 4);
      const meta = new Float32Array(n * 4);
      for (let k = 0; k < n; k++) {
        const s = specs[base + k];
        const cid = this.frozenCells.has(s.cellId) ? -s.cellId : s.cellId;
        geo[k * 4] = s.stampCx ?? s.cx; geo[k * 4 + 1] = s.stampCy ?? s.cy; geo[k * 4 + 2] = s.rLand; geo[k * 4 + 3] = cid;
        col[k * 4] = s.rgba[0] / 255; col[k * 4 + 1] = s.rgba[1] / 255; col[k * 4 + 2] = s.rgba[2] / 255; col[k * 4 + 3] = s.rgba[3] / 255;
        meta[k * 4] = s.shimmer; meta[k * 4 + 1] = s.tauCkpt; meta[k * 4 + 2] = s.clear ? 1 : 0; meta[k * 4 + 3] = s.onlyCellId ?? 0;
      }

      gl.viewport(0, 0, ax, ay);
      gl.useProgram(stampAtlasDropsMRT.prog);
      this._bindCommonUniforms(ctx, stampAtlasDropsMRT.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.inkA); gl.uniform1i(stampAtlasDropsMRT.uniforms.uInk, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(stampAtlasDropsMRT.uniforms.uMeta, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.dropShapeTex); gl.uniform1i(stampAtlasDropsMRT.uniforms.uDropShapeTex, 2);
      gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, rec.edgeA); gl.uniform1i(stampAtlasDropsMRT.uniforms.uEdge, 6);
      gl.uniform1i(stampAtlasDropsMRT.uniforms.uHasDropShape, hasShape);
      gl.uniform1i(stampAtlasDropsMRT.uniforms.uCount, n);
      gl.uniform4fv(stampAtlasDropsMRT.uniforms.uDropGeo, geo);
      gl.uniform4fv(stampAtlasDropsMRT.uniforms.uDropCol, col);
      gl.uniform4fv(stampAtlasDropsMRT.uniforms.uDropMeta, meta);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.inkB, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.metaB, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, rec.edgeB, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.inkA, rec.inkB] = [rec.inkB, rec.inkA];
      [rec.metaA, rec.metaB] = [rec.metaB, rec.metaA];
      [rec.edgeA, rec.edgeB] = [rec.edgeB, rec.edgeA];
    }

    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, null, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._gpuAuthoritative = true;
    if (specs.some((s) => !s.clear || s.massClear > 0 || s.massInk > 0)) this._gpuHasInk = true;
  }

  _flushFeedBatch() {
    const ctx = this.gpu;
    if (!ctx) return super._flushFeedBatch();
    if (!this._feedBatch?.length) return;
    const batch = this._feedBatch.splice(0, this._feedBatch.length);
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    this._stampDropsGPU(ctx, rec, dom, batch, true);
  }

  _stampPolyAtlasGPU(ctx, rec, dom, loops, cellId, rgba, shimmer, evenodd = false, under = false, clear = false) {
    const { gl, programs, fbo, maskFbo, polyVbo } = ctx;
    const { ax, ay, W, H, x0, y0, Lx, Ly, tiled, offset } = dom;
    const { maskSolid, coverMaskMRT } = programs;

    let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
    for (const pts of loops) {
      for (let i = 0; i < pts.length; i += 2) {
        bx0 = Math.min(bx0, pts[i]); bx1 = Math.max(bx1, pts[i]);
        by0 = Math.min(by0, pts[i + 1]); by1 = Math.max(by1, pts[i + 1]);
      }
    }
    const shifts = tiled
      ? latticeShifts(-W / 2 - bx1, W / 2 - bx0, -H / 2 - by1, H / 2 - by0, W, H, offset)
      : [[0, 0]];

    // Pass 1: Stencil parity mask into RGBA8 + STENCIL_INDEX8, one lattice shift at a time
    // so overlapping Half-drop / Brick repeats (e.g. 2W-wide stripes) never XOR-cancel each other.
    gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo);
    gl.viewport(0, 0, ax, ay);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.STENCIL_TEST);
    gl.useProgram(maskSolid.prog);
    gl.uniform2f(maskSolid.uniforms.uOrigin, x0, y0);
    gl.uniform2f(maskSolid.uniforms.uExtent, Lx, Ly);

    gl.bindBuffer(gl.ARRAY_BUFFER, polyVbo);

    for (const [sx, sy] of shifts) {
      gl.clearStencil(0);
      gl.clear(gl.STENCIL_BUFFER_BIT);
      gl.colorMask(false, false, false, false);
      gl.stencilFunc(gl.ALWAYS, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INVERT);
      gl.uniform1i(maskSolid.uniforms.uUseAttr, 1);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      for (const pts of loops) {
        const buf = new Float32Array(pts.length);
        for (let i = 0; i < pts.length; i += 2) {
          buf[i] = pts[i] + sx;
          buf[i + 1] = pts[i + 1] + sy;
        }
        gl.bufferData(gl.ARRAY_BUFFER, buf, gl.STREAM_DRAW);
        gl.drawArrays(gl.TRIANGLE_FAN, 0, pts.length / 2);
      }
      gl.disableVertexAttribArray(0);
      gl.colorMask(true, true, true, true);
      gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      gl.uniform1i(maskSolid.uniforms.uUseAttr, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.STENCIL_TEST);

    // Pass 2: Cover Atlas MRT cleanly from maskTex
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, ax, ay);
    gl.useProgram(coverMaskMRT.prog);
    this._bindCommonUniforms(ctx, coverMaskMRT.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.inkA); gl.uniform1i(coverMaskMRT.uniforms.uInk, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(coverMaskMRT.uniforms.uMeta, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.maskTex); gl.uniform1i(coverMaskMRT.uniforms.uMaskTex, 2);
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, rec.edgeA); gl.uniform1i(coverMaskMRT.uniforms.uEdge, 6);
    gl.uniform4f(coverMaskMRT.uniforms.uPolyCol, rgba[0] / 255, rgba[1] / 255, rgba[2] / 255, rgba[3] / 255);
    gl.uniform4f(coverMaskMRT.uniforms.uPolyMeta, cellId, shimmer, under ? 1 : 0, clear ? 1 : 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.inkB, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.metaB, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, rec.edgeB, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [rec.inkA, rec.inkB] = [rec.inkB, rec.inkA];
    [rec.metaA, rec.metaB] = [rec.metaB, rec.metaA];
    [rec.edgeA, rec.edgeB] = [rec.edgeB, rec.edgeA];

    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, null, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);

    // Pass 3: Rebuild clamped [-4*hMin, +4*hMin] SDF in meta.b from the 0.5 mask boundary.
    this._rebuildAtlasSdfGPU(ctx, rec, dom);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._gpuAuthoritative = true;
    if (!clear) this._gpuHasInk = true;
    void evenodd;
  }

  _rebuildAtlasSdfGPU(ctx, rec, dom, passes = 4) {
    const { gl, programs, fbo } = ctx;
    const { initAtlasSdfFromMask, stepAtlasSdfChamfer, stepCellEdgeChamfer } = programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, dom.ax, dom.ay);

    gl.useProgram(initAtlasSdfFromMask.prog);
    this._bindCommonUniforms(ctx, initAtlasSdfFromMask.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(initAtlasSdfFromMask.uniforms.uMeta, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.metaB, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [rec.metaA, rec.metaB] = [rec.metaB, rec.metaA];

    gl.useProgram(stepAtlasSdfChamfer.prog);
    this._bindCommonUniforms(ctx, stepAtlasSdfChamfer.uniforms, dom);
    for (let p = 0; p < passes; p++) {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(stepAtlasSdfChamfer.uniforms.uMeta, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.metaB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.metaA, rec.metaB] = [rec.metaB, rec.metaA];
    }

    gl.useProgram(stepCellEdgeChamfer.prog);
    this._bindCommonUniforms(ctx, stepCellEdgeChamfer.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(stepCellEdgeChamfer.uniforms.uMeta, 0);
    for (let p = 0; p < passes; p++) {
      gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, rec.edgeA); gl.uniform1i(stepCellEdgeChamfer.uniforms.uEdge, 6);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.edgeB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.edgeA, rec.edgeB] = [rec.edgeB, rec.edgeA];
    }
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // Conservatively substeps FVM surfactant (rec.fvmA) by a tool face-flux program with Zalesak positivity.
  _runToolFvmStepLoop(ctx, rec, dom, setupFluxPass, maxStep, minSub = 1) {
    if (!(this._gpuHasInk || this._hasSurfactant()) || !(maxStep > 1e-9)) return;
    const { gl, programs, fbo } = ctx;
    const { fvmOutScaleAndVel, fvmUpdate } = programs;
    const { nx, ny, hx, hy } = dom;
    const hMin = Math.min(hx, hy);
    const nSub = Math.min(Math.max(256, minSub), Math.max(minSub, Math.ceil(maxStep / (0.25 * hMin))));
    const subDt = 1 / nSub;
    const uSpeedCap = (0.45 * hMin) / subDt;

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, nx, ny);
    for (let s = 0; s < nSub; s++) {
      setupFluxPass(uSpeedCap);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fluxX, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.fluxY, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.useProgram(fvmOutScaleAndVel.prog);
      this._bindCommonUniforms(ctx, fvmOutScaleAndVel.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(fvmOutScaleAndVel.uniforms.uFvm, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fluxX); gl.uniform1i(fvmOutScaleAndVel.uniforms.uFluxX, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.fluxY); gl.uniform1i(fvmOutScaleAndVel.uniforms.uFluxY, 2);
      gl.uniform1f(fvmOutScaleAndVel.uniforms.uSubDt, subDt);
      gl.uniform1f(fvmOutScaleAndVel.uniforms.uSpeedCap, uSpeedCap);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.outScale, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.useProgram(fvmUpdate.prog);
      this._bindCommonUniforms(ctx, fvmUpdate.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(fvmUpdate.uniforms.uFvm, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fluxX); gl.uniform1i(fvmUpdate.uniforms.uFluxX, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.fluxY); gl.uniform1i(fvmUpdate.uniforms.uFluxY, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rec.outScale); gl.uniform1i(fvmUpdate.uniforms.uScaleTex, 3);
      gl.uniform1f(fvmUpdate.uniforms.uSubDt, subDt);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fvmB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.fvmA, rec.fvmB] = [rec.fvmB, rec.fvmA];
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  _ensureTileFieldGpuTex(ctx, rec, dom) {
    const offset = dom.offset ?? null;
    const key = `${dom.W}|${dom.H}|${offset ?? 'plain'}`;
    if (rec.tileFieldTex && rec.tileFieldKey === key) {
      return { tex: rec.tileFieldTex, w: rec.tileFieldW, h: rec.tileFieldH };
    }
    const { gl } = ctx;
    if (rec.tileFieldTex) gl.deleteTexture(rec.tileFieldTex);
    const field = this._ensureTileField();
    const w = field.nx + 1;
    const h = field.ny + 1;
    const data = new Float32Array(w * h * 4);
    const n = w * h;
    for (let i = 0; i < n; i++) {
      data[i * 4] = field.cx[i];
      data[i * 4 + 1] = field.cy[i];
    }
    rec.tileFieldTex = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, w, h, data);
    rec.tileFieldKey = key;
    rec.tileFieldW = w;
    rec.tileFieldH = h;
    return { tex: rec.tileFieldTex, w, h };
  }

  _runToolShaderBatchGPU(ctx, rec, dom, mode, items, L = 1, width = 0, usePinScale = false, pinOffset = 0) {
    if (!items.length) return;
    const { gl, programs, fbo } = ctx;
    const { applyToolBatch, toolFvmFluxBatch } = programs;
    const chunk = mode === 0 ? BATCH_MAX : SEG_MAX;
    const hasInk = Boolean(this._gpuHasInk || this._hasSurfactant());
    const useTileField = mode === 0 && dom.tiled;
    const kScale = useTileField ? torusBatchScale(items, dom.W, dom.H) : 1;
    const tf = useTileField ? this._ensureTileFieldGpuTex(ctx, rec, dom) : null;
    const tfTex = tf ? tf.tex : rec.pinBetaTex;
    const tfW = tf ? tf.w : 1;
    const tfH = tf ? tf.h : 1;

    for (let base = 0; base < items.length; base += chunk) {
      const n = Math.min(chunk, items.length - base);
      const arr = new Float32Array(n * 4);
      let maxR = 0;
      let maxInfS = 0;
      let sumS = 0;
      let sumR = 0;
      let maxLen = 0;
      let sumLen = 0;
      for (let k = 0; k < n; k++) {
        const it = items[base + k];
        arr[k * 4] = it[0];
        arr[k * 4 + 1] = it[1];
        const rawVal = Number.isFinite(it[2]) ? it[2] : 0;
        const sEff = (useTileField && !Number.isFinite(it[3]) && rawVal > 0) ? rawVal * kScale : rawVal;
        arr[k * 4 + 2] = sEff;
        arr[k * 4 + 3] = mode === 0 ? (Number.isFinite(it[3]) ? it[3] : -1) : it[3];
        if (mode === 0) {
          const r = Math.sqrt(Math.max(0, sEff));
          if (r > maxR) maxR = r;
          sumR += r;
          if (sEff > 0) sumS += sEff;
          if (!Number.isFinite(it[3]) && sEff > maxInfS) maxInfS = sEff;
        } else {
          const segLen = Math.hypot(arr[k * 4 + 2] - arr[k * 4], arr[k * 4 + 3] - arr[k * 4 + 1]);
          if (segLen > maxLen) maxLen = segLen;
          sumLen += segLen;
        }
      }
      const radialSteps = mode === 0
        ? computeRadialSteps(items.slice(base, base + n), dom.W, dom.H, dom.tiled, kScale, dom.offset)
        : 1;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, dom.mx, dom.my);
      gl.useProgram(applyToolBatch.prog);
      this._bindCommonUniforms(ctx, applyToolBatch.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(applyToolBatch.uniforms.uFlow, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.flowFrozen); gl.uniform1i(applyToolBatch.uniforms.uFlowFrozen, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.pinDragTex); gl.uniform1i(applyToolBatch.uniforms.uPinDrag, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex); gl.uniform1i(applyToolBatch.uniforms.uRawPush, 3);
      gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, tfTex); gl.uniform1i(applyToolBatch.uniforms.uTileField, 4);
      gl.uniform2i(applyToolBatch.uniforms.uTileFieldSize, tfW, tfH);
      gl.uniform1i(applyToolBatch.uniforms.uHasTileField, useTileField ? 1 : 0);
      gl.uniform1i(applyToolBatch.uniforms.uRadialSteps, radialSteps);
      gl.uniform1i(applyToolBatch.uniforms.uHasFrozen, this.frozenCells.size > 0 ? 1 : 0);
      gl.uniform1i(applyToolBatch.uniforms.uMode, mode);
      gl.uniform1i(applyToolBatch.uniforms.uCount, n);
      gl.uniform1i(applyToolBatch.uniforms.uPinBase, pinOffset + base);
      gl.uniform1i(applyToolBatch.uniforms.uUsePinScale, usePinScale ? 1 : 0);
      gl.uniform4fv(applyToolBatch.uniforms.uParamA, arr);
      gl.uniform4f(applyToolBatch.uniforms.uParamB, L, width, 0, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.flowA, rec.flowB] = [rec.flowB, rec.flowA];

      const maxStep = mode === 0
        ? Math.max(maxR, Math.min(sumR, 2 * maxR))
        : Math.max(maxLen, Math.min(sumLen, 2.5 * maxLen));
      if (hasInk && maxStep > 1e-9) {
        this._runToolFvmStepLoop(ctx, rec, dom, (uSpeedCap) => {
          gl.useProgram(toolFvmFluxBatch.prog);
          this._bindCommonUniforms(ctx, toolFvmFluxBatch.uniforms, dom);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(toolFvmFluxBatch.uniforms.uFvm, 0);
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.pinDragTex); gl.uniform1i(toolFvmFluxBatch.uniforms.uPinDrag, 1);
          gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex); gl.uniform1i(toolFvmFluxBatch.uniforms.uRawPush, 2);
          gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, tfTex); gl.uniform1i(toolFvmFluxBatch.uniforms.uTileField, 3);
          gl.uniform2i(toolFvmFluxBatch.uniforms.uTileFieldSize, tfW, tfH);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uHasTileField, useTileField ? 1 : 0);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uRadialSteps, radialSteps);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uMode, mode);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uCount, n);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uPinBase, pinOffset + base);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uUsePinScale, usePinScale ? 1 : 0);
          gl.uniform1f(toolFvmFluxBatch.uniforms.uSpeedCap, uSpeedCap);
          gl.uniform4fv(toolFvmFluxBatch.uniforms.uParamA, arr);
          gl.uniform4f(toolFvmFluxBatch.uniforms.uParamB, L, width, 0, 0);
        }, maxStep, radialSteps);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._flowMoved = true;
    this._movingTicks++;
    this._gpuAuthoritative = true;
  }

  _runRadialAtlasReanchorGPU(ctx, rec, dom, pushes) {
    if (!pushes.length) return;
    const { gl, programs, fbo } = ctx;
    const { reanchorRadialAtlasMRT, toolFvmFluxBatch } = programs;
    const hasInk = Boolean(this._gpuHasInk || this._hasSurfactant());
    const useTileField = dom.tiled;
    const kScale = useTileField ? torusBatchScale(pushes, dom.W, dom.H) : 1;
    const tf = useTileField ? this._ensureTileFieldGpuTex(ctx, rec, dom) : null;
    const tfTex = tf ? tf.tex : rec.pinBetaTex;
    const tfW = tf ? tf.w : 1;
    const tfH = tf ? tf.h : 1;

    for (let base = 0; base < pushes.length; base += BATCH_MAX) {
      const n = Math.min(BATCH_MAX, pushes.length - base);
      const chunkPushes = pushes.slice(base, base + n);
      const arr = new Float32Array(n * 4);
      let maxR = 0;
      let sumR = 0;
      for (let k = 0; k < n; k++) {
        const it = chunkPushes[k];
        arr[k * 4] = it[0];
        arr[k * 4 + 1] = it[1];
        const rawVal = Number.isFinite(it[2]) ? it[2] : 0;
        const sEff = (useTileField && !Number.isFinite(it[3]) && rawVal > 0) ? rawVal * kScale : rawVal;
        arr[k * 4 + 2] = sEff;
        arr[k * 4 + 3] = Number.isFinite(it[3]) ? it[3] : -1;
        const r = Math.sqrt(Math.max(0, sEff));
        if (r > maxR) maxR = r;
        sumR += r;
      }
      const radialSteps = computeRadialSteps(chunkPushes, dom.W, dom.H, dom.tiled, kScale, dom.offset);
      if (n * radialSteps > 192) {
        this._runToolShaderBatchGPU(ctx, rec, dom, 0, chunkPushes);
        this._reanchorAtlasGPU(ctx, rec, dom);
        continue;
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, dom.ax, dom.ay);
      gl.useProgram(reanchorRadialAtlasMRT.prog);
      this._bindCommonUniforms(ctx, reanchorRadialAtlasMRT.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.inkA); gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uInk, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uMeta, 1);
      gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, rec.edgeA); gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uEdge, 6);
      gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, tfTex); gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uTileField, 4);
      gl.uniform2i(reanchorRadialAtlasMRT.uniforms.uTileFieldSize, tfW, tfH);
      gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uHasTileField, useTileField ? 1 : 0);
      gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uRadialSteps, radialSteps);
      gl.uniform1i(reanchorRadialAtlasMRT.uniforms.uCount, n);
      gl.uniform4fv(reanchorRadialAtlasMRT.uniforms.uParamA, arr);

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.inkB, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, rec.metaB, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, rec.edgeB, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.inkA, rec.inkB] = [rec.inkB, rec.inkA];
      [rec.metaA, rec.metaB] = [rec.metaB, rec.metaA];
      [rec.edgeA, rec.edgeB] = [rec.edgeB, rec.edgeA];

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, null, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);

      const maxStep = Math.max(maxR, Math.min(sumR, 2 * maxR));
      if (hasInk && maxStep > 1e-9) {
        this._runToolFvmStepLoop(ctx, rec, dom, (uSpeedCap) => {
          gl.useProgram(toolFvmFluxBatch.prog);
          this._bindCommonUniforms(ctx, toolFvmFluxBatch.uniforms, dom);
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(toolFvmFluxBatch.uniforms.uFvm, 0);
          gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.pinDragTex); gl.uniform1i(toolFvmFluxBatch.uniforms.uPinDrag, 1);
          gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex); gl.uniform1i(toolFvmFluxBatch.uniforms.uRawPush, 2);
          gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, tfTex); gl.uniform1i(toolFvmFluxBatch.uniforms.uTileField, 3);
          gl.uniform2i(toolFvmFluxBatch.uniforms.uTileFieldSize, tfW, tfH);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uHasTileField, useTileField ? 1 : 0);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uRadialSteps, radialSteps);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uMode, 0);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uCount, n);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uPinBase, 0);
          gl.uniform1i(toolFvmFluxBatch.uniforms.uUsePinScale, 0);
          gl.uniform1f(toolFvmFluxBatch.uniforms.uSpeedCap, uSpeedCap);
          gl.uniform4fv(toolFvmFluxBatch.uniforms.uParamA, arr);
          gl.uniform4f(toolFvmFluxBatch.uniforms.uParamB, 1, 0, 0, 0);
        }, maxStep, radialSteps);
      }
      this._reanchorCount = (this._reanchorCount ?? 0) + 1;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    this._gpuAuthoritative = true;
  }

  // ---- Overridden Fluid Hooks (Zero per-frame readPixels on GPU) -----------

  _ensureDomains() {
    const key = this._domainKey();
    if (this._dom && this._dom.key === key) return this._dom;
    if (this._dom && this._gpuAuthoritative) this._syncGpuToCpu();
    const dom = super._ensureDomains();
    this._cpuModified = true;
    return dom;
  }

  reset() {
    super.reset();
    this._gpuAuthoritative = false;
    this._cpuModified = true;
    this._gpuPendingPushCount = 0;
    this._flowChainCount = 0;
    this._rakeTickSegs = [];
    this._gpuRes?.rec?.pinPhaseOps?.fill(null);
  }

  loadState(state) {
    const prevGpuRes = this._gpuRes;
    super.loadState(state);
    this._gpuRes = prevGpuRes ?? { rec: null, airCache: new Map(), combKey: null, combTex: null };
    this._gpuAuthoritative = false;
    this._cpuModified = true;
    this._gpuPendingPushCount = 0;
    this._flowChainCount = 0;
    this._rakeTickSegs = [];
    this._gpuRes?.rec?.pinPhaseOps?.fill(null);
    return this;
  }

  seedVorticity(fn) {
    if (this._gpuAuthoritative) this._syncGpuToCpu();
    super.seedVorticity(fn);
    this._cpuModified = true;
    return this;
  }

  _reanchorAtlas(customInvFn = null, opts = null) {
    const ctx = this.gpu;
    if (!ctx) return super._reanchorAtlas(customInvFn, opts);
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    this._reanchorAtlasGPU(ctx, rec, dom);
  }

  _advectFlowGpuByVelTex(ctx, rec, dom, ux, uy) {
    let maxU = 0;
    for (let i = 0; i < ux.length; i++) {
      const s = Math.hypot(ux[i], uy[i]);
      if (s > maxU) maxU = s;
    }
    if (!(maxU > 1e-9)) return;
    const { gl, programs, fbo } = ctx;
    const buf = this._corrVelBuf?.length === dom.N * 4 ? this._corrVelBuf : (this._corrVelBuf = new Float32Array(dom.N * 4));
    for (let i = 0; i < dom.N; i++) {
      const q = i * 4;
      buf[q] = 0;
      buf[q + 1] = 0;
      buf[q + 2] = ux[i];
      buf[q + 3] = uy[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, rec.velTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dom.nx, dom.ny, gl.RGBA, gl.FLOAT, buf);
    const nSub = Math.min(12, Math.max(1, Math.ceil(maxU / (0.35 * Math.min(dom.hx, dom.hy)))));
    const subDt = 1 / nSub;
    const { advectFlow } = programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, dom.mx, dom.my);
    for (let s = 0; s < nSub; s++) {
      gl.useProgram(advectFlow.prog);
      this._bindCommonUniforms(ctx, advectFlow.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(advectFlow.uniforms.uFlow, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.velTex); gl.uniform1i(advectFlow.uniforms.uVelTex, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowFrozen); gl.uniform1i(advectFlow.uniforms.uFlowFrozen, 2);
      gl.uniform1f(advectFlow.uniforms.uDt, subDt);
      gl.uniform1i(advectFlow.uniforms.uUseBA, 1);
      gl.uniform1i(advectFlow.uniforms.uSmoothVel, 0);
      gl.uniform1i(advectFlow.uniforms.uHasFrozen, this.frozenCells.size > 0 ? 1 : 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      [rec.flowA, rec.flowB] = [rec.flowB, rec.flowA];
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (this._gpuHasInk || this._hasSurfactant()) {
      const { toolFvmFluxVel } = programs;
      this._runToolFvmStepLoop(ctx, rec, dom, (uSpeedCap) => {
        gl.useProgram(toolFvmFluxVel.prog);
        this._bindCommonUniforms(ctx, toolFvmFluxVel.uniforms, dom);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(toolFvmFluxVel.uniforms.uFvm, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.velTex); gl.uniform1i(toolFvmFluxVel.uniforms.uDisp, 1);
        gl.uniform1f(toolFvmFluxVel.uniforms.uSpeedCap, uSpeedCap);
      }, maxU);
    }
  }

  _radialPushBatch(pushes) {
    const ctx = this.gpu;
    if (!ctx) return super._radialPushBatch(pushes);
    if (!pushes.length) return;
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    this._runToolShaderBatchGPU(ctx, rec, dom, 0, pushes);
    if (this.frozenCells.size > 0) {
      const obs = this._ensureObstacleSolver(dom);
      if (obs && obs.m > 0) {
        const sealed = obs.analysis.sealedFluidMask;
        const outsideSources = [];
        const mod = (a, n) => ((a % n) + n) % n;
        const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
        for (const [cx, cy, s] of pushes) {
          const ci = dom.tiled ? mod(Math.floor((cx - dom.x0) / dom.hx), dom.nx) : clamp(Math.floor((cx - dom.x0) / dom.hx), 0, dom.nx - 1);
          const cj = dom.tiled ? mod(Math.floor((cy - dom.y0) / dom.hy), dom.ny) : clamp(Math.floor((cy - dom.y0) / dom.hy), 0, dom.ny - 1);
          const q = dom.tiled ? tileCell(cj, ci, dom.nx, dom.ny, dom.offset) : cj * dom.nx + ci;
          if (!sealed[q] && !obs.analysis.solidMask[q]) outsideSources.push([cx, cy, s]);
        }
        if (outsideSources.length) {
          const corrUx = new Float64Array(dom.N);
          const corrUy = new Float64Array(dom.N);
          computeDropObstacleCorrection({
            obs,
            sources: outsideSources,
            applyGFn: (srcW) => this._solvePoissonField(srcW, dom),
            x0: dom.x0, y0: dom.y0, nx: dom.nx, ny: dom.ny, hx: dom.hx, hy: dom.hy,
            W: dom.W, H: dom.H, tiled: dom.tiled, offset: dom.offset, walled: dom.walled,
            outUx: corrUx, outUy: corrUy,
          });
          this._advectFlowGpuByVelTex(ctx, rec, dom, corrUx, corrUy);
        }
      }
    }
  }

  _advanceRake(op, dt) {
    if (!this.gpu || !this.flowTuning?.jet) return super._advanceRake(op, dt);
    let next;
    if (op.ease > 0) {
      op.elapsed = (op.elapsed ?? 0) + dt;
      next = Math.min(this._easedDistance(op, op.elapsed), op.total);
    } else {
      next = Math.min(op.dist + op.speed * dt, op.total);
    }
    if (op.shear) {
      this._combShear(op, op.dist, next);
      op.dist = next;
      return next >= op.total;
    }
    const moved = next - op.dist;
    if (moved > 0) {
      // GPU jet mode: preserve Commit 1 behavior (un-faded GPU drag + un-capped tine pull/push).
      const dWake = op.width > 0 ? Math.max(op.width, 0.35 * op.D) : Math.min(op.D * 0.3, 4.0);
      const U = moved / dt;
      const Re = (U * dWake) / Math.max(1, this.viscosity);
      const pushScale = this.flowTuning?.push ?? 1;
      const drag = pushScale * (1 + 10 / Math.max(Re, 0.1) ** (2 / 3));
      const sideways = 0.6 * Math.max(0, Math.min(1, (Re - 40) / 200));
      const size = 0.5 * U * U * dWake;
      op.shedPhases ??= op.offs.map(() => this.random() * TAU);

      const segs = [];
      const pieces = op.waveAmp ? Math.max(1, Math.ceil((moved * WEAVE_POINTS) / op.waveLength)) : 1;
      for (let k = 0; k < pieces; k++) {
        const from = op.dist + (moved * k) / pieces;
        const to = op.dist + (moved * (k + 1)) / pieces;
        op.offs.forEach((off, idx) => {
          const [bx, by] = this._rakePoint(op, from, off);
          const [ex, ey] = this._rakePoint(op, to, off);
          segs.push([bx, by, ex, ey]);
          if (k === pieces - 1 && pushScale > 0) {
            const len = Math.hypot(ex - bx, ey - by) || 1;
            const tx = (ex - bx) / len, ty = (ey - by) / len;
            const force = size * drag;
            op.shedPhases[idx] += TAU * 0.2 * (moved / Math.max(0.5, dWake));
            const side = size * sideways * Math.sin(op.shedPhases[idx]);
            this._pushQueue.push([ex, ey, tx * force - ty * side, ty * force + tx * side, dWake]);
            this.flowing = true;
          }
        });
      }
      this._applyTineSegments(segs, op.L, op.width);
    }
    op.dist = next;
    return next >= op.total;
  }

  _assignPinPhaseRowGPU(ctx, rec, op) {
    if (op._pinPhaseRow !== undefined && rec.pinPhaseOps[op._pinPhaseRow] === op) {
      return op._pinPhaseRow;
    }
    const activeSet = new Set(this.active);
    let row = rec.pinPhaseOps.findIndex((o) => !o || !activeSet.has(o));
    if (row < 0) row = 0;
    rec.pinPhaseOps[row] = op;
    op._pinPhaseRow = row;
    const nTeeth = Math.min(PUSH_MAX, op.shedPhases.length);
    const buf = new Float32Array(nTeeth * 4);
    for (let i = 0; i < nTeeth; i++) buf[i * 4] = op.shedPhases[i];
    const { gl } = ctx;
    gl.bindTexture(gl.TEXTURE_2D, rec.pinPhaseA);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, nTeeth, 1, gl.RGBA, gl.FLOAT, buf);
    return row;
  }

  _flushRakeSegmentsGPU(ctx, rec, dom) {
    if (!this._rakeTickSegs?.length) return;
    const allItems = this._rakeTickSegs.splice(0, this._rakeTickSegs.length);
    const { gl, programs, fbo } = ctx;
    const { computePinDrag, updatePinPhase } = programs;
    const pushScale = this.flowTuning?.push ?? 1;
    const opKeyMap = new Map();

    for (const s of allItems) {
      if (!opKeyMap.has(s.opKey)) opKeyMap.set(s.opKey, opKeyMap.size + 1);
      this._assignPinPhaseRowGPU(ctx, rec, s.op);
    }

    for (let chunkOff = 0; chunkOff < allItems.length; chunkOff += PUSH_MAX) {
      const items = allItems.slice(chunkOff, chunkOff + PUSH_MAX);
      const n = items.length;
      const rawBuf = this._rawPushBuf || (this._rawPushBuf = new Float32Array(PUSH_MAX * 4 * 4));
      rawBuf.fill(0);
      const segs = [];
      let estPushSpeed = 0;
      for (let k = 0; k < n; k++) {
        const s = items[k];
        const phRow = s.op._pinPhaseRow ?? 0;
        const tooth = Math.min(PUSH_MAX - 1, s.toothIdx);
        rawBuf[k * 4] = s.bx;
        rawBuf[k * 4 + 1] = s.by;
        rawBuf[k * 4 + 2] = s.ex;
        rawBuf[k * 4 + 3] = s.ey;
        rawBuf[(PUSH_MAX + k) * 4] = s.tx;
        rawBuf[(PUSH_MAX + k) * 4 + 1] = s.ty;
        rawBuf[(PUSH_MAX + k) * 4 + 2] = s.U;
        rawBuf[(PUSH_MAX + k) * 4 + 3] = s.dWake;
        rawBuf[(2 * PUSH_MAX + k) * 4] = s.dtPiece;
        rawBuf[(2 * PUSH_MAX + k) * 4 + 1] = s.L;
        rawBuf[(2 * PUSH_MAX + k) * 4 + 2] = s.width;
        rawBuf[(2 * PUSH_MAX + k) * 4 + 3] = (s.pieceIdx + 0.5) / s.pieces;
        rawBuf[(3 * PUSH_MAX + k) * 4] = opKeyMap.get(s.opKey);
        rawBuf[(3 * PUSH_MAX + k) * 4 + 1] = s.pieceIdx;
        rawBuf[(3 * PUSH_MAX + k) * 4 + 2] = s.pieces;
        rawBuf[(3 * PUSH_MAX + k) * 4 + 3] = phRow * 64 + tooth;
        segs.push([s.bx, s.by, s.ex, s.ey]);
        estPushSpeed = Math.max(estPushSpeed, s.U);
      }

      gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PUSH_MAX, 4, gl.RGBA, gl.FLOAT, rawBuf);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, n, 3);
      gl.useProgram(computePinDrag.prog);
      this._bindCommonUniforms(ctx, computePinDrag.uniforms, dom);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(computePinDrag.uniforms.uVort, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(computePinDrag.uniforms.uFvm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex); gl.uniform1i(computePinDrag.uniforms.uRawPush, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, rec.pinPhaseA); gl.uniform1i(computePinDrag.uniforms.uPinPhase, 3);
      gl.uniform1i(computePinDrag.uniforms.uCount, n);
      gl.uniform1f(computePinDrag.uniforms.uPushScale, pushScale);
      gl.uniform1f(computePinDrag.uniforms.uVisc, this.viscosity);
      gl.uniform1f(computePinDrag.uniforms.uEps, PIN_CAP_EPS);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.pinDragTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (pushScale > 0) {
        gl.viewport(0, 0, PUSH_MAX, PIN_PHASE_ROWS);
        gl.useProgram(updatePinPhase.prog);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.pinPhaseA); gl.uniform1i(updatePinPhase.uniforms.uPinPhase, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.rawPushTex); gl.uniform1i(updatePinPhase.uniforms.uRawPush, 1);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.pinDragTex); gl.uniform1i(updatePinPhase.uniforms.uPinDrag, 2);
        gl.uniform1i(updatePinPhase.uniforms.uCount, n);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.pinPhaseB, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        [rec.pinPhaseA, rec.pinPhaseB] = [rec.pinPhaseB, rec.pinPhaseA];
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      this._runToolShaderBatchGPU(ctx, rec, dom, 1, segs, items[0].L, items[0].width, true, 0);
      if (this.frozenCells.size > 0) {
        const obs = this._ensureObstacleSolver(dom);
        if (obs && obs.m > 0) {
          const { nx, ny, hx, hy, x0, y0, N, tiled, offset, walled } = dom;
          const uxTool = new Float64Array(N);
          const uyTool = new Float64Array(N);
          const corrUx = new Float64Array(N);
          const corrUy = new Float64Array(N);
          const obsSegs = items.map((s) => [s.bx, s.by, s.ex, s.ey, s.L, s.width, 1, 1]);
          for (let j = 0; j < ny; j++) {
            const y = y0 + (j + 0.5) * hy;
            for (let i = 0; i < nx; i++) {
              const x = x0 + (i + 0.5) * hx;
              const [tx, ty] = this._evalTineSegmentsPoint(x, y, obsSegs, items[0].L, items[0].width);
              const q = j * nx + i;
              uxTool[q] = tx - x;
              uyTool[q] = ty - y;
            }
          }
          computeToolCorrection({
            obs, uxTool, uyTool,
            applyGFn: (srcW) => this._solvePoissonField(srcW, dom),
            nx, ny, hx, hy, tiled, offset, walled,
            outUx: corrUx, outUy: corrUy,
          });
          this._advectFlowGpuByVelTex(ctx, rec, dom, corrUx, corrUy);
        }
      }

      if (pushScale > 0) {
        this.flowing = true;
        this.flowAge = 0;
        this.flowSpeed = Math.max(this.flowSpeed, Math.min(400, estPushSpeed));
        this._gpuPendingPushCount = n;
        if (chunkOff + PUSH_MAX < allItems.length) {
          this._stepVorticityGPU(ctx, rec, dom, 0);
        }
      }
    }
  }

  _applyTineSegments(segs, L, width) {
    const ctx = this.gpu;
    if (!ctx) return super._applyTineSegments(segs, L, width);
    if (!segs.length) return;
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    this._runToolShaderBatchGPU(ctx, rec, dom, 1, segs, L, width, false, 0);
    if (this.frozenCells.size > 0) {
      const obs = this._ensureObstacleSolver(dom);
      if (obs && obs.m > 0) {
        const { nx, ny, hx, hy, x0, y0, N, tiled, offset, walled } = dom;
        const uxTool = new Float64Array(N);
        const uyTool = new Float64Array(N);
        const corrUx = new Float64Array(N);
        const corrUy = new Float64Array(N);
        for (let j = 0; j < ny; j++) {
          const y = y0 + (j + 0.5) * hy;
          for (let i = 0; i < nx; i++) {
            const x = x0 + (i + 0.5) * hx;
            const [tx, ty] = this._evalTineSegmentsPoint(x, y, segs, L, width);
            const q = j * nx + i;
            uxTool[q] = tx - x;
            uyTool[q] = ty - y;
          }
        }
        computeToolCorrection({
          obs, uxTool, uyTool,
          applyGFn: (srcW) => this._solvePoissonField(srcW, dom),
          nx, ny, hx, hy, tiled, offset, walled,
          outUx: corrUx, outUy: corrUy,
        });
        this._advectFlowGpuByVelTex(ctx, rec, dom, corrUx, corrUy);
      }
    }
  }

  _hostAtPoint(wx, wy) {
    const ctx = this.gpu;
    if (!ctx || !this._gpuAuthoritative || !this._gpuRes.rec || !this._dom || this._flowChainCount > 0) {
      return super._hostAtPoint(wx, wy);
    }
    const dom = this._dom;
    const rec = this._gpuRes.rec;
    const { gl, fbo } = ctx;
    const { nx, ny, x0, y0, hx, hy, ax, ay, ahx, ahy, tiled, offset } = dom;
    const modPos = (v, m) => ((v % m) + m) % m;
    const clampIdx = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v);

    let ci = tiled ? modPos(Math.round((wx - x0) / hx - 0.5), nx) : clampIdx(Math.round((wx - x0) / hx - 0.5), nx - 1);
    let cj = tiled ? modPos(Math.round((wy - y0) / hy - 0.5), ny) : clampIdx(Math.round((wy - y0) / hy - 0.5), ny - 1);
    if (tiled) {
      const q = tileCell(cj, ci, nx, ny, offset);
      cj = Math.floor(q / nx);
      ci = q - cj * nx;
    }

    const px = this._px1 || (this._px1 = new Float32Array(4));
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.fvmA, 0);
    gl.readPixels(ci, cj, 1, 1, gl.RGBA, gl.FLOAT, px);
    const gInk = px[0];
    const gW = px[1];
    const gClr = px[2];
    const gTot = gInk + gClr;
    const hostGall = gTot > 1e-9 ? gW / gTot : 0;

    let hit = null;
    {
      let sx = wx, sy = wy;
      if (this._flowMoved) {
        const { mx, my, mhx, mhy } = dom;
        let fi = tiled ? modPos(Math.round((wx - x0) / mhx - 0.5), mx) : clampIdx(Math.round((wx - x0) / mhx - 0.5), mx - 1);
        let fj = tiled ? modPos(Math.round((wy - y0) / mhy - 0.5), my) : clampIdx(Math.round((wy - y0) / mhy - 0.5), my - 1);
        if (tiled) {
          const fq = tileCell(fj, fi, mx, my, offset);
          fj = Math.floor(fq / mx);
          fi = fq - fj * mx;
        }
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowA, 0);
        gl.readPixels(fi, fj, 1, 1, gl.RGBA, gl.FLOAT, px);
        sx += px[0];
        sy += px[1];
        if (tiled) [sx, sy] = this._wrapPos(sx, sy);
      }
      let ai = tiled ? modPos(Math.round((sx - x0) / ahx - 0.5), ax) : clampIdx(Math.round((sx - x0) / ahx - 0.5), ax - 1);
      let aj = tiled ? modPos(Math.round((sy - y0) / ahy - 0.5), ay) : clampIdx(Math.round((sy - y0) / ahy - 0.5), ay - 1);
      if (tiled) {
        const aq = tileCell(aj, ai, ax, ay, offset);
        aj = Math.floor(aq / ax);
        ai = aq - aj * ax;
      }
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.metaA, 0);
      gl.readPixels(ai, aj, 1, 1, gl.RGBA, gl.FLOAT, px);
      const rawId = Math.round(px[0]);
      const inkMask = px[3];
      if (inkMask >= 0.2 && rawId !== 0) {
        const cellId = Math.abs(rawId);
        const meta = this._cellMap.get(cellId);
        hit = {
          cellId,
          color: meta?.color ?? null,
          clear: false,
          throwId: meta?.throwId ?? null,
          frozen: rawId < 0,
        };
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { gTot, gInk, gClr, hostGall, hit };
  }

  _hostAtPointsBatchGPU(ctx, rec, dom, batch) {
    const N = batch.length;
    const { gl, programs, fbo } = ctx;
    const { nx, ny, x0, y0, hx, hy, mx, my, mhx, mhy, ax, ay, ahx, ahy, tiled, offset } = dom;
    const modPos = (v, m) => ((v % m) + m) % m;
    const clampIdx = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v);

    const res = this._gpuRes;
    if (res.gatherCap < N) {
      if (res.gatherCoordTex) gl.deleteTexture(res.gatherCoordTex);
      if (res.gatherOutTex) gl.deleteTexture(res.gatherOutTex);
      const cap = Math.max(64, N);
      res.gatherCoordTex = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, cap, 1);
      res.gatherOutTex = makeTex(gl, gl.RGBA32F, gl.RGBA, gl.FLOAT, cap, 2);
      res.gatherCap = cap;
    }

    const wrappedX = new Float64Array(N);
    const wrappedY = new Float64Array(N);
    const coords = new Float32Array(N * 4);
    for (let k = 0; k < N; k++) {
      const [wx, wy] = this._wrapPos(batch[k].x, batch[k].y);
      wrappedX[k] = wx;
      wrappedY[k] = wy;
      let ci = tiled ? modPos(Math.round((wx - x0) / hx - 0.5), nx) : clampIdx(Math.round((wx - x0) / hx - 0.5), nx - 1);
      let cj = tiled ? modPos(Math.round((wy - y0) / hy - 0.5), ny) : clampIdx(Math.round((wy - y0) / hy - 0.5), ny - 1);
      if (tiled) {
        const q = tileCell(cj, ci, nx, ny, offset);
        cj = Math.floor(q / nx);
        ci = q - cj * nx;
      }
      let fi = 0, fj = 0;
      if (this._flowMoved) {
        fi = tiled ? modPos(Math.round((wx - x0) / mhx - 0.5), mx) : clampIdx(Math.round((wx - x0) / mhx - 0.5), mx - 1);
        fj = tiled ? modPos(Math.round((wy - y0) / mhy - 0.5), my) : clampIdx(Math.round((wy - y0) / mhy - 0.5), my - 1);
        if (tiled) {
          const fq = tileCell(fj, fi, mx, my, offset);
          fj = Math.floor(fq / mx);
          fi = fq - fj * mx;
        }
      }
      coords[k * 4] = ci;
      coords[k * 4 + 1] = cj;
      coords[k * 4 + 2] = fi;
      coords[k * 4 + 3] = fj;
    }

    gl.bindTexture(gl.TEXTURE_2D, res.gatherCoordTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, N, 1, gl.RGBA, gl.FLOAT, coords);

    const { gatherHostPhase1, gatherHostPhase2 } = programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, N, 2);
    gl.useProgram(gatherHostPhase1.prog);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, res.gatherCoordTex); gl.uniform1i(gatherHostPhase1.uniforms.uCoords, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(gatherHostPhase1.uniforms.uFvm, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(gatherHostPhase1.uniforms.uFlow, 2);
    gl.uniform1i(gatherHostPhase1.uniforms.uHasFlow, this._flowMoved ? 1 : 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, res.gatherOutTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const buf1 = new Float32Array(N * 2 * 4);
    gl.readPixels(0, 0, N, 2, gl.RGBA, gl.FLOAT, buf1);

    const hosts = new Array(N);
    const metaIdx = [];
    const metaCoords = new Float32Array(N * 4);
    for (let k = 0; k < N; k++) {
      const gInk = buf1[k * 4];
      const gW = buf1[k * 4 + 1];
      const gClr = buf1[k * 4 + 2];
      const gTot = gInk + gClr;
      const hostGall = gTot > 1e-9 ? gW / gTot : 0;
      hosts[k] = { gTot, gInk, gClr, hostGall, hit: null };
      let sx = wrappedX[k], sy = wrappedY[k];
      if (this._flowMoved) {
        const fl = (N + k) * 4;
        sx += buf1[fl];
        sy += buf1[fl + 1];
        if (tiled) [sx, sy] = this._wrapPos(sx, sy);
      }
      let ai = tiled ? modPos(Math.round((sx - x0) / ahx - 0.5), ax) : clampIdx(Math.round((sx - x0) / ahx - 0.5), ax - 1);
      let aj = tiled ? modPos(Math.round((sy - y0) / ahy - 0.5), ay) : clampIdx(Math.round((sy - y0) / ahy - 0.5), ay - 1);
      if (tiled) {
        const aq = tileCell(aj, ai, ax, ay, offset);
        aj = Math.floor(aq / ax);
        ai = aq - aj * ax;
      }
      const m = metaIdx.length;
      metaCoords[m * 4] = ai;
      metaCoords[m * 4 + 1] = aj;
      metaIdx.push(k);
    }

    const M = metaIdx.length;
    if (M > 0) {
      gl.bindTexture(gl.TEXTURE_2D, res.gatherCoordTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, M, 1, gl.RGBA, gl.FLOAT, metaCoords.subarray(0, M * 4));
      gl.viewport(0, 0, M, 1);
      gl.useProgram(gatherHostPhase2.prog);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, res.gatherCoordTex); gl.uniform1i(gatherHostPhase2.uniforms.uCoords, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(gatherHostPhase2.uniforms.uMeta, 1);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, res.gatherOutTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const buf2 = new Float32Array(M * 4);
      gl.readPixels(0, 0, M, 1, gl.RGBA, gl.FLOAT, buf2);
      for (let m = 0; m < M; m++) {
        const rawId = Math.round(buf2[m * 4]);
        const inkMask = buf2[m * 4 + 3];
        if (inkMask >= 0.2 && rawId !== 0) {
          const cellId = Math.abs(rawId);
          const meta = this._cellMap.get(cellId);
          hosts[metaIdx[m]].hit = {
            cellId,
            color: meta?.color ?? null,
            clear: false,
            throwId: meta?.throwId ?? null,
            frozen: rawId < 0,
          };
        }
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return hosts;
  }

  _flushLandingBatch() {
    const ctx = this.gpu;
    if (!ctx) return super._flushLandingBatch();
    if (!this._landingBatch.length) return;
    const batch = this._landingBatch.splice(0, this._landingBatch.length);
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);

    const rec = this._ensureGpuRec(ctx, dom);
    if (this._flowMoved || this._flowChainCount > 0 || this._postOps.length) this._reanchorAtlasGPU(ctx, rec, dom);

    const EMPTY_HOST = { gTot: 0, gInk: 0, gClr: 0, hostGall: 0, hit: null };
    const hosts = !this._gpuHasInk
      ? null
      : (batch.length >= 4 ? this._hostAtPointsBatchGPU(ctx, rec, dom, batch) : null);

    const specs = [];
    for (let i = 0; i < batch.length; i++) {
      const host = !this._gpuHasInk ? EMPTY_HOST : (hosts ? hosts[i] : null);
      const s = this._prepareLandingDrop(batch[i], host);
      if (s) specs.push(s);
    }
    if (!specs.length) return;

    const pushes = [];
    for (const s of specs) {
      if (s.pushHost) {
        const reach = this.tileOn ? Infinity : Math.max(s.rLand * 8, 120);
        pushes.push([s.cx, s.cy, s.rLand * s.rLand, reach]);
      }
    }
    if (pushes.length) {
      const kScale = dom.tiled ? torusBatchScale(pushes, dom.W, dom.H) : 1;
      const steps = computeRadialSteps(pushes, dom.W, dom.H, dom.tiled, kScale, dom.offset);
      const hasPeriodicInf = dom.tiled && pushes.some((p) => !Number.isFinite(p[3]));
      const tileField = hasPeriodicInf ? this._ensureTileField() : null;
      if (dom.tiled || pushes.length > 1) {
        computePushedHoleShapes(pushes, specs, dom.W, dom.H, dom.offset, tileField, kScale, steps, dom.tiled);
      }
      if (this.frozenCells.size === 0) {
        this._runRadialAtlasReanchorGPU(ctx, rec, dom, pushes);
      } else {
        this._radialPushBatch(pushes);
        this._reanchorAtlasGPU(ctx, rec, dom);
      }
    }

    this._stampDropsGPU(ctx, rec, dom, specs);
    let peakPi0 = 0;
    const hPhysMax = Math.max(dom.hx, dom.hy);
    for (const s of specs) {
      const rEff = Math.max(s.rLand, 0.55 * hPhysMax);
      const Q0 = s.massG / (Math.PI * rEff * rEff);
      let pi0 = 0;
      if (this.eosMode === 'linear') {
        pi0 = this.linearAlpha * Math.max(0, Q0 - 1);
      } else if (this.eosMode === 'soft') {
        pi0 = 2.5 * Math.max(0, Math.sqrt(Math.max(0, Q0)) - 1);
      } else {
        const phi = Math.min(0.95, Q0 / this.gammaMax);
        const pEq = 1 / (1 - 1 / this.gammaMax);
        const pRaw = phi <= 0.95 ? Q0 / (1 - phi) : (Q0 / phi) * ((phi - 0.95 * 0.95) / (0.05 * 0.05));
        pi0 = Math.max(0, pRaw - pEq);
      }
      if (pi0 > peakPi0) peakPi0 = pi0;
    }
    const seedSpeed = Math.min(900, Math.max(40, 70 * peakPi0));
    this.flowSpeedM = Math.max(this.flowSpeedM, seedSpeed);
    this._gpuSpeedValid = false;
    this._gpuSpeedCapBinds ??= 0;
    this._marAge = 0;
    this._syncSpeciesSummary();
  }

  _throwHoles(op, s = op.stormont) {
    const ctx = this.gpu;
    if (!ctx) return super._throwHoles(op, s);
    s.thrown = true;
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    const area = Math.max(20, op.targetArea || (op.quantity * 1000) / this.film);
    const r = Math.sqrt(area / Math.PI);
    const t = Math.max(0, Math.min(1, s.turpentine));
    const W_tank = dom.W, H_tank = dom.H;
    const hw = W_tank * 0.5, hh = H_tank * 0.5;
    const tiled = dom.tiled;
    const offset = tiled ? dom.offset : null;
    const tileField = tiled ? this._ensureTileField() : null;
    const hostCellId = op.cellId ?? 0;

    // Polydisperse blue-noise placement (<= BATCH_MAX = 24 so every wave fits in 1 GPU batch).
    const most = Math.min(BATCH_MAX, Math.max(7, Math.round(7 + 17 * t)));
    const maxRad = r * (0.72 + 0.06 * t);
    const spacing = (maxRad * 1.40) / Math.sqrt(most);
    const spots = [];
    for (let tries = 0; tries < most * 40 && spots.length < most; tries++) {
      const a = this.random() * Math.PI * 2;
      const rad = maxRad * Math.sqrt(this.random());
      const px = op.x + rad * Math.cos(a);
      const py = op.y + rad * Math.sin(a);
      if (spots.some(([qx, qy]) => (qx - px) ** 2 + (qy - py) ** 2 < spacing * spacing)) continue;
      spots.push([px, py]);
    }
    if (!spots.length) return;

    const phi = Math.min(0.76, 0.18 + 0.58 * t);
    const tankArea = W_tank * H_tank;
    const maxShare = (tiled || this.wallsOn)
      ? Math.max(0, 0.85 * tankArea - area)
      : Math.max(0.55 * area, 0.90 * tankArea - area);
    const share = Math.min(maxShare, (phi / (1 - phi)) * area);
    if (!(share > 1)) return;

    const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, 1 - this.random()))) * Math.cos(Math.PI * 2 * this.random());
    const weights = spots.map(() => Math.exp(Math.max(-0.65, Math.min(0.65, 0.40 * gauss()))));
    const total = weights.reduce((a, b) => a + b, 0);
    const sqrtW = weights.map((w) => Math.sqrt((w * spots.length) / total));

    // Weighted repulsive relaxation around (op.x, op.y) for organic closed-cell packing.
    const baseSep = (maxRad * 1.75) / Math.sqrt(Math.max(1, spots.length));
    for (let iter = 0; iter < 5; iter++) {
      for (let i = 0; i < spots.length; i++) {
        let fx = 0, fy = 0;
        for (let j = 0; j < spots.length; j++) {
          if (i === j) continue;
          const dx = tiled ? wrapX(spots[i][0] - spots[j][0], spots[i][1] - spots[j][1], W_tank, H_tank, offset) : spots[i][0] - spots[j][0];
          const dy = tiled ? wrapY(spots[i][0] - spots[j][0], spots[i][1] - spots[j][1], W_tank, H_tank, offset) : spots[i][1] - spots[j][1];
          const d = Math.hypot(dx, dy);
          const sep = baseSep * 0.5 * (sqrtW[i] + sqrtW[j]);
          if (d > 1e-6 && d < sep) {
            const push = (0.25 * (sep - d)) / d;
            fx += dx * push;
            fy += dy * push;
          }
        }
        let ox = (tiled ? wrapX(spots[i][0] - op.x, spots[i][1] - op.y, W_tank, H_tank, offset) : spots[i][0] - op.x) + fx;
        let oy = (tiled ? wrapY(spots[i][0] - op.x, spots[i][1] - op.y, W_tank, H_tank, offset) : spots[i][1] - op.y) + fy;
        const dn = Math.hypot(ox, oy);
        const rLim = Math.max(r * 0.3, maxRad - 0.12 * baseSep * sqrtW[i]);
        if (dn > rLim) {
          ox *= rLim / dn;
          oy *= rLim / dn;
        }
        spots[i][0] = op.x + ox;
        spots[i][1] = op.y + oy;
      }
    }

    if (this._flowMoved || this._flowChainCount > 0 || this._postOps.length) this._reanchorAtlasGPU(ctx, rec, dom);

    const hrArr = spots.map((_, i) => Math.sqrt(Math.max(0.65, (share * weights[i]) / total) / Math.PI));
    const pts = spots.map(([x, y]) => this._wrapPos(x, y));

    // Grow cavities in 4 predictive incompressible waves with self-excluded center advection,
    // advancing pts in lockstep with each BATCH_MAX chunk sent to the GPU flow map.
    const WAVES = 4;
    const maxFill = 0.74 + 0.20 * t;
    const waveFill = Math.min(0.95, maxFill + 0.03);
    const sCap = (0.07 * Math.min(W_tank, H_tank)) ** 2;
    const tmp = [0, 0];
    const pushedS = new Float64Array(pts.length);
    for (let w = 0; w < WAVES; w++) {
      let curS = 0, remTotal = 0;
      for (let i = 0; i < pts.length; i++) {
        curS += pushedS[i];
        remTotal += Math.max(0, hrArr[i] * hrArr[i] - pushedS[i]);
      }
      const dsGoal = remTotal / (WAVES - w);
      const expandEst = Math.min(1.28, Math.sqrt((r * r + curS + dsGoal) / Math.max(1, r * r + curS)));
      const rNext = pts.map((_, i) => Math.sqrt(pushedS[i] + Math.max(0, hrArr[i] * hrArr[i] - pushedS[i]) / (WAVES - w)));
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < pts.length; i++) {
          for (let j = i + 1; j < pts.length; j++) {
            const dx = tiled ? wrapX(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][0] - pts[i][0];
            const dy = tiled ? wrapY(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][1] - pts[i][1];
            const d = Math.hypot(dx, dy) * expandEst;
            if (rNext[i] + rNext[j] > waveFill * d) {
              const sc = (waveFill * d) / Math.max(1e-6, rNext[i] + rNext[j]);
              rNext[i] *= sc;
              rNext[j] *= sc;
            }
          }
        }
      }
      const wavePushes = pts.map(([hx, hy], i) => {
        const sW = Math.max(0, rNext[i] * rNext[i] - pushedS[i]);
        pushedS[i] += sW;
        return [hx, hy, sW, tiled ? Infinity : Math.max(rNext[i] * 6, r * 3.5, 100)];
      });
      for (let base = 0; base < wavePushes.length; base += BATCH_MAX) {
        const chunkPushes = wavePushes.slice(base, base + BATCH_MAX);
        const kScale = tiled ? torusBatchScale(chunkPushes, W_tank, H_tank) : 1;
        let sumS = 0;
        for (const p of chunkPushes) {
          if (p[2] > 0) sumS += p[2];
        }
        if (!(sumS > 0)) continue;
        const steps = computeRadialSteps(chunkPushes, W_tank, H_tank, tiled, kScale, offset);
        void sCap;
        const stepFn = makePeriodicRadialStepFn(chunkPushes, W_tank, H_tank, tiled, offset, tileField, kScale, steps);
        this._runToolShaderBatchGPU(ctx, rec, dom, 0, chunkPushes);
        for (let i = 0; i < pts.length; i++) {
          const skip = (i >= base && i < base + chunkPushes.length) ? (i - base) : -1;
          let px = pts[i][0], py = pts[i][1];
          for (let st = 0; st < steps; st++) {
            stepFn(px, py, tmp, skip);
            px = tmp[0]; py = tmp[1];
          }
          if (tiled) [px, py] = this._wrapPos(px, py);
          else if (this.wallsOn) { px = Math.max(-hw + 1, Math.min(hw - 1, px)); py = Math.max(-hh + 1, Math.min(hh - 1, py)); }
          pts[i][0] = px; pts[i][1] = py;
        }
      }
    }
    this._reanchorAtlasGPU(ctx, rec, dom);

    // Post-push Voronoi-safe rStamp with outer-rim clamp and exact ink conservation.
    const minGapFloor = Math.max(1.5, 1.4 * Math.max(dom.ahx, dom.ahy));
    let totalPushedS = 0;
    for (let i = 0; i < pushedS.length; i++) totalPushedS += pushedS[i];
    const rExpanded = Math.sqrt(area / Math.PI + totalPushedS);
    const outerMargin = Math.max(3.5, 0.055 * rExpanded);
    const rStamp = Array.from(pushedS, (sVal) => Math.max(1.0, Math.sqrt(Math.max(0, sVal))));
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const dx = tiled ? wrapX(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][0] - pts[i][0];
          const dy = tiled ? wrapY(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][1] - pts[i][1];
          const d = Math.hypot(dx, dy);
          const minGap = Math.max(minGapFloor, (1 - maxFill) * d);
          const limit = Math.max(1.0, d - minGap);
          if (rStamp[i] + rStamp[j] > limit) {
            const sc = limit / (rStamp[i] + rStamp[j]);
            rStamp[i] *= sc;
            rStamp[j] *= sc;
          }
        }
      }
    }
    for (let i = 0; i < pts.length; i++) {
      const dx = tiled ? wrapX(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][0] - op.x;
      const dy = tiled ? wrapY(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][1] - op.y;
      const distC = Math.hypot(dx, dy);
      rStamp[i] = Math.min(rStamp[i], Math.max(1.0, rExpanded - distC - outerMargin));
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < pts.length; i++) {
        const dxC = tiled ? wrapX(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][0] - op.x;
        const dyC = tiled ? wrapY(pts[i][0] - op.x, pts[i][1] - op.y, W_tank, H_tank, offset) : pts[i][1] - op.y;
        const distC = Math.hypot(dxC, dyC);
        let maxR = Math.min(1.35 * hrArr[i], Math.max(1.0, rExpanded - distC - outerMargin));
        for (let j = 0; j < pts.length; j++) {
          if (i === j) continue;
          const dx = tiled ? wrapX(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][0] - pts[i][0];
          const dy = tiled ? wrapY(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1], W_tank, H_tank, offset) : pts[j][1] - pts[i][1];
          const d = Math.hypot(dx, dy);
          const minGap = Math.max(minGapFloor, (1 - maxFill) * d);
          maxR = Math.min(maxR, Math.max(1.0, d - minGap - rStamp[j]));
        }
        if (maxR > rStamp[i]) rStamp[i] += 0.65 * (maxR - rStamp[i]);
      }
    }
    let rawStampS = 0;
    for (let i = 0; i < rStamp.length; i++) rawStampS += rStamp[i] * rStamp[i];
    if (rawStampS > totalPushedS && rawStampS > 0) {
      const sc = Math.sqrt(totalPushedS / rawStampS);
      for (let i = 0; i < rStamp.length; i++) rStamp[i] *= sc;
    }

    const evapFactor = s.evaporation > 0 ? Math.max(0.40, 1 - HOLES_CLOSE) : 0.95;
    const holeGall = 1.0;
    const holes = [];
    const specs = [];
    for (let i = 0; i < pts.length; i++) {
      const rs = rStamp[i];
      if (rs < 1.5) continue;
      const cx = pts[i][0], cy = pts[i][1];
      const aStamp = Math.PI * rs * rs;
      const mClr = aStamp * evapFactor;
      holes.push({ x: cx, y: cy, area: aStamp, r: rs });
      specs.push({
        cx, cy, rLand: rs, cellId: 0, onlyCellId: hostCellId, rgba: [0, 0, 0, 0],
        shimmer: 0, tauCkpt: 1, clear: true, massInk: 0, massG: mClr * holeGall, massClear: mClr,
      });
    }
    if (specs.length) this._stampDropsGPU(ctx, rec, dom, specs);
    this.marangoniActive = true;
    this.flowSpeedM = Math.max(this.flowSpeedM, 80);
    this._marAge = 0;
    if (s.evaporation > 0 && holes.length) {
      this.pending.push({ kind: 'stormont', holes, evaporation: s.evaporation, elapsed: 0, prev: 0, at: this.time + 0.15 });
      this.pending.sort((a, b) => a.at - b.at);
    }
  }

  // Zero-readPixels GPU composition for arbitrary smooth forward tool maps (stir, vortex, jiggle, wriggle, air, erase — B2).
  _composeToolForward(forwardFn, { skipObstacleCorrection = false } = {}) {
    const ctx = this.gpu;
    if (!ctx) return super._composeToolForward(forwardFn, { skipObstacleCorrection });
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    const { nx, ny, hx, hy, x0, y0, walled, W, H } = dom;
    const hw = W / 2, hh = H / 2;
    const hasObs = !skipObstacleCorrection && this.frozenCells.size > 0;
    const obs = hasObs ? this._ensureObstacleSolver(dom) : null;
    const needCorr = Boolean(obs && obs.m > 0);
    const hasInk = Boolean(this._gpuHasInk || this._hasSurfactant());
    const uxTool = needCorr ? new Float64Array(dom.N) : null;
    const uyTool = needCorr ? new Float64Array(dom.N) : null;
    const buf = this._toolDispBuf?.length === dom.N * 4 ? this._toolDispBuf : (this._toolDispBuf = new Float32Array(dom.N * 4));
    const out = [0, 0];
    let maxStep = 0;
    let maxFwdStep = 0;
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.5) * hy;
      for (let i = 0; i < nx; i++) {
        const x = x0 + (i + 0.5) * hx;
        let fx = 0, fy = 0;
        if (needCorr || hasInk) {
          forwardFn(x, y, out);
          if (needCorr) {
            const qi = j * nx + i;
            uxTool[qi] = out[0] - x;
            uyTool[qi] = out[1] - y;
          }
          if (hasInk) {
            [fx, fy] = this._wrapRel(out[0] - x, out[1] - y);
            const fMag = Math.hypot(fx, fy);
            if (fMag > maxFwdStep) maxFwdStep = fMag;
          }
        }
        let bx = x, by = y;
        for (let it = 0; it < 3; it++) {
          forwardFn(bx, by, out);
          const [ex, ey] = this._wrapRel(out[0] - x, out[1] - y);
          bx -= ex;
          by -= ey;
          if (walled) {
            if (bx < -hw) bx = -hw; else if (bx > hw) bx = hw;
            if (by < -hh) by = -hh; else if (by > hh) by = hh;
          }
        }
        const [rx, ry] = this._wrapRel(bx - x, by - y);
        const q = (j * nx + i) * 4;
        buf[q] = rx;
        buf[q + 1] = ry;
        buf[q + 2] = fx;
        buf[q + 3] = fy;
        const mag = Math.hypot(rx, ry);
        if (mag > maxStep) maxStep = mag;
      }
    }
    const { gl, programs, fbo } = ctx;
    gl.bindTexture(gl.TEXTURE_2D, rec.toolDisp);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, buf);

    const { composeToolDisp, toolFvmFluxVel } = programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, dom.mx, dom.my);
    gl.useProgram(composeToolDisp.prog);
    this._bindCommonUniforms(ctx, composeToolDisp.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(composeToolDisp.uniforms.uFlow, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.toolDisp); gl.uniform1i(composeToolDisp.uniforms.uDisp, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowFrozen); gl.uniform1i(composeToolDisp.uniforms.uFlowFrozen, 2);
    gl.uniform1i(composeToolDisp.uniforms.uHasFrozen, this.frozenCells.size > 0 ? 1 : 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowB, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    [rec.flowA, rec.flowB] = [rec.flowB, rec.flowA];
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (hasInk && maxFwdStep > 1e-9) {
      this._runToolFvmStepLoop(ctx, rec, dom, (uSpeedCap) => {
        gl.useProgram(toolFvmFluxVel.prog);
        this._bindCommonUniforms(ctx, toolFvmFluxVel.uniforms, dom);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(toolFvmFluxVel.uniforms.uFvm, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.toolDisp); gl.uniform1i(toolFvmFluxVel.uniforms.uDisp, 1);
        gl.uniform1f(toolFvmFluxVel.uniforms.uSpeedCap, uSpeedCap);
      }, maxFwdStep);
    }

    if (needCorr) {
      const corrUx = new Float64Array(dom.N);
      const corrUy = new Float64Array(dom.N);
      computeToolCorrection({
        obs, uxTool, uyTool,
        applyGFn: (srcW) => this._solvePoissonField(srcW, dom),
        nx, ny, hx, hy, tiled: dom.tiled, offset: dom.offset, walled,
        outUx: corrUx, outUy: corrUy,
      });
      this._advectFlowGpuByVelTex(ctx, rec, dom, corrUx, corrUy);
    }

    this._flowMoved = true;
    this._movingTicks++;
    this._accumDisp = (this._accumDisp ?? 0) + maxStep;
    this._gpuAuthoritative = true;
  }

  step() {
    const ctx = this.gpu;
    if (!ctx) return super.step();

    const dt = this.dt;
    this._releaseGates();

    while (this.pending.length && this.pending[0].at <= this.time + 1e-9) {
      const op = this.pending.shift();
      if (op.kind === 'openWater') { this.openWaterOn = op.on; continue; }
      if (op.kind === 'coalesce') continue;
      if (op.kind === 'ribbonCut') { this.ribbonCutOn = op.on; continue; }
      if (op.kind === 'separate') {
        this.separateOn = op.on; this.seam = op.seam; this.seamShare = op.share ?? 0.03; this.dirty = true; continue;
      }
      if (op.kind === 'walls' || op.kind === 'tile') {
        if (this._gpuAuthoritative) this._syncGpuToCpu();
        if (op.kind === 'walls') { this.wallsOn = op.on; if (op.on) this.tileOn = false; this._ensureDomains(); }
        else this._applyTile(op);
        this._cpuModified = true;
        continue;
      }
      if (op.kind === 'freeze') {
        this._applyFreeze(op);
        continue;
      }
      if (op.kind === 'lift') {
        if (this._gpuAuthoritative) this._syncGpuToCpu();
        this._liftInk(op);
        this._cpuModified = true;
        continue;
      }
      if (op.kind === 'calm') { this._calmInk(); continue; }
      if (op.kind === 'hearts') { this._startHearts(op); continue; }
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
      if (op.kind === 'paint' || op.kind === 'print') {
        const dom = this._ensureDomains();
        if (this._cpuModified) this._uploadCpuToGpu(ctx);
        const rec = this._ensureGpuRec(ctx, dom);
        if (this._flowMoved || this._flowChainCount > 0 || this._postOps.length) this._reanchorAtlasGPU(ctx, rec, dom);
        const cellId = this.nextCellId++;
        const loops = op.kind === 'paint' ? [Array.from(op.outline)] : op.contours;
        const meta = {
          id: cellId, color: op.color, shimmer: op.shimmer, clear: false,
          gall: 1, throwTime: this.time, x: loops[0]?.[0] ?? 0, y: loops[0]?.[1] ?? 0,
          r: 15, area: 200, xy: new Float64Array(0), n: 0, under: Boolean(op.under), cell: true, passive: true,
        };
        this.cells.push(meta);
        this._cellMap.set(cellId, meta);
        this._stampPolyAtlasGPU(ctx, rec, dom, loops, cellId, parseColorRGBA(op.color), op.shimmer, op.kind === 'print', Boolean(op.under), false);
        this._syncSpeciesSummary();
        continue;
      }
      if (op.kind === 'drop') { op.at = this.time; this.sources.push(op); }
      this.active.push(op);
    }

    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);

    const hadComb = this._postOps.length > 0;
    this.active = this.active.filter((op) => {
      if (op.kind === 'drop') return !this._advanceDrop(op, dt);
      if (op.kind === 'stormont') return !this._advanceStormont(op, dt);
      if (op.kind === 'heartDrop') {
        const [, p1] = this._ramp(op, dt);
        const target = op.area * p1;
        const da = target - op.grown;
        if (da > 0) this._radialPushBatch([[op.x, op.y, da / Math.PI, Infinity]]);
        op.grown = target;
        if (op.elapsed >= op.duration) {
          if (this._flowMoved || this._flowChainCount > 0 || this._postOps.length) this._reanchorAtlasGPU(ctx, rec, dom);
          const cellId = this.nextCellId++;
          const heart = this._buildHeart(op);
          const meta = {
            id: cellId, color: op.color, shimmer: op.shimmer, clear: false, gall: 1,
            throwTime: this.time, x: op.x, y: op.y, r: Math.sqrt(op.area / Math.PI),
            area: op.area, xy: heart.xy, n: heart.n, cell: true, passive: true,
          };
          this.cells.push(meta); this._cellMap.set(cellId, meta); op.cellId = cellId; op.poly = meta;
          this._stampPolyAtlasGPU(ctx, rec, dom, [Array.from(heart.xy.subarray(0, heart.n * 2))], cellId, parseColorRGBA(op.color), op.shimmer, false, false, false);
          this._syncSpeciesSummary();
        }
        return !(op.elapsed >= op.duration);
      }
      if (op.kind === 'shell') return !this._advanceShell(op);
      if (op.kind === 'broom') return !this._placeBroom(op);
      if (op.kind === 'fillDots') return !this._advanceFillDots(op);
      if (op.kind === 'hearts') {
        const [, p] = this._ramp(op, dt);
        if (op.bends && p >= 1) {
          if (this._flowMoved || this._flowChainCount > 0 || this._postOps.length) this._reanchorAtlasGPU(ctx, rec, dom);
          for (const { cell, heart } of op.bends) {
            this._stampDropsGPU(ctx, rec, dom, [{
              cx: cell.x, cy: cell.y, rLand: Math.sqrt(cell.area / Math.PI) * 1.1,
              cellId: 0, rgba: [0, 0, 0, 0], shimmer: 0, tauCkpt: 1, clear: true,
              massInk: 0, massG: 0, massClear: 0,
            }]);
            this._stampPolyAtlasGPU(ctx, rec, dom, [Array.from(heart.xy.subarray(0, heart.n * 2))], cell.id, parseColorRGBA(cell.color), cell.shimmer, false, false, false);
            cell.xy = heart.xy; cell.n = heart.n;
          }
        }
        return !(op.elapsed >= op.duration);
      }
      if (op.kind === 'rake') return !this._advanceRake(op, dt);
      return !this._advanceTimed(op, dt);
    });

    this._flushLandingBatch();
    this._flushFeedBatch();

    if (this._cpuModified) this._uploadCpuToGpu(ctx);

    this._flushRakeSegmentsGPU(ctx, rec, dom);

    const hasActiveComb = this.active.some((op) => op.kind === 'rake' && op.shear);
    if (hadComb && !hasActiveComb && (this.flowing || this.marangoniActive)) {
      this._reanchorAtlasGPU(ctx, rec, dom);
    }

    const runBath = this.flowing || this._vortSeeded || this._pushQueue.length > 0 || this._fedFlow || (this._gpuPendingPushCount ?? 0) > 0;
    const runMar = this.marangoniOn && this.marangoniActive;

    if (runBath) this._stepVorticityGPU(ctx, rec, dom, dt);

    if (!this._gpuDisabled && runMar) {
      this._marAge = (this._marAge ?? 0) + dt;
      // Speed-adaptive GPU substeps: keeps uSpeedCap above physical surge/tool velocities so CFL
      // capping acts as a rare backstop rather than throttling large drops or fast flows.
      const hMin = Math.min(dom.hx, dom.hy);
      const estSpeed = Math.max(this.flowSpeed, 0) + Math.max(this.flowSpeedM, 0);
      const speedSubs = Math.ceil((estSpeed * dt) / (0.20 * hMin));
      const ageSubs = this._marAge < 0.25 ? 6 : this._marAge < 1.5 ? 3 : 1;
      const kEff = (0.48 * Math.PI) / Math.max(hMin, 1e-3);
      const mobPeak = exactMarangoniMobility(kEff, this.bathDepth, this._effectiveEta(), this.KScale);
      const eosStiff = this.eosMode === 'volmer' ? 2.4 : this.eosMode === 'linear' ? Math.max(0.5, 0.25 * this.linearAlpha) : 0.8;
      const diffSubs = Math.ceil(dt * mobPeak * kEff * kEff * eosStiff);
      const subs = Math.min(16, Math.max(ageSubs, speedSubs, diffSubs));
      this._stepFVMAndFlowGPU(ctx, rec, dom, dt, this.flowing, subs);
      if (!this._gpuDisabled && !this._gpuSpeedValid) this.flowSpeedM *= Math.exp(-0.85 * dt);
      if ((this._marAge > 0.25 && this.flowSpeedM < 0.6) || this._marAge > 8.0) {
        this.marangoniActive = false;
        this.flowSpeedM = 0;
      }
    } else if (!this._gpuDisabled && this.flowing && this.flowSpeed > 1e-6) {
      // Advect flow map by pure incompressible bath velocity without running FVM
      const subs = Math.min(8, Math.max(1, Math.ceil((this.flowSpeed * dt) / (0.35 * Math.min(dom.hx, dom.hy)))));
      const subDt = dt / subs;
      const { advectFlow } = ctx.programs;
      const { gl, fbo } = ctx;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, dom.mx, dom.my);
      for (let s = 0; s < subs; s++) {
        gl.useProgram(advectFlow.prog);
        this._bindCommonUniforms(ctx, advectFlow.uniforms, dom);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(advectFlow.uniforms.uFlow, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.vortA); gl.uniform1i(advectFlow.uniforms.uVelTex, 1);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowFrozen); gl.uniform1i(advectFlow.uniforms.uFlowFrozen, 2);
        gl.uniform1f(advectFlow.uniforms.uDt, subDt);
        gl.uniform1i(advectFlow.uniforms.uUseBA, 1);
        gl.uniform1i(advectFlow.uniforms.uSmoothVel, 0);
        gl.uniform1i(advectFlow.uniforms.uHasFrozen, this.frozenCells.size > 0 ? 1 : 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.flowB, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        [rec.flowA, rec.flowB] = [rec.flowB, rec.flowA];
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._flowMoved = true;
      this._movingTicks++;
    }

    if (!this._gpuDisabled && this._flowMoved) {
      // Trigger GPU re-anchoring on estimated macro-scale Jacobian distortion (cumulative shear
      // strain) rather than raw translation distance, so smooth stylus strokes and gentle drifts
      // avoid repeated lossy nearest-texel resamples.
      const shearScaleBath = Math.min(this.width, this.height) * 0.25;
      const shearScaleMar = Math.max(dom.hx, dom.hy) * 10;
      const strainRate = (this.flowSpeed / shearScaleBath) + (this.flowSpeedM / shearScaleMar);
      this._accumDistortion = (this._accumDistortion ?? 0) + strainRate * dt;
      this._accumDisp = (this._accumDisp ?? 0) + (this.flowSpeed + this.flowSpeedM) * dt;
      const stepTexel = Math.min(dom.ahx, dom.ahy);
      if (this._accumDistortion >= 1.8 && this._accumDisp >= 32 * stepTexel && this._movingTicks >= REANCHOR_TICKS) {
        this._archiveFlowEpochGPU(ctx, rec, dom);
      }
    }

    this.tick++;
    this.time += dt;
  }

  // ---- Inspection & Serialization (syncs GPU->CPU ONLY when explicitly invoked) ----

  get vorticity() {
    this._syncGpuToCpu();
    return super.vorticity;
  }
  set vorticity(arr) {
    super.vorticity = arr;
    this._cpuModified = true;
  }

  _applyFreeze(op) {
    const ctx = this.gpu;
    if (!ctx) return super._applyFreeze(op);
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    if (op.action === 'freeze' && (this._flowMoved || this._flowChainCount > 0 || this._postOps.length)) {
      this._reanchorAtlasGPU(ctx, rec, dom);
    }
    if (this._gpuAuthoritative) this._syncGpuToCpu();
    super._applyFreeze(op);
    this._cpuModified = true;
  }

  applyNow() {
    const now = (o) => (o.kind === 'tile' || o.kind === 'freeze' || o.kind === 'separate' || o.kind === 'ribbonCut') && o.at <= this.time;
    const ops = this.pending.filter(now);
    if (!ops.length) return this;
    const hasTile = ops.some((o) => o.kind === 'tile');
    if (hasTile && this._gpuAuthoritative) this._syncGpuToCpu();
    super.applyNow();
    if (hasTile) this._cpuModified = true;
    return this;
  }

  _pickCellIdGPU(ctx, x, y) {
    if (!this.cells.length) return 0;
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(ctx);
    const rec = this._ensureGpuRec(ctx, dom);
    const { gl, fbo, programs } = ctx;
    const { pickCellAt } = programs;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, 1, 1);
    gl.useProgram(pickCellAt.prog);
    this._bindCommonUniforms(ctx, pickCellAt.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(pickCellAt.uniforms.uMeta, 0);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(pickCellAt.uniforms.uFlow, 2);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D_ARRAY, rec.flowChain); gl.uniform1i(pickCellAt.uniforms.uFlowChain, 5);
    gl.uniform1i(pickCellAt.uniforms.uFlowChainLen, this._flowChainCount ?? 0);
    gl.uniform1i(pickCellAt.uniforms.uHasFlow, this._flowMoved ? 1 : 0);
    gl.uniform2f(pickCellAt.uniforms.uPickPos, x, y);
    this._bindCombUniforms(ctx, pickCellAt.uniforms);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.pickTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, rec.pickBuf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.activeTexture(gl.TEXTURE0);
    return rec.pickBuf[1] > 0.5 ? Math.round(rec.pickBuf[0]) : 0;
  }

  saveState() { this._syncGpuToCpu(); return super.saveState(); }
  totalGammaGrid() { this._syncGpuToCpu(); return super.totalGammaGrid(); }
  totalSurfactantMass() { this._syncGpuToCpu(); return super.totalSurfactantMass(); }
  inkMass() { this._syncGpuToCpu(); return super.inkMass(); }
  clearMass() { this._syncGpuToCpu(); return super.clearMass(); }
  evalFlowInverse(x, y, out) { this._syncGpuToCpu(); return super.evalFlowInverse(x, y, out); }
  shapeAt(x, y, opts = {}) {
    const ctx = this.gpu;
    if (!ctx || !this._dom || (!this._gpuAuthoritative && !this._cpuModified)) {
      return super.shapeAt(x, y, opts);
    }
    const rawId = this._pickCellIdGPU(ctx, x, y);
    if (!rawId) return null;
    const isFrozen = rawId < 0;
    if (opts.frozen && !isFrozen) return null;
    const cellId = Math.abs(rawId);
    const meta = this._cellMap.get(cellId) ?? { id: cellId, color: '#000000', shimmer: 0, xy: new Float64Array(0), n: 0 };
    if (isFrozen) meta.frozen = true;
    else delete meta.frozen;
    return [meta];
  }
  shapesAt(x, y, opts = {}) {
    const s = this.shapeAt(x, y, opts);
    return s ? [s] : [];
  }

  drawFrozenOverlay(octx, pxPerMm, opts = {}) {
    const glCtx = this.gpu;
    if (!glCtx) return super.drawFrozenOverlay(octx, pxPerMm, opts);
    const { masked = false, hoverId = 0, hoverUnfreeze = false, dpr = 1 } = opts;
    if (!this._dom || (this.frozenCells.size === 0 && !hoverId)) return true;
    const w = octx.canvas.width;
    const h = octx.canvas.height;
    if (w <= 0 || h <= 0) return true;
    const { gl, canvas, programs } = glCtx;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(glCtx);
    const rec = this._ensureGpuRec(glCtx, dom);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const { frozenOverlay } = programs;
    gl.useProgram(frozenOverlay.prog);
    this._bindCommonUniforms(glCtx, frozenOverlay.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(frozenOverlay.uniforms.uMeta, 0);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(frozenOverlay.uniforms.uFlow, 2);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D_ARRAY, rec.flowChain); gl.uniform1i(frozenOverlay.uniforms.uFlowChain, 5);
    gl.uniform1i(frozenOverlay.uniforms.uFlowChainLen, this._flowChainCount ?? 0);
    gl.uniform1i(frozenOverlay.uniforms.uHasFlow, this._flowMoved ? 1 : 0);
    gl.uniform2f(frozenOverlay.uniforms.uOutSize, w, h);
    gl.uniform1i(frozenOverlay.uniforms.uMasked, masked ? 1 : 0);
    gl.uniform1f(frozenOverlay.uniforms.uHoverId, hoverId || 0);
    gl.uniform1i(frozenOverlay.uniforms.uHoverUnfreeze, hoverUnfreeze ? 1 : 0);
    gl.uniform1f(frozenOverlay.uniforms.uDpr, dpr || 1);
    this._bindCombUniforms(glCtx, frozenOverlay.uniforms);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.activeTexture(gl.TEXTURE0);

    octx.drawImage(canvas, 0, 0, w, h);
    return true;
  }
  cellAreas(step) { this._syncGpuToCpu(); return super.cellAreas(step); }
  cellArea(id, step) { this._syncGpuToCpu(); return super.cellArea(id, step); }
  _markInk(marked, cols, rows, step) {
    if (!this._dom || !this._atlas) return false;
    this._syncGpuToCpu();
    return super._markInk(marked, cols, rows, step);
  }
  toRGBA(scale = null) { this._syncGpuToCpu(); return super.toRGBA(scale); }
  toSVG() { this._syncGpuToCpu(); return super.toSVG(); }
  async printInk(width, height, options = {}, onProgress = () => {}) {
    this._syncGpuToCpu();
    return super.printInk(width, height, options, onProgress);
  }

  // Single-pass Retina GPU display -> blitted directly via ctx.drawImage (ZERO gl.readPixels).
  drawExact(ctx, pxPerMm) {
    if (this.gpu) this.draw(ctx, pxPerMm);
    else super.drawExact(ctx, pxPerMm);
  }

  draw(ctx, pxPerMm) {
    const glCtx = this.gpu;
    if (!glCtx) return super.draw(ctx, pxPerMm);

    const { gl, canvas, programs } = glCtx;
    const w = Math.max(1, Math.round(this.width * pxPerMm));
    const h = Math.max(1, Math.round(this.height * pxPerMm));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const bath = parseColor(this.bath);
    const dom = this._ensureDomains();
    if (this._cpuModified) this._uploadCpuToGpu(glCtx);
    const rec = this._ensureGpuRec(glCtx, dom);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    const { displayRetina } = programs;
    gl.useProgram(displayRetina.prog);
    this._bindCommonUniforms(glCtx, displayRetina.uniforms, dom);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, rec.inkA); gl.uniform1i(displayRetina.uniforms.uInk, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rec.metaA); gl.uniform1i(displayRetina.uniforms.uMeta, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, rec.flowA); gl.uniform1i(displayRetina.uniforms.uFlow, 2);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, rec.fvmA); gl.uniform1i(displayRetina.uniforms.uFvm, 4);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D_ARRAY, rec.flowChain); gl.uniform1i(displayRetina.uniforms.uFlowChain, 5);
    gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, rec.edgeA); gl.uniform1i(displayRetina.uniforms.uEdge, 6);
    gl.uniform1i(displayRetina.uniforms.uFlowChainLen, this._flowChainCount ?? 0);
    gl.uniform2f(displayRetina.uniforms.uOutSize, w, h);
    gl.uniform4f(displayRetina.uniforms.uBathRGBA, bath[0], bath[1], bath[2], bath[3]);
    gl.uniform1i(displayRetina.uniforms.uHasFlow, this._flowMoved ? 1 : 0);
    gl.uniform1i(displayRetina.uniforms.uSeamsDrawn, this.seamsDrawn ? 1 : 0);
    gl.uniform1f(displayRetina.uniforms.uRibbonCut, this.ribbonCutOn !== false ? 0.075 : 0.0);
    gl.uniform1f(displayRetina.uniforms.uSheenPhase, this.sheenPhase ?? 0);
    this._bindCombUniforms(glCtx, displayRetina.uniforms);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);

    ctx.save();
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(canvas, 0, 0, w, h);
    ctx.restore();
  }
}
