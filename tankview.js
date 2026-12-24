// The tank on a page: its canvases, sizing, pointer input, the previews drawn over it, the paper
// pull's sweep, and the frame loop that runs and draws it. Any interface mounts it once:
//
//   const view = mountTank(container, controller, { profiler, onStats });
//
// container is an element to fill, or { wrap, tank, overlay } for canvases the page already has.
// The tank fits inside the wrap, which should be sized by the page. A static wrap is made relative.
import { Marble, WEAVE_POINTS } from './engine.js';
import { latticeShifts } from './tile.js';
import { parseHex } from './controller.js';
import { PULL_SECONDS, LAY_SECONDS, pullPrint, drawSweep, spanishTransfer } from './paper.js';

const GLINT_MS = 33;
const SLOW_DRAW_MS = 25;
const DENSITY_REST_MS = 500; // how long the tank rests before a capped canvas goes back to full density (#54 b)
const SNAPSHOT_EVERY_MS = 2000;
const LOADED_FRAME_MS = 28;  // average frame gap that counts as the page falling behind
const BEHIND_FRAME_MS = 40;  // ...and that slows tank redraws too
const STATS_EVERY_MS = 250;

// The same colour fully opaque, so previews stay visible however faint the ink is.
function opaque(color) {
  if (/^#[0-9a-f]{8}$/i.test(color)) return color.slice(0, 7);
  if (/^#[0-9a-f]{4}$/i.test(color)) return color.slice(0, 4);
  const m = /^rgba\(\s*([^,]+),\s*([^,]+),\s*([^,)]+)/i.exec(color);
  return m ? `rgb(${m[1]},${m[2]},${m[3]})` : color;
}

// profiler: from makeProfiler(), told about frames, ticks and draws. onStats: called a few times
// a second, to show the tank's numbers.
// leftOnly: other mouse buttons don't use the tool, leaving them free for menus.
// touchGestures: a touch waits a moment before it uses the tool, so that a second finger can turn
// it into a gesture instead. Two fingers are then the interface's: onGesture({ type, touches }) is
// told when one starts ('start') and when the last finger lifts ('end'), and nothing touches the
// tank in between. Whatever the first finger had already done is taken back.
export function mountTank(container, c, { profiler = null, onStats = null, leftOnly = false, touchGestures = false, onGesture = null } = {}) {
  let wrap, tank, overlay;
  if (container.tank) ({ wrap, tank, overlay } = container);
  else {
    wrap = container;
    tank = document.createElement('canvas');
    overlay = document.createElement('canvas');
    for (const el of [tank, overlay]) Object.assign(el.style, { position: 'absolute', inset: '0', margin: 'auto' });
    // The canvases sit absolutely inside, which needs a positioned box. Only a static one is
    // changed, so a box the page already places (by a class, say) keeps its own position.
    if (getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
    wrap.append(tank, overlay);
  }
  const tctx = tank.getContext('2d');
  const octx = overlay.getContext('2d');
  let pxPerMm = 1;
  let pull = null;
  let heldForRecord = false; // the pull in progress
  const unsubscribe = [];

  const view = {
    tank, overlay,
    hover: null, // pointer position in tank mm, for previews
    get pulling() { return Boolean(pull); },
    get pxPerMm() { return pxPerMm; },
  };

  // ---- Layout -------------------------------------------------------------

  // Canvas pixels per CSS pixel. The screen's full density, except on a device whose startup
  // benchmark found drawing slow (#54 b): there, while ink moves, the canvas drops to densityCap
  // (fewer pixels to fill each frame) and goes back to full density once the tank is at rest.
  let densityCap = Infinity;
  let capped = false;
  let restSince = 0;
  const ratio = () => Math.min(devicePixelRatio || 1, capped ? densityCap : Infinity);
  view.setDensityCap = (cap) => { densityCap = cap > 0 ? cap : Infinity; if (capped) resize(); };
  view.densityCap = () => (Number.isFinite(densityCap) ? densityCap : null);
  // Called each frame: cap as soon as ink moves, uncap after half a second at rest.
  function followDensity(busy, now) {
    if (!Number.isFinite(densityCap) || densityCap >= (devicePixelRatio || 1)) { if (capped) { capped = false; resize(); } return; }
    if (busy) restSince = 0;
    else if (!restSince) restSince = now;
    const want = busy || now - restSince < DENSITY_REST_MS;
    if (want !== capped) { capped = want; resize(); }
  }

  function resize() {
    // The box's own layout size, not its on-screen rectangle: a pinch zoom scales the box with a
    // transform, and measuring that would size the canvas past the space it has.
    const box = { width: wrap.clientWidth, height: wrap.clientHeight };
    const dpr = ratio();
    const cssScale = Math.max(0.01, Math.min(box.width / c.marble.width, box.height / c.marble.height));
    pxPerMm = cssScale * dpr;
    let w = Math.round(c.marble.width * pxPerMm), h = Math.round(c.marble.height * pxPerMm);
    const off = c.marble.tileOn ? c.marble.tileOffset : null;
    if (off === 'brick' && w > 1 && (w & 1)) {
      w += 1;
      pxPerMm = w / c.marble.width;
      h = Math.round(c.marble.height * pxPerMm);
    }
    if (off === 'halfDrop' && h > 1 && (h & 1)) {
      h += 1;
      pxPerMm = h / c.marble.height;
      w = Math.round(c.marble.width * pxPerMm);
    }
    // Resizing a canvas clears it, and the next drawing can be a while coming (a slow page, or Wake
    // (fast) drawing in its worker): row 70, the tank went blank whenever the density cap switched as
    // ink started or stopped moving. So the old picture is carried over, scaled, until it's redrawn.
    let keep = null;
    if (tank.width && tank.height && (tank.width !== w || tank.height !== h)) {
      try {
        keep = document.createElement('canvas');
        keep.width = tank.width;
        keep.height = tank.height;
        keep.getContext('2d').drawImage(tank, 0, 0);
      } catch { keep = null; }
    }
    for (const el of [tank, overlay]) {
      if (el.width !== w) el.width = w;
      if (el.height !== h) el.height = h;
      el.style.width = `${c.marble.width * cssScale}px`;
      el.style.height = `${c.marble.height * cssScale}px`;
    }
    if (keep) tctx.drawImage(keep, 0, 0, w, h);
    c.dirty = true;
  }
  const observer = new ResizeObserver(resize);
  observer.observe(wrap);
  unsubscribe.push(c.on('tank', resize));

  function toTank(ev) {
    const r = overlay.getBoundingClientRect();
    return [
      ((ev.clientX - r.left) / r.width - 0.5) * c.marble.width,
      (0.5 - (ev.clientY - r.top) / r.height) * c.marble.height,
    ];
  }
  const toPx = ([x, y]) => [(x + c.marble.width / 2) * pxPerMm, (c.marble.height / 2 - y) * pxPerMm];
  view.toTank = toTank;

  // Freezing picks ink, so the pointer says so.
  unsubscribe.push(c.on('freeze', () => { overlay.style.cursor = c.freezeMode === 'off' ? '' : 'crosshair'; }));

  // ---- Pointer --------------------------------------------------------------

  const on = (type, fn) => {
    overlay.addEventListener(type, fn);
    unsubscribe.push(() => overlay.removeEventListener(type, fn));
  };
  // A finger dragging on the tank draws. Without this, a phone takes it for a scroll or zoom and
  // cancels the press partway, so strokes never land though taps still do.
  overlay.style.touchAction = 'none';
  const HOLD_MS = 70;   // how long a touch waits before it counts as using the tool
  const HOLD_PX = 6;    // ...unless it moves this far first
  const touches = new Map(); // touches down now, by pointer id
  let held = null;     // a touch waiting to start: { id, point, x, y, timer, marks }
  let pressing = null; // the touch whose press has started: { id, marks }
  let gesture = false; // two fingers came down, so the tank ignores touches until all lift
  let activePointerId = null; // non-touch pointer currently drawing, so stray moves from other pointers don't cancel it
  const capture = (ev) => { try { overlay.setPointerCapture(ev.pointerId); } catch { /* already gone */ } };
  const startHeld = () => {
    clearTimeout(held.timer);
    pressing = { id: held.id, marks: held.marks };
    const { point } = held;
    held = null;
    c.press(point);
  };
  // A second finger: nothing the first one did should stay.
  const startGesture = () => {
    if (held) { clearTimeout(held.timer); held = null; }
    if (pressing) {
      c.endPress();
      c.discardStepsSince(pressing.marks);
      pressing = null;
    }
    gesture = true;
    onGesture?.({ type: 'start', touches: touches.size });
  };
  const isTouch = (ev) => touchGestures && ev.pointerType === 'touch';

  on('pointerdown', (ev) => {
    if (pull || heldForRecord || (leftOnly && ev.button > 0)) return;
    if (isTouch(ev)) {
      touches.set(ev.pointerId, true);
      if (gesture) return;
      if (touches.size > 1) { startGesture(); return; }
      capture(ev);
      held = { id: ev.pointerId, point: toTank(ev), x: ev.clientX, y: ev.clientY, marks: c.undoMarks.length };
      held.timer = setTimeout(() => { if (held?.id === ev.pointerId) startHeld(); }, HOLD_MS);
      return;
    }
    if (activePointerId !== null && activePointerId !== ev.pointerId) return;
    activePointerId = ev.pointerId;
    capture(ev);
    c.press(toTank(ev));
  });
  const lift = (ev, cancelled) => {
    if (!isTouch(ev)) {
      if (ev.pointerId !== activePointerId) return;
      activePointerId = null;
      if (cancelled) c.endPress();
      else c.release();
      return;
    }
    touches.delete(ev.pointerId);
    if (gesture) {
      if (!touches.size) {
        gesture = false;
        onGesture?.({ type: 'end', touches: 0 });
      }
      return;
    }
    // A quick tap still counts, once it lifts.
    if (held?.id === ev.pointerId) {
      if (cancelled) { clearTimeout(held.timer); held = null; return; }
      startHeld();
    }
    if (pressing?.id === ev.pointerId) {
      if (cancelled) c.endPress();
      else c.release();
      pressing = null;
    }
  };
  // The system can take the pointer away mid-press, with no pointerup, so a press also ends here.
  on('pointercancel', (ev) => lift(ev, true));
  on('lostpointercapture', (ev) => {
    if (!isTouch(ev) && ev.pointerId === activePointerId) activePointerId = null;
  });
  on('pointerleave', () => { view.hover = null; });
  on('pointermove', (ev) => {
    if (!isTouch(ev) && activePointerId !== null && ev.pointerId !== activePointerId) return;
    const p = toTank(ev);
    view.hover = p;
    if (isTouch(ev)) {
      if (gesture) return;
      if (held?.id === ev.pointerId) {
        if (Math.hypot(ev.clientX - held.x, ev.clientY - held.y) < HOLD_PX) return;
        startHeld();
      }
      if (pressing?.id !== ev.pointerId) return;
    }
    c.move(p, Boolean(ev.buttons));
  });
  on('pointerup', (ev) => lift(ev, false));

  // ---- Previews over the tank -----------------------------------------------

  // Black or white guides, whichever stands out against the bath.
  function guideColor(alpha) {
    const hex = parseHex(c.marble.bath);
    const n = hex ? parseInt(hex.rgb.slice(1), 16) : 0xffffff;
    const luma = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
    return `${luma < 110 ? 'rgba(255,255,255,' : 'rgba(0,0,0,'}${alpha})`;
  }

  // Where each heart's tine will run, dashed like the rake previews, in every copy that shows.
  function drawHeartLines() {
    const m = c.marble;
    if (c.tool !== 'hearts' || !m.heartPaths || m.busy) return;
    const px = ratio();
    octx.save();
    octx.lineWidth = px;
    octx.setLineDash([5 * px, 4 * px]);
    const values = c.inMm('hearts');
    if (values.style !== 'tine') {
      // Bend: the heart each round loop becomes, at its own size.
      const bends = m.heartBends({ ...values, seed: 1 });
      for (const [colour, phase] of [['#000c', 0], ['#fffc', 4.5 * px]]) {
        octx.beginPath();
        octx.strokeStyle = colour;
        octx.lineDashOffset = phase;
        for (const { poly, to, n } of bends) {
          for (const [sx, sy] of m.tileShifts([poly])) {
            for (let i = 0; i < n; i++) {
              const [x, y] = toPx([to[i * 2] + sx, to[i * 2 + 1] + sy]);
              if (i) octx.lineTo(x, y);
              else octx.moveTo(x, y);
            }
            octx.closePath();
          }
        }
        octx.stroke();
      }
      octx.restore();
      return;
    }
    const paths = m.heartPaths(values);
    const line = (from, to, sx, sy) => {
      const [ax, ay] = toPx([from[0] + sx, from[1] + sy]);
      const [bx, by] = toPx([to[0] + sx, to[1] + sy]);
      octx.moveTo(ax, ay);
      octx.lineTo(bx, by);
    };
    for (const [colour, phase] of [['#000c', 0], ['#fffc', 4.5 * px]]) {
      octx.beginPath();
      octx.strokeStyle = colour;
      octx.lineDashOffset = phase;
      for (const { from, to, loops } of paths) for (const [sx, sy] of m.tileShifts(loops)) line(from, to, sx, sy);
      octx.stroke();
    }
    octx.restore();
  }

  // The outline of some loops, in every copy that shows.
  function pathFor(loops) {
    const m = c.marble;
    const path = new Path2D();
    for (const poly of loops) {
      for (const [sx, sy] of m.tileShifts([poly])) {
        for (let i = 0; i < poly.n; i++) {
          const [x, y] = toPx([poly.xy[i * 2] + sx, poly.xy[i * 2 + 1] + sy]);
          if (i) path.lineTo(x, y);
          else path.moveTo(x, y);
        }
        path.closePath();
      }
    }
    return path;
  }

  // Frozen ink is outlined, and masked red where a full rake or a freeze would leave it be.
  // Returns true if the engine drew the overlay itself (e.g. atlas-based Marangoni Fluid).
  function drawFrozen() {
    const m = c.marble;
    if (typeof m.drawFrozenOverlay === 'function') {
      const pick = c.freezeMode !== 'off' && view.hover ? c.freezePick(view.hover) : null;
      const hoverId = pick?.loops?.[0]?.id ?? 0;
      const hoverUnfreeze = pick?.action === 'unfreeze';
      const masked = c.tool === 'fullRake' || c.freezeMode !== 'off';
      m.drawFrozenOverlay(octx, pxPerMm, { masked, hoverId, hoverUnfreeze, dpr: ratio() });
      return true;
    }
    if (!m.polys.some((p) => p.frozen)) return false;
    const masked = c.tool === 'fullRake' || c.freezeMode !== 'off';
    const px = ratio();
    octx.save();
    octx.lineWidth = px;
    octx.setLineDash([5 * px, 4 * px]);
    for (const poly of m.polys) {
      if (!poly.frozen) continue;
      const path = pathFor([poly]);
      if (masked) {
        octx.fillStyle = '#ff305866';
        octx.fill(path, poly.group ? 'evenodd' : 'nonzero');
      }
      octx.strokeStyle = '#000c';
      octx.lineDashOffset = 0;
      octx.stroke(path);
      octx.strokeStyle = '#fffc';
      octx.lineDashOffset = 4.5 * px;
      octx.stroke(path);
    }
    octx.restore();
    return false;
  }

  // What a click would freeze or unfreeze, before anything is frozen too.
  function drawFreezePick() {
    if (c.freezeMode === 'off' || !view.hover) return;
    const pick = c.freezePick(view.hover);
    if (!pick) return;
    octx.save();
    octx.lineWidth = 2 * ratio();
    octx.strokeStyle = pick.action === 'unfreeze' ? '#fff' : '#ff3058';
    octx.stroke(pathFor(pick.loops));
    octx.restore();
  }

  function drawTextPreview() {
    const contours = c.currentText();
    if (!contours.length) return;
    const { hover } = view;
    octx.save();
    octx.globalAlpha = 0.55;
    octx.fillStyle = c.inkRgb();
    octx.beginPath();
    for (const contour of contours) {
      for (let i = 0; i < contour.length; i += 2) {
        const [x, y] = toPx([contour[i] + hover[0], contour[i + 1] + hover[1]]);
        i ? octx.lineTo(x, y) : octx.moveTo(x, y);
      }
      octx.closePath();
    }
    octx.fill('evenodd');
    octx.restore();
  }

  // Dashed previews are slow to draw, so they live on their own canvas, redrawn only
  // when what they show changes. Queued actions show only while paused.
  const previewLayer = document.createElement('canvas');
  const lctx = previewLayer.getContext('2d');
  let previewKey = '';
  let previewHasContent = false;

  function dashedRakeLines(ctx, m, planned) {
    ctx.beginPath();
    for (const op of planned.together ?? [planned]) {
      // A drawn path bends, so it needs points along it, as a weave does.
      const steps = op.waveAmp ? Math.ceil((op.total * WEAVE_POINTS) / op.waveLength) : Math.max(1, (op.segs?.length ?? 1) * 3);
      for (const off of op.offs) {
        const points = [];
        let left = Infinity, right = -Infinity, low = Infinity, high = -Infinity;
        for (let k = 0; k <= steps; k++) {
          const p = m._rakePoint(op, (op.total * k) / steps, off);
          points.push(p);
          left = Math.min(left, p[0]); right = Math.max(right, p[0]);
          low = Math.min(low, p[1]); high = Math.max(high, p[1]);
        }
        // A tine past a repeating tank's edge is really at its copy here, so that's what shows.
        const marble = c.marble;
        const { width: W, height: H } = marble;
        const shifts = (marble.tileWanted ?? marble.tileOn)
          ? latticeShifts(-W / 2 - right, W / 2 - left, -H / 2 - high, H / 2 - low, W, H, marble.tileOffsetWanted ?? marble.tileOffset)
          : [[0, 0]];
        for (const [sx, sy] of shifts) {
          points.forEach(([px, py], k) => {
            const [x, y] = toPx([px + sx, py + sy]);
            k ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          });
        }
      }
    }
    // Alternating dark and light dashes show up on any bath or ink.
    ctx.strokeStyle = '#000c';
    ctx.lineDashOffset = 0;
    ctx.stroke();
    ctx.strokeStyle = '#fffc';
    ctx.lineDashOffset = 4.5;
    ctx.stroke();
    ctx.lineDashOffset = 0;
  }

  function renderPreviewLayer(showQueued, fullRakeOp) {
    if (previewLayer.width !== overlay.width || previewLayer.height !== overlay.height) {
      previewLayer.width = overlay.width;
      previewLayer.height = overlay.height;
    }
    const px = ratio();
    lctx.clearRect(0, 0, previewLayer.width, previewLayer.height);
    lctx.lineWidth = px;
    lctx.setLineDash([5, 4]);
    previewHasContent = false;
    // Paused, everything queued shows. Playing, only what a tool is waiting to do: a stroke held
    // back by "Tools wait for ink to settle" would otherwise look as if it never registered.
    for (const op of showQueued ? c.marble.queued : c.marble.queued.filter((q) => q.waitingForInk)) {
      if (op.kind === 'rake') {
        dashedRakeLines(lctx, c.marble, op);
        previewHasContent = true;
      } else if (op.kind === 'erase' || op.kind === 'lift') {
        const [x, y] = toPx([op.x, op.y]);
        lctx.beginPath();
        lctx.arc(x, y, op.radius * pxPerMm, 0, 7);
        lctx.strokeStyle = '#000c';
        lctx.lineDashOffset = 0;
        lctx.stroke();
        lctx.strokeStyle = '#fffc';
        lctx.lineDashOffset = 4.5;
        lctx.stroke();
        lctx.lineDashOffset = 0;
        previewHasContent = true;
      } else if (op.kind === 'drop') {
        const [x, y] = toPx([op.x, op.y]);
        const color = opaque(op.color);
        lctx.strokeStyle = color;
        lctx.fillStyle = color;
        lctx.beginPath();
        lctx.arc(x, y, Math.sqrt(op.maxArea) * pxPerMm, 0, 7);
        lctx.stroke();
        lctx.beginPath();
        lctx.arc(x, y, 3 * px, 0, 7);
        lctx.fill();
        previewHasContent = true;
      }
    }
    if (fullRakeOp) {
      dashedRakeLines(lctx, fullRakeOp.m, fullRakeOp.op);
      previewHasContent = true;
    }
  }

  // The planned tines come from a throwaway tank, so the preview uses the engine's geometry.
  let plannedRake = { key: null, op: null };
  function plannedFullRake() {
    const { tool, stroke, marble } = c;
    if (tool !== 'fullRake' && tool !== 'rake' && tool !== 'drawnRake') return null;
    // Drawn rake shows its tines' paths along the stroke so far, as Rake does along its line.
    if (tool === 'drawnRake' && !(stroke?.length > 1)) return null;
    // Rake has no line until it's dragged, so until then it shows one straight across, at the pointer.
    const along = marble.width / 2 + ((marble.tileWanted ?? marble.tileOn) ? 0 : 20); // as Full rake's overhang
    const y = view.hover ? view.hover[1] : 0;
    const line = tool === 'rake' ? (stroke?.length > 1 ? stroke : [[-along, y], [along, y]]) : null;
    const key = JSON.stringify([tool, c.values[tool], tool === 'drawnRake' ? stroke : line, marble.width, marble.height, marble.tileWanted ?? marble.tileOn, marble.tileOffsetWanted ?? marble.tileOffset]);
    if (key !== plannedRake.key) {
      const m = new Marble({ width: marble.width, height: marble.height });
      m.tileWanted = marble.tileWanted ?? marble.tileOn;
      m.tileOffsetWanted = marble.tileOffsetWanted ?? marble.tileOffset;
      const op = tool === 'drawnRake'
        ? m.rake({ ...c.inMm('drawnRake', m), path: stroke, at: 0 })
        : tool === 'rake'
        ? m.rake({ from: line[0], to: line[1], ...c.inMm('rake', m), at: 0 })
        : m.fullRake({ ...c.inMm('fullRake', m), at: 0 });
      plannedRake = { key, op: op && { m, op } };
    }
    return plannedRake.op;
  }

  function drawPreviewLayer() {
    const showQueued = !c.playing;
    const planned = plannedFullRake();
    const key = [showQueued, c.marble.log.length, c.marble.queued.length,
      planned ? plannedRake.key : '', overlay.width, overlay.height].join('|');
    if (key !== previewKey) {
      renderPreviewLayer(showQueued, planned);
      previewKey = key;
    }
    if (previewHasContent) octx.drawImage(previewLayer, 0, 0);
  }

  // The overlay is cleared and redrawn only when something it shows could have changed (#54 d): at
  // rest, with the same tool, settings, stroke and pointer, the last frame's overlay still stands,
  // which spares a phone two full-canvas operations every frame. While ink moves (tines, hearts) or a
  // sheet is being pulled, it redraws every frame as before.
  let overlayKey = null;
  function overlayState() {
    const m = c.marble;
    if (pull || m.busy || c.dirty) return null;
    const { hover } = view;
    const last = c.stroke?.at(-1);
    return [c.tool, JSON.stringify(c.values[c.tool] ?? null), c.stroke?.length ?? 0, last?.[0], last?.[1], hover?.[0], hover?.[1],
      c.freezeMode, m._freezeEpoch ?? 0, m.frozenCells?.size ?? 0, c.playing, m.seed, m.log.length, m.queued.length, m.polys.length, c.settings.bath, c.settings.tile, c.settings.tileOffset, overlay.width, overlay.height].join('|');
  }

  function drawOverlay() {
    const key = overlayState();
    if (key !== null && key === overlayKey) return;
    overlayKey = key;
    octx.clearRect(0, 0, overlay.width, overlay.height);
    if (pull) {
      drawSweep(octx, pull, (performance.now() - pull.start) / 1000);
      return;
    }
    const { tool, stroke } = c;
    if (tool === 'text' && view.hover) drawTextPreview();
    octx.lineWidth = ratio();
    if (stroke && stroke.length > 1) {
      octx.strokeStyle = guideColor(0.7);
      octx.beginPath();
      stroke.forEach((p, i) => { const [x, y] = toPx(p); i ? octx.lineTo(x, y) : octx.moveTo(x, y); });
      octx.stroke();
      if (tool === 'rake' || tool === 'drawnRake') {
        const [a, b] = stroke;
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const { teeth, spacing, angle } = c.inMm(tool);
        // A set Angle turns the row of teeth, as the engine's rake does; Auto follows the stroke.
        const perp = typeof angle === 'number' ? [-Math.sin(angle * Math.PI / 180), Math.cos(angle * Math.PI / 180)]
          : [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
        octx.fillStyle = guideColor(0.75);
        for (let i = 0; i < teeth; i++) {
          const off = (i - (teeth - 1) / 2) * spacing;
          const [x, y] = toPx([a[0] + perp[0] * off, a[1] + perp[1] * off]);
          octx.beginPath();
          octx.arc(x, y, 2.5 * octx.lineWidth, 0, 7);
          octx.fill();
        }
      }
    }
    if (tool === 'drawnRake' && !(stroke?.length > 1) && view.hover) {
      const { teeth, spacing, angle } = c.inMm('drawnRake');
      // Before the stroke, Auto shows the row upright (a comb facing right, angle 0).
      const a = (typeof angle === 'number' ? angle : 0) * Math.PI / 180;
      octx.fillStyle = guideColor(0.75);
      for (let i = 0; i < teeth; i++) {
        const off = (i - (teeth - 1) / 2) * spacing;
        const [x, y] = toPx([view.hover[0] - Math.sin(a) * off, view.hover[1] + Math.cos(a) * off]);
        octx.beginPath();
        octx.arc(x, y, 2.5 * octx.lineWidth, 0, 7);
        octx.fill();
      }
    }
    drawPreviewLayer();
    drawHeartLines();
    if (!drawFrozen()) drawFreezePick();
    octx.fillStyle = guideColor(0.8);
    for (const p of c.marble.tinePositions()) {
      const [x, y] = toPx(p);
      octx.beginPath();
      octx.arc(x, y, 2 * octx.lineWidth, 0, 7);
      octx.fill();
    }
  }

  // ---- Paper pull -------------------------------------------------------------

  // Lays a sheet across the tank and lifts it, over a few seconds. Resolves with the print's
  // canvas, or null if a pull was already under way. clearAfter, true or a function asked as the
  // sheet lands, clears the tank under it. No undo or redo while the sheet is down.
  view.startPull = ({ tint, imperfection, mirror, seed, spanish = null, clearAfter = false, size } = {}) => {
    if (pull) return Promise.resolve(null);
    return new Promise((resolve) => {
      pull = {
        start: performance.now(),
        ...pullPrint(c.marble, { tint, imperfection, mirror, seed, spanish, size }),
        cleared: false,
        clearAfter,
        resolve,
      };
      c.locked = true;
      c.stroke = null;
    });
  };

  function stepPull(now) {
    // The tank holds still under the sheet. Clearing happens once it is fully covered.
    const elapsed = (now - pull.start) / 1000;
    const clearing = typeof pull.clearAfter === 'function' ? pull.clearAfter() : pull.clearAfter;
    if (!pull.cleared && elapsed > LAY_SECONDS && clearing) {
      pull.cleared = true;
      c.clear();
    }
    if (elapsed >= PULL_SECONDS) {
      const { print, resolve } = pull;
      pull = null;
      c.locked = false;
      resolve(print);
    }
  }

  // ---- Pictures of the tank -----------------------------------------------------

  // A small picture of the tank as it shows now, as a data URL.
  view.thumbnail = (width = 120) => {
    const shot = document.createElement('canvas');
    shot.width = width;
    shot.height = Math.round((width * tank.height) / tank.width) || 84;
    shot.getContext('2d').drawImage(tank, 0, 0, shot.width, shot.height);
    return shot.toDataURL('image/png');
  };

  // The tank as it shows now, three by three, as a PNG blob.
  view.tilePreview = ({ spanish = null, mirror = false } = {}) => new Promise((resolve) => {
    if (c.dirty) {
      c.marble.draw(tctx, pxPerMm);
      c.dirty = false;
    }
    let src = tank;
    const offset = c.marble.tileOn ? c.marble.tileOffset : null;
    if (spanish || mirror) {
      src = Object.assign(document.createElement('canvas'), { width: tank.width, height: tank.height });
      const sctx = src.getContext('2d');
      sctx.drawImage(tank, 0, 0);
      if (spanish) spanishTransfer(sctx, src.width, src.height, spanish, c.marble.tileOn ? { offset: offset ?? null } : null);
      if (mirror) {
        const flipped = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height });
        const fctx = flipped.getContext('2d');
        fctx.translate(src.width, 0);
        fctx.scale(-1, 1);
        fctx.drawImage(src, 0, 0);
        src = flipped;
      }
    }
    // At the tank's own resolution, so the view can zoom out without losing detail.
    const canvas = Object.assign(document.createElement('canvas'), { width: src.width * 3, height: src.height * 3 });
    const ctx = canvas.getContext('2d');
    // With no base colour the tank's canvas is see-through, over whatever the page shows behind it.
    ctx.fillStyle = typeof getComputedStyle === 'function' ? getComputedStyle(tank).backgroundColor : 'transparent';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // An offset shifts each row or column by half a tile. Page rows run down, the tank's y runs up.
    for (let i = -1; i < 4; i++) {
      for (let j = -1; j < 4; j++) {
        const x = Math.round((i + (offset === 'brick' ? (((j % 2) + 2) % 2) / 2 : 0)) * src.width);
        const y = Math.round((j - (offset === 'halfDrop' ? (((i % 2) + 2) % 2) / 2 : 0)) * src.height);
        ctx.drawImage(src, x, y);
      }
    }
    canvas.toBlob(resolve);
  });

  // ---- Frame loop -------------------------------------------------------------

  let nextDraw = 0;
  let nextGlint = 0;
  let lastDrawMs = 0;
  let drawnMarble = null; // the tank lastDrawMs belongs to
  let nextStats = 0;
  let frameGap = 16;      // smoothed time between frames; canvas work mostly lands here, not in draw()
  let glintResting = null; // the tank state the glint gave up on, until something changes
  let last = performance.now();
  let drawnLog = 0;
  let wasSnapshotting = false;
  let running = true;

  // Holds the live animation loop and pointer input while deterministic video recording owns the tank.
  view.hold = (on) => {
    heldForRecord = Boolean(on);
    if (!heldForRecord) { c.dirty = true; nextDraw = 0; }
  };

  // Draws a recorded frame onto the visible tank canvas as a progress preview.
  view.showFrame = (source) => {
    tctx.save();
    tctx.clearRect(0, 0, tank.width, tank.height);
    tctx.drawImage(source, 0, 0, tank.width, tank.height);
    tctx.restore();
  };

  view.backgroundColor = () => getComputedStyle(tank).backgroundColor || '#fbfaf6';

  // Draws at the next frame, whatever the schedule says.
  view.redrawNow = () => { nextDraw = 0; };

  function frame(now) {
    if (!running) return;
    if (heldForRecord) {
      last = now;
      requestAnimationFrame(frame);
      return;
    }
    profiler?.frame(now - last, now);
    profiler?.watch(c.marble);
    const wall = Math.min((now - last) / 1000, 0.1);
    const gap = now - last;
    if (gap < 250) frameGap += (gap - frameGap) * 0.1; // longer gaps are a hidden tab, not load
    last = now;
    const start = performance.now();
    if (pull) stepPull(now);
    else c.advance(wall, start);
    const marble = c.marble;
    if (!pull) followDensity(marble.busy || c.finishing, now);
    // A new tank (cleared, an example, another simulator) starts with no draw time of its own, so a
    // slow draw of the tank before doesn't turn low framerate on (row 61).
    if (marble !== drawnMarble) { drawnMarble = marble; lastDrawMs = 0; }
    // Metallic inks glint, but not under load. If the page can't keep up even when the
    // sim has settled, the glint rests until the tank next changes.
    const underLoad = c.finishing || c.snapshotting() || c.owed > 0.1 || lastDrawMs > SLOW_DRAW_MS || frameGap > LOADED_FRAME_MS;
    const tankState = `${marble.seed}|${marble.log.length}|${marble.polys.length}`;
    if (underLoad && !marble.busy && !c.finishing) glintResting = tankState;
    else if (glintResting !== tankState) glintResting = null;
    if (!pull && !underLoad && !glintResting && now >= nextGlint && marble.polys.some((p) => p.shimmer > 0)) {
      marble.sheenPhase += Math.max(wall, GLINT_MS / 1000);
      nextGlint = now + GLINT_MS;
      c.dirty = true;
    }
    c.noteLoad(lastDrawMs);
    // Show the finished or paused tank straight away, not at the next snapshot.
    const snapshotsOn = c.snapshotting();
    if (wasSnapshotting && !snapshotsOn) nextDraw = 0;
    wasSnapshotting = snapshotsOn;
    // Anything the user just did shows straight away, even between snapshots.
    if (marble.log.length !== drawnLog) nextDraw = 0;
    // A slow redraw waits twice its own length before the next, so most of the time stays free.
    // Drawing in the background: the page only posts the work, and shows it when it's ready.
    let drawnLive = false;
    if (c.dirty && marble.drawLive && performance.now() >= nextDraw) {
      const drawing = marble;
      const sent = marble.drawLive(tctx, pxPerMm, ({ ms }) => {
        lastDrawMs = ms;
        profiler?.draw(ms);
        return drawing === c.marble;
      });
      if (sent === 'busy') drawnLive = true;
      else if (sent) {
        drawnLive = true;
        c.dirty = false;
        drawnLog = marble.log.length;
        nextDraw = performance.now() + 100;
      }
    }
    if (!drawnLive && c.dirty && performance.now() >= nextDraw) {
      const drawStart = performance.now();
      marble.draw(tctx, pxPerMm);
      lastDrawMs = performance.now() - drawStart;
      profiler?.draw(lastDrawMs);
      drawnLog = marble.log.length;
      nextDraw = drawStart + Math.max(lastDrawMs * 3, frameGap > BEHIND_FRAME_MS ? 100 : 0,
        c.snapshotting() ? SNAPSHOT_EVERY_MS : 0);
      c.dirty = false;
    }
    drawOverlay();
    if (now >= nextStats) {
      nextStats = now + STATS_EVERY_MS;
      onStats?.();
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // Stops the loop and lets go of the page, for an interface that unmounts the tank.
  view.destroy = () => {
    running = false;
    clearTimeout(held?.timer);
    observer.disconnect();
    for (const off of unsubscribe) off();
    if (!container.tank) { tank.remove(); overlay.remove(); }
  };

  return view;
}
