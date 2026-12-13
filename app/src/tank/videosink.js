// Browser-only WebCodecs video sink (WebM/VP9 default + MP4/H.264 option).
// Dynamically imports webm-muxer / mp4-muxer (MIT) so the main app bundle stays lean.

const QUALITY_BASE_MBPS = { small: 3, standard: 6, high: 12 };
const BASE_PIXELS = 1920 * 1344;

export function targetBitrate(width, height, fps = 30, quality = 'standard') {
  const base = (QUALITY_BASE_MBPS[quality] ?? 6) * 1e6;
  const pixelScale = (width * height) / BASE_PIXELS;
  const fpsScale = fps / 30;
  return Math.round(Math.max(1e6, Math.min(40e6, base * pixelScale * fpsScale)));
}

const CODEC_CANDIDATES = {
  webm: [
    { codec: 'vp09.00.50.08', muxCodec: 'V_VP9' },
    { codec: 'vp09.00.51.08', muxCodec: 'V_VP9' },
    { codec: 'vp8', muxCodec: 'V_VP8' },
  ],
  mp4: [
    { codec: 'avc1.640032', muxCodec: 'avc', avc: { format: 'avc' } },
    { codec: 'avc1.640033', muxCodec: 'avc', avc: { format: 'avc' } },
    { codec: 'avc1.420028', muxCodec: 'avc', avc: { format: 'avc' } },
  ],
};

export async function chooseCodec({ format = 'webm', width, height, fps = 30, quality = 'standard' }) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;
  const bitrate = targetBitrate(width, height, fps, quality);
  const list = CODEC_CANDIDATES[format] ?? CODEC_CANDIDATES.webm;
  for (const cand of list) {
    const config = {
      codec: cand.codec,
      width,
      height,
      bitrate,
      framerate: fps,
      latencyMode: 'quality',
      ...(cand.avc ? { avc: cand.avc } : {}),
    };
    try {
      const res = await VideoEncoder.isConfigSupported(config);
      if (res?.supported) return { ...cand, config: res.config ?? config, bitrate };
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export async function supportedFormats({ width = 1920, height = 1344, fps = 30 } = {}) {
  const out = [];
  if (await chooseCodec({ format: 'webm', width, height, fps })) out.push('webm');
  if (await chooseCodec({ format: 'mp4', width, height, fps })) out.push('mp4');
  return out;
}

export async function createVideoSink({ format = 'webm', width, height, fps = 30, quality = 'standard' }) {
  const chosen = await chooseCodec({ format, width, height, fps, quality });
  if (!chosen) {
    throw new Error(`This browser doesn't support ${format.toUpperCase()} WebCodecs encoding at ${width}×${height}.`);
  }

  let muxer;
  let target;
  let mime;
  let extension;
  if (format === 'mp4') {
    const { Muxer, ArrayBufferTarget } = await import('mp4-muxer');
    target = new ArrayBufferTarget();
    muxer = new Muxer({
      target,
      video: { codec: chosen.muxCodec, width, height },
      fastStart: 'in-memory',
    });
    mime = 'video/mp4';
    extension = 'mp4';
  } else {
    const { Muxer, ArrayBufferTarget } = await import('webm-muxer');
    target = new ArrayBufferTarget();
    muxer = new Muxer({
      target,
      video: { codec: chosen.muxCodec, width, height, frameRate: fps },
    });
    mime = 'video/webm';
    extension = 'webm';
  }

  let encoderError = null;
  let bytesWritten = 0;
  let frameCount = 0;
  let dequeueWaiters = [];

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      bytesWritten += chunk.byteLength;
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encoderError = err;
      for (const w of dequeueWaiters) w();
      dequeueWaiters = [];
    },
  });
  encoder.addEventListener?.('dequeue', () => {
    if (encoder.encodeQueueSize <= 2) {
      const ws = dequeueWaiters;
      dequeueWaiters = [];
      for (const w of ws) w();
    }
  });
  encoder.configure(chosen.config);

  const waitQueue = () => new Promise((resolve) => {
    if (encoderError || encoder.encodeQueueSize <= 4) { resolve(); return; }
    dequeueWaiters.push(resolve);
    setTimeout(resolve, 50);
  });

  const keyEvery = Math.max(1, Math.round(2 * fps));

  return {
    get bytes() { return bytesWritten; },
    async addFrame(canvas, timestampUs, durationUs) {
      if (encoderError) throw encoderError;
      if (encoder.encodeQueueSize > 4) await waitQueue();
      if (encoderError) throw encoderError;
      const frame = new VideoFrame(canvas, { timestamp: timestampUs, duration: durationUs });
      try {
        encoder.encode(frame, { keyFrame: frameCount % keyEvery === 0 });
      } finally {
        frame.close();
      }
      frameCount++;
    },
    async finish() {
      if (encoderError) throw encoderError;
      await encoder.flush();
      encoder.close();
      muxer.finalize();
      const blob = new Blob([target.buffer], { type: mime });
      return { blob, bytes: blob.size, mime, extension, codec: chosen.codec };
    },
    abort() {
      try { if (encoder.state !== 'closed') encoder.close(); } catch {}
    },
  };
}
