// What each simulator does, is good for, and gets wrong. How it works and the drop's FAQ both show
// these. A test checks that every simulator has notes.
export const MODEL_NOTES = {
  classic: {
    how: 'The original, accelerated with periodic spatial hashing and curvature-adaptive outlines, descended from pst-marble. Every drop pushes everything around it, water included, by the exact area-preserving formula, and a drop keeps its plain size.',
    good: 'Clean mathematical patterns, stone/vein gall rules, and the sharpest match to the published formulas.',
    limit: 'Drops push at a distance, before they touch anything, which real ink doesn\'t do.',
  },
  film: {
    how: 'Ink carries pressure and water doesn\'t. Each tick with a growing drop solves one equation on a coarse grid, -div grad p + k² p = s, with a bounded-domain room equilibrium cap for repeating and walled tanks, and moves every outline point by velocity -grad p. On water k is large, so pressure dies within millimetres and films ignore each other until they touch. Close to a drop, the exact radial map takes over so rings stay round.',
    good: 'Filling the canvas with ink that packs together cleanly on open, walled, and repeating tanks. A good default.',
    limit: 'When drops stop feeding, all motion stops: the bath itself never moves.',
  },
  wake: {
    how: 'Film, in a bath that keeps moving. Tools push momentum into a 2D vorticity-streamfunction flow on a coarse grid (padded on open tanks so whorls don\'t bounce off page edges), so ink coasts and curls after a tool stops. Viscosity sets how long that lasts: at 1000 it stops almost at once, and at 5 to 60 ink coasts on for seconds. Busy tanks automatically render thinned outlines in a background worker while exports keep every point.',
    good: 'Whorls, wakes, and anything that should look fluid while staying fast on busy tanks.',
    limit: 'Tine vortex shedding is an artistic heuristic rather than a calibrated fluid benchmark, and very long runs still accumulate many outline vertices.',
  },
  marangoni: {
    how: 'Unifies Helmholtz–Hodge 2D Navier–Stokes bath vorticity (exact spectral viscous diffusion plus Rayleigh floor drag) with exact finite-depth Marangoni surfactant spreading (both lubrication kH << 1 and deep Stokes kH >> 1) in a single WebGL2 FFT + 3-channel positivity-preserving FVM solver. Unlimited palette colours, clear gall water, and freeze masks ride on a high-resolution GPU Ink/SDF Atlas advected by compressible BiMocq² characteristic maps across straight, brick, half-drop, walled, and open domains.',
    good: 'Physically rigorous fluid momentum and curling wakes together with Volmer/surfactant spreading, multi-gall vein opening, zero white interface cracks, smooth round burst dots, and razor-sharp Retina rendering at interactive frame rates.',
    limit: 'Requires WebGL2 with float render targets in the browser for full GPU speed (falls back cleanly to CPU in headless environments); finer Grid cell settings trade memory and GPU budget for tighter small-scale physics fidelity.',
  },
};
