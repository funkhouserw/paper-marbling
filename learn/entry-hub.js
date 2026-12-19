// Hub (index.html) and Glossary (glossary.html) interactive controller.
import { PAGES, NODES } from './graph.js';
import { initPageChrome, mountConceptMap, getProgress } from './chrome.js';

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...kids);
  return node;
};

const pageSlug = document.body.dataset.page || 'index.html';
initPageChrome(pageSlug);

if (pageSlug === 'index.html') {
  initHub();
} else if (pageSlug === 'glossary.html') {
  initGlossary();
}

function initHub() {
  const { visited, done } = getProgress();
  const nodeByPage = new Map(NODES.map((n) => [n.primaryPage, n]));
  const nodeById = new Map(NODES.map((n) => [n.id, n]));
  const pageBySlug = new Map(PAGES.map((p) => [p.slug, p]));

  const primers = PAGES.filter((p) => p.layer === 'primer');
  const chapters = PAGES.filter((p) => p.layer === 'trail');
  const codePages = PAGES.filter((p) => p.layer === 'code');
  const allLessons = [...primers, ...chapters, ...codePages];

  // Progress summary readouts
  const progressHost = document.getElementById('hub-progress-readouts');
  if (progressHost) {
    const countDone = (list) => list.filter((p) => done.has(p.slug)).length;
    const items = [
      ['Completed', `${countDone(allLessons)} / ${allLessons.length}`],
      ['Visited', `${allLessons.filter((p) => visited.has(p.slug)).length} / ${allLessons.length}`],
      ['Primers', `${countDone(primers)} / ${primers.length}`],
      ['Chapters', `${countDone(chapters)} / ${chapters.length}`],
      ['Code & Appendix', `${countDone(codePages)} / ${codePages.length}`],
    ];
    progressHost.replaceChildren(
      ...items.map(([label, val]) =>
        el('span', { className: 'readout' }, `${label}: `, el('strong', { textContent: val })),
      ),
    );
  }

  // Three DAG-valid suggested reading paths from DAG-v3.md
  const paths = [
    {
      title: 'Paper marbling physics',
      note: 'Jump into the tank quickly, stopping at primers right before the chapters that use them.',
      steps: ['P1', 'P2', '01', '02', '03', '04', '05', 'P4', '06', 'P3', 'P5', '07', '08'],
    },
    {
      title: 'Starting from scratch',
      note: 'Build comfort with slopes, arrows, grids, waves, and pressure first, then read Chapters 1–8 in order.',
      steps: ['P1', 'P2', 'P3', 'P5', 'P4', '01', '02', '03', '04', '05', '06', '07', '08'],
    },
    {
      title: 'Developer & engine tour',
      note: 'Cover plain-JavaScript loops and bilinear grids early, walk the physics trail, then inspect Marbler’s real modules.',
      steps: ['P1', 'C1', 'P2', 'P3', 'C2', '01', '02', '03', '04', '05', 'P4', '06', 'P5', '07', '08', 'C3'],
    },
  ];

  const pathsHost = document.getElementById('hub-paths');
  if (pathsHost) {
    pathsHost.replaceChildren(
      ...paths.map((path) => {
        const chipWrap = el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;margin-top:10px' });
        for (const id of path.steps) {
          const node = nodeById.get(id);
          if (!node) continue;
          const isDone = done.has(node.primaryPage);
          const chip = el('a', {
            className: 'chip-link',
            href: node.primaryPage,
            title: node.title,
            textContent: isDone ? `${id} ✓` : id,
          });
          if (isDone) {
            chip.style.borderColor = 'rgba(52, 211, 153, 0.55)';
            chip.style.color = '#a7f3d0';
          }
          chipWrap.append(chip);
        }
        const firstNode = nodeById.get(path.steps[0]);
        const doneCount = path.steps.filter((id) => {
          const n = nodeById.get(id);
          return n && done.has(n.primaryPage);
        }).length;

        return el(
          'div',
          { className: 'bucket-card', style: 'display:flex;flex-direction:column;justify-content:space-between;gap:8px' },
          el(
            'div',
            {},
            el('div', { className: 'lesson-meta', style: 'margin-bottom:6px' },
              el('span', { textContent: `${path.steps.length} lessons` }),
              el('span', { textContent: `${doneCount} done` }),
            ),
            el('h3', { style: 'margin:0 0 6px;font-size:16px', textContent: path.title }),
            el('p', { className: 'muted', style: 'margin:0;font-size:13.5px', textContent: path.note }),
            chipWrap,
          ),
          firstNode
            ? el('div', { style: 'margin-top:6px' },
                el('a', {
                  className: 'btn btn-sm',
                  href: firstNode.primaryPage,
                  textContent: `Start with ${firstNode.id} →`,
                }),
              )
            : '',
        );
      }),
    );
  }

  // Render the 3 track grids
  const renderTrack = (containerId, list) => {
    const host = document.getElementById(containerId);
    if (!host) return;
    host.replaceChildren(
      ...list.map((p) => {
        const node = nodeByPage.get(p.slug);
        const isDone = done.has(p.slug);
        const isVisited = visited.has(p.slug);
        const statusText = isDone ? '✓ Complete' : isVisited ? 'Visited' : `${p.estMinutes} min`;
        const prereqNames = node && node.prereqs.length
          ? `Prereqs: ${node.prereqs.join(', ')}`
          : 'Entry lesson';

        const card = el(
          'a',
          {
            className: `lesson-card${isDone ? ' done' : ''}`,
            href: p.slug,
          },
          el(
            'div',
            { className: 'lesson-meta' },
            el('span', { textContent: node ? node.id : '' }),
            el('span', {
              style: isDone ? 'color:var(--ok)' : 'color:var(--ink-400)',
              textContent: statusText,
            }),
          ),
          el('h3', { textContent: p.title.replace(/^[^·]+·\s*/, '') }),
          el('p', { textContent: p.summary }),
          el('div', {
            className: 'muted',
            style: 'font-size:11.5px;margin-top:auto;padding-top:6px;color:var(--ink-400)',
            textContent: prereqNames,
          }),
        );
        return card;
      }),
    );
  };

  renderTrack('track-primer', primers);
  renderTrack('track-trail', chapters);
  renderTrack('track-code', codePages);

  // Concept map
  mountConceptMap(document.getElementById('concept-map'));
}

function initGlossary() {
  const input = document.getElementById('glossary-filter');
  const countEl = document.getElementById('glossary-count');
  const rows = [
    ...document.querySelectorAll('#symbol-table tbody tr'),
    ...document.querySelectorAll('#terms-table tbody tr'),
  ];
  const total = rows.length;

  const applyFilter = () => {
    const q = (input?.value || '').trim().toLowerCase();
    let shown = 0;
    for (const row of rows) {
      const hay = `${row.dataset.search || ''} ${row.textContent || ''}`.toLowerCase();
      const match = !q || hay.includes(q);
      row.hidden = !match;
      if (match) shown++;
    }
    if (countEl) {
      countEl.innerHTML = q
        ? `Showing <strong>${shown}</strong> of ${total} entries`
        : `Showing all <strong>${total}</strong> entries`;
    }
  };

  if (input) {
    input.addEventListener('input', applyFilter);
  }
  applyFilter();
}
