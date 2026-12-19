// Bundle entry for Core Trail Chapters 01-04. Dispatches on <body data-page="...">.
import { initPageChrome } from './chrome.js';
import { mountDropDemo, mountDropPrediction } from './trail-a-ch01.js';
import { mountCombDemo, mountCombPrediction } from './trail-a-ch02.js';
import { mountVortexDemo, mountVortexPrediction } from './trail-a-ch03.js';
import { mountSoapDemo, mountSoapPrediction } from './trail-a-ch04.js';

const $ = (id) => document.getElementById(id);

const PAGES = {
  '01-drops-and-conservation.html': () => {
    mountDropDemo($('demo-drops'));
    mountDropPrediction($('predict-drops'));
  },
  '02-rakes-combs-and-reversibility.html': () => {
    mountCombDemo($('demo-comb'));
    mountCombPrediction($('predict-comb'));
  },
  '03-swirls-and-vortices.html': () => {
    mountVortexDemo($('demo-vortex'));
    mountVortexPrediction($('predict-vortex'));
  },
  '04-surfactant-and-marangoni-flow.html': () => {
    mountSoapDemo($('demo-soap'));
    mountSoapPrediction($('predict-soap'));
  },
};

function start() {
  const slug = document.body.dataset.page;
  if (!slug) return;
  initPageChrome(slug);
  PAGES[slug]?.();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}
