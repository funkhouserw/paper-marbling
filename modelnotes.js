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
  mapped: {
    how: 'Maintains chained backward characteristic maps X = Phi⁻¹_t(x) on a clamped cubic-Hermite grid (even periodic dimensions on straight, brick, and half-drop lattices), integrating divergence-free flows via 2-stage implicit midpoint (|det D Phi⁻¹ - 1| < 10⁻³) while evaluating drop births and comb shears analytically. Material primitives stay in birth coordinates with directional normal-stretch seams, running on WebGL2 with Float64 CPU parity.',
    good: 'Zero resampling blur, reversible swirls, infinite-resolution high-res exports, and long flows that never run out of polygon vertices.',
    limit: 'Uses a finite-resolution flow map grid (Grid cell) for smooth non-analytic flows, so features smaller than a cell rely on analytical operators or finer Grid cell settings.',
  },
  marangoni: {
    how: 'Solves the 2D multi-species surfactant porous-medium / Volmer PDE (McNair et al. 2024/2025), d Gamma_k / dt + div(Gamma_k u) = 0 with single shared surface pressure Pi = (sum g_j Gamma_j) / (1 - Gamma / Gamma_max) and velocity u = -K(Gamma) grad Pi. Positivity-preserving finite volumes with THINC sharp species interfaces conserve mass across straight, brick, and half-drop lattices, coupled to a characteristic color tracer for crisp combed veins.',
    good: 'Physically faithful surfactant spreading (Barenblatt-Pattle R ~ t^(1/4) fronts), bounded equal-pressure stone and vein equilibria, and rising-gall competition without pressure blowup.',
    limit: 'More computationally intensive per tick than Classic on very large grids; lowering Grid cell increases detail at higher cost.',
  },
};
