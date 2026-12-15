// Browser runner for untrusted scripts via a null-origin <iframe sandbox="allow-scripts"> + Web Worker.
import { SANDBOX_LIMITS, buildSandboxWorkerSource, sanitizeLogs, validateCommands } from './sandbox-core.js';

let framePromise = null;
let nextId = 1;
const pending = new Map();
let listenerBound = false;

function bindListener(frame) {
  if (listenerBound) return;
  listenerBound = true;
  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.type !== 'result') return;
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });
}

function getSandboxFrame() {
  if (!framePromise) {
    framePromise = new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.src = '/sandbox.html';
      iframe.style.display = 'none';
      iframe.setAttribute('aria-hidden', 'true');
      const timer = setTimeout(() => reject(new Error('Timed out loading script sandbox.')), SANDBOX_LIMITS.bootTimeoutMs);
      iframe.addEventListener('load', () => {
        clearTimeout(timer);
        bindListener(iframe);
        resolve(iframe);
      }, { once: true });
      iframe.addEventListener('error', () => {
        clearTimeout(timer);
        framePromise = null;
        reject(new Error('Failed to load script sandbox.'));
      }, { once: true });
      document.body.appendChild(iframe);
    });
  }
  return framePromise;
}

/**
 * Compiles and executes `source` inside the opaque-origin Worker sandbox and validates the
 * returned command stream before returning it to the tank controller.
 * @param {string} source
 * @param {{ aspect?: number, rngState?: number, palettes?: Array }} [env]
 * @returns {Promise<{ ok: boolean, commands?: Array, error?: string }>}
 */
export async function runSandboxedScript(source, env = {}) {
  if (typeof source !== 'string') return { ok: false, error: 'Script must be a string.' };
  const bytes = new TextEncoder().encode(source).length;
  if (bytes > SANDBOX_LIMITS.maxScriptBytes) {
    return { ok: false, error: `Script exceeds ${SANDBOX_LIMITS.maxScriptBytes / 1024} KB limit.` };
  }

  let frame;
  try {
    frame = await getSandboxFrame();
  } catch (err) {
    framePromise = null;
    return { ok: false, error: err?.message || String(err) };
  }

  const id = nextId++;
  const workerSource = buildSandboxWorkerSource();
  const raw = await new Promise((resolve) => {
    const hardTimer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'Sandbox did not respond in time.' });
    }, SANDBOX_LIMITS.bootTimeoutMs + SANDBOX_LIMITS.timeoutMs + 500);
    pending.set(id, (msg) => {
      clearTimeout(hardTimer);
      resolve(msg);
    });
    frame.contentWindow.postMessage({
      type: 'run',
      id,
      source,
      workerSource,
      env,
      timeoutMs: SANDBOX_LIMITS.timeoutMs,
      bootTimeoutMs: SANDBOX_LIMITS.bootTimeoutMs,
    }, '*');
  });

  if (!raw.ok) return { ok: false, error: raw.error || 'Script failed inside sandbox.' };
  const validated = validateCommands(raw.commands);
  if (!validated.ok) return validated;
  const { logs, returnValue } = sanitizeLogs(raw.logs, raw.returnValue);
  return { ok: true, commands: validated.commands, logs, returnValue };
}
