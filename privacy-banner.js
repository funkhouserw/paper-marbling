// Shared privacy/cookies notice banner for Marbler's static pages (welcome, how-it-works, /learn/).
// Uses the same storage key, copy, and single dismissal button as app/src/ui/PrivacyBanner.jsx.

export const PRIVACY_CONSENT_KEY = 'marbler.privacyConsent';
export const PRIVACY_NOTICE_VERSION = '1';

export function readPrivacyConsent() {
  try {
    const raw = localStorage.getItem(PRIVACY_CONSENT_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (obj && typeof obj.version === 'string' && typeof obj.level === 'string') {
      return obj;
    }
    return null;
  } catch {
    return null;
  }
}

export function hasCurrentPrivacyConsent() {
  return readPrivacyConsent()?.version === PRIVACY_NOTICE_VERSION;
}

export function savePrivacyConsent(level = 'necessary') {
  const record = {
    version: PRIVACY_NOTICE_VERSION,
    level,
    acceptedAt: new Date().toISOString(),
  };
  try {
    localStorage.setItem(PRIVACY_CONSENT_KEY, JSON.stringify(record));
  } catch {
    // Storage unavailable (e.g. strict privacy mode); still return the record for this view.
  }
  return record;
}

export function mountPrivacyBanner({ privacyHref = 'privacy.html' } = {}) {
  if (typeof document === 'undefined') return;
  if (hasCurrentPrivacyConsent()) return;
  if (document.getElementById('marbler-privacy-banner')) return;

  const banner = document.createElement('div');
  banner.id = 'marbler-privacy-banner';
  banner.setAttribute('role', 'region');
  banner.setAttribute('aria-label', 'Privacy and cookies notice');
  banner.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    'bottom:0',
    'z-index:50',
    'background:rgba(21,23,26,0.96)',
    'border-top:1px solid #2d3137',
    'box-shadow:0 -8px 24px rgba(0,0,0,0.45)',
    'padding:12px 16px max(12px,env(safe-area-inset-bottom))',
    'font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif',
    'color:#b2b7c0',
    'backdrop-filter:blur(8px)',
  ].join(';');

  const inner = document.createElement('div');
  inner.style.cssText = [
    'max-width:960px',
    'margin:0 auto',
    'display:flex',
    'flex-wrap:wrap',
    'align-items:center',
    'justify-content:space-between',
    'gap:12px 16px',
  ].join(';');

  const text = document.createElement('p');
  text.style.cssText = 'margin:0;flex:1 1 320px';
  text.append(
    "Marbler doesn't use tracking or advertising cookies. Your settings, prints, and lesson progress stay in your browser, and Cloudflare handles hosting, cookieless page counts, and bot protection for On Air. ",
  );

  const link = document.createElement('a');
  link.href = privacyHref;
  link.textContent = 'Privacy notice';
  link.style.cssText = 'color:#e9cf7a;text-decoration:underline;text-underline-offset:2px';
  text.append(link);

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Accept necessary cookies only';
  button.style.cssText = [
    'background:#d4af37',
    'color:#111317',
    'border:none',
    'border-radius:7px',
    'padding:8px 14px',
    'font:600 13px/1.2 inherit',
    'cursor:pointer',
    'white-space:nowrap',
    'flex-shrink:0',
  ].join(';');
  button.addEventListener('click', () => {
    savePrivacyConsent('necessary');
    banner.remove();
  });

  inner.append(text, button);
  banner.append(inner);

  const attach = () => {
    if (!document.getElementById('marbler-privacy-banner') && document.body) {
      document.body.append(banner);
    }
  };
  if (document.body) attach();
  else document.addEventListener('DOMContentLoaded', attach, { once: true });
}
