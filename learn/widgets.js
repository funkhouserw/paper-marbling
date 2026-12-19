// Shared interactive pedagogical widgets for /learn/ (pure DOM + Canvas 2D, zero external deps).

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...kids);
  return node;
};

// 1. 15-Second "Aha!" Prediction Quiz Card
export function mountQuiz(container, { kicker = 'Quick check', prompt, options, answerIndex, explanation }) {
  if (!container) return;
  const card = el('div', { className: 'exercise-card' });
  card.append(
    el('div', { className: 'exercise-kicker', textContent: kicker }),
    el('p', { style: 'margin:0 0 8px', textContent: prompt }),
  );
  const btnRow = el('div', { className: 'quiz-options' });
  const feedback = el('div', { className: 'quiz-feedback', hidden: true });

  const buttons = options.map((label, idx) => {
    const b = el('button', { type: 'button', className: 'quiz-opt', textContent: label });
    b.addEventListener('click', () => {
      buttons.forEach((x, j) => {
        x.classList.remove('correct', 'wrong');
        if (j === answerIndex) x.classList.add('correct');
        else if (j === idx) x.classList.add('wrong');
      });
      feedback.hidden = false;
      feedback.innerHTML = idx === answerIndex
        ? `<strong style="color:var(--ok)">Yes.</strong> ${explanation}`
        : `<strong style="color:var(--amber)">Not quite.</strong> ${explanation}`;
    });
    btnRow.append(b);
    return b;
  });

  card.append(btnRow, feedback);
  container.replaceChildren(card);
}

// 2. 8x8 Colored Tile Grid + Optional Vector Arrows & 1D Flat Array Inspector
export function mountTileGrid(container, {
  size = 8,
  showVectorToggle = true,
  showFlatIndex = false,
  onSelectCell = null,
} = {}) {
  if (!container) return null;
  let values = new Float32Array(size * size);
  let vx = new Float32Array(size * size);
  let vy = new Float32Array(size * size);
  let mode = 'scalar'; // 'scalar' | 'vector'
  let selected = 2 * size + 3;

  const seedPattern = () => {
    values.fill(0);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = x - 3.5;
        const dy = y - 3.5;
        const r = Math.hypot(dx, dy);
        values[y * size + x] = r < 2.1 ? 0.9 : 0;
        vx[y * size + x] = -dy * 0.35;
        vy[y * size + x] = dx * 0.35;
      }
    }
  };
  seedPattern();

  const board = el('div', {
    className: 'tile-board',
    style: `grid-template-columns: repeat(${size}, 34px);`,
  });
  const readout = el('div', { className: 'readout' });
  const flatBox = showFlatIndex ? el('div', { className: 'muted', style: 'font-size:12.5px;margin-top:8px' }) : null;

  const render = () => {
    board.replaceChildren();
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = y * size + x;
        const v = values[idx];
        const cell = el('button', {
          type: 'button',
          className: `tile-cell ${idx === selected ? 'active' : ''}`,
        });
        if (mode === 'scalar') {
          const alpha = Math.max(0.08, Math.min(1, v));
          cell.style.background = `rgba(212, 175, 55, ${alpha.toFixed(2)})`;
          cell.style.color = v > 0.52 ? '#111317' : '#e6e8eb';
          cell.textContent = v.toFixed(1);
        } else {
          const ang = Math.atan2(vy[idx], vx[idx]) * (180 / Math.PI);
          const mag = Math.hypot(vx[idx], vy[idx]);
          cell.style.background = `rgba(77, 182, 172, ${Math.min(0.65, 0.1 + mag * 0.35).toFixed(2)})`;
          cell.style.color = '#e6e8eb';
          cell.innerHTML = `<span style="display:inline-block;transform:rotate(${(-ang).toFixed(0)}deg)">→</span>`;
        }
        cell.addEventListener('click', () => {
          selected = idx;
          if (mode === 'scalar') values[idx] = values[idx] > 0.5 ? 0 : 1;
          onSelectCell?.({ x, y, idx, val: values[idx], vx: vx[idx], vy: vy[idx] });
          render();
        });
        board.append(cell);
      }
    }
    const sx = selected % size;
    const sy = Math.floor(selected / size);
    readout.innerHTML = `Tile <strong>(${sx}, ${sy})</strong> · Value <strong>${values[selected].toFixed(2)}</strong>`
      + (mode === 'vector' ? ` · Arrow <strong>(${vx[selected].toFixed(2)}, ${vy[selected].toFixed(2)})</strong>` : '');
    if (flatBox) {
      flatBox.innerHTML = `1D Array slot: <code>array[${sy} * ${size} + ${sx}] = array[${selected}]</code>`;
    }
  };

  const blendStep = () => {
    const next = new Float32Array(values.length);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const up = values[Math.max(0, y - 1) * size + x];
        const dn = values[Math.min(size - 1, y + 1) * size + x];
        const lf = values[y * size + Math.max(0, x - 1)];
        const rt = values[y * size + Math.min(size - 1, x + 1)];
        const me = values[y * size + x];
        next[y * size + x] = me * 0.4 + ((up + dn + lf + rt) / 4) * 0.6;
      }
    }
    values = next;
    render();
  };

  const controls = el('div', { className: 'demo-controls' });
  const blendBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', textContent: 'Blend with 4 neighbors' });
  blendBtn.addEventListener('click', blendStep);
  const hotBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Single Hot Tile' });
  hotBtn.addEventListener('click', () => {
    values.fill(0);
    values[Math.floor(size / 2) * size + Math.floor(size / 2)] = 1;
    render();
  });
  const resetBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Reset Drop' });
  resetBtn.addEventListener('click', () => { seedPattern(); render(); });
  controls.append(blendBtn, hotBtn, resetBtn, readout);

  if (showVectorToggle) {
    const modeBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'View: Numbers (Scalar)' });
    modeBtn.addEventListener('click', () => {
      mode = mode === 'scalar' ? 'vector' : 'scalar';
      modeBtn.textContent = mode === 'scalar' ? 'View: Numbers (Scalar)' : 'View: Wind Arrows (Vector)';
      render();
    });
    controls.append(modeBtn);
  }

  const infoSide = el('div', {}, el('p', { className: 'muted', style: 'font-size:14px', textContent: 'Click any tile to paint or clear ink (1.0 or 0.0), then click "Blend with 4 neighbors" to watch every tile average with its North, South, East, and West neighbors.' }));
  if (flatBox) infoSide.append(flatBox);
  const wrap = el('div', { className: 'tile-grid-wrap' }, board, infoSide);

  container.replaceChildren(wrap, controls);
  render();
  return {
    get values() { return values; },
    get size() { return size; },
    blendStep,
    render,
  };
}

// 3. Step-Through JS Code Highlighter + Visual Canvas/Grid
export function mountCodeStepper(container, { lines, onStep, onReset, visualEl }) {
  if (!container) return;
  let activeLine = 0;
  let stepCount = 0;
  const codeBox = el('div', { className: 'code-lines' });
  const status = el('div', { className: 'readout' });

  const renderLines = () => {
    codeBox.replaceChildren(
      ...lines.map((txt, i) => el('div', { className: `code-line ${i === activeLine ? 'current' : ''}`, textContent: `${String(i + 1).padStart(2, ' ')} | ${txt}` })),
    );
    status.innerHTML = `Line <strong>${activeLine + 1}</strong> · Steps <strong>${stepCount}</strong>`;
  };

  const stepBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', textContent: 'Step 1 line' });
  stepBtn.addEventListener('click', () => {
    stepCount++;
    const next = onStep(stepCount, activeLine);
    activeLine = typeof next === 'number' ? next : (activeLine + 1) % lines.length;
    renderLines();
  });

  const resetBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Reset' });
  resetBtn.addEventListener('click', () => {
    stepCount = 0;
    activeLine = 0;
    onReset?.();
    renderLines();
  });

  const grid = el('div', { className: 'demo-grid-2' }, codeBox, visualEl);
  const controls = el('div', { className: 'demo-controls' }, stepBtn, resetBtn, status);
  container.replaceChildren(grid, controls);
  renderLines();
}

// 4. Side-View Bath Cross-Section Canvas (Floor Drag 1/H^2 & 3D Upwelling Escalator)
export function drawSideViewTray(canvas, {
  depthMm = 20,
  maxDepthMm = 40,
  surfaceSpeed = 1.0,
  mode = 'shear', // 'shear' | 'upwell'
  upwellX = 0.5,
} = {}) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.round(rect.width || 480));
  const h = Math.max(96, Math.round(rect.height || 126));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const topY = 22;
  const maxStackH = h - 42;
  const stackH = Math.max(22, (depthMm / maxDepthMm) * maxStackH);
  const floorY = topY + stackH;

  // Bath liquid stack
  const grad = ctx.createLinearGradient(0, topY, 0, floorY);
  grad.addColorStop(0, 'rgba(77, 182, 172, 0.25)');
  grad.addColorStop(1, 'rgba(21, 23, 26, 0.8)');
  ctx.fillStyle = grad;
  ctx.fillRect(24, topY, w - 48, stackH);

  // Floating ink film at surface
  ctx.fillStyle = '#d4af37';
  ctx.fillRect(24, topY - 3, w - 48, 3);

  // Bolted-down floor
  ctx.fillStyle = '#2d3137';
  ctx.fillRect(24, floorY, w - 48, 10);
  ctx.fillStyle = '#878e99';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.fillText(`Tray floor (glued at 0 mm/s) · Depth H = ${depthMm} mm`, 28, floorY + 23);
  ctx.fillStyle = '#e9cf7a';
  ctx.fillText('Floating ink surface', 28, 14);

  if (mode === 'shear') {
    const layers = 6;
    const cx = w * 0.35;
    for (let i = 0; i <= layers; i++) {
      const frac = i / layers; // 0 = floor, 1 = surface
      const y = floorY - frac * stackH;
      const vx = Math.sin((Math.PI / 2) * frac) * surfaceSpeed * 110;
      ctx.strokeStyle = i === 0 ? '#64748b' : '#4db6ac';
      ctx.lineWidth = i === layers ? 2.5 : 1.6;
      ctx.beginPath();
      ctx.moveTo(cx, y);
      ctx.lineTo(cx + vx, y);
      ctx.stroke();
      if (vx > 6) {
        ctx.fillStyle = '#4db6ac';
        ctx.beginPath();
        ctx.moveTo(cx + vx + 5, y);
        ctx.lineTo(cx + vx - 2, y - 3);
        ctx.lineTo(cx + vx - 2, y + 3);
        ctx.fill();
      }
    }
  } else {
    // 3D upwelling arrows beneath spreading drop at upwellX
    const sx = 24 + upwellX * (w - 48);
    ctx.strokeStyle = '#4db6ac';
    ctx.lineWidth = 2;
    for (const dx of [-20, 0, 20]) {
      ctx.beginPath();
      ctx.moveTo(sx + dx, floorY - 6);
      ctx.lineTo(sx + dx, topY + 10);
      ctx.stroke();
      ctx.fillStyle = '#4db6ac';
      ctx.beginPath();
      ctx.moveTo(sx + dx, topY + 5);
      ctx.lineTo(sx + dx - 4, topY + 12);
      ctx.lineTo(sx + dx + 4, topY + 12);
      ctx.fill();
    }
    // Outward surface pull arrows
    ctx.strokeStyle = '#e9cf7a';
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(sx + dir * 8, topY + 4);
      ctx.lineTo(sx + dir * 64, topY + 4);
      ctx.stroke();
    }
  }
}

// 5. Wave Equalizer & Spectral Smoothing Toy
export function mountWaveEqualizer(container, { showMK = false } = {}) {
  if (!container) return;
  const N = 64;
  const modes = [0.65, 0.0, 0.28, 0.0, 0.16, 0.0, 0.1]; // bass -> treble
  let depthH = 20;

  const canvas = el('canvas', { width: 640, height: 190, style: 'width:100%;height:190px;background:#101216;border:1px solid var(--border);border-radius:8px;display:block;' });
  const ctx = canvas.getContext('2d');
  const slidersWrap = el('div', { className: 'demo-controls' });
  const sliders = [];

  const draw = () => {
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Zero baseline
    ctx.strokeStyle = '#2d3137';
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Summed waveform
    ctx.strokeStyle = '#e9cf7a';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * Math.PI * 2;
      let yVal = 0;
      for (let m = 0; m < modes.length; m++) {
        const k = m + 1;
        const mult = showMK ? Math.min(1, 1 / (1 + 0.12 * k * (20 / depthH))) : 1;
        yVal += modes[m] * mult * Math.sin(k * t);
      }
      const px = (i / N) * w;
      const py = h / 2 - yVal * (h * 0.36);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  };

  modes.forEach((v, idx) => {
    const wrap = el('label', { className: 'control-item', style: 'flex-direction:column;align-items:flex-start;gap:3px' });
    const tag = el('span', { textContent: idx === 0 ? 'Bass k=1' : idx === modes.length - 1 ? `Treble k=${idx + 1}` : `Wave k=${idx + 1}` });
    const inp = el('input', { type: 'range', min: '0', max: '1', step: '0.02', value: String(v), style: 'width:82px' });
    inp.addEventListener('input', () => {
      modes[idx] = Number(inp.value);
      draw();
    });
    sliders.push(inp);
    wrap.append(tag, inp);
    slidersWrap.append(wrap);
  });

  const smoothBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', textContent: 'Smooth 1 Tick (Viscosity)' });
  smoothBtn.addEventListener('click', () => {
    modes.forEach((val, idx) => {
      const k = idx + 1;
      modes[idx] = val * Math.exp(-0.045 * k * k);
      sliders[idx].value = modes[idx].toFixed(2);
    });
    draw();
  });

  const spikeBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Sharp Square Wave' });
  spikeBtn.addEventListener('click', () => {
    [0.75, 0, 0.25, 0, 0.15, 0, 0.11].forEach((val, i) => {
      modes[i] = val;
      sliders[i].value = String(val);
    });
    draw();
  });

  const controls = el('div', { className: 'demo-controls' }, smoothBtn, spikeBtn);
  if (showMK) {
    const depthLabel = el('label', { className: 'control-item' });
    const depthVal = el('strong', { textContent: '20 mm' });
    const depthInp = el('input', { type: 'range', min: '5', max: '40', step: '1', value: '20' });
    depthInp.addEventListener('input', () => {
      depthH = Number(depthInp.value);
      depthVal.textContent = `${depthH} mm`;
      draw();
    });
    depthLabel.append('Bath Depth H: ', depthInp, depthVal);
    controls.append(depthLabel);
  }

  container.replaceChildren(canvas, slidersWrap, controls);
  draw();
}

// 6. 16-Cell Fire-Bucket Brigade (FVM, Limiters & CFL Speed Limit)
export function mountBucketBrigade(container) {
  if (!container) return;
  const N = 16;
  let soap = new Float64Array(N);
  let flagPos = 4.0;
  let speed = 1.6; // cells per frame before substepping
  let mode = 'limited'; // 'blurry' | 'naive' | 'limited'
  let autoSub = false;

  const init = () => {
    soap.fill(0.05);
    for (let i = 3; i <= 7; i++) soap[i] = 1.0;
    flagPos = 7.5;
  };
  init();

  const canvas = el('canvas', { width: 640, height: 190, style: 'width:100%;height:190px;background:#101216;border:1px solid var(--border);border-radius:8px;display:block;' });
  const ctx = canvas.getContext('2d');
  const readout = el('div', { className: 'readout' });

  const draw = () => {
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const cw = w / N;
    const baseY = h - 24;
    let total = 0;

    for (let i = 0; i < N; i++) {
      total += soap[i];
      const v = soap[i];
      const barH = Math.max(-22, Math.min(130, v * 110));
      ctx.fillStyle = v < 0 ? '#f87171' : '#4db6ac';
      if (barH >= 0) ctx.fillRect(i * cw + 3, baseY - barH, cw - 6, barH);
      else ctx.fillRect(i * cw + 3, baseY, cw - 6, -barH);
      ctx.strokeStyle = '#2d3137';
      ctx.strokeRect(i * cw, 16, cw, baseY - 16);
    }

    // Moving Color Flag (like BiMocq2 atlas running ahead when CFL > 1)
    const fx = ((flagPos % N) + N) % N * cw;
    ctx.strokeStyle = '#e9cf7a';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(fx, 14);
    ctx.lineTo(fx, baseY);
    ctx.stroke();
    ctx.fillStyle = '#e9cf7a';
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.fillText('Color Flag', Math.min(w - 64, fx + 4), 26);

    const substeps = autoSub ? Math.max(1, Math.ceil(speed / 0.22)) : 1;
    const cfl = speed / substeps;
    readout.innerHTML = `Total Soap: <strong>${total.toFixed(3)}</strong> · Substeps: <strong>${substeps}</strong> · `
      + `CFL: <strong style="color:${cfl > 1 ? 'var(--bad)' : 'var(--ok)'}">${cfl.toFixed(2)}</strong>`;
  };

  const stepOnce = () => {
    const substeps = autoSub ? Math.max(1, Math.ceil(speed / 0.22)) : 1;
    const c = speed / substeps;
    for (let s = 0; s < substeps; s++) {
      flagPos += c;
      const next = new Float64Array(N);
      for (let i = 0; i < N; i++) {
        const left = soap[(i - 1 + N) % N];
        const mid = soap[i];
        const right = soap[(i + 1) % N];
        if (mode === 'blurry') {
          next[i] = mid - c * (mid - left);
        } else if (mode === 'naive') {
          // Unclamped central/2nd-order gradient can ring & dip negative
          next[i] = mid - c * (mid - left) - 0.5 * c * (1 - c) * (right - 2 * mid + left);
        } else {
          // Limited MUSCL (van Leer slope limiter)
          const dl = mid - left;
          const dr = right - mid;
          const lim = (a, b) => (a * b <= 0 ? 0 : (2 * a * b) / (a + b));
          const slopeM = lim(dl, dr);
          const slopeL = lim(left - soap[(i - 2 + N) % N], dl);
          const fluxR = c * (mid + 0.5 * (1 - c) * slopeM);
          const fluxL = c * (left + 0.5 * (1 - c) * slopeL);
          next[i] = Math.max(0, mid - fluxR + fluxL);
        }
      }
      soap = next;
    }
    draw();
  };

  const stepBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', textContent: 'Pass Buckets (1 Tick)' });
  stepBtn.addEventListener('click', stepOnce);
  const resetBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Reset' });
  resetBtn.addEventListener('click', () => { init(); draw(); });

  const modeSel = el('select', { className: 'btn btn-sm' },
    el('option', { value: 'limited', textContent: 'Crisp & Safe (Limited MUSCL)' }),
    el('option', { value: 'blurry', textContent: 'Blurry (1st-Order)' }),
    el('option', { value: 'naive', textContent: 'Wobbly / Negative (Naive 2nd-Order)' }),
  );
  modeSel.addEventListener('change', () => { mode = modeSel.value; });

  const spdVal = el('strong', { textContent: '1.60' });
  const spdInp = el('input', { type: 'range', min: '0.2', max: '2.0', step: '0.1', value: '1.6' });
  spdInp.addEventListener('input', () => {
    speed = Number(spdInp.value);
    spdVal.textContent = speed.toFixed(2);
    draw();
  });

  const subChk = el('input', { type: 'checkbox' });
  subChk.addEventListener('change', () => {
    autoSub = subChk.checked;
    draw();
  });

  const controls = el(
    'div',
    { className: 'demo-controls' },
    stepBtn,
    resetBtn,
    modeSel,
    el('label', { className: 'control-item' }, 'Speed: ', spdInp, spdVal),
    el('label', { className: 'control-item' }, subChk, 'Auto-Substep (CFL ≤ 0.22)'),
    readout,
  );
  container.replaceChildren(canvas, controls);
  draw();
}

// 7. "Drop the Cork" — 4-Blade North-Arrow Curl & Divergence Sponge Sandbox
export function mountCorkCanvas(container) {
  if (!container) return;
  let preset = 'shear'; // 'shear' | 'drain' | 'vortex' | 'source'
  let cork = { x: 240, y: 120, angle: 0 };
  const canvas = el('canvas', { width: 520, height: 240, className: 'touch-drag', style: 'width:100%;height:240px;background:#101216;border:1px solid var(--border);border-radius:8px;display:block;cursor:grab;' });
  const ctx = canvas.getContext('2d');
  const gauge = el('div', { className: 'readout' });

  const fieldAt = (x, y) => {
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    const r2 = dx * dx + dy * dy + 280;
    if (preset === 'shear') {
      // Straight right flow: fast at top, slow at bottom -> huge clockwise curl!
      const u = 18 + (1 - y / canvas.height) * 85;
      return { vx: u, vy: 0, curl: 85 / canvas.height, div: 0 };
    }
    if (preset === 'drain') {
      // Outer irrotational 1/r orbit: curved circle, ZERO curl outside core!
      const k = 3200 / r2;
      return { vx: -dy * k, vy: dx * k, curl: r2 < 900 ? 0.45 : 0.0, div: 0 };
    }
    if (preset === 'vortex') {
      // Solid-body spinning record: constant nonzero curl everywhere
      return { vx: -dy * 0.45, vy: dx * 0.45, curl: 0.9, div: 0 };
    }
    // Pure outward radial source -> zero curl, positive divergence!
    const k = 2600 / r2;
    return { vx: dx * k, vy: dy * k, curl: 0, div: 0.8 };
  };

  let visible = false;
  let raf = 0;

  const draw = () => {
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Flow arrow grid
    for (let y = 24; y < h; y += 36) {
      for (let x = 28; x < w; x += 42) {
        const { vx, vy } = fieldAt(x, y);
        const len = Math.min(24, Math.hypot(vx, vy) * 0.25);
        const ang = Math.atan2(vy, vx);
        const ex = x + Math.cos(ang) * len;
        const ey = y + Math.sin(ang) * len;
        ctx.strokeStyle = '#3b4048';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(ex, ey);
        ctx.stroke();
      }
    }

    // 4-blade cork with North arrow
    const f = fieldAt(cork.x, cork.y);
    ctx.save();
    ctx.translate(cork.x, cork.y);
    ctx.rotate(cork.angle);
    ctx.strokeStyle = '#e6e8eb';
    ctx.lineWidth = 3;
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(a) * 18, Math.sin(a) * 18);
      ctx.stroke();
    }
    ctx.fillStyle = '#d4af37';
    ctx.beginPath();
    ctx.arc(0, 0, 7, 0, Math.PI * 2);
    ctx.fill();
    // Bright North arrow pointing "up" on the cork
    ctx.strokeStyle = '#4db6ac';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -24);
    ctx.stroke();
    ctx.restore();

    gauge.innerHTML = `Spin (Curl): <strong style="color:${Math.abs(f.curl) < 0.02 ? 'var(--ink-300)' : 'var(--gilt-soft)'}">${f.curl.toFixed(2)}</strong> · `
      + `Expand (Div): <strong>${f.div.toFixed(2)}</strong>`;
  };

  const loop = () => {
    raf = 0;
    if (!visible) return;
    const f = fieldAt(cork.x, cork.y);
    cork.angle += f.curl * 0.06;
    cork.x += f.vx * 0.012;
    cork.y += f.vy * 0.012;
    if (cork.x > canvas.width - 15) cork.x = 20;
    if (cork.x < 15) cork.x = canvas.width - 20;
    if (cork.y > canvas.height - 15) cork.y = 20;
    if (cork.y < 15) cork.y = canvas.height - 20;
    draw();
    raf = requestAnimationFrame(loop);
  };

  const setFromPointer = (ev) => {
    const r = canvas.getBoundingClientRect();
    cork.x = ((ev.clientX - r.left) / r.width) * canvas.width;
    cork.y = ((ev.clientY - r.top) / r.height) * canvas.height;
    cork.angle = 0;
    draw();
  };
  let dragging = false;
  canvas.addEventListener('pointerdown', (e) => { dragging = true; setFromPointer(e); });
  canvas.addEventListener('pointermove', (e) => { if (dragging) setFromPointer(e); });
  canvas.addEventListener('pointerup', () => { dragging = false; });

  if (typeof IntersectionObserver !== 'undefined') {
    new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible && !raf) raf = requestAnimationFrame(loop);
    }).observe(canvas);
  }

  const presets = [
    ['shear', 'Sheared Straight River'],
    ['drain', 'Outer Drain (1/r)'],
    ['vortex', 'Spinning Record'],
    ['source', 'Outward Faucet (Div)'],
  ];
  const controls = el('div', { className: 'demo-controls' });
  const btns = presets.map(([id, label]) => {
    const b = el('button', { type: 'button', className: `btn btn-sm ${id === preset ? 'active' : ''}`, textContent: label });
    b.addEventListener('click', () => {
      preset = id;
      cork = { x: 260, y: 120, angle: 0 };
      btns.forEach((x, j) => x.classList.toggle('active', presets[j][0] === preset));
      draw();
    });
    controls.append(b);
    return b;
  });
  controls.append(gauge);

  container.replaceChildren(canvas, controls);
  draw();
}
