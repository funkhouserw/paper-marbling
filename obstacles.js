// Shared solid-obstacle physics for frozen ink across Marangoni Fluid, Wake, Film, and Classic.
// Pure JS (no DOM) so Node tests, workers, CPU solvers, and GPU texture builders share one source.
import { tileCell, tileTap, latticeShifts, wrapX, wrapY } from './tile.js';

const mod = (a, n) => ((a % n) + n) % n;

// Resolves (ix, iy) on an nx × ny grid, returning linear cell index or -1 if outside non-tiled grid.
export function gridIdx(ix, iy, nx, ny, tiled, offset) {
  if (tiled) return tileCell(iy, ix, nx, ny, offset);
  if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) return -1;
  return iy * nx + ix;
}

// Ensures every 8-connected diagonal solid step has a 4-connected face bridge so neither
// central-difference stencils nor semi-Lagrangian sampling leak diagonally across thin chevrons.
export function ensureFaceConnected(mask, nx, ny, { tiled = false, offset = null } = {}) {
  let changed = false;
  const maxX = tiled ? nx : nx - 1;
  const maxY = tiled ? ny : ny - 1;
  for (let pass = 0; pass < 2; pass++) {
    let passChanged = false;
    for (let j = 0; j < maxY; j++) {
      for (let i = 0; i < maxX; i++) {
        const q00 = gridIdx(i, j, nx, ny, tiled, offset);
        const q10 = gridIdx(i + 1, j, nx, ny, tiled, offset);
        const q01 = gridIdx(i, j + 1, nx, ny, tiled, offset);
        const q11 = gridIdx(i + 1, j + 1, nx, ny, tiled, offset);
        if (q00 < 0 || q10 < 0 || q01 < 0 || q11 < 0) continue;
        const a = mask[q00], b = mask[q10], c = mask[q01], d = mask[q11];
        if (a && d && !b && !c) {
          mask[q10] = 1;
          changed = true;
          passChanged = true;
        } else if (b && c && !a && !d) {
          mask[q11] = 1;
          changed = true;
          passChanged = true;
        }
      }
    }
    if (!passChanged) break;
  }
  return changed;
}

// Analyzes a binary solid mask into rim unknowns (m), interior solid cells, 4-connected body labels
// (wrapped through tileCell), wall-touching body flags (for walled tanks where psi = 0 on walls),
// and sealed fluid pockets enclosed inside frozen rings.
export function analyzeObstacleMask(solidMask, nx, ny, { tiled = false, offset = null, walled = false } = {}) {
  const N = nx * ny;
  const rimIndex = new Int32Array(N).fill(-1);
  const interiorMask = new Uint8Array(N);
  const bodyOfCell = new Int32Array(N).fill(-1);
  const sealedFluidMask = new Uint8Array(N);

  const rimList = [];
  const interiorList = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const q = j * nx + i;
      if (!solidMask[q]) continue;
      let hasFluidNeighbor = false;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nb = gridIdx(i + dx, j + dy, nx, ny, tiled, offset);
        // On non-tiled tanks, cells touching outer tank/domain edge don't count as fluid neighbors
        // unless walled handles wall attachment via bodyTouchesWall below.
        if (nb >= 0 && !solidMask[nb]) {
          hasFluidNeighbor = true;
          break;
        }
      }
      if (hasFluidNeighbor) {
        rimIndex[q] = rimList.length;
        rimList.push(q);
      } else {
        interiorMask[q] = 1;
        interiorList.push(q);
      }
    }
  }

  // Label 4-connected solid bodies (through periodic/offset seams when tiled).
  const queue = new Int32Array(N);
  const bodyTouchesWallList = [];
  const bodyRimCounts = [];
  let numBodies = 0;

  for (let start = 0; start < N; start++) {
    if (!solidMask[start] || bodyOfCell[start] >= 0) continue;
    const b = numBodies++;
    let head = 0, tail = 0;
    queue[tail++] = start;
    bodyOfCell[start] = b;
    let touchesWall = false;
    let rimCount = 0;

    while (head < tail) {
      const q = queue[head++];
      const qi = q % nx;
      const qj = (q - qi) / nx;
      if (walled && (qi === 0 || qi === nx - 1 || qj === 0 || qj === ny - 1)) touchesWall = true;
      if (rimIndex[q] >= 0) rimCount++;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nb = gridIdx(qi + dx, qj + dy, nx, ny, tiled, offset);
        if (nb >= 0 && solidMask[nb] && bodyOfCell[nb] < 0) {
          bodyOfCell[nb] = b;
          queue[tail++] = nb;
        }
      }
    }
    bodyTouchesWallList.push(touchesWall ? 1 : 0);
    bodyRimCounts.push(rimCount);
  }

  const m = rimList.length;
  const rimCells = Int32Array.from(rimList);
  const rimX = new Int32Array(m);
  const rimY = new Int32Array(m);
  const rimBody = new Int32Array(m);
  for (let r = 0; r < m; r++) {
    const q = rimCells[r];
    const rx = q % nx;
    const ry = (q - rx) / nx;
    rimX[r] = rx;
    rimY[r] = ry;
    rimBody[r] = bodyOfCell[q];
  }

  // Detect sealed fluid pockets (any disconnected fluid component other than the main exterior ocean).
  if (m > 0) {
    const fluidComp = new Int32Array(N).fill(-1);
    const compSizes = [];
    const compBorder = [];
    let numComps = 0;
    let largestComp = -1;
    let largestSize = -1;

    for (let start = 0; start < N; start++) {
      if (solidMask[start] || fluidComp[start] >= 0) continue;
      const c = numComps++;
      let head = 0, tail = 0;
      let touchesOuter = false;
      queue[tail++] = start;
      fluidComp[start] = c;
      while (head < tail) {
        const q = queue[head++];
        const qi = q % nx;
        const qj = (q - qi) / nx;
        if (!tiled && !walled && (qi === 0 || qi === nx - 1 || qj === 0 || qj === ny - 1)) touchesOuter = true;
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
          const nb = gridIdx(qi + dx, qj + dy, nx, ny, tiled, offset);
          if (nb >= 0 && !solidMask[nb] && fluidComp[nb] < 0) {
            fluidComp[nb] = c;
            queue[tail++] = nb;
          }
        }
      }
      compSizes.push(tail);
      compBorder.push(touchesOuter);
      if (tail > largestSize) {
        largestSize = tail;
        largestComp = c;
      }
    }

    if (numComps > 1) {
      for (let q = 0; q < N; q++) {
        const c = fluidComp[q];
        if (c >= 0 && c !== largestComp && !compBorder[c]) sealedFluidMask[q] = 1;
      }
    }
  }

  return {
    nx,
    ny,
    m,
    solidMask: Uint8Array.from(solidMask),
    rimIndex,
    interiorMask,
    rimCells,
    rimX,
    rimY,
    rimBody,
    interiorCells: Int32Array.from(interiorList),
    numBodies,
    bodyTouchesWall: Uint8Array.from(bodyTouchesWallList),
    bodyRimCounts: Int32Array.from(bodyRimCounts),
    sealedFluidMask,
  };
}

// Applies per-free-body zero-mean projection P to vec[0..m-1] into out[0..m-1].
// Bodies touching a walled tank boundary keep fixed psi = 0 (identity projection, no sum(gamma)=0).
function projectBodyMeans(vec, out, rimBody, bodyTouchesWall, numBodies, m, meansScratch) {
  meansScratch.fill(0);
  const counts = meansScratch.subarray(numBodies);
  counts.fill(0);
  for (let r = 0; r < m; r++) {
    const b = rimBody[r];
    if (bodyTouchesWall[b]) continue;
    meansScratch[b] += vec[r];
    counts[b]++;
  }
  for (let b = 0; b < numBodies; b++) {
    if (!bodyTouchesWall[b] && counts[b] > 0) meansScratch[b] /= counts[b];
  }
  for (let r = 0; r < m; r++) {
    const b = rimBody[r];
    out[r] = bodyTouchesWall[b] ? vec[r] : vec[r] - meansScratch[b];
  }
}

// Builds bound-vorticity obstacle solver: Float64 Cholesky (exact, O(m^2) solve) when m <= maxDense,
// or warm-started CG fallback when m > maxDense.
export function buildObstacleSolver(analysis, greenLookupFn, { maxDense = 2048 } = {}) {
  const { m, rimX, rimY, rimBody, bodyTouchesWall, numBodies, bodyRimCounts } = analysis;
  const projectScratch = new Float64Array(Math.max(1, numBodies * 2));
  const tmpRhs = new Float64Array(m);
  const tmpSol = new Float64Array(m);

  const applyP = (vec, out = vec) => {
    projectBodyMeans(vec, out, rimBody, bodyTouchesWall, numBodies, m, projectScratch);
    return out;
  };

  if (m === 0) {
    return {
      analysis,
      mode: 'empty',
      m: 0,
      solveDeltaGamma: () => {},
      solveDeltaGammaCG: () => {},
      buildPackedInverseF32: () => null,
      invAFloat64: null,
    };
  }

  if (m > maxDense) {
    return {
      analysis,
      mode: 'cg',
      m,
      solveDeltaGamma: null,
      solveDeltaGammaCG(psi0Grid, applyGFn, outGammaRim, warmGamma = null, maxIter = 12) {
        const rimCells = analysis.rimCells;
        const rhs = new Float64Array(m);
        for (let r = 0; r < m; r++) rhs[r] = -psi0Grid[rimCells[r]];
        applyP(rhs, rhs);

        const g = outGammaRim;
        if (warmGamma && warmGamma.length === m) g.set(warmGamma);
        else g.fill(0);
        applyP(g, g);

        const applyOperator = (vec, outVec) => {
          applyP(vec, tmpSol);
          const pVec = applyGFn(rimCells, tmpSol);
          for (let r = 0; r < m; r++) outVec[r] = pVec[rimCells[r]];
          applyP(outVec, outVec);
        };

        const rVec = new Float64Array(m);
        const dVec = new Float64Array(m);
        const Ad = new Float64Array(m);
        applyOperator(g, Ad);
        let rr = 0;
        for (let i = 0; i < m; i++) {
          rVec[i] = rhs[i] - Ad[i];
          dVec[i] = rVec[i];
          rr += rVec[i] * rVec[i];
        }
        const tol = 1e-12 * Math.max(1, rr);
        for (let it = 0; it < maxIter && rr > tol; it++) {
          applyOperator(dVec, Ad);
          let dAd = 0;
          for (let i = 0; i < m; i++) dAd += dVec[i] * Ad[i];
          if (!(dAd > 1e-30)) break;
          const alpha = rr / dAd;
          let rrNew = 0;
          for (let i = 0; i < m; i++) {
            g[i] += alpha * dVec[i];
            rVec[i] -= alpha * Ad[i];
            rrNew += rVec[i] * rVec[i];
          }
          const beta = rrNew / rr;
          for (let i = 0; i < m; i++) dVec[i] = rVec[i] + beta * dVec[i];
          rr = rrNew;
        }
        applyP(g, g);
      },
      buildPackedInverseF32: () => null,
      invAFloat64: null,
    };
  }

  // Assemble symmetric G_BB (m x m).
  const G = new Float64Array(m * m);
  for (let a = 0; a < m; a++) {
    const ia = rimX[a], ja = rimY[a];
    const row = a * m;
    for (let b = 0; b <= a; b++) {
      const val = greenLookupFn(ia, ja, rimX[b], rimY[b]);
      G[row + b] = val;
      G[b * m + a] = val;
    }
  }

  // Symmetrically project free bodies: A = P G_BB P + sum_b (1/m_b) 1_b 1_b^T.
  // First subtract row means inside each free body block: temp = P G.
  const colMeans = new Float64Array(numBodies);
  for (let c = 0; c < m; c++) {
    colMeans.fill(0);
    for (let a = 0; a < m; a++) {
      const ba = rimBody[a];
      if (!bodyTouchesWall[ba]) colMeans[ba] += G[a * m + c];
    }
    for (let b = 0; b < numBodies; b++) {
      if (!bodyTouchesWall[b] && bodyRimCounts[b] > 0) colMeans[b] /= bodyRimCounts[b];
    }
    for (let a = 0; a < m; a++) {
      const ba = rimBody[a];
      if (!bodyTouchesWall[ba]) G[a * m + c] -= colMeans[ba];
    }
  }
  // Now subtract col means inside each free body block and add (1/m_b) on same free-body entries.
  const rowVec = new Float64Array(m);
  for (let a = 0; a < m; a++) {
    const row = a * m;
    for (let c = 0; c < m; c++) rowVec[c] = G[row + c];
    applyP(rowVec, rowVec);
    const ba = rimBody[a];
    const freeA = !bodyTouchesWall[ba];
    const invCount = freeA && bodyRimCounts[ba] > 0 ? 1 / bodyRimCounts[ba] : 0;
    for (let c = 0; c < m; c++) {
      let val = rowVec[c];
      if (freeA && rimBody[c] === ba) val += invCount;
      G[row + c] = val;
    }
  }

  // Float64 Cholesky factorisation A = L L^T (lower triangle stored in G).
  // Symmetrise upper-to-lower first against floating rounding.
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < i; j++) {
      const sym = 0.5 * (G[i * m + j] + G[j * m + i]);
      G[i * m + j] = sym;
      G[j * m + i] = sym;
    }
  }
  for (let i = 0; i < m; i++) {
    const rowI = i * m;
    for (let j = 0; j <= i; j++) {
      const rowJ = j * m;
      let sum = G[rowI + j];
      for (let k = 0; k < j; k++) sum -= G[rowI + k] * G[rowJ + k];
      if (i === j) {
        // Guard against near-zero pivot only if degenerate (Claude verified cond ~ 79-263 so sum >> 0).
        G[rowI + i] = Math.sqrt(Math.max(sum, 1e-14));
      } else {
        G[rowI + j] = sum / G[rowJ + j];
      }
    }
  }

  const choleskySolve = (rhsVec, outVec) => {
    for (let i = 0; i < m; i++) {
      let s = rhsVec[i];
      const row = i * m;
      for (let k = 0; k < i; k++) s -= G[row + k] * outVec[k];
      outVec[i] = s / G[row + i];
    }
    for (let i = m - 1; i >= 0; i--) {
      let s = outVec[i];
      for (let k = i + 1; k < m; k++) s -= G[k * m + i] * outVec[k];
      outVec[i] = s / G[i * m + i];
    }
  };

  let cachedPackedF32 = null;
  let cachedCols = 0;

  return {
    analysis,
    mode: 'dense',
    m,
    solveDeltaGamma(psi0Grid, outGammaRim, { isRimSlice = false } = {}) {
      const rimCells = analysis.rimCells;
      for (let r = 0; r < m; r++) {
        tmpRhs[r] = -(isRimSlice ? psi0Grid[r] : psi0Grid[rimCells[r]]);
      }
      applyP(tmpRhs, tmpRhs);
      choleskySolve(tmpRhs, tmpSol);
      applyP(tmpSol, outGammaRim);
    },
    buildPackedInverseF32() {
      if (cachedPackedF32) return { data: cachedPackedF32, cols: cachedCols, rows: m };
      const cols = Math.ceil(m / 4);
      const invMat = new Float64Array(m * m);
      const e = new Float64Array(m);
      const col = new Float64Array(m);
      for (let j = 0; j < m; j++) {
        e.fill(0);
        e[j] = 1;
        applyP(e, e);
        choleskySolve(e, col);
        applyP(col, col);
        for (let i = 0; i < m; i++) invMat[i * m + j] = col[i];
      }
      const packed = new Float32Array(cols * 4 * m);
      for (let i = 0; i < m; i++) {
        const dstRow = i * cols * 4;
        const srcRow = i * m;
        for (let j = 0; j < m; j++) packed[dstRow + j] = invMat[srcRow + j];
      }
      cachedPackedF32 = packed;
      cachedCols = cols;
      return { data: cachedPackedF32, cols: cachedCols, rows: m };
    },
  };
}

// Evaluates G on an existing unit-delta periodic Green's table gTable (length fx*fy).
export function greenPeriodicLookup(gTable, fx, fy) {
  return (ia, ja, ib, jb) => gTable[mod(ja - jb, fy) * fx + mod(ia - ib, fx)];
}

// Evaluates G on a 4-image odd-mirror Green's table gTable (length fx*fy, fx=2*nx, fy=2*ny).
export function greenWalledLookup(gTable, fx, fy) {
  return (ia, ja, ib, jb) => {
    const dxm = mod(ia - ib, fx), dxp = mod(ia + ib + 1, fx);
    const dym = mod(ja - jb, fy), dyp = mod(ja + jb + 1, fy);
    return gTable[dym * fx + dxm] - gTable[dym * fx + dxp] - gTable[dyp * fx + dxm] + gTable[dyp * fx + dxp];
  };
}

// Computes smooth incompressible obstacle velocity correction u_c = grad_perp(G gamma_c)
// from an arbitrary analytic velocity field (uxTool, uyTool) on the grid.
export function computeToolCorrection({
  obs,
  uxTool,
  uyTool,
  applyGFn,
  nx,
  ny,
  hx,
  hy,
  tiled,
  offset,
  walled,
  outUx,
  outUy,
}) {
  const N = nx * ny;
  const wTool = new Float64Array(N);
  const inv2hx = 1 / (2 * hx);
  const inv2hy = 1 / (2 * hy);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const q = j * nx + i;
      const e = tiled ? tileCell(j, i + 1, nx, ny, offset) : i < nx - 1 ? q + 1 : q;
      const wIdx = tiled ? tileCell(j, i - 1, nx, ny, offset) : i > 0 ? q - 1 : q;
      const n = tiled ? tileCell(j + 1, i, nx, ny, offset) : j < ny - 1 ? q + nx : q;
      const s = tiled ? tileCell(j - 1, i, nx, ny, offset) : j > 0 ? q - nx : q;
      const dUy = (uyTool[e] - uyTool[wIdx]) * inv2hx;
      const dUx = (uxTool[n] - uxTool[s]) * inv2hy;
      wTool[q] = dUy - dUx;
    }
  }
  const psiTool = applyGFn(wTool, false);
  const gammaRim = new Float64Array(obs.m);
  if (obs.mode === 'dense') {
    obs.solveDeltaGamma(psiTool, gammaRim);
  } else if (obs.mode === 'cg') {
    obs.solveDeltaGammaCG(psiTool, (rimCells, vec) => {
      const src = new Float64Array(N);
      for (let r = 0; r < obs.m; r++) src[rimCells[r]] = vec[r];
      return applyGFn(src, false);
    }, gammaRim, null, 12);
  }
  const wGamma = new Float64Array(N);
  const { rimCells, solidMask } = obs.analysis;
  for (let r = 0; r < obs.m; r++) wGamma[rimCells[r]] = gammaRim[r];
  const psiC = applyGFn(wGamma, false);

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const q = j * nx + i;
      if (solidMask[q]) {
        outUx[q] = 0;
        outUy[q] = 0;
        continue;
      }
      let pL, pR, pD, pU;
      if (tiled) {
        pL = psiC[tileCell(j, i - 1, nx, ny, offset)];
        pR = psiC[tileCell(j, i + 1, nx, ny, offset)];
        pD = psiC[tileCell(j - 1, i, nx, ny, offset)];
        pU = psiC[tileCell(j + 1, i, nx, ny, offset)];
      } else if (walled) {
        pL = i > 0 ? psiC[q - 1] : -psiC[q];
        pR = i < nx - 1 ? psiC[q + 1] : -psiC[q];
        pD = j > 0 ? psiC[q - nx] : -psiC[q];
        pU = j < ny - 1 ? psiC[q + nx] : -psiC[q];
      } else {
        pL = i > 0 ? psiC[q - 1] : 0;
        pR = i < nx - 1 ? psiC[q + 1] : 0;
        pD = j > 0 ? psiC[q - nx] : 0;
        pU = j < ny - 1 ? psiC[q + nx] : 0;
      }
      outUx[q] = (pU - pD) * inv2hy;
      outUy[q] = -(pR - pL) * inv2hx;
    }
  }
}

// Integrates tangential boundary streamfunction psi_drop along each body's ordered boundary faces
// from a radial potential displacement field v_drop(x) (curl-free outside sources), so a drop
// growing near frozen bodies induces a smooth flow-around obstacle correction u_c.
export function computeDropObstacleCorrection({
  obs,
  sources, // array of [cx, cy, deltaS]
  applyGFn,
  x0,
  y0,
  nx,
  ny,
  hx,
  hy,
  W,
  H,
  tiled,
  offset,
  walled,
  outUx,
  outUy,
}) {
  const { m, rimCells, rimX, rimY, rimBody, solidMask, numBodies, bodyTouchesWall } = obs.analysis;
  const N = nx * ny;
  if (m === 0 || !sources.length) {
    outUx.fill(0);
    outUy.fill(0);
    return;
  }

  const evalDropVel = (px, py) => {
    let vx = 0, vy = 0;
    for (const [cx, cy, ds] of sources) {
      const dx = tiled ? wrapX(px - cx, py - cy, W, H, offset) : px - cx;
      const dy = tiled ? wrapY(px - cx, py - cy, W, H, offset) : py - cy;
      const r2 = dx * dx + dy * dy;
      if (r2 < 1e-9) continue;
      // Exact radial area-push displacement for small increment ds: dr ~ ds / (2 r).
      const factor = 0.5 * ds / Math.max(r2, 0.25 * hx * hy);
      vx += dx * factor;
      vy += dy * factor;
    }
    return [vx, vy];
  };

  // For each connected solid body b, walk 4-connected solid cells via spanning tree to compute
  // the exact path integral psi0 along solid links: d psi0 = v_x dy - v_y dx (grad_perp psi0 = v_drop).
  // Walking through all solidMask cells of body b handles multi-cell thick chevrons whose rim cells
  // meet only through interior solid cells, and any closed loop outside the drop integrates to 0.
  const Ncells = nx * ny;
  const psiSolid = new Float64Array(Ncells);
  const visited = new Uint8Array(Ncells);
  const qQueue = new Int32Array(Ncells);
  const { rimIndex, bodyOfCell = null } = obs.analysis;
  const psiB = new Float64Array(m);

  for (let startR = 0; startR < m; startR++) {
    const startQ = rimCells[startR];
    if (visited[startQ]) continue;
    const b = rimBody[startR];
    let head = 0, tail = 0;
    visited[startQ] = 1;
    psiSolid[startQ] = 0;
    qQueue[tail++] = startQ;
    while (head < tail) {
      const qa = qQueue[head++];
      const ax = qa % nx;
      const ay = (qa - ax) / nx;
      const pax = x0 + (ax + 0.5) * hx;
      const pay = y0 + (ay + 0.5) * hy;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nb = gridIdx(ax + dx, ay + dy, nx, ny, tiled, offset);
        if (nb < 0 || !solidMask[nb] || visited[nb]) continue;
        visited[nb] = 1;
        const mx = pax + 0.5 * dx * hx;
        const my = pay + 0.5 * dy * hy;
        const [vx, vy] = evalDropVel(mx, my);
        psiSolid[nb] = psiSolid[qa] + (vx * (dy * hy) - vy * (dx * hx));
        qQueue[tail++] = nb;
      }
    }
    let anchorPsi = 0;
    if (bodyTouchesWall[b]) {
      for (let k = 0; k < tail; k++) {
        const qq = qQueue[k];
        const rx = qq % nx, ry = (qq - rx) / nx;
        if (rx === 0 || rx === nx - 1 || ry === 0 || ry === ny - 1) { anchorPsi = psiSolid[qq]; break; }
      }
    }
    for (let k = 0; k < tail; k++) {
      const qq = qQueue[k];
      const r = rimIndex[qq];
      if (r >= 0) psiB[r] = psiSolid[qq] - anchorPsi;
    }
  }

  const gammaRim = new Float64Array(m);
  if (obs.mode === 'dense') {
    obs.solveDeltaGamma(psiB, gammaRim, { isRimSlice: true });
  } else if (obs.mode === 'cg') {
    const psiFull = new Float64Array(N);
    for (let r = 0; r < m; r++) psiFull[rimCells[r]] = psiB[r];
    obs.solveDeltaGammaCG(psiFull, (rc, vec) => {
      const src = new Float64Array(N);
      for (let r = 0; r < m; r++) src[rc[r]] = vec[r];
      return applyGFn(src, false);
    }, gammaRim, null, 12);
  }

  const wGamma = new Float64Array(N);
  for (let r = 0; r < m; r++) wGamma[rimCells[r]] = gammaRim[r];
  const psiC = applyGFn(wGamma, false);

  const inv2hx = 1 / (2 * hx);
  const inv2hy = 1 / (2 * hy);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const q = j * nx + i;
      if (solidMask[q]) { outUx[q] = 0; outUy[q] = 0; continue; }
      let pL, pR, pD, pU;
      if (tiled) {
        pL = psiC[tileCell(j, i - 1, nx, ny, offset)];
        pR = psiC[tileCell(j, i + 1, nx, ny, offset)];
        pD = psiC[tileCell(j - 1, i, nx, ny, offset)];
        pU = psiC[tileCell(j + 1, i, nx, ny, offset)];
      } else if (walled) {
        pL = i > 0 ? psiC[q - 1] : -psiC[q];
        pR = i < nx - 1 ? psiC[q + 1] : -psiC[q];
        pD = j > 0 ? psiC[q - nx] : -psiC[q];
        pU = j < ny - 1 ? psiC[q + nx] : -psiC[q];
      } else {
        pL = i > 0 ? psiC[q - 1] : 0;
        pR = i < nx - 1 ? psiC[q + 1] : 0;
        pD = j > 0 ? psiC[q - nx] : 0;
        pU = j < ny - 1 ? psiC[q + nx] : 0;
      }
      outUx[q] = (pU - pD) * inv2hy;
      outUy[q] = -(pR - pL) * inv2hx;
    }
  }
}

// ---- Polygon geometry helpers for Wake, Film, and Classic ------------------

export function pointInPoly(xy, n, x, y) {
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = xy[i * 2], yi = xy[i * 2 + 1];
    const xj = xy[j * 2], yj = xy[j * 2 + 1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

export function polyBounds(xy, n) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[i * 2], y = xy[i * 2 + 1];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return [x0, x1, y0, y1];
}

// Returns true if segment (x0, y0)-(x1, y1) intersects polygon boundary or has an endpoint inside it.
export function segmentCrossesPoly(x0, y0, x1, y1, poly, bounds) {
  if (bounds && (Math.max(x0, x1) < bounds[0] || Math.min(x0, x1) > bounds[1]
    || Math.max(y0, y1) < bounds[2] || Math.min(y0, y1) > bounds[3])) return false;
  const { xy, n } = poly;
  if (n < 3) return false;
  if (pointInPoly(xy, n, x0, y0) || pointInPoly(xy, n, x1, y1)) return true;
  const dx = x1 - x0, dy = y1 - y0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = xy[j * 2], ay = xy[j * 2 + 1];
    const bx = xy[i * 2], by = xy[i * 2 + 1];
    const ex = bx - ax, ey = by - ay;
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-12) continue;
    const qpx = ax - x0, qpy = ay - y0;
    const t = (qpx * ey - qpy * ex) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return true;
  }
  return false;
}

// Builds per-polygon AABBs + tiled lattice shifts so collision/rasterization checks stay fast.
export function prepareFrozenPolys(frozenPolys, { tiled = false, offset = null, W = 1000, H = 700 } = {}) {
  const entries = [];
  for (const poly of frozenPolys) {
    if (!poly.n || poly.n < 3) continue;
    const b = polyBounds(poly.xy, poly.n);
    const shifts = tiled
      ? latticeShifts(-W / 2 - b[1], W / 2 - b[0], -H / 2 - b[3], H / 2 - b[2], W, H, offset)
      : [[0, 0]];
    entries.push({ poly, b, shifts });
  }
  return entries;
}

export function isPointInFrozenEntries(x, y, entries, { tiled = false, offset = null, W = 1000, H = 700 } = {}) {
  for (const { poly, b, shifts } of entries) {
    for (const [sx, sy] of shifts) {
      const lx = x - sx, ly = y - sy;
      if (lx < b[0] || lx > b[1] || ly < b[2] || ly > b[3]) continue;
      if (pointInPoly(poly.xy, poly.n, lx, ly)) return true;
    }
    if (tiled) {
      const wx = wrapX(x - 0.5 * (b[0] + b[1]), y - 0.5 * (b[2] + b[3]), W, H, offset) + 0.5 * (b[0] + b[1]);
      const wy = wrapY(x - 0.5 * (b[0] + b[1]), y - 0.5 * (b[2] + b[3]), W, H, offset) + 0.5 * (b[2] + b[3]);
      if (wx >= b[0] && wx <= b[1] && wy >= b[2] && wy <= b[3] && pointInPoly(poly.xy, poly.n, wx, wy)) return true;
    }
  }
  return false;
}

// Conservatively rasterizes frozen outline polygons onto an nx × ny grid (cell center + 3x3 taps)
// and ensures 4-connected diagonal closure via ensureFaceConnected.
export function rasterizeFrozenPolys(frozenPolys, { x0, y0, hx, hy, nx, ny, tiled, offset, W, H }) {
  const mask = new Uint8Array(nx * ny);
  if (!frozenPolys.length) return mask;
  const entries = prepareFrozenPolys(frozenPolys, { tiled, offset, W, H });
  for (const { poly, b, shifts } of entries) {
    for (const [sx, sy] of shifts) {
      const minX = b[0] + sx, maxX = b[1] + sx;
      const minY = b[2] + sy, maxY = b[3] + sy;
      const i0 = Math.floor((minX - x0) / hx);
      const i1 = Math.floor((maxX - x0) / hx);
      const j0 = Math.floor((minY - y0) / hy);
      const j1 = Math.floor((maxY - y0) / hy);
      const jLo = tiled ? j0 : Math.max(0, j0);
      const jHi = tiled ? j1 : Math.min(ny - 1, j1);
      const iLo = tiled ? i0 : Math.max(0, i0);
      const iHi = tiled ? i1 : Math.min(nx - 1, i1);
      for (let j = jLo; j <= jHi; j++) {
        for (let i = iLo; i <= iHi; i++) {
          let hit = false;
          for (let oy = 0; oy < 3 && !hit; oy++) {
            const py = y0 + (j + (oy + 0.5) / 3) * hy - sy;
            if (py < b[2] || py > b[3]) continue;
            for (let ox = 0; ox < 3 && !hit; ox++) {
              const px = x0 + (i + (ox + 0.5) / 3) * hx - sx;
              if (px >= b[0] && px <= b[1] && pointInPoly(poly.xy, poly.n, px, py)) hit = true;
            }
          }
          if (hit) mask[gridIdx(i, j, nx, ny, tiled, offset)] = 1;
        }
      }
    }
  }
  ensureFaceConnected(mask, nx, ny, { tiled, offset });
  return mask;
}

// Projects any non-frozen vertex that wandered inside a frozen polygon back onto its nearest boundary edge.
export function pushOutOfFrozenPolys(polys, frozenEntries, { eps = 0.05 } = {}) {
  if (!frozenEntries.length) return;
  for (const poly of polys) {
    if (poly.frozen || !poly.n) continue;
    const { xy, n } = poly;
    let pX0 = Infinity, pX1 = -Infinity, pY0 = Infinity, pY1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const px = xy[i * 2], py = xy[i * 2 + 1];
      if (px < pX0) pX0 = px; if (px > pX1) pX1 = px;
      if (py < pY0) pY0 = py; if (py > pY1) pY1 = py;
    }
    for (const { poly: fp, b, shifts } of frozenEntries) {
      const fxy = fp.xy, fn = fp.n;
      for (const [sx, sy] of shifts) {
        if (pX1 < b[0] + sx || pX0 > b[1] + sx || pY1 < b[2] + sy || pY0 > b[3] + sy) continue;
        for (let i = 0; i < n; i++) {
          const px = xy[i * 2] - sx, py = xy[i * 2 + 1] - sy;
          if (px < b[0] || px > b[1] || py < b[2] || py > b[3]) continue;
          if (!pointInPoly(fxy, fn, px, py)) continue;
          let bestD2 = Infinity, bestX = px, bestY = py;
          for (let a = fn - 1, k = 0; k < fn; a = k++) {
            const ax = fxy[a * 2], ay = fxy[a * 2 + 1];
            const bx = fxy[k * 2], by = fxy[k * 2 + 1];
            const ex = bx - ax, ey = by - ay;
            const len2 = ex * ex + ey * ey;
            const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * ex + (py - ay) * ey) / len2)) : 0;
            const qx = ax + t * ex, qy = ay + t * ey;
            const d2 = (px - qx) ** 2 + (py - qy) ** 2;
            if (d2 < bestD2) {
              bestD2 = d2;
              const d = Math.sqrt(d2);
              const nxDir = d > 1e-9 ? (qx - px) / d : 0;
              const nyDir = d > 1e-9 ? (qy - py) / d : 0;
              bestX = qx + nxDir * eps;
              bestY = qy + nyDir * eps;
            }
          }
          xy[i * 2] = bestX + sx;
          xy[i * 2 + 1] = bestY + sy;
        }
      }
    }
  }
}
