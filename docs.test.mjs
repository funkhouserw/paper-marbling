// The public docs make promises about the code, so these keep them honest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { Marble, runScript } from './engine.js';
import { MODELS } from './models.js';
import { MODEL_NOTES } from './howitworks.js';
import { GENERATED_MEDIA_KEYS, ORIGINAL_MEDIA_MAP } from './scripts/local-media.mjs';
import { PAGES, validateDag } from './learn/graph.js';

const read = (file) => readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');

test('How it works explains every simulator', () => {
  for (const model of MODELS) {
    const notes = MODEL_NOTES[model.id];
    assert.ok(notes?.how && notes.good && notes.limit, model.id);
  }
});

test('the script in the README and on How it works runs', () => {
  const script = read('README.md').match(/```js\n([\s\S]*?)```/)[1];
  const html = read('how-it-works.html').match(/<pre><code>([\s\S]*?)<\/code><\/pre>/)[1].replaceAll('&amp;', '&');
  assert.equal(html.trim(), script.trim());
  const marble = new Marble();
  runScript(marble, script);
  marble.runUntilIdle();
  assert.ok(marble.polys.length > 10);
});

test('images and local links in the docs exist', () => {
  const learnHtmls = existsSync(new URL('./learn', import.meta.url))
    ? readdirSync(new URL('./learn', import.meta.url)).filter((f) => f.endsWith('.html')).map((f) => `learn/${f}`)
    : [];
  for (const file of ['README.md', 'how-it-works.html', 'welcome.html', 'privacy.html', 'ROADMAP.md', ...learnHtmls]) {
    const pattern = file.endsWith('.md')
      ? /(?:\]\(|src="|href=")(?!https?:|mailto:|data:|#)([^)"#\s]+)/g
      : /(?:src="|href=")(?!https?:|mailto:|data:|#)([^"#\s]+)/g;
    const refs = [...read(file).matchAll(pattern)].map((m) => m[1]);
    assert.ok(refs.length > 0, file);
    const base = new URL(`./${file}`, import.meta.url);
    for (const rawRef of refs) {
      const ref = rawRef.split('?')[0];
      if (!ref) continue;
      assert.ok(existsSync(new URL(ref, base)), `${file} points at ${rawRef}`);
    }
  }
});

test('public docs and models avoid accuracy claims, local machine paths, inline scripts, and external CDNs', () => {
  const learnFiles = existsSync(new URL('./learn', import.meta.url))
    ? readdirSync(new URL('./learn', import.meta.url)).filter((f) => f.endsWith('.html') || f.endsWith('.js')).map((f) => `learn/${f}`)
    : [];
  for (const file of ['models.js', 'modelnotes.js', 'README.md', 'ROADMAP.md', 'welcome.html', 'welcome.js', 'privacy.html', 'privacy-banner.js', ...learnFiles]) {
    const text = read(file);
    assert.doesNotMatch(text, /\brigorous\b|physically accurate|physics fidelity/i, file);
    assert.doesNotMatch(text, /\/Users\/|Desktop\/marble/, file);
    if (file.startsWith('learn/') && file.endsWith('.html')) {
      assert.doesNotMatch(text, /<script(?![^>]*\bsrc=)[^>]*>/i, `${file} must not contain inline <script>`);
      assert.doesNotMatch(text, /https?:\/\/(?:fonts\.googleapis|cdnjs\.cloudflare|cdn\.)/i, `${file} must not use external CDNs`);
    }
  }
});

test('learning series graph is valid and every planned page exists on disk', () => {
  const res = validateDag();
  assert.equal(res.ok, true, res.errors.join('\n'));
  for (const p of PAGES) {
    assert.ok(existsSync(new URL(`./learn/${p.slug}`, import.meta.url)), `missing learn/${p.slug}`);
  }
});

test('welcome.html versioned media keys are in the local-media allowlist', () => {
  const keys = [...read('welcome.html').matchAll(/"(welcome\/v\d+\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.ok(GENERATED_MEDIA_KEYS.has(key) || ORIGINAL_MEDIA_MAP.has(key), `welcome.html references unlisted key ${key}`);
  }
});

test('the hosted demo stays free of private notes and the server', () => {
  const build = read('scripts/build.mjs');
  assert.ok(!/server\.mjs|PLAN|roadmap|bench/.test(build));
});
