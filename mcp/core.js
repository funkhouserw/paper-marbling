// Shared Marbler MCP protocol, self-checking pairing codes, room access/budget logic, and docs.
// Uses only standard JS + Web Crypto so it runs identically in Cloudflare Workers and Node.
import { COMMANDS, VALUES, renderReference } from '../api.js';
import { PALETTES, cleanPalette, isBuiltInPalette, MAX_INKS, validPalette } from '../palettes.js';

export const IDLE_TIMEOUT_MS = 30 * 60_000;
export const DISCONNECT_GRACE_MS = 5 * 60_000;
export const MAX_CALLS_PER_SESSION = 600;
export const MAX_BYTES_PER_SESSION = 20 * 1024 * 1024;
export const MAX_CALLS_PER_MINUTE = 30;
export const MAX_MCP_BODY_BYTES = 64 * 1024;
export const MAX_SCRIPT_BYTES = 32 * 1024;
export const MAX_IMAGE_BYTES = 128 * 1024;
export const MAX_PNG_BYTES = 768 * 1024;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CHAR_VAL = Object.fromEntries([...ALPHABET].map((ch, idx) => [ch, idx]));
const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

const te = new TextEncoder();
const keyCache = new Map();

async function getHmacKey(secret) {
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new Error('MCP signing secret must be at least 16 characters.');
  }
  let p = keyCache.get(secret);
  if (!p) {
    p = crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    if (keyCache.size > 8) keyCache.clear();
    keyCache.set(secret, p);
  }
  return p;
}

async function hmacBytes(secret, message) {
  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, te.encode(message));
  return new Uint8Array(sig);
}

async function hmacHex(secret, message) {
  const bytes = await hmacBytes(secret, message);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function bytesToBase32Chars(bytes, count) {
  let acc = 0;
  let bits = 0;
  let out = '';
  for (let i = 0; i < bytes.length && out.length < count; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 5 && out.length < count) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  return out;
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .toUpperCase()
    .replace(/[\s_-]+/g, '')
    .replaceAll('O', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1');
  if (cleaned.length !== 12) return null;
  for (let i = 0; i < cleaned.length; i++) {
    if (!(cleaned[i] in CHAR_VAL)) return null;
  }
  return cleaned;
}

export function formatCode(norm) {
  return `${norm.slice(0, 4)}-${norm.slice(4, 8)}-${norm.slice(8, 12)}`;
}

async function computeTag5(body7, secret) {
  const mac = await hmacBytes(secret, `marbler-mcp-code-v1:${body7}`);
  return bytesToBase32Chars(mac, 5);
}

/**
 * Mints a 12-char self-checking Crockford Base32 pairing code (7 random + 5 MAC tag).
 */
export async function generateCode(signingSecret) {
  const randBytes = new Uint8Array(7);
  crypto.getRandomValues(randBytes);
  let body7 = '';
  for (let i = 0; i < 7; i++) body7 += ALPHABET[randBytes[i] & 31];
  const tag5 = await computeTag5(body7, signingSecret);
  const normalized = body7 + tag5;
  const [roomKey, codeHash] = await Promise.all([
    hmacHex(signingSecret, `marbler-mcp-room-v1:${normalized}`),
    hmacHex(signingSecret, `marbler-mcp-codehash-v1:${normalized}`),
  ]);
  return { code: formatCode(normalized), normalized, roomKey, codeHash };
}

/**
 * Verifies a pairing code purely with HMAC arithmetic before any Durable Object lookup.
 */
export async function verifyCode(raw, signingSecret) {
  const normalized = normalizeCode(raw);
  if (!normalized) return { valid: false };
  const body7 = normalized.slice(0, 7);
  const tag5 = normalized.slice(7, 12);
  const expectedTag = await computeTag5(body7, signingSecret);
  if (!timingSafeEqualStr(tag5, expectedTag)) return { valid: false };
  const [roomKey, codeHash] = await Promise.all([
    hmacHex(signingSecret, `marbler-mcp-room-v1:${normalized}`),
    hmacHex(signingSecret, `marbler-mcp-codehash-v1:${normalized}`),
  ]);
  return { valid: true, normalized, formatted: formatCode(normalized), roomKey, codeHash };
}

export async function hashTicket(ticket, signingSecret) {
  return hmacHex(signingSecret, `marbler-mcp-ticket-v1:${ticket}`);
}

export function createRoomMeta({ codeHash, browserTicketHash, now = Date.now() }) {
  return {
    codeHash,
    browserTicketHash,
    createdAt: now,
    lastActiveAt: now,
    detachedAt: null,
    calls: 0,
    bytes: 0,
    minuteWindowStart: now,
    minuteCalls: 0,
    closed: false,
  };
}

/**
 * Enforces room existence, pairing code hash match, 30-min inactivity expiry, and session budgets.
 */
export function checkRoomAccess(meta, { codeHash, bytes = 0, now = Date.now() }) {
  if (!meta || meta.closed) {
    return { ok: false, error: 'This Marbler On Air session has ended or been closed. Ask the user for a new pairing code.' };
  }
  if (!timingSafeEqualStr(meta.codeHash, codeHash)) {
    return { ok: false, error: 'Pairing code does not match an active session.' };
  }
  if (now - meta.lastActiveAt >= IDLE_TIMEOUT_MS) {
    return { ok: false, expired: true, error: 'Session expired after 30 minutes of inactivity. Ask the user to click Go On Air for a fresh code.' };
  }
  if (meta.calls >= MAX_CALLS_PER_SESSION) {
    return { ok: false, error: `Session call budget (${MAX_CALLS_PER_SESSION}) reached.` };
  }
  if (meta.bytes + bytes > MAX_BYTES_PER_SESSION) {
    return { ok: false, error: 'Session data budget (20 MB) reached.' };
  }
  let minuteWindowStart = meta.minuteWindowStart ?? now;
  let minuteCalls = meta.minuteCalls ?? 0;
  if (now - minuteWindowStart >= 60_000) {
    minuteWindowStart = now;
    minuteCalls = 0;
  }
  if (minuteCalls >= MAX_CALLS_PER_MINUTE) {
    return { ok: false, error: `Too many requests to this session (max ${MAX_CALLS_PER_MINUTE}/minute). Wait a moment and retry.` };
  }
  return { ok: true, minuteWindowStart, minuteCalls: minuteCalls + 1 };
}

export const MCP_TOOLS = [
  {
    name: 'marbler_docs',
    description: 'Read Marbler scripting documentation: coordinate system (0-100), simulators, ink commands, comb/swirl tools, settle/together timing, seed(), and built-in palette names. Call this before writing scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['all', 'ink', 'tools', 'tank', 'timeline', 'helpers', 'palettes'],
          description: 'Optional doc section filter (default "all").',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'marbler_state',
    description: 'Inspect the user\'s live Marbler browser tank: active simulator, script text, simulation state (moving, time, shapes, points), hidden-tab notice, and optionally a compact JPEG snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The 12-character On Air pairing code from Marbler (e.g. K7M9-P4X2-Q8R3).' },
        includeImage: { type: 'boolean', description: 'Include a <= 512px JPEG snapshot of the tank canvas (default false).' },
        wait: { type: 'number', description: 'Wait up to N seconds (0 to 20) for ink/tools to settle before reading state.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'marbler_run',
    description: 'Send a Marbler JavaScript script to run inside the sandboxed browser runner. Starts immediately and waits briefly for quick scripts to finish; call marbler_state with wait to inspect longer simulations.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The 12-character On Air pairing code from Marbler.' },
        script: { type: 'string', description: 'JavaScript marbling script (max 32 KB). recordStart() and recordStop() are allowed as timeline markers.' },
        mode: { type: 'string', enum: ['replace', 'append'], description: '"replace" clears the tank and replaces the script (default); "append" runs on top of the existing ink.' },
      },
      required: ['code', 'script'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'marbler_clear',
    description: 'Clear the Marbler tank cleanly (leaves an empty bath ready for fresh ink or a new script).',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The 12-character On Air pairing code from Marbler.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false },
  },
  {
    name: 'marbler_pull',
    description: 'Pull a crisp PNG image from the live Marbler tank and display it inline in chat. Optionally waits for ink to settle first or simulates a textured paper print.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The 12-character On Air pairing code from Marbler.' },
        wait: { type: 'number', description: 'Wait up to N seconds (0 to 20, default 6) for ink/tools to settle before pulling.' },
        maxSide: { type: 'number', description: 'Longest edge in pixels (256 to 1024, default 768).' },
        style: { type: 'string', enum: ['tank', 'paper'], description: '"tank" for crisp full-contrast ink (default) or "paper" for paper tint, texture, and ink absorption.' },
        mirror: { type: 'boolean', description: 'Flip horizontally like a traditional pulled sheet (default false).' },
        clearAfter: { type: 'boolean', description: 'Clear the tank right after pulling the PNG (default false).' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'marbler_save_palette',
    description: 'Save a custom palette in the user\'s browser so it appears in the Palette panel and works in scripts with palette(name).',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The 12-character On Air pairing code from Marbler.' },
        name: { type: 'string', description: 'Palette name (1 to 40 characters, cannot overwrite built-in palettes).' },
        bath: { type: 'string', description: 'Bath colour as #rrggbb.' },
        inks: {
          type: 'array',
          description: `1 to ${MAX_INKS} inks ({ color: "#rrggbb" or "#rrggbbaa", shimmer?: 0..1 }).`,
          items: {
            type: 'object',
            properties: {
              color: { type: 'string' },
              shimmer: { type: 'number' },
            },
            required: ['color'],
            additionalProperties: false,
          },
        },
        replace: { type: 'boolean', description: 'True to overwrite an existing saved palette of this name (default false).' },
        use: { type: 'boolean', description: 'True to switch the sidebar to this palette right away (default true).' },
      },
      required: ['code', 'name', 'bath', 'inks'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false },
  },
  {
    name: 'marbler_disconnect',
    description: 'End remote control cleanly and take the user\'s Marbler session Off Air.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The 12-character On Air pairing code from Marbler.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false },
  },
];

const SECTION_MAP = {
  ink: 'Ink',
  tools: 'Tools',
  tank: 'Tank',
  timeline: 'Timeline',
  helpers: 'Helpers',
};

let cachedFullDocs = null;

export function buildDocsMarkdown(section = 'all') {
  const key = String(section || 'all').toLowerCase();
  const header = [
    '# Marbler Scripting Reference',
    '',
    '- **Coordinates**: `0` to `100` in `%` of width (`x`) and height (`y`), with `(50, 50)` at the centre. Sizes/distances are `%` of width; divide vertical offsets by `ASPECT` for equal spacing.',
    '- **Timing**: drops at the same time start together. Tools advance the timeline by their `duration`. Use `settle()` to wait until ink stops moving, and `together(() => { ... })` to run simultaneous tools right after a `settle()`.',
    '- **Randomness**: put `seed()` at the top for a fresh random pattern every run, or `seed({ value: 42 })` for a repeatable layout. `marbler_run` and `marbler_state` return the active numeric `seed` so any favourite result can be replayed.',
    '- **Script output & palettes**: `console.log(...)`, `log(...)`, and `return value` output from scripts are returned by `marbler_run`. Use `marbler_save_palette` to save custom palettes so scripts can load them with `palette(\'Name\')`.',
    '- **Simulators**: `simulator({ id })` (`\'classic\'`, `\'film\'`, `\'wake\'`, `\'marangoni\'`). Use `\'wake\'` or `\'marangoni\'` with low `viscosity` (`5`–`60`) or `flow({ preset: \'whorls\' })` for moving-bath curls.',
    '- **Video markers**: `recordStart()` and `recordStop()` are allowed as timeline markers; they are harmless no-ops during live Run and only take effect when the user manually presses Record in the Script drawer.',
    '',
  ].join('\n');

  if (key === 'palettes') {
    return `${header}## Palettes\n${PALETTES.map((p) => `- **${p.name}**: bath \`${p.bath}\`, ${p.inks.length} inks`).join('\n')}`;
  }
  if (key !== 'all' && SECTION_MAP[key]) {
    const group = SECTION_MAP[key];
    const items = COMMANDS.filter((c) => c.group === group).map((c) => {
      const sig = c.positional ? `${c.name}(${c.positional})` : c.params ? `${c.name}({ ${c.params.map((p) => p[0]).join(', ')} })` : `${c.name}()`;
      const params = (c.params ?? []).map(([n, t, d, desc]) => `  - \`${n}\` (${t}${d === null ? '' : `, default ${JSON.stringify(d)}`}): ${desc}`).join('\n');
      return `- \`${sig}\`: ${c.summary}${params ? `\n${params}` : ''}`;
    });
    return `${header}## ${group}\n${items.join('\n')}`;
  }

  if (!cachedFullDocs) {
    cachedFullDocs = `${header}\n\`\`\`\n${renderReference(PALETTES.map((p) => p.name))}\n\`\`\``;
  }
  return cachedFullDocs;
}

/**
 * Formats a browser RPC result into MCP content blocks + optional JPEG snapshot.
 */
export function formatToolResponse(toolName, reply) {
  if (!reply || typeof reply !== 'object') {
    return { content: [{ type: 'text', text: 'No response from the Marbler browser tab.' }], isError: true };
  }
  if (reply.isError || reply.error) {
    const prefix = reply.hidden
      ? 'WARNING: The Marbler browser tab is currently hidden/inactive, so animation frames are paused.\n\n'
      : '';
    return {
      content: [{ type: 'text', text: prefix + String(reply.error || 'Command failed.') }],
      isError: true,
    };
  }

  const lines = [];
  if (reply.hidden) {
    lines.push('WARNING: The Marbler browser tab is currently hidden/inactive, so animation frames are paused and the tank is not advancing. Ask the user to put Marbler in its own visible window.');
  }
  if (toolName === 'marbler_run') {
    if (reply.queuedForReview) {
      lines.push(`Sent script for user review in Marbler ("Review before running" mode is enabled). Waiting for the user to click Run/Approve.`);
    } else {
      const seedNote = Number.isFinite(reply.seed) ? ` · seed: ${reply.seed}` : '';
      lines.push(`Script applied (${reply.mode === 'append' ? 'appended on top of ink' : 'replaced tank'})${seedNote} · status: ${reply.status ?? 'running'} · t=${reply.time ?? 0}s · ${reply.shapes ?? 0} shapes · moving=${Boolean(reply.moving)}.`);
      if (Array.isArray(reply.seeds) && reply.seeds.length > 1) {
        lines.push(`Seeds called: ${reply.seeds.join(', ')}`);
      }
      if (Array.isArray(reply.logs) && reply.logs.length > 0) {
        lines.push(`Output:\n${reply.logs.join('\n')}`);
      }
      if (reply.returnValue !== undefined && reply.returnValue !== null) {
        lines.push(`Returned: ${reply.returnValue}`);
      }
      if (reply.status === 'running') {
        lines.push('Simulation is still settling/moving; call marbler_state with wait (e.g. wait: 5) to inspect the settled result.');
      }
    }
  } else if (toolName === 'marbler_pull') {
    lines.push(`Pulled ${reply.style === 'paper' ? 'paper print ' : ''}PNG (${reply.width ?? '?'}×${reply.height ?? '?'}) · simulator: ${reply.simulator ?? 'unknown'}${reply.clearedAfter ? ' · tank cleared afterward' : ''}.`);
  } else if (toolName === 'marbler_clear') {
    lines.push(`Tank cleared (simulator: ${reply.simulator ?? 'unknown'}).`);
  } else if (toolName === 'marbler_save_palette') {
    lines.push(`Saved palette "${reply.name}"${reply.used ? ' and switched the sidebar to it' : ''}.`);
  } else if (toolName === 'marbler_state') {
    const stateObj = {
      simulator: reply.simulator,
      seed: reply.seed,
      view: reply.view,
      hidden: Boolean(reply.hidden),
      palettes: reply.palettes,
      tank: reply.tank,
      stats: reply.stats,
      script: reply.script,
    };
    lines.push(JSON.stringify(stateObj, null, 2));
  } else {
    lines.push(String(reply.message || 'Done.'));
  }

  const content = [{ type: 'text', text: lines.join('\n\n') }];
  const img = reply.image;
  if (img && typeof img.base64 === 'string') {
    if (
      toolName === 'marbler_state'
      && img.mimeType === 'image/jpeg'
      && img.base64.length <= Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16
    ) {
      content.push({ type: 'image', data: img.base64, mimeType: 'image/jpeg' });
    } else if (
      toolName === 'marbler_pull'
      && img.mimeType === 'image/png'
      && img.base64.length <= Math.ceil((MAX_PNG_BYTES * 4) / 3) + 16
    ) {
      content.push({ type: 'image', data: img.base64, mimeType: 'image/png' });
    }
  }
  return { content, isError: false };
}

function rpcOk(id, result) {
  return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result } };
}

function rpcErr(id, code, message, status = 200) {
  return { status, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
}

function toolErr(id, text) {
  return rpcOk(id, { content: [{ type: 'text', text }], isError: true });
}

/**
 * Handles one parsed MCP Streamable HTTP JSON-RPC request.
 */
export async function handleMcpRequest(msg, { signingSecret, dispatchToRoom }) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return rpcErr(null, -32600, 'Invalid JSON-RPC request (single object expected).', 400);
  }
  const { id, method, params } = msg;
  if (typeof method !== 'string') return rpcErr(id, -32600, 'Missing JSON-RPC method.', 400);

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : '2025-03-26';
    return rpcOk(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'marbler-on-air', version: '1.0.0' },
    });
  }
  if (method === 'notifications/initialized' || id === undefined) {
    return { status: 202, body: null };
  }
  if (method === 'ping') {
    return rpcOk(id, {});
  }
  if (method === 'tools/list') {
    return rpcOk(id, { tools: MCP_TOOLS });
  }
  if (method !== 'tools/call') {
    return rpcErr(id, -32601, `Method not found: ${method}`);
  }

  const toolName = params?.name;
  const args = (params?.arguments && typeof params.arguments === 'object') ? params.arguments : {};

  if (toolName === 'marbler_docs') {
    return rpcOk(id, { content: [{ type: 'text', text: buildDocsMarkdown(args.section) }], isError: false });
  }

  if (toolName !== 'marbler_state' && toolName !== 'marbler_run' && toolName !== 'marbler_clear' && toolName !== 'marbler_pull' && toolName !== 'marbler_save_palette' && toolName !== 'marbler_disconnect') {
    return toolErr(id, `Unknown tool "${String(toolName)}".`);
  }

  const verified = await verifyCode(args.code, signingSecret);
  if (!verified.valid) {
    return toolErr(id, 'Invalid or missing On Air pairing code. Ask the user for their 12-character code from Marbler (e.g. XXXX-XXXX-XXXX).');
  }

  if (toolName === 'marbler_run') {
    if (typeof args.script !== 'string' || !args.script.trim()) {
      return toolErr(id, 'script must be a non-empty string.');
    }
    const scriptBytes = te.encode(args.script).length;
    if (scriptBytes > MAX_SCRIPT_BYTES) {
      return toolErr(id, `script exceeds the ${MAX_SCRIPT_BYTES / 1024} KB limit.`);
    }
    const mode = args.mode === 'append' ? 'append' : 'replace';
    return rpcOk(id, await dispatchToRoom({
      tool: 'marbler_run',
      roomKey: verified.roomKey,
      codeHash: verified.codeHash,
      args: { script: args.script, mode },
      approxBytes: scriptBytes + 512,
    }));
  }

  if (toolName === 'marbler_state') {
    const includeImage = args.includeImage === true;
    const wait = Number.isFinite(args.wait) ? Math.max(0, Math.min(20, Number(args.wait))) : 0;
    return rpcOk(id, await dispatchToRoom({
      tool: 'marbler_state',
      roomKey: verified.roomKey,
      codeHash: verified.codeHash,
      args: { includeImage, wait },
      approxBytes: 256,
    }));
  }

  if (toolName === 'marbler_clear') {
    return rpcOk(id, await dispatchToRoom({
      tool: 'marbler_clear',
      roomKey: verified.roomKey,
      codeHash: verified.codeHash,
      args: {},
      approxBytes: 128,
    }));
  }

  if (toolName === 'marbler_pull') {
    const wait = Number.isFinite(args.wait) ? Math.max(0, Math.min(20, Number(args.wait))) : 6;
    const maxSide = Number.isFinite(args.maxSide) ? Math.max(256, Math.min(1024, Math.round(Number(args.maxSide)))) : 768;
    const style = args.style === 'paper' ? 'paper' : 'tank';
    const mirror = args.mirror === true;
    const clearAfter = args.clearAfter === true;
    return rpcOk(id, await dispatchToRoom({
      tool: 'marbler_pull',
      roomKey: verified.roomKey,
      codeHash: verified.codeHash,
      args: { wait, maxSide, style, mirror, clearAfter },
      approxBytes: 256,
    }));
  }

  if (toolName === 'marbler_save_palette') {
    const candidate = {
      name: args.name,
      bath: args.bath,
      inks: Array.isArray(args.inks)
        ? args.inks.map((i) => ({ color: i?.color, shimmer: i?.shimmer ?? 0 }))
        : null,
    };
    if (!validPalette(candidate)) {
      return toolErr(id, `Invalid palette: need name (1–40 chars), bath (#rrggbb), and 1–${MAX_INKS} inks with #rrggbb or #rrggbbaa colours and shimmer 0–1.`);
    }
    const cleaned = cleanPalette(candidate);
    if (isBuiltInPalette(cleaned.name)) {
      return toolErr(id, `"${cleaned.name}" is a built-in palette and cannot be overwritten. Choose another name.`);
    }
    return rpcOk(id, await dispatchToRoom({
      tool: 'marbler_save_palette',
      roomKey: verified.roomKey,
      codeHash: verified.codeHash,
      args: { palette: cleaned, replace: args.replace === true, use: args.use !== false },
      approxBytes: 1024,
    }));
  }

  return rpcOk(id, await dispatchToRoom({
    tool: 'marbler_disconnect',
    roomKey: verified.roomKey,
    codeHash: verified.codeHash,
    args: {},
    approxBytes: 128,
  }));
}
