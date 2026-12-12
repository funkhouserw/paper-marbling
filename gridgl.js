// Compatibility adapter for GridInkGL over GridInk / FluidGL.
import { GridInk, parseColor, FILM_ALPHA, SMALL_PUSH } from './gridink.js';
import { FluidGL } from './fluidgl.js';

export { FluidGL as MappedGL, parseColor, FILM_ALPHA, SMALL_PUSH };

export class GridInkGL extends GridInk {
  get gpu() {
    if (this.noGpu || this.method !== 'bimocq') return null;
    return Object.getOwnPropertyDescriptor(FluidGL.prototype, 'gpu').get.call(this);
  }
}
