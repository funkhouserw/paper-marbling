// MappedGL: WebGL2 RGBA32F / RG32F GPU-accelerated characteristic-map flow for Mapped.
// Uses explicit texelFetch wrapCell lattice indexing for straight, brick, and halfDrop
// periodicity (never bare hardware GL_REPEAT), monotone clamped cubic-Hermite interpolation,
// and 2-stage implicit midpoint backward integration. Falls back seamlessly to Mapped's
// Float64 CPU path whenever WebGL2 + EXT_color_buffer_float are unavailable or noGpu is set.

import { Mapped, parseColor, hermite1D, FILM_ALPHA, SMALL_PUSH } from './mapped.js';

export { parseColor, hermite1D, FILM_ALPHA, SMALL_PUSH };

const VERT = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform ivec2 uGridSize;
uniform vec2 uTankSize;
uniform vec2 uCellSize;
uniform int uTileMode; // 0 = open/clamp, 1 = straight, 2 = brick, 3 = halfDrop
out vec4 outColor;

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

float hermiteSlope0(float f0, float f1, float f2, float f3) {
  float d0 = f1 - f0;
  float d1 = f2 - f1;
  if (d0 == 0.0 || d1 == 0.0) return 0.0;
  float m0 = 0.5 * (f2 - f0);
  float cap = 3.0 * max(abs(d0), abs(d1));
  return abs(m0) <= cap ? m0 : sign(m0) * cap;
}

float hermiteSlope1(float f0, float f1, float f2, float f3) {
  float d1 = f2 - f1;
  float d2 = f3 - f2;
  if (d1 == 0.0 || d2 == 0.0) return 0.0;
  float m1 = 0.5 * (f3 - f1);
  float cap = 3.0 * max(abs(d1), abs(d2));
  return abs(m1) <= cap ? m1 : sign(m1) * cap;
}

vec2 hermite1D2(vec2 f0, vec2 f1, vec2 f2, vec2 f3, float t) {
  vec2 m0 = vec2(hermiteSlope0(f0.x, f1.x, f2.x, f3.x), hermiteSlope0(f0.y, f1.y, f2.y, f3.y));
  vec2 m1 = vec2(hermiteSlope1(f0.x, f1.x, f2.x, f3.x), hermiteSlope1(f0.y, f1.y, f2.y, f3.y));
  float t2 = t * t;
  float t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * f1
       + (t3 - 2.0 * t2 + t) * m0
       + (-2.0 * t3 + 3.0 * t2) * f2
       + (t3 - t2) * m1;
}

vec2 sampleFieldHermite(sampler2D tex, vec2 posMm) {
  vec2 f = (posMm + 0.5 * uTankSize) / uCellSize - 0.5;
  ivec2 b0 = ivec2(floor(f));
  vec2 t = f - vec2(b0);
  vec2 rows[4];
  for (int b = 0; b < 4; b++) {
    int jj = b0.y + b - 1;
    vec2 f0 = texelFetch(tex, wrapCell(ivec2(b0.x - 1, jj), uGridSize, uTileMode), 0).xy;
    vec2 f1 = texelFetch(tex, wrapCell(ivec2(b0.x,     jj), uGridSize, uTileMode), 0).xy;
    vec2 f2 = texelFetch(tex, wrapCell(ivec2(b0.x + 1, jj), uGridSize, uTileMode), 0).xy;
    vec2 f3 = texelFetch(tex, wrapCell(ivec2(b0.x + 2, jj), uGridSize, uTileMode), 0).xy;
    rows[b] = hermite1D2(f0, f1, f2, f3, t.x);
  }
  return hermite1D2(rows[0], rows[1], rows[2], rows[3], t.y);
}
`;

export const MAPPED_GL_SHADERS = {
  // 2-stage implicit midpoint backward step using sampled velocity texture + displacement composition.
  advectGrid: `
    uniform sampler2D uDisp;
    uniform sampler2D uVel;
    uniform float uDt;
    uniform int uHasOld;
    uniform int uWalled;
    uniform float uWallBand;

    vec2 sampleVelWalled(vec2 posMm) {
      vec2 v = sampleFieldHermite(uVel, posMm);
      if (uWalled == 1) {
        vec2 hTank = 0.5 * uTankSize;
        vec2 room = hTank - abs(posMm);
        if (room.x < uWallBand) v.x *= max(0.0, room.x / uWallBand);
        if (room.y < uWallBand) v.y *= max(0.0, room.y / uWallBand);
      }
      return v;
    }

    void main() {
      ivec2 cell = ivec2(gl_FragCoord.xy);
      vec2 pos = -0.5 * uTankSize + (vec2(cell) + 0.5) * uCellSize;
      vec2 mx = pos;
      for (int it = 0; it < 4; it++) {
        vec2 v = sampleVelWalled(mx);
        mx = pos - 0.5 * uDt * v;
      }
      vec2 x0 = 2.0 * mx - pos;
      vec2 disp = x0 - pos;
      if (uHasOld == 1) {
        disp += sampleFieldHermite(uDisp, x0);
      }
      outColor = vec4(disp, 0.0, 1.0);
    }
  `,
};

export { VERT as MAPPED_GL_VERT, HEAD as MAPPED_GL_HEAD };

let sharedCtx;
function getWebGLContext() {
  if (sharedCtx !== undefined) return sharedCtx;
  sharedCtx = null;
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    });
    if (!gl || !gl.getExtension('EXT_color_buffer_float')) return null;

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(`MappedGL shader error: ${gl.getShaderInfoLog(sh)}`);
      }
      return sh;
    };

    const vert = compile(gl.VERTEX_SHADER, VERT);
    const programs = {};
    for (const [name, src] of Object.entries(MAPPED_GL_SHADERS)) {
      const prog = gl.createProgram();
      gl.attachShader(prog, vert);
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, HEAD + src));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(`MappedGL link error: ${gl.getProgramInfoLog(prog)}`);
      }
      const uniforms = {};
      const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < count; i++) {
        const info = gl.getActiveUniform(prog, i);
        uniforms[info.name] = gl.getUniformLocation(prog, info.name);
      }
      programs[name] = { prog, uniforms };
    }

    gl.bindVertexArray(gl.createVertexArray());
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    sharedCtx = {
      gl,
      canvas,
      programs,
      fbo: gl.createFramebuffer(),
      sets: new Map(),
      scratch: new Map(),
    };
  } catch {
    sharedCtx = null;
  }
  return sharedCtx;
}

function makeFloatTex(gl, nx, ny) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  // Clamp at edge as extra guard; shader uses explicit texelFetch + wrapCell.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, nx, ny, 0, gl.RGBA, gl.FLOAT, null);
  return tex;
}

export class MappedGL extends Mapped {
  constructor(options = {}) {
    super(options);
    this._gpuEpochs = new WeakMap();
    this._glReadBuf = null;
    this._glUploadBuf = null;
  }

  get gpu() {
    if (this.noGpu) return null;
    return getWebGLContext();
  }

  _tileModeInt() {
    if (!this.tileOn) return 0;
    if (this.tileOffset === 'brick') return 2;
    if (this.tileOffset === 'halfDrop') return 3;
    return 1;
  }

  _getGpuEpoch(ctx, e) {
    let rec = this._gpuEpochs.get(e);
    if (rec && rec.nx === e.nx && rec.ny === e.ny) return rec;
    const { gl } = ctx;
    if (rec) {
      gl.deleteTexture(rec.texA);
      gl.deleteTexture(rec.texB);
    }
    rec = {
      nx: e.nx,
      ny: e.ny,
      texA: makeFloatTex(gl, e.nx, e.ny),
      texB: makeFloatTex(gl, e.nx, e.ny),
      velTex: makeFloatTex(gl, e.nx, e.ny),
      dirtyCpu: false,
      dirtyGpu: false,
    };
    this._gpuEpochs.set(e, rec);
    return rec;
  }

  _uploadFieldToTex(ctx, tex, nx, ny, fx, fy) {
    const { gl } = ctx;
    const need = nx * ny * 4;
    if (!this._glUploadBuf || this._glUploadBuf.length !== need) {
      this._glUploadBuf = new Float32Array(need);
    }
    const buf = this._glUploadBuf;
    for (let i = 0, n = nx * ny; i < n; i++) {
      const k = i * 4;
      buf[k] = fx[i];
      buf[k + 1] = fy[i];
      buf[k + 2] = 0;
      buf[k + 3] = 1;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, buf);
  }

  _syncEpochToCpu(e) {
    const ctx = this.gpu;
    if (!ctx || !e) return;
    const rec = this._gpuEpochs.get(e);
    if (!rec || !rec.dirtyCpu) return;
    const { gl, fbo } = ctx;
    const { nx, ny } = e;
    const need = nx * ny * 4;
    if (!this._glReadBuf || this._glReadBuf.length !== need) {
      this._glReadBuf = new Float32Array(need);
    }
    this._ensureGrid(e);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.texA, 0);
    gl.readPixels(0, 0, nx, ny, gl.RGBA, gl.FLOAT, this._glReadBuf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const buf = this._glReadBuf;
    const { ux, uy } = e;
    for (let i = 0, n = nx * ny; i < n; i++) {
      const k = i * 4;
      ux[i] = buf[k];
      uy[i] = buf[k + 1];
    }
    e.bx = null;
    e.by = null;
    rec.dirtyCpu = false;
    rec.dirtyGpu = false;
  }

  _syncAllEpochsToCpu() {
    for (const e of this.epochs) {
      this._syncEpochToCpu(e);
    }
  }

  _sampleGrid(e, x, y, out, useBirth = false) {
    if (!useBirth) this._syncEpochToCpu(e);
    return super._sampleGrid(e, x, y, out, useBirth);
  }

  _checkReanchor(e) {
    this._syncEpochToCpu(e);
    return super._checkReanchor(e);
  }

  saveState() {
    this._syncAllEpochsToCpu();
    return super.saveState();
  }

  evalFlowInverse(x, y, out = [0, 0]) {
    this._syncAllEpochsToCpu();
    return super.evalFlowInverse(x, y, out);
  }

  shapeAt(x, y, opts) {
    this._syncAllEpochsToCpu();
    return super.shapeAt(x, y, opts);
  }

  shapesAt(x, y, opts) {
    this._syncAllEpochsToCpu();
    return super.shapesAt(x, y, opts);
  }

  toRGBA(scale = null) {
    this._syncAllEpochsToCpu();
    return super.toRGBA(scale);
  }

  draw(ctx, pxPerMm) {
    this._syncAllEpochsToCpu();
    return super.draw(ctx, pxPerMm);
  }

  toSVG() {
    this._syncAllEpochsToCpu();
    return super.toSVG();
  }

  async printInk(width, height, options = {}, onProgress = () => {}) {
    this._syncAllEpochsToCpu();
    return super.printInk(width, height, options, onProgress);
  }

  _advectGrid(vel, dt, maxSpeed = 0, bounds = null, toBirthGrid = false) {
    const ctx = this.gpu;
    // Bounded small patches (!tiled && bounds) or birth-grid corrections stay on CPU; global/tiled tool flow runs on GPU.
    if (!ctx || dt === 0 || toBirthGrid || (bounds && !this.tileOn)) {
      if (!toBirthGrid && this.epochs.length > 0) this._syncEpochToCpu(this.epochs.at(-1));
      return super._advectGrid(vel, dt, maxSpeed, bounds, toBirthGrid);
    }

    let e = this.epochs.at(-1);
    if (!e || e.postOps.length > 0) e = this._newEpoch();
    this._ensureGrid(e);

    const { gl, programs, fbo } = ctx;
    const rec = this._getGpuEpoch(ctx, e);
    const { nx, ny, hx, hy } = e;
    const hw = this.width / 2;
    const hh = this.height / 2;
    const steps = Math.max(1, Math.ceil((Math.abs(maxSpeed) * Math.abs(dt)) / (0.4 * Math.min(hx, hy))));
    const h = dt / steps;

    // Sample the smooth velocity field at grid centers and upload to RGBA32F velTex.
    const n = nx * ny;
    const vx = new Float32Array(n);
    const vy = new Float32Array(n);
    const vOut = [0, 0];
    for (let j = 0; j < ny; j++) {
      const y = -hh + (j + 0.5) * hy;
      const row = j * nx;
      for (let i = 0; i < nx; i++) {
        const x = -hw + (i + 0.5) * hx;
        vel(x, y, vOut);
        vx[row + i] = vOut[0];
        vy[row + i] = vOut[1];
      }
    }
    this._uploadFieldToTex(ctx, rec.velTex, nx, ny, vx, vy);

    if (e.hasGrid && !rec.dirtyCpu) {
      this._uploadFieldToTex(ctx, rec.texA, nx, ny, e.ux, e.uy);
    }

    const { prog, uniforms } = programs.advectGrid;
    gl.useProgram(prog);
    gl.viewport(0, 0, nx, ny);
    gl.uniform2i(uniforms.uGridSize, nx, ny);
    gl.uniform2f(uniforms.uTankSize, this.width, this.height);
    gl.uniform2f(uniforms.uCellSize, hx, hy);
    gl.uniform1i(uniforms.uTileMode, this._tileModeInt());
    gl.uniform1f(uniforms.uDt, h);
    gl.uniform1i(uniforms.uWalled, this.wallsOn ? 1 : 0);
    gl.uniform1f(uniforms.uWallBand, Math.min(this.width, this.height) * 0.08);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, rec.velTex);
    gl.uniform1i(uniforms.uVel, 1);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    for (let st = 0; st < steps; st++) {
      gl.uniform1i(uniforms.uHasOld, e.hasGrid ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rec.texA);
      gl.uniform1i(uniforms.uDisp, 0);

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.texB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const tmp = rec.texA;
      rec.texA = rec.texB;
      rec.texB = tmp;
      e.hasGrid = true;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    rec.dirtyCpu = true;
    this._checkReanchor(e);
  }
}
