import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname, resolve, sep } from 'node:path';

export const MEDIA_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// Exact allowlist of versioned media keys served locally; unlisted files and sibling folders stay unreachable.
export const GENERATED_MEDIA_KEYS = new Set([
  'welcome/v1/clips/wake-whorls.mp4',
  'welcome/v1/clips/classic-chevron-feather.mp4',
  'welcome/v1/clips/film-feather-plumes.mp4',
  'welcome/v1/clips/wake-blue-gold-feather.mp4',
  'welcome/v1/clips/marangoni-stone-veins.mp4',
  'welcome/v1/clips/classic-brown-shell.mp4',
  'welcome/v1/posters/clip-wake-whorls.jpg',
  'welcome/v1/posters/clip-classic-chevron-feather.jpg',
  'welcome/v1/posters/clip-film-feather-plumes.jpg',
  'welcome/v1/posters/clip-wake-blue-gold-feather.jpg',
  'welcome/v1/posters/clip-marangoni-stone-veins.jpg',
  'welcome/v1/posters/clip-classic-brown-shell.jpg',
  'welcome/v1/posters/video-violet-gold-lattice.jpg',
  'welcome/v1/posters/video-crimson-gold-rings.jpg',
  'welcome/v1/posters/video-teal-violet-curls.jpg',
  'welcome/v1/posters/video-midnight-deco-wake.jpg',
  'welcome/v1/posters/video-galaxy-one.jpg',
  'welcome/v1/posters/video-galaxy-wake.jpg',
  'welcome/v1/stills/teal-copper-cells.jpg',
  'welcome/v1/stills/jade-gold-chevrons.jpg',
  'welcome/v1/stills/forest-green-spiral.jpg',
  'welcome/v1/stills/plum-teal-spiral.jpg',
  'welcome/v1/stills/violet-gold-arches.jpg',
  'welcome/v1/stills/slate-sand-feathers.jpg',
  'welcome/v1/stills/hearts-on-navy.jpg',
  'welcome/v1/stills/crimson-navy-veins.jpg',
  'welcome/v1/stills/ice-blue-waves.jpg',
  'welcome/v1/plates/woolnough-1881-p053-gall-and-water.jpg',
  'welcome/v1/plates/woolnough-1881-p059-italian-stages.jpg',
  'welcome/v1/plates/woolnough-1881-p077-nonpareil-part1.jpg',
  'welcome/v1/plates/woolnough-1881-p079-nonpareil-part2.jpg',
  'welcome/v1/plates/woolnough-1881-p085-curl.jpg',
  'welcome/v1/plates/woolnough-1881-p139-brown-shell.jpg',
]);

// Clean public keys mapped to exact original filenames in MARBLER_ORIGINALS_DIR.
export const ORIGINAL_MEDIA_MAP = new Map([
  ['welcome/v1/videos/violet-gold-lattice.webm', 'marble-2026-12-15-21-31-27.webm'],
  ['welcome/v1/videos/crimson-gold-rings.webm', 'marble-2026-12-15-09-52-16.webm'],
  ['welcome/v1/videos/teal-violet-curls.webm', 'marble-2026-12-15-15-30-29.webm'],
  ['welcome/v1/videos/midnight-deco-wake.mp4', 'midnight-deco-wake-2x.mp4'],
  ['welcome/v1/videos/galaxy-one.webm', 'galaxy_one.webm'],
  ['welcome/v1/videos/galaxy-wake.webm', 'galaxy_wake.webm'],
  ['welcome/v1/full-stills/teal-copper-cells.png', 'marble-pull-2026-12-16-21-31-34.png'],
  ['welcome/v1/full-stills/jade-gold-chevrons.png', 'marble-pull-2026-11-02-23-03-36.png'],
  ['welcome/v1/full-stills/forest-green-spiral.png', 'christmas_spiral_green.png'],
  ['welcome/v1/full-stills/plum-teal-spiral.png', 'jazz_still.png'],
  ['welcome/v1/full-stills/violet-gold-arches.png', 'marble (2).png'],
  ['welcome/v1/full-stills/slate-sand-feathers.png', 'marble_epxrt.png'],
  ['welcome/v1/full-stills/hearts-on-navy.png', 'marble-pull-2026-11-04-22-48-42.png'],
  ['welcome/v1/full-stills/crimson-navy-veins.png', 'marble-pull-2026-12-17-10-44-36.png'],
  ['welcome/v1/full-stills/ice-blue-waves.png', 'winter_squiggle_spanish.png'],
]);

function parseRange(header, size) {
  if (!header || !header.startsWith('bytes=')) return null;
  const spec = header.slice(6).trim();
  if (!spec || spec.includes(',')) return { invalid: true };
  const dash = spec.indexOf('-');
  if (dash === -1) return { invalid: true };
  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();

  if (left === '' && right === '') return { invalid: true };
  let start;
  let end;
  if (left === '') {
    const suffix = Number(right);
    if (!Number.isInteger(suffix) || suffix <= 0) return { invalid: true };
    if (size === 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(left);
    end = right === '' ? size - 1 : Number(right);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) {
      return { invalid: true };
    }
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

export async function serveFileWithRanges(req, res, filePath, extraHeaders = {}, { downloadName = null } = {}) {
  const info = await stat(filePath);
  if (!info.isFile()) {
    const err = new Error('Not a file');
    err.code = 'ENOENT';
    throw err;
  }
  const size = info.size;
  const ext = extname(filePath).toLowerCase();
  const contentType = MEDIA_MIME[ext] ?? 'application/octet-stream';
  const baseHeaders = {
    ...extraHeaders,
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    ...(downloadName ? { 'Content-Disposition': `attachment; filename="${downloadName.replace(/"/g, '')}"` } : {}),
  };

  const rangeHeader = req.headers.range;
  const range = parseRange(rangeHeader, size);
  if (range?.invalid) {
    res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }

  if (range) {
    const { start, end } = range;
    const chunkLength = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': chunkLength,
    });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': size });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(filePath).pipe(res);
}

export async function tryServeLocalMedia(req, res, pathname, _searchParams, extraHeaders = {}) {
  if (!pathname.startsWith('/local-media/')) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...extraHeaders, Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return true;
  }

  const key = pathname.slice('/local-media/'.length);
  if (!key || key.includes('\\') || key.includes('..') || key.includes('\0')) {
    res.writeHead(404, extraHeaders);
    res.end('Not found');
    return true;
  }

  let dir;
  let relPath;
  let downloadName = null;
  if (GENERATED_MEDIA_KEYS.has(key)) {
    dir = process.env.MARBLER_LOCAL_MEDIA_DIR;
    relPath = key;
  } else if (ORIGINAL_MEDIA_MAP.has(key)) {
    dir = process.env.MARBLER_ORIGINALS_DIR;
    relPath = ORIGINAL_MEDIA_MAP.get(key);
    downloadName = basename(key);
  } else {
    res.writeHead(404, extraHeaders);
    res.end('Not found');
    return true;
  }

  if (!dir) {
    res.writeHead(404, extraHeaders);
    res.end('Not found');
    return true;
  }

  const baseDir = resolve(dir);
  const target = resolve(baseDir, relPath);
  if (!target.startsWith(`${baseDir}${sep}`)) {
    res.writeHead(404, extraHeaders);
    res.end('Not found');
    return true;
  }

  try {
    await serveFileWithRanges(req, res, target, extraHeaders, { downloadName });
  } catch {
    res.writeHead(404, extraHeaders);
    res.end('Not found');
  }
  return true;
}
