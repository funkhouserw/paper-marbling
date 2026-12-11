// Compatibility adapter for GridInk over Mapped (area-preserving characteristic-map flow)
// before M6 switches models.js and controller.js directly to Mapped / MappedGL.
// Keeps GridInk's pre-M6 capability flags and method behaviors intact so existing
// pre-M6 tests and TankController contracts continue to pass unchanged.

import { Mapped, parseColor, hermite1D, FILM_ALPHA, SMALL_PUSH } from './mapped.js';

export { Mapped, parseColor, hermite1D, FILM_ALPHA, SMALL_PUSH };

export class GridInk extends Mapped {
  constructor(options = {}) {
    super(options);
    this.tileOn = true;
    this.tileWanted = true;
    this.method = options.method ?? 'bimocq';
    this.inkDetail = options.inkDetail ?? 3;
  }

  get tileSupported() { return true; }
  get tileOffsetSupported() { return false; }
  get seamSupported() { return false; }
  get seamsDrawn() { return false; }
  get freezeSupported() { return false; }
  get eraseSupported() { return false; }
  get heartsSupported() { return false; }
  get calmSupported() { return false; }
  get flowSupported() { return false; }
  get evenWalls() { return false; }

  // Grid ink exposes an empty outline list externally while rendering from primitives.
  get polys() { return []; }
  set polys(v) { void v; }

  reset() {
    super.reset();
    this.tileOn = true;
    this.tileWanted = true;
  }

  walls() { return this; }

  turn() {
    throw new Error("Grid ink can't be turned: turn the tank at the start, or set repeating off.");
  }

  erase() {
    throw new Error("Grid ink can't erase yet.");
  }

  freeze() {
    throw new Error("This simulator can't freeze ink yet.");
  }

  hearts() {
    throw new Error("This simulator can't find loops to rake yet.");
  }
}
