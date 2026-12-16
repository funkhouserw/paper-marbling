// What each simulator does, is good for, and gets wrong. How it works and the drop's FAQ both show
// these. A test checks that every simulator has notes.
export const MODEL_NOTES = {
  classic: {
    how: 'The original, accelerated with periodic spatial hashing and curvature-adaptive outlines, descended from pst-marble. Every drop pushes everything around it, water included, by the exact area-preserving formula, and a drop keeps its plain size.',
    good: 'Clean mathematical patterns, stone/vein gall rules, and the sharpest match to the published formulas.',
    limit: 'Drops push at a distance, before they touch anything, which real ink doesn\'t do.',
    deep: [
      {
        title: 'Area-preserving diffeomorphisms & analytical comb shear',
        eq: 'r′ = √(r² + s),   det J = 1     |     comb shear: α λ / (d + λ)',
        body: 'Every drop applies an exact incompressible radial displacement around its centre so total ink area is invariant. Tines pull nearby ink along e^(−d/L) with a matched sideways displacement so strokes never compress the bath, finite-width tines add moving-cylinder dipole flow, and fast dense combs swap tine-by-tine loops for Lu et al.\'s (2012) analytical arch formula.',
      },
      {
        title: 'Dritschel curvature-adaptive outline refinement (_refine)',
        body: 'Outlines live in flat Float64Array buffers paired with reusable Int32Array scratch arrays (no per-tick garbage collection). After each motion, _refine estimates turning angle from neighbouring chords so straight segments stay coarse while high-curvature curls receive dense vertices within the active point budget.',
      },
      {
        title: 'Periodic spatial hashing (_mapNear & tileCell buckets)',
        body: 'Instead of sweeping every vertex against every drop or comb tooth, active tools hash vertices into spatial cells wrapped modulo the periodic tile lattice (including brick and half-drop glide offsets), so local strokes only touch nearby outlines.',
      },
      {
        title: 'Repeating torus Green\'s function FFT table (tile.js)',
        eq: '∇²G_torus = δ − 1/A     (even k_x + k_y modes for brick & half-drop)',
        body: 'On a repeating torus, a growing drop must be balanced by a subtle global contraction because surface area is finite. Marbler subtracts the Gaussian-regularised planar (1/2π) ln r singularity from the periodic Poisson solution and pre-tabulates the smooth residual once per tank by 2D FFT; brick and half-drop repeats enforce glide symmetry directly by keeping only even k_x + k_y modes on a doubled box.',
      },
      {
        title: 'Saturating gall pressure & lazy y-slab ribbon cutting',
        eq: 'Π(g) = g / (g + g₁/₂)     |     cut if width × τ < threshold',
        body: 'Surfactant pressure saturates cleanly with gall concentration (diluted by water in the paint). Cut hairline ink (ribbonCut) uses lazy y-slab segment buckets for O(1) amortised ray-in-polygon checks, testing apparent stretched thickness width × τ so compressed stone veins survive while threads thinner than 0.5 mm are trimmed.',
      },
    ],
  },
  film: {
    how: 'Ink carries pressure and water doesn\'t. Each tick with a growing drop solves one equation on a coarse grid, -div grad p + k² p = s, with a bounded-domain room equilibrium cap for repeating and walled tanks, and moves every outline point by velocity -grad p. On water k is large, so pressure dies within millimetres and films ignore each other until they touch. Close to a drop, the exact radial map takes over so rings stay round.',
    good: 'Filling the canvas with ink that packs together cleanly on open, walled, and repeating tanks. A good default.',
    limit: 'When drops stop feeding, all motion stops: the bath itself never moves.',
    deep: [
      {
        title: 'One-phase screened Hele-Shaw PDE (film.js)',
        eq: '−∇²p + k²p = s,     v = −∇p',
        body: 'Each feeding tick discretises a screened Poisson equation on a 5 mm grid (padded by a 250 mm margin on open tanks so pressure never bounces off page bounds). Bare water gets a strong screening decay length (WATER_REACH = 3.5 mm) so distant islands ignore each other until their fronts meet; ink cells carry k ≈ 0 so pushes propagate across packed sheets, and trapped ink without water room gets soft compliance (INK_GIVE = 500 mm) so old patches thicken up to τ_max = 4.',
      },
      {
        title: 'Geometric multigrid V-cycles (_vCycle)',
        body: 'Iterative smoothers alone need O(N²) passes to carry pressure across a tank of width N. Film runs 3 geometric multigrid V-cycles per tick, restricting residuals onto coarser grids and prolongating corrections back down to 5 mm, giving O(N) solves even when ink covers the whole tank.',
      },
      {
        title: 'Sub-row coverage, near-field blending & room equilibrium',
        body: 'Ink coverage is sampled across 4 scanline sub-rows per grid cell (SUB_ROWS = 4) for smooth stiffness transitions. Near each active drop, the solver blends cleanly into Classic\'s exact radial map so target rings stay circular below grid size, while repeating and walled tanks use a closed-form soft-yielding p = 1/2 equilibrium Π_eq = max(0, √(A_rest / A_tank) − 1) so late drops still open proportionally without hard jamming.',
      },
    ],
  },
  wake: {
    how: 'Film, in a bath that keeps moving. Tools push momentum into a 2D vorticity-streamfunction flow on a coarse grid (padded on open tanks so whorls don\'t bounce off page edges), so ink coasts and curls after a tool stops. Viscosity sets how long that lasts: at 1000 it stops almost at once, and at 5 to 60 ink coasts on for seconds. Busy tanks automatically render thinned outlines in a background worker while exports keep every point.',
    good: 'Whorls, wakes, and anything that should look fluid while staying fast on busy tanks.',
    limit: 'Tine vortex shedding is an artistic heuristic rather than a calibrated fluid benchmark, and very long runs still accumulate many outline vertices.',
    deep: [
      {
        title: '2D Spectral Navier–Stokes in vorticity–streamfunction form',
        eq: '∂ω/∂t + (u · ∇)ω = ν∇²ω − λ₀ω + ∇ × f_tool,     −∇²ψ = ω,     u = (∂ψ/∂y, −∂ψ/∂x)',
        body: 'On a 7 mm grid (padded by FLOW_MARGIN = 250 mm on open tanks), solving for scalar vorticity ω and streamfunction ψ satisfies ∇ · u = 0 automatically without a pressure-projection step. Viscous diffusion + shallow-bed Rayleigh drag λ₀ = max(friction, 2.5 ν / DEPTH²) (DEPTH = 15 mm) integrate analytically in frequency space as exp(−(νλ_k + λ₀)Δt), eliminating diffusive time-step limits at any viscosity.',
      },
      {
        title: 'Makhoul (1980) DST-II + mixed-radix Stockham FFT (dst.js)',
        eq: '7-smooth grid sizes: N = 2ᵃ 3ᵇ 5ᶜ 7ᵈ     (radices 2, 3, 4, 5, 7)',
        body: 'Walled tanks require Discrete Sine Transforms (DST-II) for zero-streamfunction boundaries, while repeating tanks use 2D DFTs. Rather than padding every grid up to a power of 2 (which can nearly quadruple cell count), dst.js builds a zero-bit-reversal Stockham autosort FFT with hand-unrolled radix-2, 3, 4, 5, and 7 butterflies on 7-smooth grid dimensions, and evaluates DST-II in one half-cost real-reordered FFT pass via Makhoul\'s algorithm.',
      },
      {
        title: 'Packed complex single-IFFT solve (_solveTiled) & cached decay',
        eq: 'ẑ = ω̂ + i ψ̂   ⟹   IFFT(ẑ) = (ω_next, ψ)',
        body: 'In repeating mode, spectral decay factors exp(−(νλ_k + λ₀)Δt) are cached per (grid, viscosity, friction, dt) and ψ̂ = ω̂ / λ_k is packed into the imaginary lane alongside ω̂. One inverse 2D FFT returns both the updated vorticity and streamfunction simultaneously, cutting inverse FFT work in half; brick and half-drop tanks reuse tileCell to enforce glide symmetry on the doubled tile.',
      },
      {
        title: 'Branch-free bicubic semi-Lagrangian advection (vortAdvect)',
        body: 'Vorticity is advected backward along velocity streamlines using clamped Catmull–Rom bicubic interpolation so whorls stay crisp without Gibbs ringing. Both vortAdvect and the interior velocity recovery loop u = ∇⊥ψ run completely allocation-free and branch-free across the interior grid, finishing with a single Math.sqrt for peak flow speed.',
      },
      {
        title: 'Adaptive half-resolution coasting & vorticity-floor early-out',
        body: 'While tools are lifted and the bath coasts, viscosity damps high wavenumbers exponentially faster than broad eddies. Wake measures the upper-spectrum energy ratio hiRatio each tick; once high-frequency modes fall below 10⁻⁶ for two ticks, it downsamples onto a half-resolution grid (4× fewer cells), promoting cleanly back to full resolution if a new tool enters — and short-circuiting the PDE altogether once peak speed drops below CALM (0.4 mm/s).',
      },
      {
        title: 'Kármán vortex shedding & OffscreenCanvas worker rendering',
        body: 'Past Reynolds number SHED_AT = 40, fast tines inject alternating transverse impulses at Strouhal number St = 0.2 for organic feathered wakes. Above 4,000 outline vertices, live preview drawing streams thinned polylines (0.5 px while moving, 0.2 px at rest) to drawworker.js on an OffscreenCanvas, keeping UI frames responsive while exports still use every unthinned vertex.',
      },
      {
        title: 'Implicit relative pin drag, screened wide tines & frozen obstacles',
        eq: 'r = 2r₀ / (1 + √(1 + 4k r₀)),   r₀ = max(0, U − u_t)',
        body: 'Drag solves implicitly against relative speed U − u_t and bounds multi-tooth stencil pulls so high push never accelerates the bath past tine speed U (flow({ jet: true }) restores fixed-speed thrust). Wide tines (width > 0) add a 1 − exp(−r/L) screened dipole, and frozen cells impose discrete Neumann no-penetration barriers.',
      },
    ],
  },
  marangoni: {
    how: 'Unifies Helmholtz–Hodge 2D Navier–Stokes bath vorticity (exact spectral viscous diffusion plus Rayleigh floor drag) with exact finite-depth Marangoni surfactant spreading (both lubrication kH << 1 and deep Stokes kH >> 1) in a single WebGL2 FFT + 3-channel positivity-preserving FVM solver. Unlimited palette colours, clear gall water, and freeze masks ride on a high-resolution GPU Ink/SDF Atlas advected by compressible BiMocq² characteristic maps across straight, brick, half-drop, walled, and open domains.',
    good: 'Fluid momentum and curling wakes together with a chosen soft p = 1/2 surfactant spreading law (no jump across mixed boundaries, equilibrium areas proportional to g_i m_i; Volmer also selectable), multi-gall vein opening, zero white interface cracks, smooth round burst dots, and razor-sharp Retina rendering at interactive frame rates.',
    limit: 'Requires WebGL2 with float render targets in the browser for full GPU speed (falls back cleanly to CPU in headless environments); finer Grid cell settings trade memory and GPU budget for tighter small-scale physics fidelity.',
    deep: [
      {
        title: 'Unified Helmholtz–Hodge WebGL2 Stockham 2D FFT pipeline',
        eq: 'u_s = u_inc + u_M,     ∇ · u_inc = 0,     ∇ × u_M = 0',
        body: 'Surface velocity combines solenoidal bath momentum u_inc (vorticity–streamfunction with spectral viscous decay + shallow-bed drag λ₀ = max(flowFriction, π²ν/(4H²)) at H = 20 mm) and potential surfactant flow u_M = −∇φ_M inside one radix-2 Stockham WebGL2 FFT pipeline supporting straight, brick, half-drop glide, walled odd/even mirror, and open-sponge boundaries.',
      },
      {
        title: 'Exact finite-depth Marangoni mobility kernel M(k)',
        eq: 'φ̂_M(k) = M(|k|) Π̂(k),     M(k) = K_scale · (sinh²(kH) − (kH)²) / (η_eff k (sinh(2kH) − 2kH))',
        body: 'Unlike thin-film-only approximations, M(k) bridges shallow lubrication (kH ≪ 1, Barenblatt–Pattle R(t) ~ t^(1/4)) and deep Stokes flow (kH ≫ 1, R(t) ~ t^(1/2)) continuously. A 5th-order Taylor series handles kH < 0.05 and asymptotic 1/(2 η_eff k) handles kH > 15 so float32 hyperbolic functions never lose precision or overflow.',
      },
      {
        title: '3-channel positivity-preserving FVM & soft-yielding p = 1/2 EOS',
        eq: 'Π = 2.5 · max(0, √G_weighted − 1)',
        body: 'Tracks (Γ_ink, G_weighted, Γ_clear) in O(1) memory regardless of how many ink colours exist in the tank. Van Leer MUSCL reconstruction plus symmetric Zalesak outflow limiting keeps Γ ≥ 0 with machine-precision mass conservation and zero Gibbs ringing even at 10× overfill, while the soft-yielding p = 1/2 law gives boundary-neutral equilibrium areas A_i ∝ g_i m_i without hard jamming walls (Volmer and linear modes remain selectable).',
      },
      {
        title: 'BiMocq² characteristic flow map, SDF Ink Atlas & 4-tap RGSS display',
        body: 'High-resolution colour and signed-distance cell boundaries live on an RGBA Ink/SDF Reference Atlas sampled through chained RGBA32F BiMocq² characteristic flow maps (clamped Catmull–Rom + clamped Keys a = −0.53), re-anchoring only when Jacobian shear Frobenius norm exceeds REANCHOR_FROB = 4.0. Display composites Beer–Lambert pigment depth, Plateau-border rims, shimmer, and 4-tap rotated-grid supersampling (RGSS) in one shader pass.',
      },
      {
        title: 'Substepped periodic landing pushes, pin-blob limiter & obstacles',
        body: 'Big drops on repeating tanks substep the periodic torus Green\'s function (scaled by −ln(1 − x) / x so the opened hole matches drop area) with the same step rule across CPU flow maps, GPU flow maps, and conservative GPU FVM tool fluxes across straight, brick, and half-drop repeats. Tines share Wake\'s implicit relative-velocity drag, screened wide-tine dipoles, flow({ jet }) toggle, and discrete Neumann frozen-obstacle barriers.',
      },
      {
        title: 'Async PBO speed readbacks & mobile GPU self-test',
        body: 'Live frames never stall waiting on gl.readPixels: bath stillness and peak velocities stream through a non-blocking PIXEL_PACK_BUFFER ring polled via gl.fenceSync. Stylus pushes upload in a 48×2 data texture (uPushTex) to avoid fragment uniform-loop bugs, and startup verifies FBO/MRT + FFT precision on a 16×16 Taylor–Green test with automatic CPU fallback if a mobile GPU driver misbehaves.',
      },
    ],
  },
};

