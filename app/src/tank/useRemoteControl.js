// Live "On Air" remote-control hook: manages the pairing room, hibernating-aware WebSocket,
// sandboxed script execution, tank snapshots, and 30-minute idle countdown.
import { useCallback, useEffect, useRef, useState } from 'react';
import { runSandboxedScript } from '../../../mcp/sandbox-runner.js';

const STORAGE_KEY = 'marbler.onair';
const MAX_RECENT = 5;

function readStoredRoom() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data?.roomKey || !data?.browserTicket || !data?.code || Date.now() >= Number(data.expiresAt || 0)) {
      sessionStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function writeStoredRoom(data) {
  try {
    if (!data) sessionStorage.removeItem(STORAGE_KEY);
    else sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {}
}

function defaultMcpUrl() {
  return typeof location !== 'undefined' ? `${location.origin}/mcp` : 'https://marbler.corporateshill.com/mcp';
}

export function useRemoteControl({ controller, getState, captureSnapshot, capturePng, clearRemote, saveRemotePalette, applyRemoteCommands, palettesList }) {
  const c = controller;
  const [config, setConfig] = useState({ loaded: false, enabled: true, turnstileMode: 'off', turnstileSiteKey: null, idleMinutes: 30 });
  const [status, setStatus] = useState('off'); // 'off' | 'connecting' | 'waiting' | 'active'
  const [room, setRoom] = useState(() => readStoredRoom());
  const [error, setError] = useState(null);
  const [recent, setRecent] = useState([]);
  const [reviewBeforeRun, setReviewBeforeRun] = useState(false);
  const [pendingScript, setPendingScript] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const wsRef = useRef(null);
  const pingRef = useRef(null);
  const roomRef = useRef(room);
  roomRef.current = room;
  const reviewRef = useRef(reviewBeforeRun);
  reviewRef.current = reviewBeforeRun;

  const pushRecent = useCallback((label, detail = '') => {
    setRecent((prev) => [{ id: `${Date.now()}-${Math.random()}`, at: Date.now(), label, detail }, ...prev].slice(0, MAX_RECENT));
  }, []);

  const loadConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/session/config');
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setConfig({ loaded: true, enabled: false, turnstileMode: 'off', turnstileSiteKey: null, idleMinutes: 30, unavailableReason: d.error || 'Remote server not available.' });
        return null;
      }
      const data = await res.json();
      const next = { loaded: true, ...data };
      setConfig(next);
      return next;
    } catch {
      setConfig({ loaded: true, enabled: false, turnstileMode: 'off', turnstileSiteKey: null, idleMinutes: 30, unavailableReason: 'Remote control requires the Marbler server.' });
      return null;
    }
  }, []);

  const clearSocket = useCallback(() => {
    clearInterval(pingRef.current);
    pingRef.current = null;
    if (wsRef.current) {
      const s = wsRef.current;
      wsRef.current = null;
      try { s.close(1000, 'cleanup'); } catch {}
    }
  }, []);

  const dropRoom = useCallback((reason = null) => {
    clearSocket();
    writeStoredRoom(null);
    setRoom(null);
    setPendingScript(null);
    setStatus('off');
    if (reason === 'idle_timeout') setError('Session closed after 30 minutes of inactivity.');
  }, [clearSocket]);

  const executeSandboxed = useCallback(async (scriptText, mode) => {
    const clearing = mode !== 'append';
    const currentText = getState().script || '';
    const nextEditorText = clearing ? scriptText : (currentText ? `${currentText.trimEnd()}\n${scriptText}` : scriptText);
    const res = await runSandboxedScript(scriptText, {
      aspect: c.marble.height / c.marble.width,
      rngState: c.marble.rngState,
      palettes: palettesList(),
    });
    if (!res.ok) return { isError: true, error: res.error, hidden: document.hidden };

    const applied = applyRemoteCommands(res.commands, nextEditorText, { clearing });
    if (!applied.ok) return { isError: true, error: applied.error, hidden: document.hidden };

    const seeds = res.commands.filter(([fn]) => fn === 'seed').map(([, a]) => a?.value).filter((v) => Number.isFinite(v));

    if (!document.hidden) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && c.marble.busy && c.playing && !document.hidden) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    const m = c.marble;
    return {
      status: m.busy && c.playing ? 'running' : 'idle',
      mode,
      seed: seeds.length ? seeds[seeds.length - 1] : (m.activeSeed ?? m.seed),
      ...(seeds.length > 1 ? { seeds } : {}),
      ...(res.logs?.length ? { logs: res.logs } : {}),
      ...(res.returnValue !== undefined ? { returnValue: res.returnValue } : {}),
      time: Number((m.time ?? 0).toFixed(2)),
      shapes: m.polys?.length ?? m.cells?.length ?? 0,
      moving: Boolean(c.playing && m.busy),
      hidden: document.hidden,
    };
  }, [applyRemoteCommands, c, getState, palettesList]);

  const handleRpc = useCallback(async (msg) => {
    const ws = wsRef.current;
    const reply = (payload) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'rpc_result', id: msg.id, payload }));
      }
    };
    if (msg.expiresAt) {
      setRoom((prev) => {
        if (!prev) return prev;
        const next = { ...prev, expiresAt: msg.expiresAt };
        writeStoredRoom(next);
        return next;
      });
    }
    setStatus('active');

    try {
      if (msg.tool === 'marbler_state') {
        const waitSec = Number(msg.args?.wait) || 0;
        if (waitSec > 0 && c.marble.busy && c.playing && !document.hidden) {
          const deadline = Date.now() + Math.min(20, waitSec) * 1000;
          while (Date.now() < deadline && c.marble.busy && c.playing && !document.hidden) {
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        const m = c.marble;
        const st = getState();
        const stats = st.stats ?? {
          points: m.vertexCount,
          shapes: m.polys?.length ?? m.cells?.length ?? 0,
          moving: Boolean(c.playing && m.busy),
          held: m.gates.reduce((n, g) => n + g.ops.length, 0),
        };
        const payload = {
          simulator: c.settings.simulator,
          seed: m.activeSeed ?? m.seed,
          view: st.view,
          hidden: document.hidden,
          palettes: {
            current: st.palette,
            saved: (st.palettes?.saved ?? []).map((p) => p.name),
            builtIn: (st.palettes?.builtIn ?? []).map((p) => p.name),
          },
          tank: {
            width: m.width,
            height: m.height,
            tileOn: Boolean(m.tileOn),
            tileOffset: m.tileOffset ?? null,
            wallsOn: Boolean(m.wallsOn),
            separateOn: Boolean(m.separateOn),
            viscosity: m.viscosity,
          },
          stats: { ...stats, time: Number((m.time ?? 0).toFixed(2)), shapes: m.polys?.length ?? m.cells?.length ?? 0 },
          script: st.script || '',
        };
        if (msg.args?.includeImage) {
          payload.image = captureSnapshot({ maxSide: 512, quality: 0.75 });
        }
        pushRecent('Inspected tank', msg.args?.includeImage ? 'with snapshot' : 'state');
        reply(payload);
        return;
      }

      if (msg.tool === 'marbler_run') {
        const mode = msg.args?.mode === 'append' ? 'append' : 'replace';
        const script = String(msg.args?.script || '');
        if (reviewRef.current) {
          setPendingScript({ script, mode, receivedAt: Date.now() });
          pushRecent('Script awaiting review', `${script.split('\n').length} lines`);
          reply({ queuedForReview: true, mode, hidden: document.hidden });
          return;
        }
        pushRecent('Ran script', `${mode}, ${script.split('\n').length} lines`);
        reply(await executeSandboxed(script, mode));
        return;
      }

      if (msg.tool === 'marbler_clear') {
        clearRemote();
        pushRecent('Cleared tank');
        reply({ cleared: true, simulator: c.settings.simulator, hidden: document.hidden });
        return;
      }

      if (msg.tool === 'marbler_pull') {
        const waitSec = Number(msg.args?.wait) || 0;
        if (waitSec > 0 && c.marble.busy && c.playing && !document.hidden) {
          const deadline = Date.now() + Math.min(20, waitSec) * 1000;
          while (Date.now() < deadline && c.marble.busy && c.playing && !document.hidden) {
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        const style = msg.args?.style === 'paper' ? 'paper' : 'tank';
        const maxSide = Number.isFinite(msg.args?.maxSide) ? Math.max(256, Math.min(1024, msg.args.maxSide)) : 768;
        const mirror = msg.args?.mirror === true;
        const clearAfter = msg.args?.clearAfter === true;
        const image = await capturePng({ maxSide, style, mirror });
        if (clearAfter) clearRemote();
        pushRecent('Pulled PNG', style);
        reply({
          width: image?.width,
          height: image?.height,
          style,
          clearedAfter: clearAfter,
          simulator: c.settings.simulator,
          hidden: document.hidden,
          image,
        });
        return;
      }

      if (msg.tool === 'marbler_save_palette') {
        const res = saveRemotePalette({
          palette: msg.args?.palette,
          replace: msg.args?.replace === true,
          use: msg.args?.use !== false,
        });
        if (!res.isError) pushRecent('Saved palette', res.name);
        reply({ ...res, hidden: document.hidden });
        return;
      }

      reply({ isError: true, error: `Unsupported command ${msg.tool}` });
    } catch (err) {
      reply({ isError: true, error: String(err?.message || err) });
    }
  }, [c, capturePng, captureSnapshot, clearRemote, executeSandboxed, getState, pushRecent, saveRemotePalette]);

  const connectSocket = useCallback((session) => {
    if (!session?.roomKey || !session?.browserTicket || typeof WebSocket === 'undefined') return;
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }
    clearSocket();
    setStatus((s) => (s === 'active' ? 'active' : 'connecting'));
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/session/ws?room=${encodeURIComponent(session.roomKey)}`);
    wsRef.current = ws;

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'auth', ticket: session.browserTicket }));
      pingRef.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, 25_000);
    });

    ws.addEventListener('message', (ev) => {
      if (ev.data === 'pong') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'ready') {
        setError(null);
        setStatus((s) => (s === 'active' ? 'active' : 'waiting'));
        if (msg.expiresAt) {
          setRoom((prev) => {
            const next = prev ? { ...prev, expiresAt: msg.expiresAt } : prev;
            if (next) writeStoredRoom(next);
            return next;
          });
        }
      } else if (msg.type === 'rpc') {
        handleRpc(msg);
      } else if (msg.type === 'off_air') {
        dropRoom(msg.reason);
      }
    });

    ws.addEventListener('close', (ev) => {
      clearInterval(pingRef.current);
      pingRef.current = null;
      if (wsRef.current === ws) wsRef.current = null;
      if (ev.code === 1008 || ev.reason === 'closed' || ev.reason === 'idle_timeout' || ev.reason === 'ai_disconnect' || ev.reason === 'user_closed') {
        dropRoom(ev.reason);
      } else if (roomRef.current && Date.now() < roomRef.current.expiresAt) {
        setStatus('connecting');
      } else {
        dropRoom();
      }
    });
  }, [clearSocket, dropRoom, handleRpc]);

  useEffect(() => {
    if (room && Date.now() < room.expiresAt) connectSocket(room);
    return () => clearSocket();
    // Connect on initial restored session once.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && roomRef.current && Date.now() < roomRef.current.expiresAt) {
        connectSocket(roomRef.current);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [connectSocket]);

  useEffect(() => {
    if (status === 'off' || !room?.expiresAt) return undefined;
    const id = setInterval(() => {
      const t = Date.now();
      setNowMs(t);
      if (t >= room.expiresAt) dropRoom('idle_timeout');
    }, 15_000);
    return () => clearInterval(id);
  }, [status, room?.expiresAt, dropRoom]);

  const goOnAir = useCallback(async (turnstileToken = null) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      try { wsRef.current.send(JSON.stringify({ type: 'close' })); } catch {}
    }
    setError(null);
    setStatus('connecting');
    try {
      const res = await fetch('/api/session/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(turnstileToken ? { turnstileToken } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatus('off');
        setError(data.error || `Could not go On Air (${res.status}).`);
        return false;
      }
      const session = {
        code: data.code,
        roomKey: data.roomKey,
        browserTicket: data.browserTicket,
        expiresAt: data.expiresAt,
        mcpUrl: data.mcpUrl || defaultMcpUrl(),
      };
      setRecent([]);
      setPendingScript(null);
      setRoom(session);
      writeStoredRoom(session);
      connectSocket(session);
      return true;
    } catch {
      setStatus('off');
      setError('Could not reach the Marbler On Air server.');
      return false;
    }
  }, [connectSocket]);

  const goOffAir = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      try { wsRef.current.send(JSON.stringify({ type: 'close' })); } catch {}
    }
    dropRoom();
  }, [dropRoom]);

  const keepAlive = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'keepalive' }));
    }
  }, []);

  const approvePending = useCallback(async () => {
    if (!pendingScript) return;
    const { script, mode } = pendingScript;
    setPendingScript(null);
    pushRecent('Approved script', `${mode}`);
    await executeSandboxed(script, mode);
  }, [executeSandboxed, pendingScript, pushRecent]);

  const rejectPending = useCallback(() => {
    setPendingScript(null);
    pushRecent('Discarded script');
  }, [pushRecent]);

  const minutesLeft = room?.expiresAt ? Math.max(0, Math.ceil((room.expiresAt - nowMs) / 60_000)) : 0;

  return {
    config,
    loadConfig,
    status,
    code: room?.code ?? null,
    mcpUrl: room?.mcpUrl ?? defaultMcpUrl(),
    expiresAt: room?.expiresAt ?? null,
    minutesLeft,
    error,
    recent,
    reviewBeforeRun,
    setReviewBeforeRun,
    pendingScript,
    approvePending,
    rejectPending,
    goOnAir,
    goOffAir,
    keepAlive,
  };
}
