// Bundle entry for Core Trail chapters 05-08. Page chrome first, then the chapter's own demos.
import { initPageChrome } from './chrome.js';

const slug = document.body.dataset.page;
initPageChrome(slug);

const loaders = {
  '05-spreading-laws-and-edges.html': () => import('./demo-ch05.js').then((m) => m.mountCh05()),
  '06-capillary-waves-and-wakes.html': () => import('./demo-ch06.js').then((m) => m.mountCh06()),
  '07-incompressibility-and-projection.html': () => import('./demo-ch07.js').then((m) => m.mountCh07()),
  '08-polygons-vs-flow-maps.html': () => import('./demo-ch08.js').then((m) => m.mountCh08()),
};

const load = loaders[slug];
if (load) {
  load().catch((err) => {
    console.error(`Demo failed to load for ${slug}`, err);
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = 'The interactive demo on this page could not start. The text and equations still work.';
    document.querySelector('main')?.append(note);
  });
}
