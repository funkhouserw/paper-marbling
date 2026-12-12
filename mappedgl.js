// Compatibility shim: MappedGL is unified in FluidGL (fluidgl.js).
export {
  FluidGL as MappedGL,
  FLUID_GL_VERT as MAPPED_GL_VERT,
  FLUID_GL_HEAD as MAPPED_GL_HEAD,
  FLUID_GL_SHADERS as MAPPED_GL_SHADERS,
  parseColor,
  hermite1D,
  FILM_ALPHA,
  SMALL_PUSH,
} from './fluidgl.js';
