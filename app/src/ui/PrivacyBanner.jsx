// Minimal privacy/cookies notice banner for the Marbler editor (desktop and phone).
// Shares the same versioned consent helpers, copy, and button label as ../../privacy-banner.js.
import { useState } from 'react';
import { hasCurrentPrivacyConsent, savePrivacyConsent } from '../../../privacy-banner.js';

export function PrivacyBanner() {
  const [visible, setVisible] = useState(() => !hasCurrentPrivacyConsent());

  const handleAccept = () => {
    savePrivacyConsent('necessary');
    setVisible(false);
  };

  if (!visible) return null;

  return (
    <div
      role="region"
      aria-label="Privacy and cookies notice"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-ink-700 bg-ink-900/95 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-2xl backdrop-blur"
    >
      <div className="mx-auto flex max-w-4xl flex-col items-center gap-3 sm:flex-row sm:justify-between">
        <p className="text-center text-xs leading-relaxed text-ink-300 sm:text-left">
          Marbler doesn&apos;t use tracking or advertising cookies. Your settings, prints, and lesson progress stay in your browser, and Cloudflare handles hosting, cookieless page counts, and bot protection for On Air.{' '}
          <a
            href="./privacy.html"
            target="_blank"
            rel="noopener noreferrer"
            className="text-gilt-soft underline underline-offset-2 hover:text-ink-100"
          >
            Privacy notice
          </a>
        </p>
        <button
          type="button"
          onClick={handleAccept}
          className="shrink-0 cursor-pointer rounded-lg bg-gilt px-3.5 py-2 text-xs font-semibold text-ink-950 transition-colors hover:bg-gilt-soft focus-visible:outline-2 focus-visible:outline-gilt"
        >
          Accept necessary cookies only
        </button>
      </div>
    </div>
  );
}
