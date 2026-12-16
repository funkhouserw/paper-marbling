// Shared moving-bath pin-blob limiter (Wake & Marangoni Fluid CPU):
// Prevents vortex-pair pockets and ink accretion ahead of moving tines by keeping
// bath + tine pull <= U inside the core r < a + r_c and <= (1 - eps) U outside.
import { wrapX, wrapY } from './tile.js';

export const PIN_CAP_EPS = 0.10;
const STENCIL_MIN_S = -18;
const STENCIL_MAX_S = 12;
const STENCIL_HALF_N = 9;
const PULL_MIN_F = 0.05;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function pinSpeedLimit(r, a, L, eps = PIN_CAP_EPS) {
  const rCore = a + (L > 0 ? -L * Math.log(1 - eps) : 0);
  return r < rCore ? 1 : 1 - eps;
}

// Implicit relative-speed drag + relative-speed Karman shedding for one tine piece.
// Uses 4*pi*sigma^2 (the central induced velocity of a div-free projected 2D Gaussian force)
// and the cancellation-free quadratic root r = 2*r0 / (1 + sqrt(1 + 4*k*r0)).
export function implicitPinDrag({
  U,
  ut,
  dWake,
  viscosity,
  pushScale,
  sigma,
  dt,
  sidewaysMax = 0.6,
  shedAt = 40,
  shedFull = 240,
  strouhal = 0.2,
  shedPhase = 0,
}) {
  if (!(pushScale > 0)) {
    return { r: 0, Fn: 0, side: 0, nextShedPhase: shedPhase };
  }
  const r0 = Math.max(0, U - ut);
  if (!(r0 > 0)) {
    return { r: 0, Fn: 0, side: 0, nextShedPhase: shedPhase };
  }
  const vis = Math.max(1, viscosity);
  const ReRel = (r0 * dWake) / vis;
  const Cd = pushScale * (1 + 10 / Math.max(ReRel, 0.1) ** (2 / 3));
  const c = 0.5 * dWake * Cd;
  const k = (c * dt) / (4 * Math.PI * sigma * sigma);
  const r = (2 * r0) / (1 + Math.sqrt(1 + 4 * k * r0));
  const Fn = c * r * r;
  const ReShed = (r * dWake) / vis;
  const sideways = sidewaysMax * clamp01((ReShed - shedAt) / Math.max(1e-6, shedFull - shedAt));
  const nextShedPhase = shedPhase + 2 * Math.PI * strouhal * ((r * dt) / Math.max(0.5, dWake));
  const side = 0.5 * r * r * dWake * sideways * Math.sin(nextShedPhase);
  return { r, Fn, side, nextShedPhase };
}

// Computes per-segment pull scale (alpha) across all simultaneous teeth and wide-tine body scale.
export function computePinAlphas(segs, sampleVel, geom, eps = PIN_CAP_EPS) {
  if (!segs.length) return;
  const { tiled, offset, walls, width: W, height: H } = geom;
  const hw = W * 0.5;
  const hh = H * 0.5;
  const uTmp = [0, 0];

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    s.midx = 0.5 * (s.bx + s.ex);
    s.midy = 0.5 * (s.by + s.ey);
  }

  for (let k = 0; k < segs.length; k++) {
    const sk = segs[k];
    const Uk = sk.U;
    if (!(Uk > 1e-6)) {
      sk.alpha = 1;
      sk.bodyScale = 1;
      sk.ut = 0;
      continue;
    }
    const a = 0.5 * sk.width;
    const S = Math.max(sk.L, a);
    let alpha = 1;
    sampleVel(sk.midx, sk.midy, uTmp);
    const utMid = uTmp[0] * sk.tx + uTmp[1] * sk.ty;
    sk.ut = utMid;

    if (S > 1e-9) {
      const step = S / 6;
      const tauK = (sk.pieceIdx + 0.5) / sk.pieces;
      const nearJ = [];
      for (let j = 0; j < segs.length; j++) {
        const sj = segs[j];
        if (sj.opKey === sk.opKey && j !== k) continue;
        if (sj.opKey !== sk.opKey && Math.floor(tauK * sj.pieces) !== sj.pieceIdx) continue;
        if (0.5 * sj.width > sj.L || !(sj.U > 1e-6)) continue;
        const dx = tiled ? wrapX(sk.midx - sj.midx, sk.midy - sj.midy, W, H, offset) : sk.midx - sj.midx;
        const dy = tiled ? wrapY(sk.midx - sj.midx, sk.midy - sj.midy, W, H, offset) : sk.midy - sj.midy;
        const totReach = 3.5 * S + (6 * sj.L + sj.U * sj.dtPiece);
        if (dx * dx + dy * dy <= totReach * totReach) nearJ.push(j);
      }
      if (nearJ.length > 0) {
        for (let si = STENCIL_MIN_S; si <= STENCIL_MAX_S; si++) {
          const sc = si * step;
          for (let ni = -STENCIL_HALF_N; ni <= STENCIL_HALF_N; ni++) {
            const nc = ni * step;
            const rk = Math.hypot(sc, nc);
            if (rk < a) continue;
            const rawX = sk.midx + sc * sk.tx - nc * sk.ty;
            const rawY = sk.midy + sc * sk.ty + nc * sk.tx;
            if (walls && (Math.abs(rawX) > hw || Math.abs(rawY) > hh)) continue;
            const wx = tiled ? wrapX(rawX, rawY, W, H, offset) : rawX;
            const wy = tiled ? wrapY(rawX, rawY, W, H, offset) : rawY;
            sampleVel(wx, wy, uTmp);
            const q = (uTmp[0] * sk.tx + uTmp[1] * sk.ty) / Uk;

            let fTot = 0;
            for (let nj = 0; nj < nearJ.length; nj++) {
              const sj = segs[nearJ[nj]];
              const dx = tiled ? wrapX(wx - sj.midx, wy - sj.midy, W, H, offset) : wx - sj.midx;
              const dy = tiled ? wrapY(wx - sj.midx, wy - sj.midy, W, H, offset) : wy - sj.midy;
              const rj2 = dx * dx + dy * dy;
              const reach = 6 * sj.L + sj.U * sj.dtPiece;
              if (rj2 > reach * reach) continue;
              if (rj2 < 1e-12) {
                fTot += (sj.U * (sj.tx * sk.tx + sj.ty * sk.ty)) / Uk;
              } else {
                const rj = Math.sqrt(rj2);
                const eR = Math.exp(-rj / sj.L);
                const invRL = 1 / (rj * sj.L);
                const rPar = dx * sj.tx + dy * sj.ty;
                const rPerp = -sj.ty * dx + sj.tx * dy;
                const vPar = eR * (1 - rPerp * rPerp * invRL);
                const vPerp = eR * (rPar * rPerp * invRL);
                const vx = vPar * sj.tx - vPerp * sj.ty;
                const vy = vPar * sj.ty + vPerp * sj.tx;
                fTot += (sj.U * (vx * sk.tx + vy * sk.ty)) / Uk;
              }
            }
            if (fTot > PULL_MIN_F) {
              const room = Math.max(0, pinSpeedLimit(rk, a, sk.L, eps) - q);
              alpha = Math.min(alpha, room / fTot);
            }
          }
        }
      }
    }
    sk.alpha = clamp01(alpha);
    if (sk.width > 0) {
      if (a <= sk.L) {
        const eAL = Math.exp(-a / Math.max(sk.L, 1e-6));
        sk.bodyScale = clamp01((Uk - utMid - sk.alpha * Uk * eAL) / Math.max(1e-6, Uk * (1 - eAL)));
      } else {
        sk.bodyScale = clamp01((Uk - utMid) / Math.max(1e-6, Uk));
      }
    } else {
      sk.bodyScale = 1;
    }
  }
}

// Per-stencil positive-sum push limiter: scales each push j by the minimum beta_k among
// stencils k within push j's dipole reach, bounding sum_j beta_j * du_j <= room everywhere.
export function computePinBetas(pushes, sampleVel, geom, eps = PIN_CAP_EPS) {
  if (!pushes.length) return;
  const { tiled, offset, walls, width: W, height: H } = geom;
  const hw = W * 0.5;
  const hh = H * 0.5;
  const uTmp = [0, 0];
  const n = pushes.length;
  const stencilBetas = new Float64Array(n).fill(1);

  for (let k = 0; k < n; k++) {
    const pk = pushes[k];
    if (!(pk.U > 1e-6)) continue;
    const S = Math.max(pk.L, pk.a);
    if (!(S > 1e-9)) continue;
    const step = S / 6;
    let betaK = 1;
    const nearJ = [];
    for (let j = 0; j < n; j++) {
      const pj = pushes[j];
      if (pj.fx === 0 && pj.fy === 0) continue;
      const reachJ = Math.max(120, 8 * pj.sigma);
      const dx = tiled ? wrapX(pk.px - pj.px, pk.py - pj.py, W, H, offset) : pk.px - pj.px;
      const dy = tiled ? wrapY(pk.px - pj.px, pk.py - pj.py, W, H, offset) : pk.py - pj.py;
      const totReach = 3.5 * S + reachJ;
      if (dx * dx + dy * dy <= totReach * totReach) nearJ.push(j);
    }
    if (nearJ.length > 0) {
      for (let si = STENCIL_MIN_S; si <= STENCIL_MAX_S; si++) {
        const sc = si * step;
        for (let ni = -STENCIL_HALF_N; ni <= STENCIL_HALF_N; ni++) {
          const nc = ni * step;
          const rk = Math.hypot(sc, nc);
          if (rk < pk.a) continue;
          const rawX = pk.px + sc * pk.tx - nc * pk.ty;
          const rawY = pk.py + sc * pk.ty + nc * pk.tx;
          if (walls && (Math.abs(rawX) > hw || Math.abs(rawY) > hh)) continue;
          const wx = tiled ? wrapX(rawX, rawY, W, H, offset) : rawX;
          const wy = tiled ? wrapY(rawX, rawY, W, H, offset) : rawY;
          sampleVel(wx, wy, uTmp);
          const q = uTmp[0] * pk.tx + uTmp[1] * pk.ty;

          let sPlus = 0;
          for (let nj = 0; nj < nearJ.length; nj++) {
            const pj = pushes[nearJ[nj]];
            const reach = Math.max(120, 8 * pj.sigma);
            const X = tiled ? wrapX(wx - pj.px, wy - pj.py, W, H, offset) : wx - pj.px;
            const Y = tiled ? wrapY(wx - pj.px, wy - pj.py, W, H, offset) : wy - pj.py;
            const r2 = X * X + Y * Y;
            if (r2 > reach * reach) continue;
            const s2 = pj.sigma * pj.sigma;
            const E = Math.exp(-r2 / (2 * s2));
            const A = r2 < 1e-6 ? 1 / (2 * s2) : (1 - E) / r2;
            const B = r2 < 1e-6 ? 0 : (E / s2 - 2 * A) / r2;
            const FX = pj.fx * X + pj.fy * Y;
            const ux = pj.fx * (A + r2 * B) - X * FX * B;
            const uy = pj.fy * (A + r2 * B) - Y * FX * B;
            const du = (pj.dtPiece / (2 * Math.PI)) * (ux * pk.tx + uy * pk.ty);
            if (du > 0) sPlus += du;
          }
          if (sPlus > 1e-9) {
            const room = Math.max(0, pinSpeedLimit(rk, pk.a, pk.L, eps) * pk.U - q);
            betaK = Math.min(betaK, room / sPlus);
          }
        }
      }
    }
    stencilBetas[k] = clamp01(betaK);
  }

  for (let j = 0; j < n; j++) {
    const pj = pushes[j];
    const rPush = Math.max(120, 8 * pj.sigma);
    let betaJ = stencilBetas[j];
    for (let k = 0; k < n; k++) {
      if (k === j || stencilBetas[k] >= betaJ) continue;
      const pk = pushes[k];
      const dx = tiled ? wrapX(pj.px - pk.px, pj.py - pk.py, W, H, offset) : pj.px - pk.px;
      const dy = tiled ? wrapY(pj.px - pk.px, pj.py - pk.py, W, H, offset) : pj.py - pk.py;
      const reach = rPush + 4 * Math.max(pk.L, pk.a);
      if (dx * dx + dy * dy <= reach * reach) {
        betaJ = Math.min(betaJ, stencilBetas[k]);
      }
    }
    pj.fx *= betaJ;
    pj.fy *= betaJ;
  }
}
