// The public docs make promises about the code, so these keep them honest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Marble, runScript } from './engine.js';
import { MODELS } from './models.js';
import { MODEL_NOTES } from './howitworks.js';
import { GENERATED_MEDIA_KEYS, ORIGINAL_MEDIA_MAP } from './scripts/local-media.mjs';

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
  for (const file of ['README.md', 'how-it-works.html', 'welcome.html', 'ROADMAP.md']) {
    const refs = [...read(file).matchAll(/(?:\]\(|src="|href=")(?!https?:|data:|#)([^)"#\s]+)/g)].map((m) => m[1]);
    assert.ok(refs.length > 0, file);
    for (const ref of refs) assert.ok(existsSync(new URL(`./${ref}`, import.meta.url)), `${file} points at ${ref}`);
  }
});

test('public docs and models avoid accuracy claims and local machine paths', () => {
  for (const file of ['models.js', 'modelnotes.js', 'README.md', 'ROADMAP.md', 'welcome.html', 'welcome.js']) {
    const text = read(file);
    assert.doesNotMatch(text, /\brigorous\b|physically accurate|physics fidelity/i, file);
    assert.doesNotMatch(text, /\/Users\/|Desktop\/marble/, file);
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
