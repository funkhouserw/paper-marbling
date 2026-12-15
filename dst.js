// Fast sine transforms for the flow solver. A plan for length n gives the two transforms Wake
// needs, each computed with an n-point complex FFT (Makhoul 1980) instead of an n x n table:
//   forward:  X[k] = sum_j x[j] sin(pi (k+1) (j+1/2) / n)              (DST-II)
//   inverse:  x[j] = (1/n) sum_k c[k] X[k] sin(pi (k+1) (j+1/2) / n),  c = 2 except c[n-1] = 1
// which are inverses of each other. The FFT is a mixed-radix Stockham, so n can be any length,
// at a cost of about n times the sum of n's prime factors.

const factorsOf = (n) => {
  const out = [];
  while (n % 4 === 0) { out.push(4); n /= 4; }
  for (let p = 2; p * p <= n; p++) while (n % p === 0) { out.push(p); n /= p; }
  if (n > 1) out.push(n);
  return out;
};

const C3 = -0.5;
const S3 = -Math.sqrt(3) / 2;
const C51 = Math.cos((2 * Math.PI) / 5);
const S51 = -Math.sin((2 * Math.PI) / 5);
const C52 = Math.cos((4 * Math.PI) / 5);
const S52 = -Math.sin((4 * Math.PI) / 5);
const C71 = Math.cos((2 * Math.PI) / 7);
const S71 = -Math.sin((2 * Math.PI) / 7);
const C72 = Math.cos((4 * Math.PI) / 7);
const S72 = -Math.sin((4 * Math.PI) / 7);
const C73 = Math.cos((6 * Math.PI) / 7);
const S73 = -Math.sin((6 * Math.PI) / 7);

// An n-point FFT, e^{-2 pi i jk / n}, from (re, im) into (outRe, outIm). Both pairs are scratch
// after the call: the result is in whichever pair the last stage wrote, which it returns.
export function fftPlan(n) {
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  for (let i = 0; i < n; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
  // Stages run from the last factor up, which keeps each stage's inputs contiguous.
  const stages = factorsOf(n).reverse();
  const tr = new Float64Array(16);
  const ti = new Float64Array(16);
  const run = (aRe, aIm, bRe, bIm) => {
    let inRe = aRe, inIm = aIm, outRe = bRe, outIm = bIm;
    let L = 1;
    for (const p of stages) {
      const C = n / L;
      const Cp = C / p;
      const step = n / (p * L); // twiddle index per unit of q * k; since k < L, q*k*step < n
      const pstep = n / p;
      if (p === 2) {
        for (let g = 0; g < Cp; g++) {
          const outBase = g * 2 * L;
          const inBase0 = g * L;
          const inBase1 = (g + Cp) * L;
          for (let k = 0; k < L; k++) {
            const i0 = inBase0 + k;
            const i1 = inBase1 + k;
            const wi = k * step;
            const c = cos[wi], s = sin[wi];
            const xr = inRe[i0], xi = inIm[i0];
            const yr = inRe[i1] * c - inIm[i1] * s;
            const yi = inRe[i1] * s + inIm[i1] * c;
            outRe[outBase + k] = xr + yr;
            outIm[outBase + k] = xi + yi;
            outRe[outBase + k + L] = xr - yr;
            outIm[outBase + k + L] = xi - yi;
          }
        }
      } else if (p === 4) {
        const L2 = 2 * L, L3 = 3 * L, L4 = 4 * L;
        const Cp2 = 2 * Cp, Cp3 = 3 * Cp;
        for (let g = 0; g < Cp; g++) {
          const outBase = g * L4;
          const inBase0 = g * L;
          const inBase1 = (g + Cp) * L;
          const inBase2 = (g + Cp2) * L;
          const inBase3 = (g + Cp3) * L;
          for (let k = 0; k < L; k++) {
            const w1 = k * step;
            const w2 = w1 + w1;
            const w3 = w2 + w1;
            const c1 = cos[w1], s1 = sin[w1];
            const c2 = cos[w2], s2 = sin[w2];
            const c3 = cos[w3], s3 = sin[w3];
            const i0 = inBase0 + k, i1 = inBase1 + k, i2 = inBase2 + k, i3 = inBase3 + k;
            const t0r = inRe[i0], t0i = inIm[i0];
            const x1r = inRe[i1], x1i = inIm[i1];
            const x2r = inRe[i2], x2i = inIm[i2];
            const x3r = inRe[i3], x3i = inIm[i3];
            const t1r = x1r * c1 - x1i * s1, t1i = x1r * s1 + x1i * c1;
            const t2r = x2r * c2 - x2i * s2, t2i = x2r * s2 + x2i * c2;
            const t3r = x3r * c3 - x3i * s3, t3i = x3r * s3 + x3i * c3;
            const a0r = t0r + t2r, a0i = t0i + t2i;
            const a1r = t0r - t2r, a1i = t0i - t2i;
            const b0r = t1r + t3r, b0i = t1i + t3i;
            const b1r = t1r - t3r, b1i = t1i - t3i;
            const o = outBase + k;
            outRe[o] = a0r + b0r;      outIm[o] = a0i + b0i;
            outRe[o + L] = a1r + b1i;  outIm[o + L] = a1i - b1r;
            outRe[o + L2] = a0r - b0r; outIm[o + L2] = a0i - b0i;
            outRe[o + L3] = a1r - b1i; outIm[o + L3] = a1i + b1r;
          }
        }
      } else if (p === 3) {
        const L2 = 2 * L, L3 = 3 * L, Cp2 = 2 * Cp;
        for (let g = 0; g < Cp; g++) {
          const outBase = g * L3;
          const inBase0 = g * L, inBase1 = (g + Cp) * L, inBase2 = (g + Cp2) * L;
          for (let k = 0; k < L; k++) {
            const w1 = k * step, w2 = w1 + w1;
            const c1 = cos[w1], s1 = sin[w1], c2 = cos[w2], s2 = sin[w2];
            const i0 = inBase0 + k, i1 = inBase1 + k, i2 = inBase2 + k;
            const t0r = inRe[i0], t0i = inIm[i0];
            const x1r = inRe[i1], x1i = inIm[i1], x2r = inRe[i2], x2i = inIm[i2];
            const t1r = x1r * c1 - x1i * s1, t1i = x1r * s1 + x1i * c1;
            const t2r = x2r * c2 - x2i * s2, t2i = x2r * s2 + x2i * c2;
            const sr = t1r + t2r, si = t1i + t2i;
            const dr = t1r - t2r, di = t1i - t2i;
            const mr = t0r + C3 * sr, mi = t0i + C3 * si;
            const nr = -S3 * di, ni = S3 * dr;
            const o = outBase + k;
            outRe[o] = t0r + sr;    outIm[o] = t0i + si;
            outRe[o + L] = mr + nr; outIm[o + L] = mi + ni;
            outRe[o + L2] = mr - nr; outIm[o + L2] = mi - ni;
          }
        }
      } else if (p === 5) {
        const L2 = 2 * L, L3 = 3 * L, L4 = 4 * L, L5 = 5 * L;
        const Cp2 = 2 * Cp, Cp3 = 3 * Cp, Cp4 = 4 * Cp;
        for (let g = 0; g < Cp; g++) {
          const outBase = g * L5;
          const inBase0 = g * L, inBase1 = (g + Cp) * L, inBase2 = (g + Cp2) * L, inBase3 = (g + Cp3) * L, inBase4 = (g + Cp4) * L;
          for (let k = 0; k < L; k++) {
            const w1 = k * step, w2 = w1 + w1, w3 = w2 + w1, w4 = w2 + w2;
            const c1 = cos[w1], s1 = sin[w1], c2 = cos[w2], s2 = sin[w2];
            const c3 = cos[w3], s3 = sin[w3], c4 = cos[w4], s4 = sin[w4];
            const i0 = inBase0 + k, i1 = inBase1 + k, i2 = inBase2 + k, i3 = inBase3 + k, i4 = inBase4 + k;
            const t0r = inRe[i0], t0i = inIm[i0];
            const x1r = inRe[i1], x1i = inIm[i1], x2r = inRe[i2], x2i = inIm[i2];
            const x3r = inRe[i3], x3i = inIm[i3], x4r = inRe[i4], x4i = inIm[i4];
            const t1r = x1r * c1 - x1i * s1, t1i = x1r * s1 + x1i * c1;
            const t2r = x2r * c2 - x2i * s2, t2i = x2r * s2 + x2i * c2;
            const t3r = x3r * c3 - x3i * s3, t3i = x3r * s3 + x3i * c3;
            const t4r = x4r * c4 - x4i * s4, t4i = x4r * s4 + x4i * c4;
            const u1r = t1r + t4r, u1i = t1i + t4i, d1r = t1r - t4r, d1i = t1i - t4i;
            const u2r = t2r + t3r, u2i = t2i + t3i, d2r = t2r - t3r, d2i = t2i - t3i;
            const m1r = t0r + C51 * u1r + C52 * u2r, m1i = t0i + C51 * u1i + C52 * u2i;
            const m2r = t0r + C52 * u1r + C51 * u2r, m2i = t0i + C52 * u1i + C51 * u2i;
            const n1r = S51 * d1r + S52 * d2r, n1i = S51 * d1i + S52 * d2i;
            const n2r = S52 * d1r - S51 * d2r, n2i = S52 * d1i - S51 * d2i;
            const o = outBase + k;
            outRe[o] = t0r + u1r + u2r; outIm[o] = t0i + u1i + u2i;
            outRe[o + L] = m1r - n1i;   outIm[o + L] = m1i + n1r;
            outRe[o + L4] = m1r + n1i;  outIm[o + L4] = m1i - n1r;
            outRe[o + L2] = m2r - n2i;  outIm[o + L2] = m2i + n2r;
            outRe[o + L3] = m2r + n2i;  outIm[o + L3] = m2i - n2r;
          }
        }
      } else if (p === 7) {
        const L2 = 2 * L, L3 = 3 * L, L4 = 4 * L, L5 = 5 * L, L6 = 6 * L, L7 = 7 * L;
        const Cp2 = 2 * Cp, Cp3 = 3 * Cp, Cp4 = 4 * Cp, Cp5 = 5 * Cp, Cp6 = 6 * Cp;
        for (let g = 0; g < Cp; g++) {
          const outBase = g * L7;
          const inBase0 = g * L, inBase1 = (g + Cp) * L, inBase2 = (g + Cp2) * L, inBase3 = (g + Cp3) * L;
          const inBase4 = (g + Cp4) * L, inBase5 = (g + Cp5) * L, inBase6 = (g + Cp6) * L;
          for (let k = 0; k < L; k++) {
            const w1 = k * step, w2 = w1 + w1, w3 = w2 + w1, w4 = w2 + w2, w5 = w4 + w1, w6 = w3 + w3;
            const c1 = cos[w1], s1 = sin[w1], c2 = cos[w2], s2 = sin[w2], c3 = cos[w3], s3 = sin[w3];
            const c4 = cos[w4], s4 = sin[w4], c5 = cos[w5], s5 = sin[w5], c6 = cos[w6], s6 = sin[w6];
            const i0 = inBase0 + k, i1 = inBase1 + k, i2 = inBase2 + k, i3 = inBase3 + k;
            const i4 = inBase4 + k, i5 = inBase5 + k, i6 = inBase6 + k;
            const t0r = inRe[i0], t0i = inIm[i0];
            const x1r = inRe[i1], x1i = inIm[i1], x2r = inRe[i2], x2i = inIm[i2], x3r = inRe[i3], x3i = inIm[i3];
            const x4r = inRe[i4], x4i = inIm[i4], x5r = inRe[i5], x5i = inIm[i5], x6r = inRe[i6], x6i = inIm[i6];
            const t1r = x1r * c1 - x1i * s1, t1i = x1r * s1 + x1i * c1;
            const t2r = x2r * c2 - x2i * s2, t2i = x2r * s2 + x2i * c2;
            const t3r = x3r * c3 - x3i * s3, t3i = x3r * s3 + x3i * c3;
            const t4r = x4r * c4 - x4i * s4, t4i = x4r * s4 + x4i * c4;
            const t5r = x5r * c5 - x5i * s5, t5i = x5r * s5 + x5i * c5;
            const t6r = x6r * c6 - x6i * s6, t6i = x6r * s6 + x6i * c6;
            const u1r = t1r + t6r, u1i = t1i + t6i, d1r = t1r - t6r, d1i = t1i - t6i;
            const u2r = t2r + t5r, u2i = t2i + t5i, d2r = t2r - t5r, d2i = t2i - t5i;
            const u3r = t3r + t4r, u3i = t3i + t4i, d3r = t3r - t4r, d3i = t3i - t4i;
            const m1r = t0r + C71 * u1r + C72 * u2r + C73 * u3r, m1i = t0i + C71 * u1i + C72 * u2i + C73 * u3i;
            const m2r = t0r + C72 * u1r + C73 * u2r + C71 * u3r, m2i = t0i + C72 * u1i + C73 * u2i + C71 * u3i;
            const m3r = t0r + C73 * u1r + C71 * u2r + C72 * u3r, m3i = t0i + C73 * u1i + C71 * u2i + C72 * u3i;
            const n1r = S71 * d1r + S72 * d2r + S73 * d3r, n1i = S71 * d1i + S72 * d2i + S73 * d3i;
            const n2r = S72 * d1r - S73 * d2r - S71 * d3r, n2i = S72 * d1i - S73 * d2i - S71 * d3i;
            const n3r = S73 * d1r - S71 * d2r + S72 * d3r, n3i = S73 * d1i - S71 * d2i + S72 * d3i;
            const o = outBase + k;
            outRe[o] = t0r + u1r + u2r + u3r; outIm[o] = t0i + u1i + u2i + u3i;
            outRe[o + L] = m1r - n1i;         outIm[o + L] = m1i + n1r;
            outRe[o + L6] = m1r + n1i;        outIm[o + L6] = m1i - n1r;
            outRe[o + L2] = m2r - n2i;        outIm[o + L2] = m2i + n2r;
            outRe[o + L5] = m2r + n2i;        outIm[o + L5] = m2i - n2r;
            outRe[o + L3] = m3r - n3i;        outIm[o + L3] = m3i + n3r;
            outRe[o + L4] = m3r + n3i;        outIm[o + L4] = m3i - n3r;
          }
        }
      } else {
        const tRe = p > tr.length ? new Float64Array(p) : tr;
        const tIm = p > ti.length ? new Float64Array(p) : ti;
        for (let g = 0; g < Cp; g++) {
          const outBase = g * p * L;
          for (let k = 0; k < L; k++) {
            for (let q = 0; q < p; q++) {
              const i = (g + Cp * q) * L + k;
              const wi = (q * k * step) % n;
              const c = cos[wi], s = sin[wi];
              tRe[q] = inRe[i] * c - inIm[i] * s;
              tIm[q] = inRe[i] * s + inIm[i] * c;
            }
            for (let r = 0; r < p; r++) {
              let sr = 0, si = 0;
              for (let q = 0; q < p; q++) {
                const wi = (q * r * pstep) % n;
                const c = cos[wi], s = sin[wi];
                sr += tRe[q] * c - tIm[q] * s;
                si += tRe[q] * s + tIm[q] * c;
              }
              outRe[outBase + k + r * L] = sr;
              outIm[outBase + k + r * L] = si;
            }
          }
        }
      }
      L *= p;
      [inRe, inIm, outRe, outIm] = [outRe, outIm, inRe, inIm];
    }
    return inRe === aRe ? 0 : 1;
  };
  return { run, stages: stages.length };
}

export function sinePlan(n) {
  const fft = fftPlan(n);
  const aRe = new Float64Array(n), aIm = new Float64Array(n), bRe = new Float64Array(n), bIm = new Float64Array(n);
  const half = Math.ceil(n / 2);
  // e^{-i pi k / (2n)}, the twiddle that turns an n-point FFT into a cosine transform.
  const twRe = new Float64Array(n), twIm = new Float64Array(n);
  for (let k = 0; k < n; k++) { twRe[k] = Math.cos((Math.PI * k) / (2 * n)); twIm[k] = -Math.sin((Math.PI * k) / (2 * n)); }
  const result = (which) => (which === 0 ? [aRe, aIm] : [bRe, bIm]);

  // The sine transform of x is the cosine transform of (-1)^j x[j], read backwards.
  const forward = (src, srcOff, srcStride, dst, dstOff, dstStride) => {
    for (let m = 0; m < half; m++) {
      aRe[m] = src[srcOff + 2 * m * srcStride];
      aIm[m] = 0;
    }
    for (let m = 0; 2 * m + 1 < n; m++) {
      aRe[n - 1 - m] = -src[srcOff + (2 * m + 1) * srcStride];
      aIm[n - 1 - m] = 0;
    }
    const [re, im] = result(fft.run(aRe, aIm, bRe, bIm));
    for (let k = 0; k < n; k++) dst[dstOff + (n - 1 - k) * dstStride] = re[k] * twRe[k] - im[k] * twIm[k];
  };

  const inverse = (src, srcOff, srcStride, dst, dstOff, dstStride) => {
    // c[0] = X[n-1] / 2 and c[k] = X[n-1-k], then a cosine transform of the third kind.
    const c0 = src[srcOff + (n - 1) * srcStride] / 2;
    aRe[0] = c0;
    aIm[0] = 0;
    for (let k = 1; k < n; k++) {
      const ck = src[srcOff + (n - 1 - k) * srcStride];
      aRe[k] = ck * twRe[k];
      aIm[k] = ck * twIm[k];
    }
    const [re] = result(fft.run(aRe, aIm, bRe, bIm));
    const scale = 2 / n;
    for (let m = 0; m < half; m++) dst[dstOff + 2 * m * dstStride] = scale * re[m];
    for (let m = 0; 2 * m + 1 < n; m++) dst[dstOff + (2 * m + 1) * dstStride] = -scale * re[n - 1 - m];
  };

  return { n, forward, inverse };
}

// A 2D FFT of (re, im) laid out row by row, in place, forward (e^{-2 pi i jk/n}) or inverse
// (e^{+2 pi i jk/n}, without the 1/n). Plans are cached by length.
const plans = new Map();
const planFor = (n) => { let p = plans.get(n); if (!p) { p = fftPlan(n); plans.set(n, p); } return p; };
export function fft2(re, im, nx, ny, inverse = false) {
  const aRe = new Float64Array(Math.max(nx, ny)), aIm = new Float64Array(Math.max(nx, ny));
  const bRe = new Float64Array(Math.max(nx, ny)), bIm = new Float64Array(Math.max(nx, ny));
  const sign = inverse ? -1 : 1;
  const line = (plan, n, get, set) => {
    for (let i = 0; i < n; i++) { aRe[i] = get(i, 0); aIm[i] = sign * get(i, 1); }
    const which = plan.run(aRe, aIm, bRe, bIm);
    const [oRe, oIm] = which === 0 ? [aRe, aIm] : [bRe, bIm];
    for (let i = 0; i < n; i++) set(i, oRe[i], sign * oIm[i]);
  };
  const px = planFor(nx), py = planFor(ny);
  for (let y = 0; y < ny; y++) line(px, nx, (i, c) => (c ? im : re)[y * nx + i], (i, r, m) => { re[y * nx + i] = r; im[y * nx + i] = m; });
  for (let x = 0; x < nx; x++) line(py, ny, (i, c) => (c ? im : re)[i * nx + x], (i, r, m) => { re[i * nx + x] = r; im[i * nx + x] = m; });
}
