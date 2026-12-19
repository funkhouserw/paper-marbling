// Lightweight standalone Marbler simulation host for /learn/ interactive demos.
// Wraps Marble, Film, Wake, and CPU Fluid directly without pulling in tankview.js or controller.js.
import { Marble, runScript, scriptApi } from '../engine.js';

export { Marble, runScript, scriptApi };

export function createTankDemo(canvas, {
  Engine = Marble,
  engineOpts = {},
  setup = null,
  onTick = null,
  onDrawOverlay = null,
  interactiveMode = 'tap-drop', // 'tap-drop' | 'drag-comb' | 'drag-stylus' | 'none'
  dropColor = () => '#1f4e79',
  dropQuantity = () => 1.8,
  dropGall = () => null,
  stylusSpread = 6,
  onPointerStart = null,
  onPointerDrag = null,
  onPointerEnd = null,
} = {}) {
  const opts = {
    width: 500,
    height: 350,
    dt: 1 / 30,
    bath: '#fbfaf6',
    seed: 1,
    ...engineOpts,
  };
  let sim = new Engine(opts);
  const ctx = canvas.getContext('2d');
  const reducedMotion = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  if (interactiveMode === 'tap-drop') canvas.classList.add('touch-tap');
  else if (interactiveMode === 'drag-comb' || interactiveMode === 'drag-stylus') canvas.classList.add('touch-drag');

  let pxPerMm = 1;
  let visible = true;
  let rafId = 0;
  let lastWall = 0;
  let accum = 0;
  let frameCount = 0;
  let activeOverlay = onDrawOverlay;

  const sizeCanvas = () => {
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(120, rect.width || canvas.parentElement?.clientWidth || 480);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssScale = cssW / sim.width;
    pxPerMm = cssScale * dpr;
    const w = Math.max(1, Math.round(sim.width * pxPerMm));
    const h = Math.max(1, Math.round(sim.height * pxPerMm));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  };

  const redraw = () => {
    sizeCanvas();
    sim.draw(ctx, pxPerMm);
    if (activeOverlay) {
      ctx.save();
      ctx.setTransform(pxPerMm, 0, 0, -pxPerMm, (sim.width / 2) * pxPerMm, (sim.height / 2) * pxPerMm);
      activeOverlay(ctx, sim, pxPerMm);
      ctx.restore();
    }
  };

  const runSetup = () => {
    if (!setup) return;
    setup(sim, scriptApi(sim));
    if (reducedMotion) sim.runUntilIdle();
  };

  const stopLoop = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const tickLoop = (now) => {
    rafId = 0;
    if (!visible) return;
    if (!lastWall) lastWall = now;
    const wall = Math.min(0.1, Math.max(0, (now - lastWall) / 1000));
    lastWall = now;
    accum += wall;

    let stepped = false;
    let guard = 0;
    while (accum >= sim.dt && guard < 3) {
      if (sim.busy) {
        sim.step();
        frameCount++;
        stepped = true;
      }
      accum -= sim.dt;
      guard++;
    }
    if (stepped || guard === 0) {
      onTick?.(sim, frameCount);
      redraw();
    }
    if (sim.busy && visible) {
      rafId = requestAnimationFrame(tickLoop);
    } else {
      lastWall = 0;
      accum = 0;
      onTick?.(sim, frameCount);
      redraw();
    }
  };

  const poke = () => {
    if (reducedMotion) {
      sim.runUntilIdle();
      onTick?.(sim, frameCount);
      redraw();
      return;
    }
    if (visible && !rafId) {
      lastWall = 0;
      rafId = requestAnimationFrame(tickLoop);
    }
  };

  const toTankMm = (ev) => {
    const rect = canvas.getBoundingClientRect();
    const x = ((ev.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * sim.width;
    const y = (0.5 - (ev.clientY - rect.top) / Math.max(1, rect.height)) * sim.height;
    return [x, y];
  };

  let dragging = false;
  let lastPt = null;
  let activePointerId = null;

  canvas.addEventListener('pointerdown', (ev) => {
    const pt = toTankMm(ev);
    if (onPointerStart) {
      dragging = true;
      activePointerId = ev.pointerId;
      canvas.setPointerCapture?.(ev.pointerId);
      lastPt = pt;
      onPointerStart(pt, sim, poke);
      poke();
      return;
    }
    if (interactiveMode === 'tap-drop') {
      const api = scriptApi(sim, {}, { fromNow: true });
      const px = ((pt[0] / sim.width) + 0.5) * 100;
      const py = (0.5 - (pt[1] / sim.height)) * 100;
      const g = dropGall(sim);
      const optsDrop = {
        x: px,
        y: py,
        quantity: dropQuantity(sim),
        color: dropColor(sim),
        at: sim.time,
      };
      if (g !== null && g !== undefined) optsDrop.gall = g;
      api.drop(optsDrop);
      poke();
      return;
    }
    if (interactiveMode === 'drag-stylus' || interactiveMode === 'drag-comb') {
      dragging = true;
      activePointerId = ev.pointerId;
      canvas.setPointerCapture?.(ev.pointerId);
      lastPt = pt;
    }
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!dragging || ev.pointerId !== activePointerId) return;
    const pt = toTankMm(ev);
    if (onPointerDrag) {
      onPointerDrag(pt, lastPt, sim, poke);
      lastPt = pt;
      poke();
      return;
    }
    if ((interactiveMode === 'drag-stylus' || interactiveMode === 'drag-comb') && lastPt) {
      const dx = pt[0] - lastPt[0];
      const dy = pt[1] - lastPt[1];
      const dist = Math.hypot(dx, dy);
      if (dist >= 3) {
        const speed = Math.max(40, Math.min(240, dist / Math.max(0.016, sim.dt)));
        sim.rake({
          path: [lastPt, pt],
          teeth: interactiveMode === 'drag-comb' ? 7 : 1,
          spacing: 38,
          speed,
          spread: stylusSpread,
          at: sim.time,
        });
        lastPt = pt;
        poke();
      }
    }
  });

  const endDrag = (ev) => {
    if (!dragging || (ev.pointerId !== undefined && ev.pointerId !== activePointerId)) return;
    const pt = toTankMm(ev);
    dragging = false;
    activePointerId = null;
    lastPt = null;
    onPointerEnd?.(pt, sim, poke);
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => redraw());
    ro.observe(canvas.parentElement || canvas);
  }

  if (typeof IntersectionObserver !== 'undefined') {
    const io = new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      if (visible) {
        redraw();
        if (sim.busy && !reducedMotion) poke();
      } else {
        stopLoop();
      }
    }, { threshold: 0.05 });
    io.observe(canvas);
  }

  runSetup();
  onTick?.(sim, frameCount);
  redraw();
  if (sim.busy && !reducedMotion) poke();

  return {
    get sim() { return sim; },
    poke,
    redraw,
    setOverlay(fn) {
      activeOverlay = fn;
      redraw();
    },
    reset(newOpts = null, customSetup = null) {
      stopLoop();
      frameCount = 0;
      accum = 0;
      lastWall = 0;
      if (newOpts || typeof sim.reset !== 'function') {
        sim = new Engine({ ...opts, ...(newOpts || {}) });
      } else {
        sim.reset();
      }
      if (customSetup) customSetup(sim, scriptApi(sim));
      else runSetup();
      onTick?.(sim, frameCount);
      redraw();
      if (sim.busy && !reducedMotion) poke();
    },
  };
}
