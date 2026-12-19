// Local server for Marbler: serves the app and runs the assistant that edits marbling scripts.
// It's for your own computer only. It has no login or rate limit, so don't host it publicly.
//
//   node server.mjs     then open http://127.0.0.1:8000
//
// OPENAI_API_KEY comes from the environment or ../.env.local. The key stays here, never in
// the browser. Options, from the same places:
//   PORT (8000), MARBLE_MODEL (gpt-6-luna), MARBLE_EFFORT (medium), OPENAI_BASE_URL (https://api.openai.com/v1)
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, appendFile, mkdir, readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderReference } from './api.js';
import { PALETTES, validPalette, cleanPalette, isBuiltInPalette, MAX_INKS } from './palettes.js';
import { renderSliders } from './tools.js';
import {
  DISCONNECT_GRACE_MS, IDLE_TIMEOUT_MS, MAX_MCP_BODY_BYTES,
  checkRoomAccess, createRoomMeta, formatToolResponse, generateCode, handleMcpRequest, hashTicket, timingSafeEqualStr,
} from './mcp/core.js';
import { upgradeWebSocket } from './mcp/node-ws.js';
import { MEDIA_MIME, serveFileWithRanges, tryServeLocalMedia } from './scripts/local-media.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const exists = (file) => access(file).then(() => true, () => false);
// Real environment variables win over the file, which lives outside this repo.
try {
  process.loadEnvFile(join(ROOT, '..', '.env.local'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}
const PORT = Number(process.env.PORT || 8000);
const MODEL = process.env.MARBLE_MODEL || 'gpt-6-luna';
const EFFORT = process.env.MARBLE_EFFORT || 'medium';
const BASE_URL = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const MIME = {
  ...MEDIA_MIME,
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg',
};
const PROFILE_DIR = process.env.MARBLE_PROFILE_DIR || join(ROOT, '..', 'profiles');
// The lab (roadmap F22) is Ilse's own and left out of the public repo, so it's optional here.
const { labEnabled = false, labRoute = async () => false } = await import('./lab/routes.mjs').catch(() => ({}));
const MAX_BODY = 1024 * 1024; // the browser sends the whole chat each time
const MAX_ROUNDS = 12;

export const INSTRUCTIONS = `You are the assistant inside Marbler, a simulated ink-marbling tank. You chat with the user and change their JavaScript script.

How to work:
- Each user turn includes the current script. It is the only truth: the user may have changed it by hand since your last turn.
- Change the script only through tools. Never put code in your reply.
- Prefer edit_script, with one small call per change, and keep everything the user didn't ask to change, including comments and formatting. old_string must match exactly one place, so include enough surrounding text.
- Use replace_script only when the script is empty or the user wants to start over.
- If a tool reports an error, fix it and try again.
- Each user turn also lists the sidebar's current palette and the user's saved palettes. A saved palette works in scripts with palette('its name').
- Use save_palette when the user asks to save or keep a palette, and use_palette when they ask to switch the sidebar to one. Only set replace to true when the user clearly wants that saved palette overwritten; otherwise ask them. There is no tool for deleting a palette: the user does that in the sidebar.
- Use load_save when the user asks to start from a saved state (e.g. "start from my latest saved state" or "load save #2"). Each turn lists the user's saved states (id, timestamp, simulator). Loading a saved state restores that tank and turns Clear tank first off so your script builds right on top of the saved ink.
- Your final reply is one or two plain sentences saying what changed. If the user only asks a question, answer it without using tools. Scripts never run until the user presses Run, so don't say you ran it.

Script rules:
Scripts work on a 0 to 100 page: x is % of the tank's width from the left, y is % of its height from the top, so 50, 50 is the centre. All sizes and distances are % of the width, so circles stay round. Time is in seconds and angles in degrees. Every command below is already in scope. Commands with a { ... } signature take one options object, and every option is optional unless marked required.

${renderReference(PALETTES.map((p) => p.name))}

Timeline: drops start at the current time and don't advance it, so consecutive drops grow together. Tools advance it by their duration. Usually place drops, call settle(), then use tools.
Sidebar sliders vs script numbers: the user also has sidebar sliders with plain names, and those run 0 to 100 (a few, as the table shows, to 200) across a useful range. That number is not a script value. A script's numbers are the page units above. When the user quotes a slider, such as "pull at 62", convert it with this table, estimating between stops, and don't write 62 into the script. Numbers the user gives for script options, or sizes without a slider name, are page units. Each line lists slider=script value:
${renderSliders()}

Techniques:
- Wake & Marangoni Fluid momentum: both Wake and Marangoni Fluid have moving baths. For curls and long feathers, call viscosity({ value: 5 }) up to viscosity({ value: 60 }), first thing in the script, then rake fast with few teeth, for example fullRake({ angle: 0, teeth: 3, speed: 40 }), and use settle() so later actions wait for the flow to stop. Wriggle and stir in a thin bath give swirling, turbulent marbling. Viscosity 1000 stays crisp and still.
- Whorls & Moving bath presets: in Wake or Marangoni Fluid, call flow({ preset: 'whorls' }) (or 'calm', 'curling', 'storm') — and override push, friction, or coast individually if needed (e.g. flow({ preset: 'whorls', push: 5 })). You can also toggle Rising gall with gall({ on: true, start: 1, step: 0.15 }).
- Simulator selection: you can pick the simulator at the top of a script with simulator({ id: 'wake' }) (valid ids: 'classic', 'film', 'wake', 'marangoni'). Use it when the user asks for a specific model or a technique that needs one (e.g. 'wake' for vector whorls, 'marangoni' for GPU fluid/veins, 'film' for Stormont/combed vector lace, 'classic' for fast traditional stone). Don't call openWater().
- Video recording: when the user asks to record a script (or just part of it) to video, wrap the section to capture with recordStart({ width: 1920, speed: 1, holdEnd: 2 }) and recordStop() (typically after settle() on the ground). Remind them to press Record in the Script drawer rather than Run.
- Drawn rake weaves: rake() with a custom path also accepts waveShape ('sine', 'zigzag', 'curl', 'sawtooth', etc.), waveAmp, and waveLength.
- Stripes and chevrons: stripes() covers the tank in bands of colour. Follow it with fullRake at 90, then at 270 with an offset of half the tooth spacing, for chevrons, and a fine fullRake at 0 for feathers. Use paint() for single lines.
- Concentric rings or a target, including any request to stack or overlay drops on the same spot: drops that start together at one spot just cover each other, so only the last colour shows. Place one drop per spot for the outermost colour, call settle(), then repeat for each colour moving inward. With a grid of targets, loop over the colours on the outside and the positions on the inside, with settle() after each colour. Later drops push the earlier rings outward.
- Randomness & seeds: scripts default to seed 1 so they repeat identically. Put seed() at the top of a script whenever the user wants a truly fresh random layout on every run, or seed({ value: 42 }) (or seed(42)) to lock a repeatable variation. It seeds random(), fillDots(), drops(), spray(), broom(), heartDrop(), hearts(), and air(), and Copy session to script records the exact seed chosen so any favourite run can be reproduced later.

Colours are CSS strings; #rrggbbaa gives translucent ink. Normal JavaScript loops and arithmetic are fine. For equal spacing both ways, a y step is the x step divided by ASPECT. Keep to about 150 drops and 60 rake teeth so that it runs smoothly. Use nothing outside this list: no other functions, no DOM and no network.`;

export const TOOLS = [
  {
    type: 'function',
    name: 'edit_script',
    description: 'Replaces one exact piece of the current script. This is the normal way to change a script.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        old_string: { type: 'string', description: 'Exact text to replace. It must appear exactly once in the script.' },
        new_string: { type: 'string', description: 'The text to put in its place.' },
      },
      required: ['old_string', 'new_string'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'replace_script',
    description: 'Replaces the whole script. Only for an empty script or when the user wants to start over.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { script: { type: 'string', description: 'The complete new script.' } },
      required: ['script'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'save_palette',
    description: 'Saves a palette in the user\'s browser under a name, so it shows in the sidebar and works in scripts with palette(name). Takes effect when your turn ends.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Up to 40 characters. It can\'t be a built-in palette\'s name.' },
        bath: { type: 'string', description: 'The bath colour, as #rrggbb.' },
        inks: {
          type: 'array',
          description: `1 to ${MAX_INKS} inks.`,
          items: {
            type: 'object',
            properties: {
              color: { type: 'string', description: '#rrggbb, or #rrggbbaa for translucent ink.' },
              shimmer: { type: 'number', description: '0 is matte, 1 is metallic.' },
            },
            required: ['color', 'shimmer'],
            additionalProperties: false,
          },
        },
        replace: { type: 'boolean', description: 'True to overwrite a saved palette of this name. Only when the user clearly wants that.' },
      },
      required: ['name', 'bath', 'inks', 'replace'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'use_palette',
    description: 'Switches the sidebar to a built-in or saved palette. It changes the swatches and bath colour, not the script or ink in the tank. Takes effect when your turn ends.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The palette\'s name.' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'load_save',
    description: 'Restores one of the user\'s saved tank states by id and turns Clear tank first off so the script runs on top of it. Takes effect when your turn ends.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { id: { type: 'number', description: 'Saved state id from the Saved states list.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

const PALETTE_TOOLS = new Set(['save_palette', 'use_palette']);

// Applies one palette call to this turn's record of what's saved. Nothing reaches the browser until
// the turn succeeds, so what comes back is a list of things for it to do.
export function applyPaletteTool(name, rawArgs, state) {
  let args;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return { ok: false, result: 'Error: the arguments were not valid JSON.' };
  }
  if (name === 'save_palette') {
    if (!validPalette(args)) return { ok: false, result: `Error: a palette needs a name up to 40 characters, a bath as #rrggbb, and 1 to ${MAX_INKS} inks with colours as #rrggbb or #rrggbbaa and shimmer from 0 to 1.` };
    const palette = cleanPalette(args);
    if (isBuiltInPalette(palette.name)) return { ok: false, result: `Error: "${palette.name}" is a built-in palette. Choose another name.` };
    const existing = state.saved.find((p) => p.name.toLowerCase() === palette.name.toLowerCase());
    if (existing && args.replace !== true) return { ok: false, result: `Error: "${existing.name}" is already saved. Ask the user before replacing it, or choose another name.` };
    state.saved = [...state.saved.filter((p) => p !== existing), palette];
    state.actions.push({ type: 'save', palette });
    return { ok: true, result: `Palette "${palette.name}" will be saved.` };
  }
  if (name === 'use_palette' && typeof args.name === 'string') {
    const wanted = args.name.trim().toLowerCase();
    const found = [...PALETTES, ...state.saved].find((p) => p.name.toLowerCase() === wanted);
    if (!found) return { ok: false, result: `Error: there is no palette "${args.name}".` };
    state.actions.push({ type: 'use', name: found.name });
    return { ok: true, result: `The sidebar will switch to "${found.name}".` };
  }
  return { ok: false, result: `Error: bad call to ${name}.` };
}

// Compiles without running: scripts only ever run in the browser, away from the API key.
function syntaxNote(script) {
  try {
    new Function(script);
    return '';
  } catch (err) {
    return ` The script now has a syntax error: ${err.message}`;
  }
}

// Applies one tool call. A bad call leaves the script alone and tells the model why.
export function applyTool(name, rawArgs, script) {
  let args;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return { script, ok: false, result: 'Error: the arguments were not valid JSON.' };
  }
  if (name === 'replace_script' && typeof args.script === 'string') {
    return { script: args.script, ok: true, result: `Script replaced.${syntaxNote(args.script)}` };
  }
  if (name === 'edit_script' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
    const { old_string: from, new_string: to } = args;
    if (!from) return { script, ok: false, result: 'Error: old_string is empty. Use replace_script on an empty script.' };
    const count = script.split(from).length - 1;
    if (count !== 1) {
      const why = count ? `matches ${count} places; include more surrounding text` : 'was not found; copy it exactly from the script';
      return { script, ok: false, result: `Error: old_string ${why}.` };
    }
    const next = script.split(from).join(to);
    return { script: next, ok: true, result: `Edit applied.${syntaxNote(next)}` };
  }
  return { script, ok: false, result: `Error: bad call to ${name}.` };
}

function replyText(data) {
  const text = data.output_text
    ?? (data.output || []).flatMap((o) => o.content || []).map((c) => c.text || '').join('');
  return text.trim();
}

// Runs the model until it stops calling tools. Nothing reaches the browser unless the whole turn succeeds.
async function chat(messages, startScript, savedPalettes = [], currentPalette = null, savedStates = []) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { status: 503, body: { error: 'No API key: add OPENAI_API_KEY to ../.env.local and restart the server.' } };
  const last = messages[messages.length - 1];
  const saveSummary = savedStates.length
    ? savedStates.map((s) => `#${s.id} (${new Date(s.created).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}, ${s.simulator})`).join(', ')
    : '(none)';
  const input = [
    ...messages.slice(0, -1),
    { role: 'user', content: `Current script:\n${startScript || '(empty)'}\n\nSidebar palette: ${JSON.stringify(currentPalette)}\nSaved palettes: ${JSON.stringify(savedPalettes)}\nSaved states (newest last): ${saveSummary}\n\nRequest: ${last.content}` },
  ];
  let script = startScript;
  let edits = 0;
  const paletteState = { saved: savedPalettes, actions: [] };
  let saveAction = null;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await fetch(`${BASE_URL}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      // Explicit mode with no breakpoints means no cache reads or writes (GPT-5.6 and later).
      // With store off, reasoning has to travel with the tool calls in encrypted form.
      body: JSON.stringify({
        model: MODEL, reasoning: { effort: EFFORT }, instructions: INSTRUCTIONS, input, tools: TOOLS,
        parallel_tool_calls: false,
        store: false, include: ['reasoning.encrypted_content'],
        prompt_cache_options: { mode: 'explicit' },
      }),
      signal: AbortSignal.timeout(120000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { status: 502, body: { error: `${MODEL}: ${data.error?.message || `HTTP ${res.status}`}` } };
    }
    const output = data.output || [];
    const calls = output.filter((o) => o.type === 'function_call');
    if (!calls.length) {
      const reply = replyText(data);
      if (!reply && !edits) return { status: 502, body: { error: `${MODEL} returned no text.` } };
      return { status: 200, body: { script, reply: reply || (saveAction ? 'Saved state loaded.' : paletteState.actions.length ? 'Palette updated.' : 'Script updated.'), edits, model: MODEL, ...(paletteState.actions.length ? { paletteActions: paletteState.actions } : {}), ...(saveAction ? { saveAction } : {}) } };
    }
    input.push(...output);
    for (const call of calls) {
      if (call.name === 'load_save') {
        let args;
        try { args = JSON.parse(call.arguments || '{}'); } catch { args = {}; }
        const found = savedStates.find((s) => Number(s.id) === Number(args.id));
        if (!found) {
          input.push({ type: 'function_call_output', call_id: call.call_id, output: `Error: no saved state #${args.id}.` });
        } else {
          saveAction = { type: 'load', id: found.id };
          edits++;
          input.push({ type: 'function_call_output', call_id: call.call_id, output: `Will restore saved state #${found.id} (${found.simulator}) and set Clear tank first to off.` });
        }
        continue;
      }
      if (PALETTE_TOOLS.has(call.name)) {
        const done = applyPaletteTool(call.name, call.arguments, paletteState);
        if (done.ok) edits++;
        input.push({ type: 'function_call_output', call_id: call.call_id, output: done.result });
        continue;
      }
      const applied = applyTool(call.name, call.arguments, script);
      script = applied.script;
      if (applied.ok) edits++;
      input.push({ type: 'function_call_output', call_id: call.call_id, output: applied.result });
    }
  }
  return { status: 502, body: { error: `${MODEL} made too many tool calls, so its changes were dropped.` } };
}

const validMessages = (m) => Array.isArray(m) && m.length > 0
  && m.every((x) => ['user', 'assistant'].includes(x?.role) && typeof x.content === 'string')
  && m[m.length - 1].role === 'user' && m[m.length - 1].content.trim() !== '';

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

// A web page can make its own domain point at this computer (DNS rebinding), and the Origin check
// alone would pass, because Origin and Host then agree. Its Host still names that domain.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const fromThisComputer = (req) => {
  try {
    return LOCAL_HOSTS.has(new URL(`http://${req.headers.host}`).hostname);
  } catch {
    return false;
  }
};

const DEV_MCP_SECRET = randomBytes(32).toString('hex');
const devRooms = new Map();
const SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

function closeDevRoom(roomKey, reason = 'closed') {
  const room = devRooms.get(roomKey);
  if (!room) return;
  room.meta.closed = true;
  if (room.inFlight) {
    clearTimeout(room.inFlight.timer);
    room.inFlight.resolve({ isError: true, error: 'Session closed.' });
    room.inFlight = null;
  }
  if (room.ws) {
    try { room.ws.send(JSON.stringify({ type: 'off_air', reason })); } catch {}
    try { room.ws.close(1000, reason); } catch {}
    room.ws = null;
  }
  devRooms.delete(roomKey);
}

setInterval(() => {
  const now = Date.now();
  for (const [k, room] of devRooms) {
    if (now - room.meta.lastActiveAt >= IDLE_TIMEOUT_MS
      || (!room.ws && room.meta.detachedAt && now - room.meta.detachedAt >= DISCONNECT_GRACE_MS)) {
      closeDevRoom(k, 'idle_timeout');
    }
  }
}, 60_000).unref();

export const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if ((url.pathname.startsWith('/api/') || url.pathname === '/mcp') && !fromThisComputer(req)) return json(res, 403, { error: 'Forbidden' });
    if (await labRoute(req, res, url, json, MAX_BODY)) return;
    if (url.pathname === '/api/session/config' && req.method === 'GET') {
      return json(res, 200, { enabled: true, turnstileMode: 'off', turnstileSiteKey: null, idleMinutes: IDLE_TIMEOUT_MS / 60_000 });
    }
    if (url.pathname === '/api/session/create' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'Forbidden' });
      const issued = await generateCode(DEV_MCP_SECRET);
      const browserTicket = randomBytes(32).toString('hex');
      const browserTicketHash = await hashTicket(browserTicket, DEV_MCP_SECRET);
      const now = Date.now();
      devRooms.set(issued.roomKey, {
        meta: createRoomMeta({ codeHash: issued.codeHash, browserTicketHash, now }),
        ws: null,
        inFlight: null,
      });
      const base = `http://${req.headers.host || `127.0.0.1:${PORT}`}`;
      return json(res, 200, {
        code: issued.code,
        roomKey: issued.roomKey,
        browserTicket,
        expiresAt: now + IDLE_TIMEOUT_MS,
        idleMinutes: IDLE_TIMEOUT_MS / 60_000,
        mcpUrl: `${base}/mcp`,
      });
    }
    if (url.pathname === '/mcp') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Mcp-Session-Id, Authorization',
        });
        return res.end();
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, OPTIONS' });
        return res.end(JSON.stringify({ error: 'Use POST /mcp for JSON-RPC Streamable HTTP.' }));
      }
      const cl = Number(req.headers['content-length']);
      if (Number.isFinite(cl) && cl > MAX_MCP_BODY_BYTES) return json(res, 413, { error: 'Payload too large.' });
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (Buffer.byteLength(raw) > MAX_MCP_BODY_BYTES) return json(res, 413, { error: 'Payload too large.' });
      }
      let msg;
      try { msg = JSON.parse(raw); } catch {
        return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const out = await handleMcpRequest(msg, {
        signingSecret: DEV_MCP_SECRET,
        dispatchToRoom: async ({ tool, roomKey, codeHash, args, approxBytes }) => {
          const room = devRooms.get(roomKey);
          const now = Date.now();
          const access = checkRoomAccess(room?.meta, { codeHash, bytes: approxBytes, now });
          if (!access.ok) {
            if (access.expired) closeDevRoom(roomKey, 'idle_timeout');
            return { content: [{ type: 'text', text: access.error }], isError: true };
          }
          if (tool === 'marbler_disconnect') {
            closeDevRoom(roomKey, 'ai_disconnect');
            return formatToolResponse(tool, { message: 'Disconnected cleanly; Marbler is now Off Air.' });
          }
          if (!room.ws) {
            if (room.meta.detachedAt && now - room.meta.detachedAt < DISCONNECT_GRACE_MS) {
              return { content: [{ type: 'text', text: 'The Marbler browser tab is currently asleep or backgrounded. Ask the user to switch back to their Marbler tab so it reconnects, then try again.' }], isError: true };
            }
            return { content: [{ type: 'text', text: 'No Marbler browser tab is connected to this pairing code.' }], isError: true };
          }
          if (room.inFlight) {
            return { content: [{ type: 'text', text: 'Another remote request is already running on this tank. Wait for it to finish and try again.' }], isError: true };
          }
          const rpcId = randomUUID();
          const timeoutMs = (tool === 'marbler_state' || tool === 'marbler_pull') && args?.wait
            ? Math.min(24_000, Math.round(args.wait * 1000) + 4000)
            : 24_000;
          const reply = await new Promise((resolve) => {
            const timer = setTimeout(() => {
              if (room.inFlight?.id === rpcId) {
                room.inFlight = null;
                resolve({ isError: true, error: 'Timed out waiting for the Marbler browser tab to respond.' });
              }
            }, timeoutMs);
            room.inFlight = { id: rpcId, resolve, timer };
            room.ws.send(JSON.stringify({ type: 'rpc', id: rpcId, tool, args, expiresAt: now + IDLE_TIMEOUT_MS }));
          });
          const doneAt = Date.now();
          room.meta.lastActiveAt = doneAt;
          room.meta.calls += 1;
          room.meta.bytes += approxBytes + JSON.stringify(reply).length;
          room.meta.minuteWindowStart = access.minuteWindowStart;
          room.meta.minuteCalls = access.minuteCalls;
          return formatToolResponse(tool, reply);
        },
      });
      res.writeHead(out.status, {
        ...(out.body === null ? {} : { 'Content-Type': 'application/json' }),
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(out.body === null ? undefined : JSON.stringify(out.body));
    }
    if (url.pathname === '/api/chat') {
      // Other websites open in the browser must not be able to spend the key.
      const origin = req.headers.origin;
      if (req.method !== 'POST' || (origin && new URL(origin).host !== req.headers.host)) {
        return json(res, 403, { error: 'Forbidden' });
      }
      if (!(req.headers['content-type'] || '').startsWith('application/json')) {
        return json(res, 415, { error: 'Expected JSON' });
      }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) return json(res, 413, { error: 'Request too large' });
      }
      const { messages, script, palettes, currentPalette, saves } = JSON.parse(raw);
      if (!validMessages(messages)) return json(res, 400, { error: 'Expected messages ending in a user message' });
      const saved = Array.isArray(palettes) ? palettes.filter(validPalette).map(cleanPalette) : [];
      const current = validPalette(currentPalette) ? cleanPalette(currentPalette) : null;
      const savedStates = Array.isArray(saves) ? saves.filter((s) => s && Number.isFinite(Number(s.id))) : [];
      const { status, body } = await chat(messages, typeof script === 'string' ? script : '', saved, current, savedStates);
      return json(res, status, body);
    }
    if (url.pathname === '/api/profile') {
      const origin = req.headers.origin;
      if (req.method !== 'POST' || (origin && new URL(origin).host !== req.headers.host)) return json(res, 403, { error: 'Forbidden' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'Expected JSON' });
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) return json(res, 413, { error: 'Request too large' });
      }
      const line = JSON.stringify(JSON.parse(raw));
      // ../profiles next to the checkout, or the system's temp folder where that can't be written.
      for (const dir of [PROFILE_DIR, join(tmpdir(), 'marbler-profiles')]) {
        try {
          await mkdir(dir, { recursive: true });
          await appendFile(join(dir, 'marbler-profile.jsonl'), `${line}\n`);
          return json(res, 200, { ok: true, file: join(dir, 'marbler-profile.jsonl') });
        } catch { /* try the next place */ }
      }
      return json(res, 500, { error: 'Nowhere to write the profile' });
    }
    // The editor is the new interface, built with `npm run build` in app/, at /. The original page
    // is kept, unchanged, at /classic/. Both ask for files by relative paths, so each needs its
    // slash. Old links to /new/ go to /.
    if (url.pathname === '/new' || url.pathname.startsWith('/new/')) {
      res.writeHead(301, { Location: '/' });
      return res.end();
    }
    // The lab's page exists only where the lab is on (Ilse's computer), and only for this computer.
    if (url.pathname === '/lab' || url.pathname.startsWith('/lab/')) {
      if (!labEnabled || !fromThisComputer(req)) { res.writeHead(404); return res.end('Not found'); }
      if (url.pathname !== '/lab/') { res.writeHead(url.pathname === '/lab' ? 301 : 404, url.pathname === '/lab' ? { Location: '/lab/' } : {}); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(await readFile(join(ROOT, 'lab/index.html')));
    }
    if (url.pathname === '/classic') {
      res.writeHead(301, { Location: '/classic/' });
      return res.end();
    }
    if (url.pathname === '/learn') {
      res.writeHead(301, { Location: '/learn/' });
      return res.end();
    }
    if (url.pathname === '/' && !(await exists(join(ROOT, 'app/dist/index.html')))) {
      res.writeHead(503, { 'Content-Type': 'text/html' });
      return res.end('<p>The editor isn\'t built yet. Run <code>npm install</code> and <code>npm run build</code> in <code>app/</code>, then reload. The classic editor is at <a href="/classic/">/classic/</a>.</p>');
    }
    if (url.pathname.startsWith('/local-media/')) {
      if (!fromThisComputer(req)) return json(res, 403, { error: 'Forbidden' });
      let decodedPath;
      try { decodedPath = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
      await tryServeLocalMedia(req, res, decodedPath, url.searchParams, { 'Cache-Control': 'no-store' });
      return;
    }
    // The built editor's own files (index.html, assets/) come from app/dist; the rest
    // (the classic page, How it works, the shared modules) from the repo.
    const built = url.pathname === '/' ? '/app/dist/index.html' : `/app/dist${url.pathname}`;
    const path = url.pathname === '/classic/' ? '/classic/index.html'
      : url.pathname === '/learn/' ? '/learn/index.html'
      : url.pathname !== '/' && url.pathname.split('/')[1] !== 'assets' ? url.pathname : built;
    const rel = normalize(decodeURIComponent(path));
    const file = join(ROOT, rel);
    const name = rel.split(sep).pop();
    if (!file.startsWith(ROOT) || !MIME[extname(file)] || rel.split(sep).some((p) => p.startsWith('.')) || name === 'server.mjs') {
      res.writeHead(404);
      return res.end('Not found');
    }
    const extra = {
      'Cache-Control': 'no-store',
      ...(url.pathname === '/sandbox.html' ? { 'Content-Security-Policy': SANDBOX_CSP } : {}),
    };
    if (extname(file) === '.mp4' || extname(file) === '.webm') {
      await serveFileWithRanges(req, res, file, extra);
      return;
    }
    const content = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)],
      ...extra,
    });
    return res.end(content);
  } catch (err) {
    if (err.code === 'ENOENT') { res.writeHead(404); return res.end('Not found'); }
    return json(res, 500, { error: String(err.message || err) });
  }
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/api/session/ws' || !fromThisComputer(req)) {
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) {
    socket.destroy();
    return;
  }
  const roomKey = url.searchParams.get('room') || '';
  const room = devRooms.get(roomKey);
  if (!room || room.meta.closed) {
    socket.destroy();
    return;
  }
  const ws = upgradeWebSocket(req, socket, head);
  if (!ws) return;
  let authed = false;
  ws.onMessage(async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'auth') {
      if (typeof msg.ticket !== 'string') { ws.close(1008, 'unauthorized'); return; }
      const ticketHash = await hashTicket(msg.ticket, DEV_MCP_SECRET);
      if (!timingSafeEqualStr(room.meta.browserTicketHash, ticketHash)) { ws.close(1008, 'unauthorized'); return; }
      if (room.ws && room.ws !== ws) {
        try { room.ws.close(1000, 'replaced'); } catch {}
      }
      authed = true;
      room.ws = ws;
      room.meta.detachedAt = null;
      ws.send(JSON.stringify({ type: 'ready', expiresAt: room.meta.lastActiveAt + IDLE_TIMEOUT_MS }));
      return;
    }
    if (!authed) { ws.close(1008, 'unauthorized'); return; }
    if (msg.type === 'rpc_result' && room.inFlight?.id === msg.id) {
      const { resolve, timer } = room.inFlight;
      clearTimeout(timer);
      room.inFlight = null;
      resolve(msg.payload ?? { isError: true, error: 'Empty browser reply.' });
      return;
    }
    if (msg.type === 'keepalive') {
      room.meta.lastActiveAt = Date.now();
      ws.send(JSON.stringify({ type: 'ready', expiresAt: room.meta.lastActiveAt + IDLE_TIMEOUT_MS }));
      return;
    }
    if (msg.type === 'close') {
      closeDevRoom(roomKey, 'user_closed');
    }
  });
  ws.onClose(() => {
    if (!authed) return;
    if (room.inFlight) {
      clearTimeout(room.inFlight.timer);
      room.inFlight.resolve({ isError: true, error: 'The Marbler browser tab disconnected.' });
      room.inFlight = null;
    }
    if (room.ws === ws) {
      room.ws = null;
      if (!room.meta.closed) room.meta.detachedAt = Date.now();
    }
  });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Marbler: http://127.0.0.1:${PORT}  model: ${MODEL}  key: ${process.env.OPENAI_API_KEY ? 'set' : 'missing'}`);
  });
}
