// Interactive demos and prediction checks for Track C:
// C1 (code-simulation-loop.html), C2 (code-grids-and-interpolation.html), C3 (marbler-engineering-notes.html).
import { initPageChrome } from './chrome.js';
import { mountQuiz } from './widgets.js';

const pageSlug = document.body.dataset.page || '';
initPageChrome(pageSlug);

if (pageSlug === 'code-simulation-loop.html') {
  initC1();
} else if (pageSlug === 'code-grids-and-interpolation.html') {
  initC2();
} else if (pageSlug === 'marbler-engineering-notes.html') {
  initC3();
}

function setupHiDPI(canvas, logicalW, logicalH) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(logicalW * dpr) || canvas.height !== Math.round(logicalH * dpr)) {
    canvas.width = Math.round(logicalW * dpr);
    canvas.height = Math.round(logicalH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

// ============================================================================
// C1 — Timestep, Integrator & Substep Drift Lab
// ============================================================================
function initC1() {
  const animCanvas = document.getElementById('c1-anim-canvas');
  const graphCanvas = document.getElementById('c1-graph-canvas');
  if (!animCanvas || !graphCanvas) return;

  const showExplicitEl = document.getElementById('c1-show-explicit');
  const showSecondEl = document.getElementById('c1-show-second');
  const showExactEl = document.getElementById('c1-show-exact');
  const secondLabelEl = document.getElementById('c1-second-label');
  const dtSlider = document.getElementById('c1-dt');
  const dtValEl = document.getElementById('c1-dt-val');
  const stepBtn = document.getElementById('c1-step');
  const runBtn = document.getElementById('c1-run');
  const resetBtn = document.getElementById('c1-reset');
  const clipBadge = document.getElementById('c1-clip-badge');
  const readoutsEl = document.getElementById('c1-readouts');
  const scenarioBtns = [...document.querySelectorAll('[data-c1-scenario]')];
  const subBtns = [...document.querySelectorAll('[data-c1-sub]')];
  const hzBtns = [...document.querySelectorAll('[data-c1-hz]')];

  const K = 4.0;
  const E0 = 2.0; // 0.5 * v0^2 + 0.5 * K * x0^2 with x0=1, v0=0

  let scenario = 'spring'; // 'spring' | 'easing'
  let dt = 0.15;
  let substeps = 1;
  let hzMode = 'custom'; // 'custom' | '30' | '60'
  let running = false;
  let rafId = 0;
  let lastStamp = 0;
  let animAccum = 0;

  let t = 0;
  let frames = 0;
  let expState = { x: 1, v: 0, r: 0.1 };
  let secState = { x: 1, v: 0, r: 0.1 };
  let history = [];
  let secMinDrift = 0;
  let secMaxDrift = 0;

  const getConfig = () => (scenario === 'spring'
    ? { tMax: 10, yMin: -2.5, yMax: 2.5, yLabel: 'position x' }
    : { tMax: 4, yMin: 0, yMax: 1.6, yLabel: 'radius r' });

  const exactAt = (time) => (scenario === 'spring'
    ? Math.cos(2 * time)
    : 1.0 - 0.9 * Math.exp(-2 * time));

  const energyOf = (st) => 0.5 * st.v * st.v + 0.5 * K * st.x * st.x;

  function resetSim() {
    running = false;
    runBtn.textContent = 'Run';
    t = 0;
    frames = 0;
    expState = { x: 1.0, v: 0.0, r: 0.1 };
    secState = { x: 1.0, v: 0.0, r: 0.1 };
    secMinDrift = 0;
    secMaxDrift = 0;
    history = [{
      t: 0,
      expVal: scenario === 'spring' ? 1.0 : 0.1,
      secVal: scenario === 'spring' ? 1.0 : 0.1,
      exVal: scenario === 'spring' ? 1.0 : 0.1,
      expE: E0,
      secE: E0,
    }];
    render();
  }

  function stepOneFrame() {
    const cfg = getConfig();
    if (t >= cfg.tMax - 1e-9) {
      running = false;
      runBtn.textContent = 'Run';
      return;
    }
    const h = dt / substeps;
    for (let s = 0; s < substeps; s++) {
      if (scenario === 'spring') {
        const aExp = -K * expState.x;
        expState.x += expState.v * h;
        expState.v += aExp * h;

        secState.v += (-K * secState.x) * h;
        secState.x += secState.v * h;
      } else {
        expState.r += 2.0 * (1.0 - expState.r) * h;

        const rMid = secState.r + (1.0 - secState.r) * h;
        secState.r += 2.0 * (1.0 - rMid) * h;
      }
    }
    t += dt;
    frames += 1;

    const expE = scenario === 'spring' ? energyOf(expState) : 0;
    const secE = scenario === 'spring' ? energyOf(secState) : 0;
    if (scenario === 'spring' && Number.isFinite(secE)) {
      const dPct = ((secE - E0) / E0) * 100;
      if (dPct < secMinDrift) secMinDrift = dPct;
      if (dPct > secMaxDrift) secMaxDrift = dPct;
    }

    history.push({
      t,
      expVal: scenario === 'spring' ? expState.x : expState.r,
      secVal: scenario === 'spring' ? secState.x : secState.r,
      exVal: exactAt(t),
      expE,
      secE,
    });
    if (t >= cfg.tMax - 1e-9) {
      running = false;
      runBtn.textContent = 'Run';
    }
    render();
  }

  function fmtErr(v) {
    if (!Number.isFinite(v)) return '∞';
    if (v >= 1000) return v.toExponential(2);
    return v.toFixed(4);
  }

  function fmtPct(pct) {
    if (!Number.isFinite(pct)) return '∞';
    const sign = pct >= 0 ? '+' : '';
    if (Math.abs(pct) >= 1e6) return `${sign}${pct.toExponential(2)}%`;
    if (Math.abs(pct) >= 1000) return `${sign}${Math.round(pct).toLocaleString('en-US')}%`;
    return `${sign}${pct.toFixed(1)}%`;
  }

  function drawSpringCoil(ctx, x1, x2, y, coils, amp) {
    ctx.beginPath();
    ctx.moveTo(x1, y);
    const span = x2 - x1;
    const lead = Math.min(12, Math.max(4, Math.abs(span) * 0.12)) * Math.sign(span || 1);
    const sStart = x1 + lead;
    const sEnd = x2 - lead;
    ctx.lineTo(sStart, y);
    for (let i = 1; i <= coils; i++) {
      const f = (i - 0.5) / coils;
      const sx = sStart + (sEnd - sStart) * f;
      const sy = y + (i % 2 === 0 ? -amp : amp);
      ctx.lineTo(sx, sy);
    }
    ctx.lineTo(sEnd, y);
    ctx.lineTo(x2, y);
    ctx.stroke();
  }

  function render() {
    const cfg = getConfig();
    const showExp = showExplicitEl.checked;
    const showSec = showSecondEl.checked;
    const showEx = showExactEl.checked;
    const last = history[history.length - 1];

    let anyClipped = false;
    for (const pt of history) {
      if (showExp && (!Number.isFinite(pt.expVal) || pt.expVal < cfg.yMin || pt.expVal > cfg.yMax)) {
        anyClipped = true;
      }
      if (showSec && (!Number.isFinite(pt.secVal) || pt.secVal < cfg.yMin || pt.secVal > cfg.yMax)) {
        anyClipped = true;
      }
    }
    clipBadge.hidden = !anyClipped;

    // 1. Left visual canvas
    const aw = 320;
    const ah = 290;
    const actx = setupHiDPI(animCanvas, aw, ah);
    actx.clearRect(0, 0, aw, ah);
    actx.fillStyle = '#0c0e12';
    actx.fillRect(0, 0, aw, ah);

    if (scenario === 'spring') {
      const wallX = 24;
      const plotL = 36;
      const plotR = aw - 22;
      const toX = (val) => {
        const clamped = Math.max(-2.5, Math.min(2.5, Number.isFinite(val) ? val : Math.sign(val || 1) * 2.5));
        return plotL + ((clamped + 2.5) / 5.0) * (plotR - plotL);
      };
      const zeroX = toX(0);

      // Wall & scale ticks
      actx.fillStyle = '#242830';
      actx.fillRect(0, 26, wallX, ah - 54);
      actx.strokeStyle = '#3b4048';
      actx.lineWidth = 1.5;
      actx.beginPath();
      actx.moveTo(wallX, 26);
      actx.lineTo(wallX, ah - 28);
      actx.stroke();

      actx.strokeStyle = '#2d3137';
      actx.setLineDash([4, 4]);
      actx.beginPath();
      actx.moveTo(zeroX, 26);
      actx.lineTo(zeroX, ah - 28);
      actx.stroke();
      actx.setLineDash([]);

      actx.fillStyle = '#878e99';
      actx.font = '11px ui-monospace, monospace';
      actx.textAlign = 'center';
      for (const tick of [-2, -1, 0, 1, 2]) {
        const tx = toX(tick);
        actx.fillText(String(tick), tx, ah - 10);
      }
      actx.textAlign = 'left';
      actx.fillStyle = '#b2b7c0';
      actx.font = '600 12px system-ui, sans-serif';
      actx.fillText('Live spring weights (x in [-2.5, 2.5])', 12, 18);

      const rows = [
        { show: showEx, label: 'Exact cos(2t)', val: last.exVal, color: '#e6e8eb', y: 78 },
        { show: showSec, label: 'Symplectic Euler', val: last.secVal, color: '#60a5fa', y: 152 },
        { show: showExp, label: 'Explicit Euler', val: last.expVal, color: '#f87171', y: 226 },
      ];

      for (const row of rows) {
        if (!row.show) continue;
        const bx = toX(row.val);
        const clipped = !Number.isFinite(row.val) || row.val < -2.5 || row.val > 2.5;
        actx.strokeStyle = row.color;
        actx.lineWidth = 1.8;
        drawSpringCoil(actx, wallX, bx - 11, row.y, 8, 7);

        actx.fillStyle = row.color;
        actx.fillRect(bx - 11, row.y - 11, 22, 22);
        actx.fillStyle = '#0c0e12';
        actx.fillRect(bx - 3, row.y - 3, 6, 6);

        actx.fillStyle = row.color;
        actx.font = '600 11.5px system-ui, sans-serif';
        actx.fillText(
          clipped ? `${row.label} — Off-chart!` : `${row.label}: ${row.val.toFixed(2)}`,
          wallX + 8,
          row.y - 19,
        );
      }
    } else {
      // Scenario 2: expanding circles
      const cx = aw / 2;
      const cy = ah / 2 + 10;
      const pxPerUnit = 74;

      actx.fillStyle = '#b2b7c0';
      actx.font = '600 12px system-ui, sans-serif';
      actx.fillText('Drop radius r vs. target R = 1.0', 12, 18);

      // Target ring R = 1.0
      actx.strokeStyle = '#64748b';
      actx.lineWidth = 1.4;
      actx.setLineDash([5, 4]);
      actx.beginPath();
      actx.arc(cx, cy, 1.0 * pxPerUnit, 0, Math.PI * 2);
      actx.stroke();
      actx.setLineDash([]);
      actx.fillStyle = '#878e99';
      actx.font = '11px ui-monospace, monospace';
      actx.fillText('R_target = 1.0', cx + 48, cy - 66);

      const drawCircle = (val, color, dashed, lw) => {
        const r = Math.max(0, Math.min(1.6, Number.isFinite(val) ? val : 1.6));
        actx.strokeStyle = color;
        actx.lineWidth = lw;
        if (dashed) actx.setLineDash([4, 3]);
        actx.beginPath();
        actx.arc(cx, cy, r * pxPerUnit, 0, Math.PI * 2);
        actx.stroke();
        actx.setLineDash([]);
      };

      if (showEx) drawCircle(last.exVal, '#e6e8eb', true, 1.8);
      if (showSec) drawCircle(last.secVal, '#60a5fa', false, 2.5);
      if (showExp) drawCircle(last.expVal, '#f87171', false, 2.5);

      actx.font = '11px ui-monospace, monospace';
      let ly = ah - 10;
      if (showExp) {
        actx.fillStyle = '#f87171';
        actx.fillText(`Explicit r=${Number.isFinite(last.expVal) ? last.expVal.toFixed(3) : '∞'}`, 12, ly);
      }
      if (showSec) {
        actx.fillStyle = '#60a5fa';
        actx.fillText(`Midpoint r=${last.secVal.toFixed(3)}`, 165, ly);
      }
    }

    // 2. Right time-series graph
    const gw = 580;
    const gh = 290;
    const gctx = setupHiDPI(graphCanvas, gw, gh);
    gctx.clearRect(0, 0, gw, gh);
    gctx.fillStyle = '#0c0e12';
    gctx.fillRect(0, 0, gw, gh);

    const padL = 48;
    const padR = 16;
    const padT = 22;
    const padB = 34;
    const plotW = gw - padL - padR;
    const plotH = gh - padT - padB;

    const toGX = (time) => padL + (time / cfg.tMax) * plotW;
    const toGY = (val) => padT + ((cfg.yMax - val) / (cfg.yMax - cfg.yMin)) * plotH;

    // Grid & axes
    gctx.strokeStyle = '#1f232a';
    gctx.lineWidth = 1;
    const yTicks = scenario === 'spring' ? [-2.5, -2, -1, 0, 1, 2, 2.5] : [0, 0.4, 0.8, 1.0, 1.2, 1.6];
    gctx.font = '11px ui-monospace, monospace';
    gctx.fillStyle = '#878e99';
    gctx.textAlign = 'right';
    for (const yv of yTicks) {
      const py = toGY(yv);
      gctx.beginPath();
      gctx.moveTo(padL, py);
      gctx.lineTo(gw - padR, py);
      gctx.stroke();
      if (yv === 0 || (scenario === 'easing' && yv === 1.0)) {
        gctx.strokeStyle = '#3b4048';
        gctx.beginPath();
        gctx.moveTo(padL, py);
        gctx.lineTo(gw - padR, py);
        gctx.stroke();
        gctx.strokeStyle = '#1f232a';
      }
      gctx.fillText(yv.toFixed(1), padL - 6, py + 4);
    }

    gctx.textAlign = 'center';
    const xStep = scenario === 'spring' ? 2 : 1;
    for (let tv = 0; tv <= cfg.tMax; tv += xStep) {
      const px = toGX(tv);
      gctx.beginPath();
      gctx.moveTo(px, padT);
      gctx.lineTo(px, gh - padB);
      gctx.stroke();
      gctx.fillText(`${tv}s`, px, gh - padB + 16);
    }
    gctx.fillStyle = '#b2b7c0';
    gctx.textAlign = 'left';
    gctx.font = '600 11.5px system-ui, sans-serif';
    gctx.fillText(`Locked y-axis [${cfg.yMin}, ${cfg.yMax}] · ${cfg.yLabel} over time t`, padL, 14);

    // Plot frame border
    gctx.strokeStyle = '#2d3137';
    gctx.strokeRect(padL, padT, plotW, plotH);

    // Clip curves to plot area
    gctx.save();
    gctx.beginPath();
    gctx.rect(padL, padT, plotW, plotH);
    gctx.clip();

    // Exact reference smooth curve across full window
    if (showEx) {
      gctx.strokeStyle = 'rgba(230, 232, 235, 0.75)';
      gctx.lineWidth = 1.6;
      gctx.setLineDash([5, 4]);
      gctx.beginPath();
      const samples = 240;
      for (let i = 0; i <= samples; i++) {
        const ts = (i / samples) * cfg.tMax;
        const px = toGX(ts);
        const py = toGY(exactAt(ts));
        if (i === 0) gctx.moveTo(px, py);
        else gctx.lineTo(px, py);
      }
      gctx.stroke();
      gctx.setLineDash([]);
    }

    const drawSeries = (key, color) => {
      gctx.strokeStyle = color;
      gctx.lineWidth = 2;
      gctx.beginPath();
      let started = false;
      for (let i = 0; i < history.length; i++) {
        const pt = history[i];
        const raw = pt[key];
        if (!Number.isFinite(raw)) break;
        const px = toGX(pt.t);
        const clampedY = Math.max(cfg.yMin - 2, Math.min(cfg.yMax + 2, raw));
        const py = toGY(clampedY);
        if (!started) {
          gctx.moveTo(px, py);
          started = true;
        } else {
          gctx.lineTo(px, py);
        }
      }
      gctx.stroke();

      // Discrete dots at every frame
      gctx.fillStyle = color;
      for (let i = 0; i < history.length; i++) {
        const pt = history[i];
        const raw = pt[key];
        if (!Number.isFinite(raw)) continue;
        const px = toGX(pt.t);
        if (raw >= cfg.yMin && raw <= cfg.yMax) {
          gctx.beginPath();
          gctx.arc(px, toGY(raw), history.length > 90 ? 2 : 3.2, 0, Math.PI * 2);
          gctx.fill();
        }
      }
    };

    if (showSec) drawSeries('secVal', '#60a5fa');
    if (showExp) drawSeries('expVal', '#f87171');
    gctx.restore();

    // Draw border clip arrows & badge if any series leaves locked range
    const drawClipMarkers = (key, color) => {
      let clippedAny = false;
      gctx.fillStyle = color;
      for (let i = 0; i < history.length; i++) {
        const pt = history[i];
        const raw = pt[key];
        if (!Number.isFinite(raw) || raw > cfg.yMax) {
          clippedAny = true;
          const px = Math.min(gw - padR, toGX(pt.t));
          gctx.beginPath();
          gctx.moveTo(px, padT + 2);
          gctx.lineTo(px - 4, padT + 9);
          gctx.lineTo(px + 4, padT + 9);
          gctx.fill();
        } else if (raw < cfg.yMin) {
          clippedAny = true;
          const px = Math.min(gw - padR, toGX(pt.t));
          gctx.beginPath();
          gctx.moveTo(px, gh - padB - 2);
          gctx.lineTo(px - 4, gh - padB - 9);
          gctx.lineTo(px + 4, gh - padB - 9);
          gctx.fill();
        }
      }
      return clippedAny;
    };

    const expClipped = showExp && drawClipMarkers('expVal', '#f87171');
    const secClipped = showSec && drawClipMarkers('secVal', '#60a5fa');
    if (expClipped || secClipped) {
      gctx.fillStyle = 'rgba(248, 113, 113, 0.2)';
      gctx.strokeStyle = '#f87171';
      gctx.lineWidth = 1;
      gctx.fillRect(gw - padR - 86, padT + 8, 78, 22);
      gctx.strokeRect(gw - padR - 86, padT + 8, 78, 22);
      gctx.fillStyle = '#fecaca';
      gctx.font = '700 11px system-ui, sans-serif';
      gctx.textAlign = 'center';
      gctx.fillText('Off-chart!', gw - padR - 47, padT + 23);
    }

    // 3. Live numeric readouts
    const h = dt / substeps;
    const expErr = Math.abs(last.expVal - last.exVal);
    const secErr = Math.abs(last.secVal - last.exVal);
    const secName = scenario === 'spring' ? 'Symplectic' : 'Midpoint';

    const items = [
      `Sim Time t: <strong>${t.toFixed(2)} s</strong>`,
      `Frames: <strong>${frames}</strong>`,
      `Substep h = dt/N: <strong>${h.toFixed(4)} s</strong>`,
      `Explicit Error |val − exact|: <strong style="color:#f87171">${fmtErr(expErr)}</strong>`,
      `${secName} Error |val − exact|: <strong style="color:#60a5fa">${fmtErr(secErr)}</strong>`,
    ];

    if (scenario === 'spring') {
      const expDrift = ((last.expE - E0) / E0) * 100;
      const secDrift = ((last.secE - E0) / E0) * 100;
      items.push(`Explicit Energy Drift: <strong style="color:#f87171">${fmtPct(expDrift)}</strong>`);
      const bandNote = frames > 0 ? ` (band ${fmtPct(secMinDrift)} to ${fmtPct(secMaxDrift)})` : '';
      items.push(`Symplectic Energy Drift: <strong style="color:#60a5fa">${fmtPct(secDrift)}</strong>${bandNote}`);
    } else {
      items.push(`Explicit r: <strong style="color:#f87171">${Number.isFinite(last.expVal) ? last.expVal.toFixed(4) : '∞'}</strong>`);
      items.push(`Midpoint r: <strong style="color:#60a5fa">${last.secVal.toFixed(4)}</strong>`);
    }

    readoutsEl.innerHTML = items.map((html) => `<span class="readout">${html}</span>`).join('');
  }

  function animLoop(stamp) {
    rafId = 0;
    if (!running) return;
    const elapsed = Math.min(0.05, (stamp - lastStamp) / 1000);
    lastStamp = stamp;
    animAccum += elapsed * 2.2; // lively playback pace
    let guard = 0;
    while (animAccum >= dt && running && guard < 12) {
      animAccum -= dt;
      stepOneFrame();
      guard++;
    }
    if (running) rafId = requestAnimationFrame(animLoop);
  }

  function updateDtDisplay() {
    dtValEl.textContent = `${dt.toFixed(hzMode === 'custom' ? 2 : 3)} s`;
  }

  scenarioBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      scenario = btn.dataset.c1Scenario;
      scenarioBtns.forEach((b) => b.classList.toggle('active', b === btn));
      secondLabelEl.textContent = scenario === 'spring' ? 'Symplectic Euler' : 'Midpoint (2-Stage)';
      resetSim();
    });
  });

  subBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      substeps = Number(btn.dataset.c1Sub);
      subBtns.forEach((b) => b.classList.toggle('active', b === btn));
      resetSim();
    });
  });

  hzBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      hzMode = btn.dataset.c1Hz;
      hzBtns.forEach((b) => b.classList.toggle('active', b === btn));
      if (hzMode === '30') {
        dt = 1 / 30;
        dtSlider.value = '0.03';
      } else if (hzMode === '60') {
        dt = 1 / 60;
        dtSlider.value = '0.02';
      } else {
        dt = Number(dtSlider.value);
      }
      updateDtDisplay();
      resetSim();
    });
  });

  dtSlider.addEventListener('input', () => {
    hzMode = 'custom';
    hzBtns.forEach((b) => b.classList.toggle('active', b.dataset.c1Hz === 'custom'));
    dt = Number(dtSlider.value);
    updateDtDisplay();
    resetSim();
  });

  [showExplicitEl, showSecondEl, showExactEl].forEach((cb) => {
    cb.addEventListener('change', render);
  });

  stepBtn.addEventListener('click', () => {
    running = false;
    runBtn.textContent = 'Run';
    stepOneFrame();
  });

  runBtn.addEventListener('click', () => {
    const cfg = getConfig();
    if (!running && t >= cfg.tMax - 1e-9) {
      resetSim();
    }
    running = !running;
    runBtn.textContent = running ? 'Pause' : 'Run';
    if (running) {
      lastStamp = performance.now();
      animAccum = dt; // advance one frame immediately on press
      if (!rafId) rafId = requestAnimationFrame(animLoop);
    }
  });

  resetBtn.addEventListener('click', resetSim);

  // Prediction quiz widget
  mountQuiz(document.getElementById('c1-quiz'), {
    kicker: 'Quick check before running',
    prompt: 'On Oscillating Spring at dt = 0.20 s and Substeps = 1, which method injects energy every step and shoots off the [-2.5, 2.5] chart?',
    options: [
      'Explicit Euler explodes; Symplectic Euler stays inside a repeating band',
      'Symplectic Euler explodes; Explicit Euler decays to zero',
      'Both stay inside [-1, 1] because dt < 1.0',
    ],
    answerIndex: 0,
    explanation: 'Explicit Euler multiplies swing energy by 1 + 4 × 0.20² = 1.16 on every step, while Symplectic Euler stays trapped in a repeating −17% to +25% band until h crosses 1.00 s.',
  });

  // Initial state: show a vivid 40-frame preview at default dt = 0.15 s
  updateDtDisplay();
  resetSim();
  for (let i = 0; i < 40; i++) stepOneFrame();
}

// ============================================================================
// C2 — Flat-Array Memory Strip & Live Bilinear Probe
// ============================================================================
function initC2() {
  const canvas = document.getElementById('c2-grid-canvas');
  if (!canvas) return;

  const pxSlider = document.getElementById('c2-px');
  const pySlider = document.getElementById('c2-py');
  const paintSlider = document.getElementById('c2-paint');
  const pxValEl = document.getElementById('c2-px-val');
  const pyValEl = document.getElementById('c2-py-val');
  const paintValEl = document.getElementById('c2-paint-val');
  const readoutsEl = document.getElementById('c2-readouts');
  const stripEl = document.getElementById('c2-mem-strip');
  const presetBtns = [...document.querySelectorAll('[data-c2-preset]')];
  const viewBtns = [...document.querySelectorAll('[data-c2-view]')];

  const W = 6;
  const H = 6;
  const grid = new Float32Array(W * H);
  let probeX = 2.30;
  let probeY = 2.70;
  let paintValue = 100;
  let viewMode = 'bilinear'; // 'nearest' | 'bilinear'

  const CORNER_COLORS = {
    c00: '#f59e0b', // amber
    c10: '#2dd4bf', // teal
    c01: '#a78bfa', // violet
    c11: '#fb7185', // rose
  };

  function sampleDetails(x, y) {
    const xc = Math.max(0, Math.min(W - 1, x));
    const yc = Math.max(0, Math.min(H - 1, y));
    const x0 = Math.floor(xc);
    const y0 = Math.floor(yc);
    const x1 = Math.min(x0 + 1, W - 1);
    const y1 = Math.min(y0 + 1, H - 1);
    const fx = xc - x0;
    const fy = yc - y0;
    const idx00 = y0 * W + x0;
    const idx10 = y0 * W + x1;
    const idx01 = y1 * W + x0;
    const idx11 = y1 * W + x1;
    const v00 = grid[idx00];
    const v10 = grid[idx10];
    const v01 = grid[idx01];
    const v11 = grid[idx11];
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;
    const top = v00 * (1 - fx) + v10 * fx;
    const bot = v01 * (1 - fx) + v11 * fx;
    const vBi = top * (1 - fy) + bot * fy;
    const nearX = Math.round(xc);
    const nearY = Math.round(yc);
    const vNear = grid[nearY * W + nearX];
    return { xc, yc, x0, y0, x1, y1, fx, fy, idx00, idx10, idx01, idx11, v00, v10, v01, v11, w00, w10, w01, w11, vBi, vNear };
  }

  function applyPreset(name) {
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const idx = j * W + i;
        if (name === 'ramp') grid[idx] = 10 * (i + j);
        else if (name === 'single') grid[idx] = (i === 2 && j === 2) ? 100 : 0;
        else if (name === 'checker') grid[idx] = ((i + j) % 2 === 0) ? 100 : 0;
      }
    }
    render();
  }

  function valToRGB(v) {
    const t = Math.max(0, Math.min(1, v / 100));
    // Deep slate #12161f -> teal-slate #255b60 -> warm gold #e9cf7a
    let r, g, b;
    if (t < 0.5) {
      const u = t * 2;
      r = 18 + u * (36 - 18);
      g = 22 + u * (96 - 22);
      b = 31 + u * (102 - 31);
    } else {
      const u = (t - 0.5) * 2;
      r = 36 + u * (233 - 36);
      g = 96 + u * (207 - 96);
      b = 102 + u * (122 - 102);
    }
    return [Math.round(r), Math.round(g), Math.round(b)];
  }

  // Build 36 memory strip cells once
  stripEl.style.gridTemplateColumns = 'repeat(auto-fill, minmax(46px, 1fr))';
  const stripCells = [];
  for (let i = 0; i < W * H; i++) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;padding:4px 2px;border-radius:6px;border:1px solid var(--border);background:var(--bg-850);color:var(--ink-100);cursor:pointer;font-family:ui-monospace,monospace;line-height:1.25;';
    cell.addEventListener('click', (e) => {
      grid[i] = e.shiftKey ? 0 : paintValue;
      render();
    });
    stripEl.append(cell);
    stripCells.push(cell);
  }

  function render() {
    const size = 360;
    const cellSize = size / W;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');

    // Render pixel-by-pixel heatmap with exact pixel-to-cell-center alignment:
    // x = px / cellSize - 0.5, y = py / cellSize - 0.5
    const img = ctx.createImageData(size, size);
    const data = img.data;
    for (let py = 0; py < size; py++) {
      const gy = py / cellSize - 0.5;
      const yc = Math.max(0, Math.min(H - 1, gy));
      const y0 = Math.floor(yc);
      const y1 = Math.min(y0 + 1, H - 1);
      const fy = yc - y0;
      const ny = Math.round(yc);

      for (let px = 0; px < size; px++) {
        const gx = px / cellSize - 0.5;
        const xc = Math.max(0, Math.min(W - 1, gx));
        let val;
        if (viewMode === 'nearest') {
          val = grid[ny * W + Math.round(xc)];
        } else {
          const x0 = Math.floor(xc);
          const x1 = Math.min(x0 + 1, W - 1);
          const fx = xc - x0;
          const v00 = grid[y0 * W + x0];
          const v10 = grid[y0 * W + x1];
          const v01 = grid[y1 * W + x0];
          const v11 = grid[y1 * W + x1];
          const top = v00 * (1 - fx) + v10 * fx;
          const bot = v01 * (1 - fx) + v11 * fx;
          val = top * (1 - fy) + bot * fy;
        }
        const [r, g, b] = valToRGB(val);
        const off = (py * size + px) * 4;
        data[off] = r;
        data[off + 1] = g;
        data[off + 2] = b;
        data[off + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    // Tile borders
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1;
    for (let i = 1; i < W; i++) {
      ctx.beginPath();
      ctx.moveTo(i * cellSize, 0);
      ctx.lineTo(i * cellSize, size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i * cellSize);
      ctx.lineTo(size, i * cellSize);
      ctx.stroke();
    }

    // Small dots + value labels at every integer cell center (i, j)
    ctx.font = '600 10.5px ui-monospace, monospace';
    ctx.textAlign = 'center';
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const cx = (i + 0.5) * cellSize;
        const cy = (j + 0.5) * cellSize;
        const v = grid[j * W + i];
        ctx.fillStyle = v > 62 ? 'rgba(15, 18, 24, 0.72)' : 'rgba(230, 232, 235, 0.78)';
        ctx.beginPath();
        ctx.arc(cx, cy, 2.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillText(String(Math.round(v)), cx, cy + 16);
      }
    }

    const d = sampleDetails(probeX, probeY);
    const pCx = (d.xc + 0.5) * cellSize;
    const pCy = (d.yc + 0.5) * cellSize;

    // Active 4-corner blending box
    const x0Px = (d.x0 + 0.5) * cellSize;
    const y0Px = (d.y0 + 0.5) * cellSize;
    const x1Px = (d.x1 + 0.5) * cellSize;
    const y1Px = (d.y1 + 0.5) * cellSize;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0Px, y0Px, x1Px - x0Px, y1Px - y0Px);

    // Sub-rectangle crosshairs inside the blending cell
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pCx, y0Px);
    ctx.lineTo(pCx, y1Px);
    ctx.moveTo(x0Px, pCy);
    ctx.lineTo(x1Px, pCy);
    ctx.stroke();
    ctx.setLineDash([]);

    // Highlight the 4 corners in matching colors
    const corners = [
      { x: x0Px, y: y0Px, color: CORNER_COLORS.c00, tag: '00' },
      { x: x1Px, y: y0Px, color: CORNER_COLORS.c10, tag: '10' },
      { x: x0Px, y: y1Px, color: CORNER_COLORS.c01, tag: '01' },
      { x: x1Px, y: y1Px, color: CORNER_COLORS.c11, tag: '11' },
    ];
    for (const c of corners) {
      ctx.strokeStyle = c.color;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(c.x, c.y, 7.5, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Draggable probe crosshair
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(pCx - 10, pCy);
    ctx.lineTo(pCx + 10, pCy);
    ctx.moveTo(pCx, pCy - 10);
    ctx.lineTo(pCx, pCy + 10);
    ctx.stroke();
    ctx.fillStyle = '#0c0e12';
    ctx.strokeStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(pCx, pCy, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Update 36-slot memory strip
    const slotMarks = new Map();
    const markSlot = (idx, color, label) => {
      if (!slotMarks.has(idx)) slotMarks.set(idx, { color, labels: [] });
      slotMarks.get(idx).labels.push(label);
    };
    markSlot(d.idx00, CORNER_COLORS.c00, '00');
    markSlot(d.idx10, CORNER_COLORS.c10, '10');
    markSlot(d.idx01, CORNER_COLORS.c01, '01');
    markSlot(d.idx11, CORNER_COLORS.c11, '11');

    for (let i = 0; i < W * H; i++) {
      const cell = stripCells[i];
      const mark = slotMarks.get(i);
      const val = Math.round(grid[i]);
      if (mark) {
        cell.style.borderColor = mark.color;
        cell.style.boxShadow = `inset 0 0 0 1px ${mark.color}`;
        cell.style.background = 'rgba(255,255,255,0.08)';
        cell.innerHTML = `<span style="font-size:9.5px;color:${mark.color}">[${i}] ${mark.labels.join('/')}</span><strong style="font-size:12px">${val}</strong>`;
      } else {
        cell.style.borderColor = 'var(--border)';
        cell.style.boxShadow = 'none';
        cell.style.background = 'var(--bg-850)';
        cell.innerHTML = `<span style="font-size:9.5px;color:var(--ink-400)">[${i}]</span><span style="font-size:12px;color:var(--ink-300)">${val}</span>`;
      }
    }

    // Update readouts
    const wSum = d.w00 + d.w10 + d.w01 + d.w11;
    pxValEl.textContent = probeX.toFixed(2);
    pyValEl.textContent = probeY.toFixed(2);
    pxSlider.value = probeX.toFixed(2);
    pySlider.value = probeY.toFixed(2);
    paintValEl.textContent = String(paintValue);

    readoutsEl.innerHTML = [
      `Probe (x, y): <strong>(${probeX.toFixed(2)}, ${probeY.toFixed(2)})</strong>`,
      `Base (x0, y0): <strong>(${d.x0}, ${d.y0})</strong> · Fraction (fx, fy): <strong>(${d.fx.toFixed(2)}, ${d.fy.toFixed(2)})</strong>`,
      `4 Flat Indices: <strong style="color:${CORNER_COLORS.c00}">[${d.idx00}]=${d.v00.toFixed(0)}</strong>, <strong style="color:${CORNER_COLORS.c10}">[${d.idx10}]=${d.v10.toFixed(0)}</strong>, <strong style="color:${CORNER_COLORS.c01}">[${d.idx01}]=${d.v01.toFixed(0)}</strong>, <strong style="color:${CORNER_COLORS.c11}">[${d.idx11}]=${d.v11.toFixed(0)}</strong>`,
      `4 Weights: <strong style="color:${CORNER_COLORS.c00}">${d.w00.toFixed(3)}</strong> + <strong style="color:${CORNER_COLORS.c10}">${d.w10.toFixed(3)}</strong> + <strong style="color:${CORNER_COLORS.c01}">${d.w01.toFixed(3)}</strong> + <strong style="color:${CORNER_COLORS.c11}">${d.w11.toFixed(3)}</strong> = <strong>${wSum.toFixed(3)}</strong>`,
      `Nearest-Neighbour Value: <strong>${d.vNear.toFixed(2)}</strong>`,
      `Bilinear Blended Value: <strong style="color:var(--ok)">${d.vBi.toFixed(2)}</strong>`,
    ].map((html) => `<span class="readout">${html}</span>`).join('');
  }

  // Pointer interaction: drag crosshair to move probe, click cell to paint (Shift-click = 0)
  let pointerDown = false;
  let draggingProbe = false;
  let startX = 0;
  let startY = 0;

  const canvasCoords = (ev) => {
    const rect = canvas.getBoundingClientRect();
    return {
      cx: ((ev.clientX - rect.left) / rect.width) * 360,
      cy: ((ev.clientY - rect.top) / rect.height) * 360,
    };
  };

  const moveProbeToCanvas = (cx, cy) => {
    const cellSize = 360 / W;
    probeX = Math.max(0, Math.min(W - 1, Math.round((cx / cellSize - 0.5) * 20) / 20));
    probeY = Math.max(0, Math.min(H - 1, Math.round((cy / cellSize - 0.5) * 20) / 20));
    render();
  };

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    const { cx, cy } = canvasCoords(e);
    startX = cx;
    startY = cy;
    pointerDown = true;
    const cellSize = 360 / W;
    const pCx = (probeX + 0.5) * cellSize;
    const pCy = (probeY + 0.5) * cellSize;
    draggingProbe = Math.hypot(cx - pCx, cy - pCy) <= 26;
    if (draggingProbe) moveProbeToCanvas(cx, cy);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointerDown) return;
    const { cx, cy } = canvasCoords(e);
    if (!draggingProbe && Math.hypot(cx - startX, cy - startY) > 6) {
      draggingProbe = true;
    }
    if (draggingProbe) moveProbeToCanvas(cx, cy);
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!pointerDown) return;
    const { cx, cy } = canvasCoords(e);
    if (!draggingProbe) {
      const cellSize = 360 / W;
      const ti = Math.max(0, Math.min(W - 1, Math.floor(cx / cellSize)));
      const tj = Math.max(0, Math.min(H - 1, Math.floor(cy / cellSize)));
      grid[tj * W + ti] = e.shiftKey ? 0 : paintValue;
      render();
    }
    pointerDown = false;
    draggingProbe = false;
  });

  canvas.addEventListener('pointercancel', () => {
    pointerDown = false;
    draggingProbe = false;
  });

  pxSlider.addEventListener('input', () => {
    probeX = Number(pxSlider.value);
    render();
  });
  pySlider.addEventListener('input', () => {
    probeY = Number(pySlider.value);
    render();
  });
  paintSlider.addEventListener('input', () => {
    paintValue = Number(paintSlider.value);
    paintValEl.textContent = String(paintValue);
  });

  presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      presetBtns.forEach((b) => b.classList.toggle('active', b === btn));
      applyPreset(btn.dataset.c2Preset);
    });
  });

  viewBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      viewMode = btn.dataset.c2View;
      viewBtns.forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });

  mountQuiz(document.getElementById('c2-quiz'), {
    kicker: 'Quick check before running',
    prompt: 'In the Single Bright Cell preset (100 at cell (2, 2) on a 6 × 6 grid), what are the flat index of (2, 2) and the bilinear value at (2.50, 2.50)?',
    options: [
      'Index 14 and bilinear value 25.00',
      'Index 12 and bilinear value 50.00',
      'Index 14 and bilinear value 100.00',
    ],
    answerIndex: 0,
    explanation: 'Row-major index is 2 × 6 + 2 = 14. At (2.50, 2.50), each of the four surrounding corners gets weight 0.5 × 0.5 = 0.250, so 0.250 × 100 = 25.00.',
  });

  applyPreset('ramp');
}

// ============================================================================
// C3 — FFT Grid Padding & Cell Budget Calculator (Walled Tanks)
// ============================================================================
function initC3() {
  const canvas = document.getElementById('c3-pad-canvas');
  if (!canvas) return;

  const wSlider = document.getElementById('c3-w');
  const hSlider = document.getElementById('c3-h');
  const dxSlider = document.getElementById('c3-dx');
  const wValEl = document.getElementById('c3-w-val');
  const hValEl = document.getElementById('c3-h-val');
  const dxValEl = document.getElementById('c3-dx-val');
  const readoutsEl = document.getElementById('c3-readouts');
  const dxBtns = [...document.querySelectorAll('[data-c3-dx]')];

  function is7Smooth(m) {
    let v = m;
    for (const p of [2, 3, 5, 7]) {
      while (v % p === 0) v /= p;
    }
    return v === 1;
  }

  function next7Smooth(n) {
    let m = Math.max(1, Math.ceil(n));
    while (!is7Smooth(m)) m++;
    return m;
  }

  function nextPow2(n) {
    let p = 1;
    while (p < n) p *= 2;
    return p;
  }

  function render() {
    const W = Number(wSlider.value);
    const H = Number(hSlider.value);
    const dx = Number(dxSlider.value);

    wValEl.textContent = `${W} mm`;
    hValEl.textContent = `${H} mm`;
    dxValEl.textContent = `${dx} mm`;
    dxBtns.forEach((b) => b.classList.toggle('active', Number(b.dataset.c3Dx) === dx));

    const nx = Math.ceil(W / dx);
    const ny = Math.ceil(H / dx);
    const nRaw = nx * ny;

    const n7x = next7Smooth(nx);
    const n7y = next7Smooth(ny);
    const c7 = n7x * n7y;

    const n2x = nextPow2(nx);
    const n2y = nextPow2(ny);
    const c2 = n2x * n2y;

    const pad7Pct = ((c7 / nRaw) - 1) * 100;
    const pad2Pct = ((c2 / nRaw) - 1) * 100;
    const cellRatio = c2 / c7;
    const work7 = c7 * Math.log2(Math.max(2, c7));
    const work2 = c2 * Math.log2(Math.max(2, c2));
    const workRatio = work2 / work7;

    // Draw proportional nested rectangles
    const cw = 520;
    const ch = 330;
    const ctx = setupHiDPI(canvas, cw, ch);
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(0, 0, cw, ch);

    const padL = 24;
    const padT = 42;
    const padR = 24;
    const padB = 34;
    const availW = cw - padL - padR;
    const availH = ch - padT - padB;
    const scale = Math.min(availW / n2x, availH / n2y);

    const r2W = n2x * scale;
    const r2H = n2y * scale;
    const r7W = n7x * scale;
    const r7H = n7y * scale;
    const rRawW = nx * scale;
    const rRawH = ny * scale;

    // Center the outer box horizontally
    const ox = padL + (availW - r2W) / 2;
    const oy = padT + (availH - r2H) / 2;

    // Legend bar
    ctx.font = '600 11.5px system-ui, sans-serif';
    const legend = [
      { color: '#d4af37', label: `Raw (${nx}×${ny})` },
      { color: '#4db6ac', label: `7-Smooth (${n7x}×${n7y})` },
      { color: '#a78bfa', label: `Pow-2 (${n2x}×${n2y})` },
    ];
    let lx = 16;
    for (const item of legend) {
      ctx.fillStyle = item.color;
      ctx.fillRect(lx, 12, 11, 11);
      ctx.fillStyle = '#e6e8eb';
      ctx.fillText(item.label, lx + 16, 22);
      lx += ctx.measureText(item.label).width + 32;
    }

    // 1. Power-of-2 outer rectangle
    ctx.fillStyle = 'rgba(167, 139, 250, 0.14)';
    ctx.strokeStyle = '#a78bfa';
    ctx.lineWidth = 2;
    ctx.fillRect(ox, oy, r2W, r2H);
    ctx.strokeRect(ox, oy, r2W, r2H);

    // 2. 7-smooth middle rectangle
    ctx.fillStyle = 'rgba(77, 182, 172, 0.20)';
    ctx.strokeStyle = '#4db6ac';
    ctx.lineWidth = 2;
    ctx.fillRect(ox, oy, r7W, r7H);
    ctx.strokeRect(ox, oy, r7W, r7H);

    // 3. Raw walled-tank inner rectangle
    ctx.fillStyle = 'rgba(212, 175, 55, 0.24)';
    ctx.strokeStyle = '#d4af37';
    ctx.lineWidth = 2.2;
    ctx.fillRect(ox, oy, rRawW, rRawH);
    ctx.strokeRect(ox, oy, rRawW, rRawH);

    // Subtle cell ticks inside raw box
    ctx.fillStyle = '#e9cf7a';
    ctx.font = '600 12px ui-monospace, monospace';
    if (rRawW > 74 && rRawH > 32) {
      ctx.fillText(`${nx} × ${ny}`, ox + 8, oy + 20);
      ctx.fillStyle = '#b2b7c0';
      ctx.font = '11px ui-monospace, monospace';
      ctx.fillText(`${nRaw.toLocaleString('en-US')} cells`, ox + 8, oy + 36);
    }

    // Right-bottom label for Pow-2
    ctx.fillStyle = '#c4b5fd';
    ctx.font = '600 11.5px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`Pow-2: ${n2x} × ${n2y} (${c2.toLocaleString('en-US')})`, ox + r2W - 6, oy + r2H - 8);
    ctx.textAlign = 'left';

    // Footer note on scale
    ctx.fillStyle = '#878e99';
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('Rectangles are drawn to exact proportional cell scale (anchored at top-left).', 16, ch - 10);

    // Numeric readouts
    readoutsEl.innerHTML = [
      `Raw Walled-Tank Grid: <strong>${nx} × ${ny} = ${nRaw.toLocaleString('en-US')} cells</strong>`,
      `Wake 7-Smooth Grid: <strong style="color:var(--teal)">${n7x} × ${n7y} = ${c7.toLocaleString('en-US')} cells (+${pad7Pct.toFixed(1)}%)</strong>`,
      `Marangoni Pow-2 Grid: <strong style="color:var(--violet)">${n2x} × ${n2y} = ${c2.toLocaleString('en-US')} cells (+${pad2Pct.toFixed(1)}%)</strong>`,
      `Cell Count Ratio (Pow-2 / 7-Smooth): <strong>${cellRatio.toFixed(2)}×</strong>`,
      `Algorithmic FFT Work Ratio: <strong>${workRatio.toFixed(2)}×</strong>`,
    ].map((html) => `<span class="readout">${html}</span>`).join('');
  }

  [wSlider, hSlider, dxSlider].forEach((s) => s.addEventListener('input', render));
  dxBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      dxSlider.value = btn.dataset.c3Dx;
      render();
    });
  });

  mountQuiz(document.getElementById('c3-quiz'), {
    kicker: 'Quick check before running',
    prompt: 'For a 330 × 330 mm walled tank at dx = 5 mm (raw 66 × 66 cells), what sizes do Power-of-2 and 7-Smooth pick?',
    options: [
      'Power-of-2 jumps to 128 × 128; 7-Smooth picks 70 × 70 (3.34× fewer cells)',
      'Power-of-2 picks 64 × 64; 7-Smooth picks 72 × 72',
      'Power-of-2 jumps to 128 × 128; 7-Smooth picks 72 × 72 (3.16× fewer cells)',
    ],
    answerIndex: 0,
    explanation: '66 exceeds 64, so power-of-2 must double to 128 × 128 = 16,384 cells. Because 70 = 2 × 5 × 7 is 7-smooth, dst.js picks 70 × 70 = 4,900 cells (3.34× fewer cells and 3.82× less algorithmic FFT work).',
  });

  render();
}
