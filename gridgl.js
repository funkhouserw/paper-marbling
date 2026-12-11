// Compatibility adapter for GridInkGL over GridInk / MappedGL before M6.
// Extends GridInk so controller.js's `Engine.prototype instanceof GridInk` check
// remains intact while delegating GPU advection cleanly to MappedGL's WebGL2 pipeline.

import { GridInk, parseColor, FILM_ALPHA, SMALL_PUSH } from './gridink.js';
import { MappedGL } from './mappedgl.js';

export { MappedGL, parseColor, FILM_ALPHA, SMALL_PUSH };

export class GridInkGL extends GridInk {
  constructor(options = {}) {
    super(options);
    this._gpuEpochs = new WeakMap();
    this._glReadBuf = null;
    this._glUploadBuf = null;
  }

  get gpu() {
    if (this.noGpu || this.method !== 'bimocq') return null;
    return Object.getOwnPropertyDescriptor(MappedGL.prototype, 'gpu').get.call(this);
  }

  _tileModeInt() {
    return MappedGL.prototype._tileModeInt.call(this);
  }

  _getGpuEpoch(ctx, e) {
    return MappedGL.prototype._getGpuEpoch.call(this, ctx, e);
  }

  _uploadFieldToTex(ctx, tex, nx, ny, fx, fy) {
    return MappedGL.prototype._uploadFieldToTex.call(this, ctx, tex, nx, ny, fx, fy);
  }

  _syncEpochToCpu(e) {
    return MappedGL.prototype._syncEpochToCpu.call(this, e);
  }

  _syncAllEpochsToCpu() {
    return MappedGL.prototype._syncAllEpochsToCpu.call(this);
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
    if (!ctx || dt === 0 || toBirthGrid || (bounds && !this.tileOn)) {
      if (!toBirthGrid && this.epochs.length > 0) this._syncEpochToCpu(this.epochs.at(-1));
      return super._advectGrid(vel, dt, maxSpeed, bounds, toBirthGrid);
    }
    return MappedGL.prototype._advectGrid.call(this, vel, dt, maxSpeed, bounds, toBirthGrid);
  }
}
