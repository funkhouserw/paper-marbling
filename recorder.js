// Deterministic script-to-video recorder core (engine-agnostic, no DOM at import).
// Supports whole-script recording as well as script-embedded recordStart(opts) / recordStop() markers.

export const VALID_SPEEDS_30 = [1, 2, 3, 4, 8];

// Even pixel dimensions for 4:2:0 video codecs and brick/half-drop tile parity.
export function outputSize(tankW, tankH, targetWidth = 1920, targetHeight = null) {
  const clampEven = (n) => {
    const clamped = Math.max(160, Math.min(4096, Math.round(Number(n) || 1920)));
    return Math.max(160, clamped - (clamped & 1));
  };
  const width = clampEven(targetWidth);
  const height = targetHeight
    ? clampEven(targetHeight)
    : Math.max(160, 2 * Math.round((width * tankH) / (2 * Math.max(1, tankW))));
  const pxPerMm = width / Math.max(1, tankW);
  return { width, height, pxPerMm };
}

// Pure frame schedule: rejects non-integer steps-per-frame to prevent cadence judder.
export function planFrames({ fps = 30, speed = 1, dt = 1 / 30, holdEnd = 2, maxSimSeconds = 600 } = {}) {
  const f = Number(fps) || 30;
  const s = Number(speed) || 1;
  const exactK = s / (f * dt);
  const stepsPerFrame = Math.round(exactK);
  if (stepsPerFrame < 1 || Math.abs(exactK - stepsPerFrame) > 1e-6) {
    throw new Error(`Invalid speed ${s}x for ${f} fps at dt=${dt}: steps per frame (${exactK.toFixed(3)}) must be a whole number >= 1.`);
  }
  const holdEndFrames = Math.max(0, Math.round((Number(holdEnd) || 0) * f));
  const maxSteps = Math.max(1, Math.round((Number(maxSimSeconds) || 600) / dt));
  const frameDurationUs = Math.round(1e6 / f);
  return { fps: f, speed: s, dt, stepsPerFrame, holdEndFrames, maxSteps, frameDurationUs };
}

// Reads the first recordStart(options) marker queued in the tank so encoder size/fps can be
// configured before stepping begins.
export function firstRecordOptions(marble) {
  const queued = marble.queued ?? [];
  const start = queued.find((op) => op.kind === 'recordStart');
  return start?.options ? { ...start.options } : null;
}

// True when nothing is visibly moving on the tank.
export function isQuiet(marble) {
  if (marble.active?.length > 0) return false;
  if (marble.flowing || marble.marangoniActive) return false;
  const next = marble.pending?.[0];
  if (next && next.at <= marble.time + marble.dt + 1e-9) return false;
  return true;
}

// Default browser yield: MessageChannel avoids setTimeout's hidden-tab 1s clamp and rAF's pause.
export function defaultYield() {
  if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
    return () => scheduler.yield();
  }
  if (typeof MessageChannel !== 'undefined') {
    return () => new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    });
  }
  return () => Promise.resolve();
}

// Deterministic stepping + exact drawing loop.
export async function recordRun(marble, opts = {}, {
  canvas,
  ctx,
  sink,
  background = '#f7f4ec',
  onProgress = () => {},
  onPreview = null,
  yieldFn = defaultYield(),
  signal = null,
} = {}) {
  const plan = planFrames({
    fps: opts.fps ?? 30,
    speed: opts.speed ?? 1,
    dt: marble.dt ?? 1 / 30,
    holdEnd: opts.holdEnd ?? 2,
    maxSimSeconds: opts.maxSimSeconds ?? 600,
  });
  const size = outputSize(marble.width, marble.height, opts.width ?? 1920, opts.height ?? null);
  const skipIdle = Boolean(opts.skipIdle);
  const idleKeepFrames = Math.max(1, Math.round((opts.idleKeep ?? 0.5) * plan.fps));
  const shimmerMode = opts.shimmer ?? 'video'; // 'video' | 'sim' | 'off'
  const useMarkers = Boolean(marble._hasRecordMarkers);

  const oldSheen = marble.sheenPhase;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const checkAbort = () => {
    if (signal?.aborted) {
      const err = new Error('Recording cancelled');
      err.name = 'AbortError';
      throw err;
    }
  };

  let stepsDone = 0;
  let frameIndex = 0;
  let quietStreak = 0;
  let lastPreviewAt = 0;
  let sawStart = !useMarkers;
  const startedWall = now();

  const drawFrame = (videoSeconds, simSeconds) => {
    if (shimmerMode === 'video') marble.sheenPhase = videoSeconds;
    else if (shimmerMode === 'sim') marble.sheenPhase = simSeconds;
    else marble.sheenPhase = oldSheen;

    if (ctx && canvas) {
      ctx.save();
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, size.width, size.height);
      ctx.restore();
      marble.drawExact(ctx, size.pxPerMm);
    }
  };

  const hasMoreStarts = () => (marble.queued ?? []).some((op) => op.kind === 'recordStart');

  try {
    let sliceStart = now();
    while (stepsDone < plan.maxSteps) {
      checkAbort();
      const recordingNow = useMarkers ? Boolean(marble._recordActive) : true;
      if (recordingNow) sawStart = true;

      // If markers are used and we've passed the last recordStop with no more recordStart queued, stop.
      if (useMarkers && sawStart && !recordingNow && !hasMoreStarts()) break;

      if (recordingNow) {
        const quiet = skipIdle && isQuiet(marble);
        if (!quiet || quietStreak < idleKeepFrames) {
          quietStreak = quiet ? quietStreak + 1 : 0;
          const videoSeconds = frameIndex / plan.fps;
          drawFrame(videoSeconds, marble.time);
          const timestampUs = Math.round((frameIndex * 1e6) / plan.fps);
          await sink.addFrame(canvas, timestampUs, plan.frameDurationUs);
          frameIndex++;

          const tWall = now();
          if (onPreview && canvas && tWall - lastPreviewAt >= 250) {
            onPreview(canvas);
            lastPreviewAt = tWall;
          }
          onProgress({
            frame: frameIndex,
            simTime: marble.time,
            videoTime: frameIndex / plan.fps,
            elapsedMs: tWall - startedWall,
            bytes: sink.bytes ?? 0,
            phase: 'recording',
          });
          await yieldFn();
          sliceStart = now();
        }
      } else {
        // Fast-forwarding before recordStart(): yield periodically so UI stays responsive.
        const tWall = now();
        if (tWall - sliceStart > 12) {
          onProgress({
            frame: frameIndex,
            simTime: marble.time,
            videoTime: frameIndex / plan.fps,
            elapsedMs: tWall - startedWall,
            bytes: sink.bytes ?? 0,
            phase: 'seeking',
          });
          await yieldFn();
          sliceStart = now();
        }
      }

      if (!marble.busy) break;

      const stepCount = recordingNow ? plan.stepsPerFrame : 1;
      for (let k = 0; k < stepCount && stepsDone < plan.maxSteps; k++) {
        checkAbort();
        marble.step();
        stepsDone++;
        if (useMarkers && !recordingNow && marble._recordActive) break;
        if (useMarkers && recordingNow && !marble._recordActive) break;
        if (!marble.busy) break;
        if (now() - sliceStart > 12) {
          await yieldFn();
          sliceStart = now();
        }
      }
    }

    // Hold the final frame for holdEnd seconds so the viewer can admire the finished print.
    if (frameIndex > 0 && plan.holdEndFrames > 0) {
      for (let h = 0; h < plan.holdEndFrames; h++) {
        checkAbort();
        const videoSeconds = frameIndex / plan.fps;
        drawFrame(videoSeconds, marble.time);
        const timestampUs = Math.round((frameIndex * 1e6) / plan.fps);
        await sink.addFrame(canvas, timestampUs, plan.frameDurationUs);
        frameIndex++;
        if (h % 5 === 0) {
          onProgress({
            frame: frameIndex,
            simTime: marble.time,
            videoTime: frameIndex / plan.fps,
            elapsedMs: now() - startedWall,
            bytes: sink.bytes ?? 0,
            phase: 'holding',
          });
          await yieldFn();
        }
      }
    }

    const result = await sink.finish();
    return {
      frames: frameIndex,
      steps: stepsDone,
      simSeconds: marble.time,
      videoSeconds: frameIndex / plan.fps,
      width: size.width,
      height: size.height,
      fps: plan.fps,
      ...result,
    };
  } finally {
    marble.sheenPhase = oldSheen;
  }
}
