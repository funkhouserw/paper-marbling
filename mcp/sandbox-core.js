// Shared script sandbox worker source, command allowlist validator, and safe replayer.
// Runs untrusted scripts in a locked-down null-origin iframe + Web Worker; only
// validated data tuples cross back to the tank controller.
import { COMMANDS, toMm } from '../api.js';
import { PALETTES } from '../palettes.js';
import { resolveModel } from '../models.js';
import { scriptApi } from '../engine.js';

export const SANDBOX_LIMITS = {
  maxScriptBytes: 32 * 1024,
  maxCommands: 2000,
  maxTotalDrops: 2500,
  maxTogetherDepth: 4,
  timeoutMs: 250,
  bootTimeoutMs: 3000,
};

export const BLOCKED_COMMANDS = new Set();

const NO_ARG_COMMANDS = new Set(['settle', 'allAtOnce']);
const OBJECT_COMMANDS = new Set(COMMANDS.filter((c) => !BLOCKED_COMMANDS.has(c.name)).map((c) => c.name));
const ALLOWED_COMMANDS = new Set([
  ...OBJECT_COMMANDS,
  'wait',
  'settle',
  'allAtOnce',
  'inOrder',
  'simulator',
  'seed',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeValue(val, depth, budget) {
  if (depth > 6) throw new Error('Argument nested too deeply.');
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === 'boolean') return val;
  if (t === 'number') {
    if (!Number.isFinite(val)) throw new Error('Non-finite number in command arguments.');
    return val;
  }
  if (t === 'string') {
    if (val.length > 256) throw new Error('String argument exceeds 256 characters.');
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length > 2048) throw new Error('Array argument exceeds 2048 items.');
    const out = [];
    for (let i = 0; i < val.length; i++) {
      if (--budget.left < 0) throw new Error('Command arguments exceed size limit.');
      out.push(sanitizeValue(val[i], depth + 1, budget));
    }
    return out;
  }
  if (t === 'object') {
    const out = {};
    const keys = Object.keys(val);
    if (keys.length > 64) throw new Error('Object argument has too many keys.');
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) throw new Error(`Forbidden property "${k}".`);
      if (--budget.left < 0) throw new Error('Command arguments exceed size limit.');
      const sv = sanitizeValue(val[k], depth + 1, budget);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }
  throw new Error(`Disallowed value type "${t}" in command arguments.`);
}

function checkBounds(fn, arg, totals) {
  if (fn === 'wait') {
    const secs = typeof arg === 'number' ? arg : Number(arg?.seconds);
    if (!Number.isFinite(secs) || secs < 0 || secs > 60) {
      throw new Error('wait() must be between 0 and 60 seconds.');
    }
    return secs;
  }
  if (fn === 'settle' || fn === 'allAtOnce') return null;
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
    if (fn === 'simulator' && typeof arg === 'string') return { id: arg };
    if (fn === 'inOrder' && typeof arg === 'number') return { gap: arg };
    if (arg == null) return {};
    throw new Error(`${fn}() expects an options object.`);
  }

  const num = (k) => (typeof arg[k] === 'number' ? arg[k] : undefined);
  if (num('duration') !== undefined && (arg.duration < 0 || arg.duration > 60)) {
    throw new Error(`${fn}() duration must be between 0 and 60 seconds.`);
  }
  if (num('at') !== undefined && (arg.at < 0 || arg.at > 600)) {
    throw new Error(`${fn}() at must be between 0 and 600 seconds.`);
  }
  if (fn === 'fillDots') {
    const count = num('count') ?? 120;
    const rings = num('rings') ?? 1;
    if (count < 0 || count > 400) throw new Error('fillDots() count capped at 400 in remote scripts.');
    if (rings < 1 || rings > 8) throw new Error('fillDots() rings capped at 8 in remote scripts.');
    totals.drops += count * rings;
  } else if (fn === 'drops' || fn === 'broom') {
    const count = num('count') ?? 15;
    if (count < 0 || count > 400) throw new Error(`${fn}() count capped at 400 in remote scripts.`);
    totals.drops += count;
  } else if (fn === 'drop' || fn === 'heartDrop' || fn === 'print') {
    totals.drops += 1;
  } else if (fn === 'spray') {
    const n = num('n') ?? 160;
    if (n < 0 || n > 600) throw new Error('spray() n capped at 600 in remote scripts.');
    totals.drops += n;
  } else if (fn === 'rake' || fn === 'fullRake') {
    const teeth = num('teeth') ?? 6;
    if (teeth < 1 || teeth > 120) throw new Error(`${fn}() teeth capped at 120 in remote scripts.`);
  } else if (fn === 'stripes') {
    const count = num('count') ?? 12;
    if (count < 1 || count > 80) throw new Error('stripes() count capped at 80 in remote scripts.');
    totals.drops += count;
  } else if (fn === 'hearts' || fn === 'heartStrike') {
    const count = num('count') ?? 6;
    if (count < 1 || count > 120) throw new Error(`${fn}() count capped at 120 in remote scripts.`);
  } else if (fn === 'air') {
    const octaves = num('octaves') ?? 2;
    if (octaves < 1 || octaves > 4) throw new Error('air() octaves must be between 1 and 4.');
  } else if (fn === 'recordStart') {
    for (const [k, lo, hi] of [['width', 64, 4096], ['height', 64, 4096], ['fps', 1, 60], ['speed', 0.25, 16], ['holdEnd', 0, 30]]) {
      const v = num(k);
      if (v !== undefined && (v < lo || v > hi)) throw new Error(`recordStart() ${k} must be between ${lo} and ${hi}.`);
    }
    if (arg.skipIdle !== undefined && typeof arg.skipIdle !== 'boolean') {
      throw new Error('recordStart() skipIdle must be boolean.');
    }
  }

  if (totals.drops > SANDBOX_LIMITS.maxTotalDrops) {
    throw new Error(`Script schedules too many drops/marks (>${SANDBOX_LIMITS.maxTotalDrops}).`);
  }
  return arg;
}

/**
 * Validates and sanitizes recorded sandbox commands against the strict engine allowlist.
 * @param {Array} rawCommands
 * @returns {{ ok: boolean, commands?: Array, error?: string }}
 */
export function validateCommands(rawCommands) {
  if (!Array.isArray(rawCommands)) return { ok: false, error: 'Sandbox returned invalid command list.' };
  if (rawCommands.length > SANDBOX_LIMITS.maxCommands) {
    return { ok: false, error: `Script recorded more than ${SANDBOX_LIMITS.maxCommands} commands.` };
  }

  const out = [];
  const totals = { drops: 0 };
  let togetherDepth = 0;

  try {
    for (let i = 0; i < rawCommands.length; i++) {
      const entry = rawCommands[i];
      if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2) {
        return { ok: false, error: `Malformed command entry at index ${i}.` };
      }
      const [fn, rawArg] = entry;
      if (typeof fn !== 'string') return { ok: false, error: `Invalid command name at index ${i}.` };

      if (fn === '__together_begin') {
        togetherDepth++;
        if (togetherDepth > SANDBOX_LIMITS.maxTogetherDepth) {
          return { ok: false, error: `together() nesting exceeds ${SANDBOX_LIMITS.maxTogetherDepth}.` };
        }
        out.push(['__together_begin', null]);
        continue;
      }
      if (fn === '__together_end') {
        togetherDepth--;
        if (togetherDepth < 0) return { ok: false, error: 'Unbalanced together() end marker.' };
        out.push(['__together_end', null]);
        continue;
      }
      if (BLOCKED_COMMANDS.has(fn)) {
        return { ok: false, error: `${fn}() is not permitted in remote scripts.` };
      }
      if (!ALLOWED_COMMANDS.has(fn)) {
        return { ok: false, error: `Command "${fn}" is not allowed.` };
      }

      const budget = { left: 4096 };
      const clean = NO_ARG_COMMANDS.has(fn) ? null : sanitizeValue(rawArg, 0, budget);
      const checked = checkBounds(fn, clean, totals);
      out.push([fn, checked]);
    }
    if (togetherDepth !== 0) return { ok: false, error: 'Unclosed together() block.' };
    return { ok: true, commands: out };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

const SANDBOX_COMMAND_NAMES = [...new Set([...COMMANDS.map((c) => c.name), 'wait', 'settle', 'allAtOnce', 'inOrder', 'simulator', 'seed'])];

/**
 * Generates self-contained Web Worker JS source executed inside the null-origin iframe.
 */
export function buildSandboxWorkerSource() {
  const commandList = JSON.stringify(SANDBOX_COMMAND_NAMES);
  const blockedList = JSON.stringify([...BLOCKED_COMMANDS]);
  const builtinPalettes = JSON.stringify(PALETTES);
  return `'use strict';
const COMMAND_NAMES = ${commandList};
const BLOCKED = new Set(${blockedList});
const BUILTIN_PALETTES = ${builtinPalettes};
const MAX_COMMANDS = ${SANDBOX_LIMITS.maxCommands};

function randomSeed32() {
  if (globalThis.crypto && globalThis.crypto.getRandomValues) {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] >>> 0;
  }
  return Math.floor(Math.random() * 4294967296) >>> 0;
}

function resolveSeed(value) {
  if (value === null || value === undefined) return randomSeed32();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return randomSeed32();
    if (!Number.isInteger(value) && value > 0 && value < 1) {
      return Math.floor(value * 4294967296) >>> 0;
    }
    return value >>> 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed.toLowerCase() === 'random') return randomSeed32();
    if (/^-?\\d+$/.test(trimmed)) return Number(trimmed) >>> 0;
    let h = 0x811c9dc5;
    for (let i = 0; i < trimmed.length; i++) {
      h ^= trimmed.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }
  return randomSeed32();
}

function makeScope(env) {
  const recorded = [];
  const push = (fn, arg) => {
    if (recorded.length >= MAX_COMMANDS) {
      throw new Error('Script exceeded the maximum of ' + MAX_COMMANDS + ' commands.');
    }
    recorded.push([fn, arg]);
  };
  let rngState = ((env && Number.isFinite(env.rngState)) ? env.rngState : 1) >>> 0;
  const nextRandom = () => {
    rngState = (rngState + 0x6d2b79f5) >>> 0;
    let t = rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const palettes = Array.isArray(env && env.palettes) && env.palettes.length
    ? env.palettes
    : BUILTIN_PALETTES.map((p) => ({ name: p.name, bath: p.bath, inks: p.inks.map((i) => ({ ...i })) }));
  const findPalette = (name) => {
    const found = palettes.find((p) => String(p.name).toLowerCase() === String(name).toLowerCase());
    if (!found) throw new Error('Unknown palette "' + name + '".');
    return { name: found.name, bath: found.bath, inks: found.inks.map((i) => ({ ...i })) };
  };

  const formatVal = (v) => {
    if (v === undefined) return 'undefined';
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  const logs = [];
  const pushLog = (...args) => {
    if (logs.length >= 20) return;
    logs.push(args.map(formatVal).join(' ').slice(0, 256));
  };

  const scope = {
    W: 100,
    H: 100,
    ASPECT: (env && Number.isFinite(env.aspect) && env.aspect > 0) ? env.aspect : 0.7,
    PALETTES: palettes,
    palette: findPalette,
    random: nextRandom,
    log: pushLog,
    console: { log: pushLog, info: pushLog, warn: pushLog },
    wait: (s) => push('wait', typeof s === 'object' && s !== null ? s.seconds : s),
    settle: () => push('settle', null),
    allAtOnce: () => push('allAtOnce', null),
    inOrder: (o = {}) => push('inOrder', typeof o === 'number' ? { gap: o } : (o || {})),
    simulator: (o) => push('simulator', typeof o === 'string' ? { id: o } : (o || {})),
    seed: (o) => {
      const raw = (typeof o === 'number' || typeof o === 'string') ? o : (o && typeof o === 'object' ? o.value : null);
      const s = resolveSeed(raw);
      rngState = s >>> 0;
      push('seed', { value: s });
      return s;
    },
    together: (fn) => {
      if (typeof fn !== 'function') throw new Error('together() expects a function.');
      push('__together_begin', null);
      try { fn(); } finally { push('__together_end', null); }
    },
  };

  for (const name of COMMAND_NAMES) {
    if (name in scope) continue;
    if (BLOCKED.has(name)) {
      scope[name] = () => { throw new Error(name + '() is not permitted in remote scripts.'); };
    } else {
      scope[name] = (o = {}) => push(name, o);
    }
  }
  return { scope, recorded, logs, formatVal };
}

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type !== 'run') return;
  try {
    const { scope, recorded, logs, formatVal } = makeScope(msg.env || {});
    const names = Object.keys(scope);
    const fn = new Function(...names, String(msg.source || ''));
    const ret = fn(...names.map((k) => scope[k]));
    const returnValue = ret === undefined ? undefined : formatVal(ret).slice(0, 1024);
    self.postMessage({ type: 'result', ok: true, commands: recorded, logs, returnValue });
  } catch (err) {
    self.postMessage({ type: 'result', ok: false, error: String((err && err.message) || err) });
  }
};
self.postMessage({ type: 'ready' });
`;
}

export function sanitizeLogs(rawLogs, rawReturn) {
  const logs = Array.isArray(rawLogs)
    ? rawLogs.slice(0, 20).map((x) => String(x).slice(0, 256))
    : [];
  const returnValue = rawReturn === undefined || rawReturn === null ? undefined : String(rawReturn).slice(0, 1024);
  return { logs, returnValue };
}

/**
 * Replays pre-validated sandbox commands against a live TankController as a single undo step.
 */
export function applyValidatedCommands(controller, commands, { clearing = true } = {}) {
  const checked = validateCommands(commands);
  if (!checked.ok) return checked;
  const cmds = checked.commands;

  for (const [fn, arg] of cmds) {
    if (fn === 'simulator' && arg?.id) {
      const targetId = resolveModel(arg.id);
      if (targetId && targetId !== controller.settings.simulator) {
        controller.settings.simulator = targetId;
        controller.emit('settings');
      }
      break;
    }
  }

  const m = clearing ? controller.newTank() : controller.marble;
  if (clearing) controller.resetHistory();
  else if (m.orderGap !== null) m.orderGap = null;

  const before = m.log.length;
  let failed = null;
  controller.act(() => {
    try {
      const extras = {
        simulator: (o) => {
          const raw = typeof o === 'string' ? o : o?.id;
          if (!raw) return m;
          const id = resolveModel(raw);
          if (id && id !== controller.settings.simulator) {
            controller.settings.simulator = id;
            controller.emit('settings');
          }
          return m;
        },
        text: (o = {}) => {
          const { string, x, y, size, font, color: c, shimmer: sh, at } = toMm('text', o, m);
          return m.print({ contours: controller.trace({ text: string, x, y, size, font }), color: c, shimmer: sh, at });
        },
      };
      const api = scriptApi(m, extras, { fromNow: !clearing });
      const execRange = (startIdx) => {
        let i = startIdx;
        while (i < cmds.length) {
          const [fn, arg] = cmds[i];
          if (fn === '__together_end') return i + 1;
          if (fn === '__together_begin') {
            let nextIdx = i + 1;
            m.together(() => { nextIdx = execRange(i + 1); });
            i = nextIdx;
            continue;
          }
          if (arg === null || arg === undefined) api[fn]();
          else api[fn](arg);
          i++;
        }
        return i;
      };
      execRange(0);
    } catch (err) {
      failed = err;
    }
  }, 'AI Remote');

  if (failed && !clearing && controller.marble.log.length > before) {
    controller.undo();
    controller.redoGroups.pop();
    controller.redoStates.pop();
    controller.emit('history');
  }
  if (failed) return { ok: false, error: String(failed?.message || failed) };

  controller.syncToggles(controller.marble.log);
  controller.setPlaying(true);
  return { ok: true };
}
