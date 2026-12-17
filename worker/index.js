// Cloudflare Worker + Hibernating SessionRoom Durable Object for Marbler "On Air" MCP.
// Routes /mcp and /api/session/* cleanly; static UI assets fall through to env.ASSETS.
import {
  DISCONNECT_GRACE_MS,
  IDLE_TIMEOUT_MS,
  MAX_MCP_BODY_BYTES,
  checkRoomAccess,
  createRoomMeta,
  formatToolResponse,
  generateCode,
  handleMcpRequest,
  hashTicket,
  timingSafeEqualStr,
} from '../mcp/core.js';

const CREATE_WINDOW_MS = 10 * 60_000;
const CREATE_MAX_PER_IP = 5;
const MAX_CREATE_BODY = 8 * 1024;
const RPC_TIMEOUT_MS = 24_000;
const createBuckets = new Map();
const SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Mcp-Session-Id, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonRes(status, body, extraHeaders = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function validateEnv(env) {
  if (env?.MCP_ENABLED === 'false') {
    return { ok: false, status: 503, error: 'Marbler On Air is temporarily disabled.' };
  }
  const secret = env?.MCP_SIGNING_SECRET;
  if (typeof secret !== 'string' || secret.length < 16) {
    return { ok: false, status: 503, error: 'MCP_SIGNING_SECRET is not configured.' };
  }
  const mode = env?.TURNSTILE_MODE;
  if (mode !== 'on' && mode !== 'off') {
    return { ok: false, status: 503, error: 'TURNSTILE_MODE must be "on" or "off".' };
  }
  if (mode === 'on' && (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY)) {
    return { ok: false, status: 503, error: 'Turnstile is enabled but keys are missing.' };
  }
  return { ok: true, secret, turnstileMode: mode };
}

function isSameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  try {
    return new URL(origin).origin === url.origin;
  } catch {
    return false;
  }
}

function allowCreateRate(ip, now = Date.now()) {
  const key = ip || 'unknown';
  let bucket = createBuckets.get(key);
  if (!bucket || now - bucket.start >= CREATE_WINDOW_MS) {
    if (createBuckets.size > 2048) createBuckets.clear();
    bucket = { start: now, count: 0 };
    createBuckets.set(key, bucket);
  }
  if (bucket.count >= CREATE_MAX_PER_IP) return false;
  bucket.count++;
  return true;
}

async function readBoundedText(request, maxBytes) {
  const cl = request.headers.get('Content-Length');
  if (cl !== null && Number(cl) > maxBytes) {
    return { ok: false, status: 413, error: 'Payload too large.' };
  }
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        return { ok: false, status: 413, error: 'Payload too large.' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'Invalid request body stream.' };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function verifyTurnstile(token, secretKey, ip) {
  if (typeof token !== 'string' || !token) return false;
  const form = new FormData();
  form.set('secret', secretKey);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.success);
  } catch {
    return false;
  }
}

export class SessionRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.inFlight = null;
    if (typeof WebSocketRequestResponsePair === 'function') {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  _authedSockets() {
    return this.ctx.getWebSockets().filter((ws) => ws.deserializeAttachment?.()?.authed === true);
  }

  _closeAll(code = 1000, reason = 'closed', payload = null) {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        if (payload) ws.send(JSON.stringify(payload));
      } catch {}
      try { ws.close(code, reason); } catch {}
    }
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight.resolve({ isError: true, error: 'Session closed.' });
      this.inFlight = null;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === '/init' && request.method === 'POST') {
      const { codeHash, browserTicketHash } = await request.json();
      const meta = createRoomMeta({ codeHash, browserTicketHash, now });
      await this.ctx.storage.put('meta', meta);
      await this.ctx.storage.setAlarm(now + IDLE_TIMEOUT_MS);
      return jsonRes(200, { ok: true, expiresAt: now + IDLE_TIMEOUT_MS });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const meta = await this.ctx.storage.get('meta');
      if (!meta || meta.closed) {
        return new Response('Session not found or closed', { status: 404 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ authed: false });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/rpc' && request.method === 'POST') {
      const { tool, codeHash, args, approxBytes = 256 } = await request.json();
      const meta = await this.ctx.storage.get('meta');
      const access = checkRoomAccess(meta, { codeHash, bytes: approxBytes, now });
      if (!access.ok) {
        if (access.expired && meta && !meta.closed) {
          meta.closed = true;
          await this.ctx.storage.put('meta', meta);
          this._closeAll(1000, 'idle_timeout', { type: 'off_air', reason: 'idle_timeout' });
        }
        return jsonRes(200, { content: [{ type: 'text', text: access.error }], isError: true });
      }

      if (tool === 'marbler_disconnect') {
        meta.closed = true;
        meta.lastActiveAt = now;
        await this.ctx.storage.put('meta', meta);
        this._closeAll(1000, 'ai_disconnect', { type: 'off_air', reason: 'ai_disconnect' });
        return jsonRes(200, formatToolResponse(tool, { message: 'Disconnected cleanly; Marbler is now Off Air.' }));
      }

      const sockets = this._authedSockets();
      const ws = sockets[sockets.length - 1];
      if (!ws) {
        if (meta.detachedAt && now - meta.detachedAt < DISCONNECT_GRACE_MS) {
          return jsonRes(200, {
            content: [{ type: 'text', text: 'The Marbler browser tab is currently asleep or backgrounded. Ask the user to switch back to their Marbler tab so it reconnects, then try again.' }],
            isError: true,
          });
        }
        return jsonRes(200, {
          content: [{ type: 'text', text: 'No Marbler browser tab is connected to this pairing code.' }],
          isError: true,
        });
      }

      if (this.inFlight) {
        return jsonRes(200, {
          content: [{ type: 'text', text: 'Another remote request is already running on this tank. Wait for it to finish and try again.' }],
          isError: true,
        });
      }

      const rpcId = crypto.randomUUID();
      const timeoutMs = (tool === 'marbler_state' || tool === 'marbler_pull') && args?.wait
        ? Math.min(RPC_TIMEOUT_MS, Math.round(args.wait * 1000) + 4000)
        : RPC_TIMEOUT_MS;

      const reply = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (this.inFlight?.id === rpcId) {
            this.inFlight = null;
            resolve({ isError: true, error: 'Timed out waiting for the Marbler browser tab to respond.' });
          }
        }, timeoutMs);
        this.inFlight = { id: rpcId, resolve, timer };
        try {
          ws.send(JSON.stringify({
            type: 'rpc',
            id: rpcId,
            tool,
            args,
            expiresAt: now + IDLE_TIMEOUT_MS,
          }));
        } catch {
          clearTimeout(timer);
          this.inFlight = null;
          resolve({ isError: true, error: 'Failed to reach the Marbler browser tab.' });
        }
      });

      const replyBytes = approxBytes + JSON.stringify(reply).length;
      const doneAt = Date.now();
      meta.lastActiveAt = doneAt;
      meta.calls += 1;
      meta.bytes += replyBytes;
      meta.minuteWindowStart = access.minuteWindowStart;
      meta.minuteCalls = access.minuteCalls;
      await this.ctx.storage.put('meta', meta);

      return jsonRes(200, formatToolResponse(tool, reply));
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    const meta = await this.ctx.storage.get('meta');
    if (!meta || meta.closed) {
      try { ws.send(JSON.stringify({ type: 'off_air', reason: 'closed' })); } catch {}
      try { ws.close(1000, 'closed'); } catch {}
      return;
    }

    const att = ws.deserializeAttachment?.() || {};
    if (msg.type === 'auth') {
      const secret = this.env?.MCP_SIGNING_SECRET;
      if (typeof msg.ticket !== 'string' || typeof secret !== 'string' || secret.length < 16) {
        try { ws.close(1008, 'unauthorized'); } catch {}
        return;
      }
      const ticketHash = await hashTicket(msg.ticket, secret);
      if (!timingSafeEqualStr(meta.browserTicketHash, ticketHash)) {
        try { ws.close(1008, 'unauthorized'); } catch {}
        return;
      }
      for (const other of this.ctx.getWebSockets()) {
        if (other !== ws) {
          try { other.close(1000, 'replaced'); } catch {}
        }
      }
      ws.serializeAttachment({ authed: true });
      meta.detachedAt = null;
      await this.ctx.storage.put('meta', meta);
      ws.send(JSON.stringify({ type: 'ready', expiresAt: meta.lastActiveAt + IDLE_TIMEOUT_MS }));
      return;
    }

    if (!att.authed) {
      try { ws.close(1008, 'unauthorized'); } catch {}
      return;
    }

    if (msg.type === 'rpc_result' && this.inFlight?.id === msg.id) {
      const { resolve, timer } = this.inFlight;
      clearTimeout(timer);
      this.inFlight = null;
      resolve(msg.payload ?? { isError: true, error: 'Empty browser reply.' });
      return;
    }

    if (msg.type === 'keepalive') {
      const now = Date.now();
      meta.lastActiveAt = now;
      await this.ctx.storage.put('meta', meta);
      ws.send(JSON.stringify({ type: 'ready', expiresAt: now + IDLE_TIMEOUT_MS }));
      return;
    }

    if (msg.type === 'close') {
      meta.closed = true;
      await this.ctx.storage.put('meta', meta);
      this._closeAll(1000, 'user_closed', { type: 'off_air', reason: 'user_closed' });
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment?.() || {};
    if (!att.authed) return;
    if (this.inFlight) {
      clearTimeout(this.inFlight.timer);
      this.inFlight.resolve({ isError: true, error: 'The Marbler browser tab disconnected.' });
      this.inFlight = null;
    }
    const meta = await this.ctx.storage.get('meta');
    if (meta && !meta.closed && this._authedSockets().length === 0) {
      meta.detachedAt = Date.now();
      await this.ctx.storage.put('meta', meta);
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  async alarm() {
    const meta = await this.ctx.storage.get('meta');
    if (!meta || meta.closed) {
      this._closeAll(1000, 'closed');
      await this.ctx.storage.deleteAll();
      return;
    }
    const now = Date.now();
    const idleDue = meta.lastActiveAt + IDLE_TIMEOUT_MS;
    const graceDue = meta.detachedAt ? meta.detachedAt + DISCONNECT_GRACE_MS : Infinity;

    if (now >= idleDue || (this._authedSockets().length === 0 && now >= graceDue)) {
      meta.closed = true;
      await this.ctx.storage.put('meta', meta);
      this._closeAll(1000, 'idle_timeout', { type: 'off_air', reason: 'idle_timeout' });
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.ctx.storage.setAlarm(Math.min(idleDue, graceDue));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === 'http:' && url.hostname === 'marbler.corporateshill.com') {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === '/sandbox.html' || url.pathname === '/sandbox') {
      let res = await env.ASSETS.fetch(new Request(new URL('/sandbox', url.origin), { method: 'GET' }));
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        res = await env.ASSETS.fetch(new Request(new URL(res.headers.get('location'), url.origin), { method: 'GET' }));
      }
      const headers = new Headers(res.headers);
      headers.set('Content-Security-Policy', SANDBOX_CSP);
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Cache-Control', 'public, max-age=3600');
      headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(request.method === 'HEAD' ? null : res.body, { status: res.status, headers });
    }
    const isApi = url.pathname === '/mcp' || url.pathname.startsWith('/api/session/');
    if (!isApi) return env.ASSETS.fetch(request);

    if (url.pathname === '/mcp' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const cfg = validateEnv(env);
    if (!cfg.ok) return jsonRes(cfg.status, { error: cfg.error }, url.pathname === '/mcp' ? corsHeaders() : {});

    if (url.pathname === '/api/session/config' && request.method === 'GET') {
      return jsonRes(200, {
        enabled: true,
        turnstileMode: cfg.turnstileMode,
        turnstileSiteKey: cfg.turnstileMode === 'on' ? env.TURNSTILE_SITE_KEY : null,
        idleMinutes: IDLE_TIMEOUT_MS / 60_000,
      });
    }

    if (url.pathname === '/api/session/create' && request.method === 'POST') {
      if (!isSameOrigin(request, url)) return jsonRes(403, { error: 'Forbidden' });
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (env.CREATE_RATE_LIMITER && typeof env.CREATE_RATE_LIMITER.limit === 'function') {
        const { success } = await env.CREATE_RATE_LIMITER.limit({ key: ip });
        if (!success) {
          return jsonRes(
            429,
            { error: 'Too many On Air sessions started. Wait a minute and try again.' },
            { 'Retry-After': '60' },
          );
        }
      }
      if (!allowCreateRate(ip)) {
        return jsonRes(
          429,
          { error: 'Too many On Air sessions started. Wait a few minutes.' },
          { 'Retry-After': '60' },
        );
      }

      const bodyRes = await readBoundedText(request, MAX_CREATE_BODY);
      if (!bodyRes.ok) return jsonRes(bodyRes.status, { error: bodyRes.error });
      let body = {};
      try { body = bodyRes.text ? JSON.parse(bodyRes.text) : {}; } catch {
        return jsonRes(400, { error: 'Invalid JSON body.' });
      }
      if (cfg.turnstileMode === 'on') {
        const ok = await verifyTurnstile(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip);
        if (!ok) return jsonRes(403, { error: 'Turnstile check failed. Please retry.' });
      }

      const issued = await generateCode(cfg.secret);
      const ticketBytes = new Uint8Array(32);
      crypto.getRandomValues(ticketBytes);
      const browserTicket = Array.from(ticketBytes, (b) => b.toString(16).padStart(2, '0')).join('');
      const browserTicketHash = await hashTicket(browserTicket, cfg.secret);

      const stub = env.ROOMS.get(env.ROOMS.idFromName(issued.roomKey));
      const initRes = await stub.fetch('https://room.internal/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codeHash: issued.codeHash, browserTicketHash }),
      });
      const initData = await initRes.json();

      return jsonRes(200, {
        code: issued.code,
        roomKey: issued.roomKey,
        browserTicket,
        expiresAt: initData.expiresAt,
        idleMinutes: IDLE_TIMEOUT_MS / 60_000,
        mcpUrl: `${url.origin}/mcp`,
      });
    }

    if (url.pathname === '/api/session/ws' && request.method === 'GET') {
      if (!isSameOrigin(request, url)) return new Response('Forbidden', { status: 403 });
      const room = url.searchParams.get('room') || '';
      if (!/^[0-9a-f]{64}$/.test(room)) return new Response('Invalid room', { status: 400 });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
      return stub.fetch('https://room.internal/ws', request);
    }

    if (url.pathname === '/mcp') {
      if (request.method === 'GET') {
        return jsonRes(405, { error: 'Use POST /mcp for JSON-RPC Streamable HTTP.' }, { ...corsHeaders(), Allow: 'POST, OPTIONS' });
      }
      if (request.method !== 'POST') {
        return jsonRes(405, { error: 'Method not allowed.' }, { ...corsHeaders(), Allow: 'POST, OPTIONS' });
      }
      const bodyRes = await readBoundedText(request, MAX_MCP_BODY_BYTES);
      if (!bodyRes.ok) return jsonRes(bodyRes.status, { error: bodyRes.error }, corsHeaders());
      let msg;
      try { msg = JSON.parse(bodyRes.text); } catch {
        return jsonRes(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, corsHeaders());
      }
      const res = await handleMcpRequest(msg, {
        signingSecret: cfg.secret,
        dispatchToRoom: async ({ tool, roomKey, codeHash, args, approxBytes }) => {
          const stub = env.ROOMS.get(env.ROOMS.idFromName(roomKey));
          const r = await stub.fetch('https://room.internal/rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tool, codeHash, args, approxBytes }),
          });
          return r.json();
        },
      });
      return jsonRes(res.status, res.body, corsHeaders());
    }

    return jsonRes(404, { error: 'Not found' });
  },
};
