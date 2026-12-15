// "On Air / Off Air" AI remote-control indicator, popover, review banner, and mobile sheet content.
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Play, Power, Radio, RefreshCw, X } from 'lucide-react';
import { Button, cx } from './widgets.jsx';

function CopyButton({ text, label = 'Copy', className = '' }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };
  return (
    <button
      type="button"
      onClick={copy}
      className={cx('inline-flex items-center gap-1 rounded border border-ink-600 bg-ink-800 px-2 py-1 text-[11px] text-ink-200 hover:bg-ink-700', className)}
    >
      {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
      {copied ? 'Copied' : label}
    </button>
  );
}

function TurnstileBox({ siteKey, onToken }) {
  const boxRef = useRef(null);
  const widgetIdRef = useRef(null);
  useEffect(() => {
    if (!siteKey) return undefined;
    let gone = false;
    const renderWidget = () => {
      if (gone || !boxRef.current || !window.turnstile) return;
      if (widgetIdRef.current !== null) return;
      widgetIdRef.current = window.turnstile.render(boxRef.current, {
        sitekey: siteKey,
        theme: 'dark',
        callback: (t) => onToken(t),
        'expired-callback': () => onToken(null),
      });
    };
    if (window.turnstile) {
      renderWidget();
    } else {
      let s = document.querySelector('script[data-turnstile]');
      if (!s) {
        s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        s.async = true;
        s.defer = true;
        s.dataset.turnstile = '1';
        document.head.appendChild(s);
      }
      s.addEventListener('load', renderWidget);
      return () => { gone = true; s.removeEventListener('load', renderWidget); };
    }
    return () => {
      gone = true;
      if (widgetIdRef.current !== null && window.turnstile) {
        try { window.turnstile.remove(widgetIdRef.current); } catch {}
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, onToken]);
  if (!siteKey) return null;
  return <div ref={boxRef} className="my-1" />;
}

export function OnAirBody({ remote, mobile = false }) {
  const [turnstileToken, setTurnstileToken] = useState(null);
  const { config, loadConfig, status, code, mcpUrl, minutesLeft, error, recent, reviewBeforeRun, setReviewBeforeRun, goOnAir, goOffAir, keepAlive } = remote;

  useEffect(() => {
    if (!config.loaded) loadConfig();
  }, [config.loaded, loadConfig]);

  useEffect(() => {
    if (status === 'off') setTurnstileToken(null);
  }, [status]);

  const starterPrompt = code
    ? `Connect to my Marbler session using code ${code}, call marbler_docs first, then inspect my tank with marbler_state.`
    : '';

  if (status === 'off') {
    const blockedByTurnstile = Boolean(config.turnstileSiteKey && !turnstileToken);
    return (
      <div className="flex flex-col gap-3 text-xs text-ink-300">
        {mobile && (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
            Side-by-side AI control works best on a computer or tablet in split view. Backgrounded phone tabs pause animation.
          </p>
        )}
        <p className="leading-relaxed text-ink-200">
          Let <strong>Claude.ai</strong> or <strong>ChatGPT</strong> inspect this tank and write scripts in another window using a temporary pairing code.
        </p>
        <div className="rounded-lg border border-ink-700 bg-ink-900/70 p-2.5">
          <div className="mb-1 text-[11px] font-medium text-ink-400">1. Add this MCP connector URL once</div>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded bg-ink-950 px-2 py-1 font-mono text-[11px] text-ink-100">{mcpUrl}</code>
            <CopyButton text={mcpUrl} />
          </div>
          <div className="mt-1.5 text-[11px] text-ink-400">No OAuth login needed — choose &ldquo;No authentication&rdquo; when adding the connector.</div>
        </div>

        <TurnstileBox siteKey={config.turnstileSiteKey} onToken={setTurnstileToken} />

        {!config.enabled && config.loaded && (
          <p className="rounded bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200">{config.unavailableReason || 'On Air server is unavailable here.'}</p>
        )}
        {error && <p className="rounded bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200">{error}</p>}

        <Button
          primary
          disabled={!config.enabled || blockedByTurnstile}
          onClick={() => { const t = turnstileToken; setTurnstileToken(null); goOnAir(t); }}
          className="justify-center"
        >
          <Radio size={13} /> Go On Air (30 min idle timeout)
        </Button>

        <ul className="space-y-1 text-[11px] leading-snug text-ink-400">
          <li>• Keep Marbler in its own visible window — hidden browser tabs pause animation.</li>
          <li>• If you ask the AI to look at the tank, it sees what&apos;s on the canvas (including printed photos).</li>
        </ul>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 text-xs text-ink-300">
      <div className="flex items-center justify-between rounded-lg border border-ink-700 bg-ink-900/70 px-3 py-2">
        <span className="flex items-center gap-2 font-medium text-ink-100">
          <span className={cx('inline-block size-2 rounded-full', status === 'active' ? 'animate-pulse bg-red-500' : 'animate-pulse bg-amber-400')} />
          {status === 'active' ? 'On Air — AI connected' : status === 'connecting' ? 'Connecting…' : 'Waiting for AI…'}
        </span>
        <span className="font-mono text-[11px] text-ink-400">{minutesLeft}m left</span>
      </div>

      {code && (
        <div className="rounded-lg border border-ink-700 bg-ink-950 p-3">
          <div className="mb-1 flex items-center justify-between text-[11px] text-ink-400">
            <span>Temporary pairing code</span>
            <button
              type="button"
              onClick={() => (config.turnstileSiteKey ? goOffAir() : goOnAir())}
              className="inline-flex items-center gap-1 text-ink-300 hover:text-ink-100"
              title="Mint a new pairing code"
            >
              <RefreshCw size={11} /> New code
            </button>
          </div>
          <div className="mb-2 font-mono text-base font-semibold tracking-wider text-ink-100">{code}</div>
          <div className="flex flex-wrap gap-1.5">
            <CopyButton text={code} label="Copy code" />
            <CopyButton text={starterPrompt} label="Copy starter prompt" />
          </div>
        </div>
      )}

      <div className="flex items-center justify-between rounded-lg border border-ink-700 bg-ink-900/50 px-2.5 py-2">
        <span>When AI sends a script</span>
        <div role="radiogroup" aria-label="Remote script mode" className="flex rounded bg-ink-800 p-0.5 text-[11px]">
          <button
            type="button"
            role="radio"
            aria-checked={!reviewBeforeRun}
            onClick={() => setReviewBeforeRun(false)}
            className={cx('rounded px-2 py-0.5', !reviewBeforeRun ? 'bg-ink-600 text-ink-100' : 'text-ink-400')}
          >
            Auto-run
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={reviewBeforeRun}
            onClick={() => setReviewBeforeRun(true)}
            className={cx('rounded px-2 py-0.5', reviewBeforeRun ? 'bg-ink-600 text-ink-100' : 'text-ink-400')}
          >
            Review first
          </button>
        </div>
      </div>

      {recent.length > 0 && (
        <div className="rounded-lg border border-ink-700 bg-ink-900/40 px-2.5 py-2">
          <div className="mb-1 text-[11px] font-medium text-ink-400">Recent AI actions</div>
          <ul className="space-y-1 text-[11px]">
            {recent.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-2 text-ink-200">
                <span className="truncate">{r.label}{r.detail ? ` · ${r.detail}` : ''}</span>
                <span className="shrink-0 font-mono text-ink-500">{new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && <p className="rounded bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-200">{error}</p>}

      <div className="flex items-center gap-2">
        <Button onClick={keepAlive} className="flex-1 justify-center">Keep alive (+30m)</Button>
        <button
          type="button"
          onClick={goOffAir}
          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border border-red-500/50 bg-red-600/20 px-3 text-xs font-medium text-red-200 hover:bg-red-600/30"
        >
          <Power size={13} /> Go Off Air
        </button>
      </div>

      <p className="text-[11px] leading-snug text-ink-400">
        Disconnect: click <strong>Go Off Air</strong> or close this tab. Session ends automatically after 30 minutes idle.
      </p>
    </div>
  );
}

export function OnAirPill({ remote, onClick, compact = false }) {
  const { status, minutesLeft } = remote;
  const active = status === 'active';
  const waiting = status === 'waiting' || status === 'connecting';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={active ? `On Air, ${minutesLeft} minutes remaining` : waiting ? 'Waiting for AI connection' : 'Off Air: connect Claude or ChatGPT'}
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full border text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-gilt',
        compact ? 'h-7 px-2.5 text-[11px]' : 'h-7 px-2.5',
        active
          ? 'border-red-500/60 bg-red-600/20 text-red-200 hover:bg-red-600/30'
          : waiting
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20'
            : 'border-ink-700 text-ink-400 hover:border-ink-600 hover:text-ink-100',
      )}
    >
      <span
        className={cx(
          'inline-block size-2 rounded-full',
          active ? 'animate-pulse bg-red-500' : waiting ? 'animate-pulse bg-amber-400' : 'border border-current opacity-60',
        )}
      />
      <span>{active ? 'On Air' : waiting ? 'Waiting' : 'Off Air'}</span>
      {active && <span className="font-mono text-[10px] opacity-80">{minutesLeft}m</span>}
    </button>
  );
}

export function OnAirControl({ remote }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const out = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', out);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', out);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  if (!remote) return null;
  return (
    <div ref={ref} className="relative mr-1.5">
      <OnAirPill remote={remote} onClick={() => setOpen((o) => !o)} />
      {open && (
        <div
          role="dialog"
          aria-label="AI Remote Control"
          className="absolute right-0 top-9 z-50 w-80 rounded-xl border border-ink-600 bg-ink-850 p-3.5 shadow-2xl"
        >
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="text-sm font-medium text-ink-100">AI Remote Control</h2>
            <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="rounded p-1 text-ink-400 hover:text-ink-100">
              <X size={14} />
            </button>
          </div>
          <OnAirBody remote={remote} />
        </div>
      )}
    </div>
  );
}

export function OnAirBanner({ remote }) {
  const pending = remote?.pendingScript;
  if (!pending) return null;
  const preview = pending.script.trim().split('\n').slice(0, 3).join('\n');
  return (
    <div className="absolute left-1/2 top-3 z-30 flex w-[min(92%,28rem)] -translate-x-1/2 flex-col gap-2 rounded-xl border border-red-500/40 bg-ink-900/95 p-3 shadow-2xl backdrop-blur">
      <div className="flex items-center justify-between text-xs font-medium text-ink-100">
        <span>AI sent a script ({pending.mode === 'append' ? 'append' : 'replace'})</span>
        <div className="flex items-center gap-1.5">
          <Button primary onClick={remote.approvePending} className="h-7 px-2.5"><Play size={11} /> Run</Button>
          <Button onClick={remote.rejectPending} className="h-7 px-2">Discard</Button>
        </div>
      </div>
      <pre className="max-h-20 overflow-hidden rounded bg-ink-950 px-2 py-1.5 font-mono text-[11px] text-ink-300">{preview}</pre>
    </div>
  );
}
