// Single source of truth for the Marbler /learn/ v3 Concept Prerequisite DAG.
// Mirrors curriculum-v3/OVERVIEW.md and curriculum-v3/DAG-v3.md (18 pages total, 16 DAG lesson nodes).

export const TIERS = [
  { id: 0, name: 'Tier 0 · Entry Foundations', subtitle: 'Slopes & wave superposition — zero prior physics or coding assumed' },
  { id: 1, name: 'Tier 1 · Fields, Grids & Drop Area', subtitle: 'Flow arrows, neighbour averaging, geometric ink area, and basic time steps' },
  { id: 2, name: 'Tier 2 · Shear, Soap, Pressure & Arrays', subtitle: 'Combs, surface tension, incompressibility, and flat 2D grid lookups' },
  { id: 3, name: 'Tier 3 · Vortices, Depth, Wakes & Projection', subtitle: 'Differential spin, spreading exponents, dispersion wakes, and Poisson solves' },
  { id: 4, name: 'Tier 4 · Ink Tracking Representations', subtitle: 'Color resampling blur vs. auto-refined outlines and backward flow maps' },
  { id: 5, name: 'Tier 5 · Inside Marbler', subtitle: 'Mapping Chapters 01–08 onto Marbler’s real modules and five engineering tradeoffs' },
];

export const PAGES = [
  {
    slug: 'index.html',
    title: '/learn/ Hub & Reading Map',
    layer: 'hub',
    milestone: 0,
    estMinutes: 3,
    summary: 'Five zero-code primers, eight marbling physics chapters, two transferable coding guides, the real-engine tour, and interactive concept map.',
  },
  // Track A: Background Primers (Zero Code)
  {
    slug: 'primer-graphs-and-slopes.html',
    title: 'P1 · Graphs, Slopes & Rates of Change',
    layer: 'primer',
    milestone: 0,
    estMinutes: 6,
    summary: 'Reading steepness across time and space, power-law growth shapes, and shrinking secant windows.',
  },
  {
    slug: 'primer-vectors-and-fields.html',
    title: 'P2 · Vectors & Flow Fields',
    layer: 'primer',
    milestone: 1,
    estMinutes: 6,
    summary: 'Magnitude, direction, arrow fields, combining cross-flows, and why orbiting eyes differ from splitting saddles.',
  },
  {
    slug: 'primer-grids-and-averages.html',
    title: 'P3 · Grids, Neighbours & Averages',
    layer: 'primer',
    milestone: 1,
    estMinutes: 6,
    summary: 'Comparing neighbour difference against weighted smoothing, stable step weights, and pinned-edge settling.',
  },
  {
    slug: 'primer-waves-and-frequencies.html',
    title: 'P4 · Waves, Ripples & Frequencies',
    layer: 'primer',
    milestone: 0,
    estMinutes: 6,
    summary: 'Mode counts, phase shifts, temporal frequency and wave speed, and building localized wave packets.',
  },
  {
    slug: 'primer-pressure-and-incompressibility.html',
    title: 'P5 · Why Water Doesn’t Squish',
    layer: 'primer',
    milestone: 2,
    estMinutes: 6,
    summary: 'Flat-lid box accounting, divergence as net outflow, and how pressure turns a one-way push into return loops.',
  },
  // Track B: Core Marbling Trail (Physics & Math)
  {
    slug: '01-drops-and-conservation.html',
    title: 'Ch. 1 · Dropping Ink & Keeping Area Honest',
    layer: 'trail',
    milestone: 1,
    estMinutes: 7,
    summary: 'Radial push conservation (πr′² = πr² + πR²), ring thinning, nested drops, and polygon resolution drift.',
  },
  {
    slug: '02-rakes-combs-and-reversibility.html',
    title: 'Ch. 2 · Rakes, Combs & The Un-Stirring Trick',
    layer: 'trail',
    milestone: 2,
    estMinutes: 7,
    summary: 'Parallel deck-of-cards shear, nearest-tooth comb arches, conserved area under shear, and reversing thick-bath strokes.',
  },
  {
    slug: '03-swirls-and-vortices.html',
    title: 'Ch. 3 · Swirls, Spin & Where Shear Lives',
    layer: 'trail',
    milestone: 3,
    estMinutes: 8,
    summary: 'Solid-core rotation vs. outer vortex decay, why tangential shear slip r·|ΔΩ| tears ink, and floating-crosshair spin.',
  },
  {
    slug: '04-surfactant-and-marangoni-flow.html',
    title: 'Ch. 4 · Soap Drops & Surfactant Tension',
    layer: 'trail',
    milestone: 2,
    estMinutes: 8,
    summary: 'Surface-tension gradients pulling soapy drops outward, soft q = 1/2 vs. Volmer crowding laws, and balanced rest areas.',
  },
  {
    slug: '05-spreading-laws-and-edges.html',
    title: 'Ch. 5 · Fast Fronts, Slow Relaxation & Bath Depth',
    layer: 'trail',
    milestone: 3,
    estMinutes: 8,
    summary: 'Viscous floor drag vs. deep slow-flow cushions, power-law slopes from linear and soft pressure laws, and intermediate bath depth.',
  },
  {
    slug: '06-capillary-waves-and-wakes.html',
    title: 'Ch. 6 · Tool Wakes & Surface Ripples',
    layer: 'trail',
    milestone: 3,
    estMinutes: 9,
    summary: 'Gravity–capillary dispersion, the 23.1 cm/s speed floor via high-school AM–GM, shallow Froude limits, and deep-water wakes.',
  },
  {
    slug: '07-incompressibility-and-projection.html',
    title: 'Ch. 7 · Stealing Room: Divergence-Free Swirl & Pressure Solve',
    layer: 'trail',
    milestone: 3,
    estMinutes: 8,
    summary: 'Deriving the four-neighbour pressure update, Jacobi propagation vs. fast convergence, and orthogonal swirl/push energy.',
  },
  {
    slug: '08-polygons-vs-flow-maps.html',
    title: 'Ch. 8 · Tracking Ink: Resampling Colors vs. Home Coordinates',
    layer: 'trail',
    milestone: 4,
    estMinutes: 9,
    summary: 'Direct grid paint blur vs. auto-refined outlines vs. backward coordinate flow maps with periodic re-anchoring.',
  },
  // Track C: Code & Engineering Appendix
  {
    slug: 'code-simulation-loop.html',
    title: 'Code 1 · How a Physics Frame Runs on a Canvas',
    layer: 'code',
    milestone: 1,
    estMinutes: 7,
    summary: 'Explicit Euler blow-up, bounded symplectic stepping, fixed-step accumulators, and frame substeps in plain JS.',
  },
  {
    slug: 'code-grids-and-interpolation.html',
    title: 'Code 2 · Sampling Grids, Bilinear Blending & Flat Arrays',
    layer: 'code',
    milestone: 2,
    estMinutes: 7,
    summary: 'Flattening 2D fields into Float32Array memory, edge-safe clamping, pixel-to-center offsets, and bilinear blending.',
  },
  {
    slug: 'marbler-engineering-notes.html',
    title: 'Appendix · Inside Marbler’s Real Engine',
    layer: 'code',
    milestone: 5,
    estMinutes: 10,
    summary: 'Mapping Chapters 01–08 onto Marbler’s real files, five engineering tradeoffs, and walled-tank FFT padding budgets.',
  },
  {
    slug: 'glossary.html',
    title: 'Glossary & Symbol Table',
    layer: 'glossary',
    milestone: 0,
    estMinutes: 4,
    summary: 'Canonical symbols and plain-English definitions across all 16 lessons.',
  },
];

// One node per planned lesson (16 nodes matching DAG-v3.md 1-to-1).
export const NODES = [
  {
    id: 'P1',
    short: 'P1 · Slopes',
    title: 'Graphs, Slopes & Rates of Change',
    tier: 0,
    milestone: 0,
    prereqs: [],
    primaryPage: 'primer-graphs-and-slopes.html',
    appliedPages: [],
    analogy: 'Average vs. instantaneous steepness over time and across space',
  },
  {
    id: 'P4',
    short: 'P4 · Waves',
    title: 'Waves, Ripples & Frequencies',
    tier: 0,
    milestone: 0,
    prereqs: [],
    primaryPage: 'primer-waves-and-frequencies.html',
    appliedPages: [],
    analogy: 'Combining simple waves, phase shifts, frequency f, and speed = λf',
  },
  {
    id: 'P2',
    short: 'P2 · Vectors',
    title: 'Vectors & Flow Fields',
    tier: 1,
    milestone: 1,
    prereqs: ['P1'],
    primaryPage: 'primer-vectors-and-fields.html',
    appliedPages: [],
    analogy: 'Wind arrows on a map: magnitude, direction, eyes, and saddles',
  },
  {
    id: 'P3',
    short: 'P3 · Grids',
    title: 'Grids, Neighbours & Averages',
    tier: 1,
    milestone: 1,
    prereqs: ['P1'],
    primaryPage: 'primer-grids-and-averages.html',
    appliedPages: [],
    analogy: 'Tiles stepping toward their four neighbours and settling to a straight slope',
  },
  {
    id: '01',
    short: 'Ch. 1 · Drops',
    title: 'Dropping Ink & Keeping Area Honest',
    tier: 1,
    milestone: 1,
    prereqs: ['P1'],
    primaryPage: '01-drops-and-conservation.html',
    appliedPages: [],
    analogy: 'Pressing new putty into a sheet preserves every ring’s area',
  },
  {
    id: 'C1',
    short: 'Code 1 · Loop',
    title: 'How a Physics Frame Runs on a Canvas',
    tier: 1,
    milestone: 1,
    prereqs: ['P1'],
    primaryPage: 'code-simulation-loop.html',
    appliedPages: [],
    analogy: 'Fixed-step accumulators, symplectic order, and substeps in plain JS',
  },
  {
    id: 'P5',
    short: 'P5 · Squish',
    title: 'Why Water Doesn’t Squish',
    tier: 2,
    milestone: 2,
    prereqs: ['P2', 'P3'],
    primaryPage: 'primer-pressure-and-incompressibility.html',
    appliedPages: [],
    analogy: 'Flat-lid box accounting forces sideways and return flow',
  },
  {
    id: '02',
    short: 'Ch. 2 · Combs',
    title: 'Rakes, Combs & The Un-Stirring Trick',
    tier: 2,
    milestone: 2,
    prereqs: ['01', 'P2'],
    primaryPage: '02-rakes-combs-and-reversibility.html',
    appliedPages: [],
    analogy: 'Shearing a deck of cards preserves area and reverses cleanly',
  },
  {
    id: '04',
    short: 'Ch. 4 · Soap',
    title: 'Soap Drops & Surfactant Tension',
    tier: 2,
    milestone: 2,
    prereqs: ['01', 'P1', 'P2'],
    primaryPage: '04-surfactant-and-marangoni-flow.html',
    appliedPages: [],
    analogy: 'Clean water pulls harder along the surface until pressures equalize',
  },
  {
    id: 'C2',
    short: 'Code 2 · Bilinear',
    title: 'Sampling Grids, Bilinear Blending & Flat Arrays',
    tier: 2,
    milestone: 2,
    prereqs: ['P2', 'P3', 'C1'],
    primaryPage: 'code-grids-and-interpolation.html',
    appliedPages: [],
    analogy: 'y * width + x array indexing and smooth four-corner weights',
  },
  {
    id: '03',
    short: 'Ch. 3 · Swirls',
    title: 'Swirls, Spin & Where Shear Lives',
    tier: 3,
    milestone: 3,
    prereqs: ['02', 'P2'],
    primaryPage: '03-swirls-and-vortices.html',
    appliedPages: [],
    analogy: 'Tangential slip r·|ΔΩ| tears rings just outside a solid-spin core',
  },
  {
    id: '05',
    short: 'Ch. 5 · Spreading',
    title: 'Fast Fronts, Slow Relaxation & Bath Depth',
    tier: 3,
    milestone: 3,
    prereqs: ['04', 'P1'],
    primaryPage: '05-spreading-laws-and-edges.html',
    appliedPages: [],
    analogy: 'Shallow floor friction vs. deep fluid cushions sets t^α slopes',
  },
  {
    id: '06',
    short: 'Ch. 6 · Wakes',
    title: 'Tool Wakes & Surface Ripples',
    tier: 3,
    milestone: 3,
    prereqs: ['P4', 'P2', '04'],
    primaryPage: '06-capillary-waves-and-wakes.html',
    appliedPages: [],
    analogy: 'Gravity vs. surface tension creates a 23.1 cm/s speed minimum',
  },
  {
    id: '07',
    short: 'Ch. 7 · Projection',
    title: 'Stealing Room: Divergence-Free Swirl & Pressure Solve',
    tier: 3,
    milestone: 3,
    prereqs: ['P5', 'P3'],
    primaryPage: '07-incompressibility-and-projection.html',
    appliedPages: [],
    analogy: 'Iterative neighbour solves remove divergence and leave orthogonal swirl',
  },
  {
    id: '08',
    short: 'Ch. 8 · Flow Maps',
    title: 'Tracking Ink: Resampling Colors vs. Home Coordinates',
    tier: 4,
    milestone: 4,
    prereqs: ['02', '03', 'P2', 'P3'],
    primaryPage: '08-polygons-vs-flow-maps.html',
    appliedPages: [],
    analogy: 'Storing home addresses avoids repeated photocopy color blur',
  },
  {
    id: 'C3',
    short: 'App. · Marbler',
    title: 'Inside Marbler’s Real Engine',
    tier: 5,
    milestone: 5,
    prereqs: ['04', '05', '06', '07', '08', 'C2'],
    primaryPage: 'marbler-engineering-notes.html',
    appliedPages: [],
    analogy: 'Connecting Chapters 01–08 to Marbler’s modules and five tradeoffs',
  },
];

export function buildAdjacency(nodes = NODES) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const children = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    for (const preId of n.prereqs) {
      if (children.has(preId)) children.get(preId).push(n.id);
    }
  }
  return { nodeMap, children };
}

function nodePages(node) {
  return [node.primaryPage, ...(node.appliedPages || [])];
}

export function validateDag(nodes = NODES, pages = PAGES) {
  const errors = [];
  const nodeMap = new Map();
  const pageMap = new Map(pages.map((p) => [p.slug, p]));

  for (const n of nodes) {
    if (nodeMap.has(n.id)) errors.push(`Duplicate node id: ${n.id}`);
    nodeMap.set(n.id, n);
  }

  const pageRefCounts = new Map([...pageMap.keys()].map((s) => [s, 0]));
  for (const n of nodes) {
    if (!n.primaryPage || !pageMap.has(n.primaryPage)) {
      errors.push(`Node ${n.id} has invalid primaryPage: ${n.primaryPage}`);
    } else {
      pageRefCounts.set(n.primaryPage, (pageRefCounts.get(n.primaryPage) || 0) + 1);
    }
    const primaryObj = pageMap.get(n.primaryPage);
    for (const preId of n.prereqs) {
      const pre = nodeMap.get(preId);
      if (!pre) {
        errors.push(`Node ${n.id} references unknown prereq: ${preId}`);
        continue;
      }
      if (pre.tier >= n.tier) errors.push(`Tier ordering violated: ${preId} -> ${n.id}`);
      if (pre.milestone > n.milestone) errors.push(`Milestone ordering violated: ${preId} -> ${n.id}`);
      const prePrimaryObj = pageMap.get(pre.primaryPage);
      if (primaryObj && (primaryObj.layer === 'trail' || primaryObj.layer === 'primer') && prePrimaryObj?.layer === 'code') {
        errors.push(`Zero-code purity violated: ${n.id} -> ${preId}`);
      }
    }
  }

  for (const p of pages) {
    if (p.layer !== 'hub' && p.layer !== 'glossary' && (pageRefCounts.get(p.slug) || 0) === 0) {
      errors.push(`Orphan lesson page: ${p.slug}`);
    }
  }

  const state = new Map();
  const stack = [];
  const visit = (id) => {
    const cur = state.get(id) || 0;
    if (cur === 1) {
      const idx = stack.indexOf(id);
      errors.push(`Cycle detected: ${[...stack.slice(idx), id].join(' -> ')}`);
      return;
    }
    if (cur === 2) return;
    state.set(id, 1);
    stack.push(id);
    const node = nodeMap.get(id);
    if (node) for (const preId of node.prereqs) if (nodeMap.has(preId)) visit(preId);
    stack.pop();
    state.set(id, 2);
  };
  for (const n of nodes) visit(n.id);

  for (const p of pages.filter((x) => x.layer === 'trail')) {
    const curNum = Number(p.slug.slice(0, 2));
    const { trail } = getPageDetours(p.slug, nodes, pages);
    for (const d of trail) {
      if (Number(d.slug.slice(0, 2)) >= curNum) errors.push(`Forward trail spoiler on ${p.slug}: ${d.slug}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function topologicalOrder(nodes = NODES) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const inDeg = new Map(nodes.map((n) => [n.id, 0]));
  const children = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    for (const preId of n.prereqs) {
      if (!nodeMap.has(preId)) continue;
      inDeg.set(n.id, inDeg.get(n.id) + 1);
      children.get(preId).push(n.id);
    }
  }
  const orderIndex = new Map(nodes.map((n, i) => [n.id, i]));
  const ready = nodes.filter((n) => inDeg.get(n.id) === 0).map((n) => n.id);
  const sortReady = () => ready.sort((a, b) => nodeMap.get(a).tier - nodeMap.get(b).tier || orderIndex.get(a) - orderIndex.get(b));
  sortReady();
  const result = [];
  while (ready.length > 0) {
    const id = ready.shift();
    result.push(id);
    for (const childId of children.get(id)) {
      const nextDeg = inDeg.get(childId) - 1;
      inDeg.set(childId, nextDeg);
      if (nextDeg === 0) ready.push(childId);
    }
    sortReady();
  }
  return result;
}

export function getTransitivePrereqs(nodeId, nodes = NODES) {
  const { nodeMap } = buildAdjacency(nodes);
  const visited = new Set();
  const dfs = (id) => {
    const n = nodeMap.get(id);
    if (!n) return;
    for (const preId of n.prereqs) {
      if (!visited.has(preId)) { visited.add(preId); dfs(preId); }
    }
  };
  dfs(nodeId);
  return visited;
}

export function getTransitiveUnlocks(nodeId, nodes = NODES) {
  const { children } = buildAdjacency(nodes);
  const visited = new Set();
  const dfs = (id) => {
    for (const childId of children.get(id) || []) {
      if (!visited.has(childId)) { visited.add(childId); dfs(childId); }
    }
  };
  dfs(nodeId);
  return visited;
}

export function getPageDetours(pageSlug, nodes = NODES, pages = PAGES) {
  const pageMap = new Map(pages.map((p) => [p.slug, p]));
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const activeHere = nodes.filter((n) => n.primaryPage === pageSlug);
  const bySlug = new Map();

  const addTarget = (targetSlug, kind, concept) => {
    if (!targetSlug || targetSlug === pageSlug) return;
    const p = pageMap.get(targetSlug);
    if (!bySlug.has(targetSlug)) {
      bySlug.set(targetSlug, { slug: targetSlug, title: p ? p.title : targetSlug, layer: p ? p.layer : 'unknown', kind, concepts: [] });
    }
    const entry = bySlug.get(targetSlug);
    if (!entry.concepts.some((c) => c.id === concept.id)) {
      entry.concepts.push({ id: concept.id, title: concept.title, short: concept.short, tier: concept.tier });
    }
  };

  for (const n of activeHere) {
    for (const preId of n.prereqs) {
      const pre = nodeMap.get(preId);
      if (pre) addTarget(pre.primaryPage, 'prereq', pre);
    }
  }

  const all = [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  return {
    primer: all.filter((d) => d.layer === 'primer'),
    trail: all.filter((d) => d.layer === 'trail'),
    code: all.filter((d) => d.layer === 'code'),
    all,
  };
}

export function getPageUnlocks(pageSlug, nodes = NODES, pages = PAGES) {
  const pageMap = new Map(pages.map((p) => [p.slug, p]));
  const { nodeMap, children } = buildAdjacency(nodes);
  const ownedHere = nodes.filter((n) => nodePages(n).includes(pageSlug));
  const bySlug = new Map();

  for (const n of ownedHere) {
    for (const childId of children.get(n.id) || []) {
      const child = nodeMap.get(childId);
      if (!child) continue;
      for (const targetSlug of nodePages(child)) {
        if (targetSlug === pageSlug) continue;
        if (!bySlug.has(targetSlug)) {
          const p = pageMap.get(targetSlug);
          bySlug.set(targetSlug, { slug: targetSlug, title: p ? p.title : targetSlug, layer: p ? p.layer : 'unknown', concepts: [] });
        }
        const entry = bySlug.get(targetSlug);
        if (!entry.concepts.some((c) => c.id === child.id)) {
          entry.concepts.push({ id: child.id, title: child.title, short: child.short, tier: child.tier });
        }
      }
    }
  }
  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

export function getHubStats(nodes = NODES) {
  const { children } = buildAdjacency(nodes);
  const roots = nodes.filter((n) => n.prereqs.length === 0).map((n) => n.id);
  const leaves = nodes.filter((n) => (children.get(n.id) || []).length === 0).map((n) => n.id);
  const ranked = nodes
    .map((n) => ({
      id: n.id, short: n.short, tier: n.tier,
      directUnlocks: (children.get(n.id) || []).length,
      transitiveUnlocks: getTransitiveUnlocks(n.id, nodes).size,
    }))
    .sort((a, b) => b.transitiveUnlocks - a.transitiveUnlocks || b.directUnlocks - a.directUnlocks);
  return { roots, leaves, ranked };
}
