// MappedGL: WebGL2 RGBA32F / RG32F GPU-accelerated characteristic-map flow for Mapped.
// Uses explicit texelFetch wrapCell lattice indexing for straight, brick, and halfDrop
// periodicity (never bare hardware GL_REPEAT), monotone clamped cubic-Hermite interpolation,
// and 2-stage implicit midpoint backward integration. Falls back seamlessly to Mapped's
// Float64 CPU path whenever WebGL2 + EXT_color_buffer_float are unavailable or noGpu is set.

import { Mapped, parseColor, hermite1D, buildBSpline2D, FILM_ALPHA, SMALL_PUSH } from './mapped.js';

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

vec2 fetchBSplineTap(sampler2D tex, ivec2 c) {
  if (uTileMode > 0) {
    return texelFetch(tex, wrapCell(c, uGridSize, uTileMode), 0).ba;
  }
  int nx = uGridSize.x;
  int ny = uGridSize.y;
  int i = c.x;
  int j = c.y;
  // Linear ghost boundary matching evalOpenBS in mapped.js
  if (j < 0 || j >= ny) {
    int j0 = j < 0 ? 0 : ny - 1;
    int j1 = j < 0 ? 1 : ny - 2;
    float wj = j < 0 ? float(j) : float(ny - 1 - j);
    vec2 a0 = (i < 0)
      ? (1.0 - float(i)) * texelFetch(tex, ivec2(0, j0), 0).ba + float(i) * texelFetch(tex, ivec2(1, j0), 0).ba
      : (i >= nx)
        ? (1.0 + float(i - (nx - 1))) * texelFetch(tex, ivec2(nx - 1, j0), 0).ba - float(i - (nx - 1)) * texelFetch(tex, ivec2(nx - 2, j0), 0).ba
        : texelFetch(tex, ivec2(i, j0), 0).ba;
    vec2 a1 = (i < 0)
      ? (1.0 - float(i)) * texelFetch(tex, ivec2(0, j1), 0).ba + float(i) * texelFetch(tex, ivec2(1, j1), 0).ba
      : (i >= nx)
        ? (1.0 + float(i - (nx - 1))) * texelFetch(tex, ivec2(nx - 1, j1), 0).ba - float(i - (nx - 1)) * texelFetch(tex, ivec2(nx - 2, j1), 0).ba
        : texelFetch(tex, ivec2(i, j1), 0).ba;
    return (1.0 - wj) * a0 + wj * a1;
  }
  if (i < 0) {
    return (1.0 - float(i)) * texelFetch(tex, ivec2(0, j), 0).ba + float(i) * texelFetch(tex, ivec2(1, j), 0).ba;
  }
  if (i >= nx) {
    float d = float(i - (nx - 1));
    return (1.0 + d) * texelFetch(tex, ivec2(nx - 1, j), 0).ba - d * texelFetch(tex, ivec2(nx - 2, j), 0).ba;
  }
  return texelFetch(tex, ivec2(i, j), 0).ba;
}

vec2 sampleFieldBSpline(sampler2D tex, vec2 posMm) {
  vec2 f = (posMm + 0.5 * uTankSize) / uCellSize - 0.5;
  ivec2 b0 = ivec2(floor(f));
  vec2 t = f - vec2(b0);
  vec2 om = 1.0 - t;
  vec2 t2 = t * t;
  vec2 t3 = t2 * t;
  vec4 wx = vec4(
    (om.x * om.x * om.x) / 6.0,
    (3.0 * t3.x - 6.0 * t2.x + 4.0) / 6.0,
    (-3.0 * t3.x + 3.0 * t2.x + 3.0 * t.x + 1.0) / 6.0,
    t3.x / 6.0
  );
  vec4 wy = vec4(
    (om.y * om.y * om.y) / 6.0,
    (3.0 * t3.y - 6.0 * t2.y + 4.0) / 6.0,
    (-3.0 * t3.y + 3.0 * t2.y + 3.0 * t.y + 1.0) / 6.0,
    t3.y / 6.0
  );
  vec2 sum = vec2(0.0);
  for (int b = 0; b < 4; b++) {
    int jj = b0.y + b - 1;
    vec2 r = wx.x * fetchBSplineTap(tex, ivec2(b0.x - 1, jj))
           + wx.y * fetchBSplineTap(tex, ivec2(b0.x,     jj))
           + wx.z * fetchBSplineTap(tex, ivec2(b0.x + 1, jj))
           + wx.w * fetchBSplineTap(tex, ivec2(b0.x + 2, jj));
    float w = (b == 0) ? wy.x : (b == 1) ? wy.y : (b == 2) ? wy.z : wy.w;
    sum += w * r;
  }
  return sum;
}
`;

export const MAPPED_GL_SHADERS = {
  // 1D cubic B-spline Jacobi prefilter pass: solves (c_{k-1} + 4 c_k + c_{k+1}) / 6 = f_k.
  bsplineJacobi: `
    uniform sampler2D uSrc;
    uniform sampler2D uTarget;
    uniform int uAxis;
    uniform int uUseXy;

    vec2 readSrc(ivec2 p) {
      return texelFetch(uSrc, p, 0).xy;
    }

    vec2 readTarget(ivec2 p) {
      vec4 v = texelFetch(uTarget, p, 0);
      return uUseXy == 1 ? v.xy : v.ba;
    }

    void main() {
      ivec2 cell = ivec2(gl_FragCoord.xy);
      vec2 f = readTarget(cell);
      if (uTileMode == 0) {
        if ((uAxis == 0 && (cell.x == 0 || cell.x == uGridSize.x - 1))
         || (uAxis == 1 && (cell.y == 0 || cell.y == uGridSize.y - 1))) {
          outColor = vec4(f, 0.0, 1.0);
          return;
        }
      }
      ivec2 stepVec = uAxis == 0 ? ivec2(1, 0) : ivec2(0, 1);
      ivec2 cL = wrapCell(cell - stepVec, uGridSize, uTileMode);
      ivec2 cR = wrapCell(cell + stepVec, uGridSize, uTileMode);
      vec2 cNew = 1.5 * f - 0.25 * (readSrc(cL) + readSrc(cR));
      outColor = vec4(cNew, 0.0, 1.0);
    }
  `,

  // Packs displacement (.xy) and its cubic B-spline coefficients (.ba) into one RGBA32F texel.
  packDispBS: `
    uniform sampler2D uDisp;
    uniform sampler2D uBS;
    void main() {
      ivec2 cell = ivec2(gl_FragCoord.xy);
      vec2 d = texelFetch(uDisp, cell, 0).xy;
      vec2 b = texelFetch(uBS, cell, 0).xy;
      outColor = vec4(d, b);
    }
  `,

  // 2-stage implicit midpoint backward step using sampled cubic B-spline velocity + displacement composition.
  advectGrid: `
    uniform sampler2D uDisp;
    uniform sampler2D uVel;
    uniform float uDt;
    uniform int uHasOld;
    uniform int uWalled;
    uniform float uWallBand;

    vec2 sampleVelWalled(vec2 posMm) {
      vec2 v = sampleFieldBSpline(uVel, posMm);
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
        disp += sampleFieldBSpline(uDisp, x0);
      }
      outColor = vec4(disp, disp);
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
      gl.deleteTexture(rec.velTex);
      gl.deleteTexture(rec.bTexA);
      gl.deleteTexture(rec.bTexB);
      gl.deleteTexture(rec.bTmp);
    }
    rec = {
      nx: e.nx,
      ny: e.ny,
      texA: makeFloatTex(gl, e.nx, e.ny),
      texB: makeFloatTex(gl, e.nx, e.ny),
      velTex: makeFloatTex(gl, e.nx, e.ny),
      bTexA: makeFloatTex(gl, e.nx, e.ny),
      bTexB: makeFloatTex(gl, e.nx, e.ny),
      bTmp: makeFloatTex(gl, e.nx, e.ny),
      dirtyCpu: false,
      dirtyGpu: false,
    };
    this._gpuEpochs.set(e, rec);
    return rec;
  }

  _uploadFieldToTex(ctx, tex, nx, ny, fx, fy, bx = null, by = null) {
    const { gl } = ctx;
    const need = nx * ny * 4;
    if (!this._glUploadBuf || this._glUploadBuf.length !== need) {
      this._glUploadBuf = new Float32Array(need);
    }
    const buf = this._glUploadBuf;
    const tiled = this.tileOn;
    const offset = tiled ? this.tileOffset : null;
    const cbX = bx ?? buildBSpline2D(fx, nx, ny, tiled, offset);
    const cbY = by ?? buildBSpline2D(fy, nx, ny, tiled, offset);
    for (let i = 0, n = nx * ny; i < n; i++) {
      const k = i * 4;
      buf[k] = fx[i];
      buf[k + 1] = fy[i];
      buf[k + 2] = cbX[i];
      buf[k + 3] = cbY[i];
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.FLOAT, buf);
  }

  _prefilterTexBSplineGPU(ctx, rec, dispTex, outTex, nx, ny) {
    const { gl, programs, fbo } = ctx;
    const tileMode = this._tileModeInt();
    const jac = programs.bsplineJacobi;
    gl.useProgram(jac.prog);
    gl.viewport(0, 0, nx, ny);
    gl.uniform2i(jac.uniforms.uGridSize, nx, ny);
    gl.uniform1i(jac.uniforms.uTileMode, tileMode);

    let src = dispTex;
    let dst = rec.bTexA;
    let alt = rec.bTexB;

    // 1D pass along X
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, dispTex);
    gl.uniform1i(jac.uniforms.uTarget, 1);
    gl.uniform1i(jac.uniforms.uAxis, 0);
    gl.uniform1i(jac.uniforms.uUseXy, 1);
    for (let it = 0; it < 18; it++) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, src);
      gl.uniform1i(jac.uniforms.uSrc, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = dst;
      dst = dst === rec.bTexA ? rec.bTexB : rec.bTexA;
    }

    // Copy intermediate X-prefiltered result into bTmp as target for Y pass
    const pack = programs.packDispBS;
    gl.useProgram(pack.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(pack.uniforms.uDisp, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(pack.uniforms.uBS, 1);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.bTmp, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 1D pass along Y
    gl.useProgram(jac.prog);
    gl.uniform2i(jac.uniforms.uGridSize, nx, ny);
    gl.uniform1i(jac.uniforms.uTileMode, tileMode);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, rec.bTmp);
    gl.uniform1i(jac.uniforms.uTarget, 1);
    gl.uniform1i(jac.uniforms.uAxis, 1);
    gl.uniform1i(jac.uniforms.uUseXy, 1);
    src = rec.bTmp;
    dst = alt;
    for (let it = 0; it < 18; it++) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, src);
      gl.uniform1i(jac.uniforms.uSrc, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = dst;
      dst = dst === rec.bTexA ? rec.bTexB : rec.bTexA;
    }

    // Pack original displacement (.xy) + converged cubic B-spline coeffs (.ba) into outTex
    gl.useProgram(pack.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, dispTex);
    gl.uniform1i(pack.uniforms.uDisp, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(pack.uniforms.uBS, 1);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    void fbo;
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
      this._uploadFieldToTex(ctx, rec.texA, nx, ny, e.ux, e.uy, e.bx, e.by);
    }

    const { prog, uniforms } = programs.advectGrid;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    for (let st = 0; st < steps; st++) {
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

      gl.uniform1i(uniforms.uHasOld, e.hasGrid ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, rec.texA);
      gl.uniform1i(uniforms.uDisp, 0);

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rec.texB, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      this._prefilterTexBSplineGPU(ctx, rec, rec.texB, rec.texA, nx, ny);
      e.hasGrid = true;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    rec.dirtyCpu = true;
    this._checkReanchor(e);
  }
}
