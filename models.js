// The simulators to choose from. A simulator with its own engine adds an `engine` class here.
import { Film } from './film.js';
import { Wake } from './wake.js';
import { MappedGL } from './mappedgl.js';
import { Marangoni } from './marangoni.js';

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
    id: 'mapped',
    label: 'Mapped Flow',
    title: 'Rigorous area-preserving flow: tracks backward characteristic maps with symplectic integration on CPU or WebGL2, giving zero resampling blur, infinite-resolution exports, and full straight, brick, and half-drop repeats.',
    spreading: false,
    viscosity: 100,
    engine: MappedGL,
  },
  {
    id: 'marangoni',
    label: 'Marangoni Film',
    title: 'Rigorous surfactant PDE: multi-species porous-medium / Volmer surface pressure with sharp spreading fronts, exact mass conservation, rising-gall vein opening, and full straight, brick, and half-drop repeats.',
    spreading: false,
    viscosity: 100,
    engine: Marangoni,
  },
];

export const MODEL_ALIASES = {
  wakefast: 'wake',
  spreading: 'film',
  thinfilm: 'marangoni',
  cells: 'marangoni',
  gridink: 'mapped',
};

export const resolveModel = (id) => MODEL_ALIASES[id] ?? id;
