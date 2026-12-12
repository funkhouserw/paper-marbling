// The simulators to choose from. A simulator with its own engine adds an `engine` class here.
import { Film } from './film.js';
import { Wake } from './wake.js';
import { FluidGL } from './fluidgl.js';

export const MODELS = [
  {
    id: 'classic',
    label: 'Classic',
    title: 'The original, accelerated: drops keep a fixed size and each one pushes everything, water included, by exact area-preserving maps.',
    spreading: false,
    viscosity: 100,
  },
  {
    id: 'film',
    label: 'Film',
    title: 'Ink is a film that carries pressure and water is not. Films ignore each other until they touch, then push as one, settling cleanly on repeating tanks.',
    spreading: false,
    viscosity: 100,
    engine: Film,
  },
  {
    id: 'wake',
    label: 'Wake',
    title: 'Film in a bath that keeps moving, with automatic background drawing on busy tanks. Tools leave a flow that lasts longer the thinner the bath is. Try viscosity 5 to 60.',
    spreading: false,
    viscosity: 100,
    engine: Wake,
  },
  {
    id: 'marangoni',
    label: 'Marangoni Fluid',
    title: 'Unified WebGL2 rigorous physics: Helmholtz–Hodge 2D Navier–Stokes bath momentum plus exact finite-depth Marangoni surfactant spreading, O(1) multi-gall conservation, BiMocq² crisp Retina rendering, and straight, brick, half-drop, walled, and open boundaries.',
    spreading: false,
    viscosity: 100,
    engine: FluidGL,
  },
];

export const MODEL_ALIASES = {
  wakefast: 'wake',
  spreading: 'film',
  mapped: 'marangoni',
  gridink: 'marangoni',
  thinfilm: 'marangoni',
  cells: 'marangoni',
};

export const resolveModel = (id) => MODEL_ALIASES[id] ?? id;
