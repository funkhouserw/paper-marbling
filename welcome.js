// Live R2 custom domain for welcome-page media; default to local media on localhost (?media=r2 overrides).
import { mountPrivacyBanner } from './privacy-banner.js';

mountPrivacyBanner({ privacyHref: 'privacy.html' });

const R2_MEDIA_BASE = 'https://media.marbler.corporateshill.com';
const params = new URLSearchParams(window.location.search);
const isLocalHost = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
const MEDIA_BASE = isLocalHost && params.get('media') !== 'r2' ? './local-media' : R2_MEDIA_BASE;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const dialog = document.getElementById('lightbox');
const dialogTitle = document.getElementById('lightbox-title');
const dialogMeta = document.getElementById('lightbox-meta');
const dialogBody = document.getElementById('lightbox-body');
const dialogCaption = document.getElementById('lightbox-caption');
const dialogActions = document.getElementById('lightbox-actions');
const closeBtn = document.getElementById('lightbox-close');

function mediaUrl(key) {
  if (!MEDIA_BASE || !key) return '';
  const cleanKey = key.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  return `${MEDIA_BASE.replace(/\/$/, '')}/${cleanKey}`;
}

function clearLightbox() {
  for (const video of dialogBody.querySelectorAll('video')) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  dialogBody.classList.remove('lightbox-body--pan');
  dialogBody.replaceChildren();
  dialogActions.replaceChildren();
}

function closeLightbox() {
  clearLightbox();
  if (dialog.open) dialog.close();
}

closeBtn.addEventListener('click', closeLightbox);
dialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeLightbox();
});
dialog.addEventListener('click', (e) => {
  if (e.target === dialog) closeLightbox();
});

function makeDownloadLink(key, label) {
  const href = mediaUrl(key);
  if (!href) return null;
  const a = document.createElement('a');
  a.className = 'btn btn-primary btn-sm';
  a.href = href;
  a.download = key.split('/').pop() || 'marbler';
  a.textContent = label;
  return a;
}

// Hydrate poster/still/plate images only when MEDIA_BASE is configured.
if (MEDIA_BASE) {
  for (const img of document.querySelectorAll('img[data-media]')) {
    img.src = mediaUrl(img.dataset.media);
  }
}

// Autoplaying hero video when motion is allowed; reduced motion keeps the still poster and loads no video bytes.
const heroFrame = document.querySelector('.hero-frame');
if (heroFrame && MEDIA_BASE && !reduceMotion) {
  const { heroMp4, heroWebm, heroPoster, label } = heroFrame.dataset;
  const video = document.createElement('video');
  video.controls = false;
  video.autoplay = true;
  video.muted = true;
  video.defaultMuted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.setAttribute('autoplay', '');
  video.setAttribute('muted', '');
  video.setAttribute('loop', '');
  video.setAttribute('playsinline', '');
  if (heroPoster) video.poster = mediaUrl(heroPoster);
  if (label) video.setAttribute('aria-label', label);

  if (heroWebm) {
    const s = document.createElement('source');
    s.src = mediaUrl(heroWebm);
    s.type = 'video/webm';
    video.append(s);
  }
  if (heroMp4) {
    const s = document.createElement('source');
    s.src = mediaUrl(heroMp4);
    s.type = 'video/mp4';
    video.append(s);
  }

  const posterImg = heroFrame.querySelector('img');
  video.addEventListener('loadeddata', () => { posterImg?.remove(); }, { once: true });
  heroFrame.append(video);
  video.play().catch(() => {});
}

// Short clips: zero video bytes load until clicked; hide play overlays if media host is unset.
for (const frame of document.querySelectorAll('.clip-frame')) {
  const btn = frame.querySelector('.play-overlay');
  if (!btn) continue;
  if (!MEDIA_BASE) {
    btn.hidden = true;
    continue;
  }
  btn.addEventListener('click', () => {
    const src = mediaUrl(frame.dataset.clip);
    if (!src) return;
    const video = document.createElement('video');
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    video.loop = !reduceMotion;
    video.preload = 'metadata';
    video.setAttribute('aria-label', frame.dataset.label || 'Example clip');
    video.src = src;
    frame.replaceChildren(video);
    video.play().catch(() => {});
  });
}

// Stills & On Air screenshot: web copy shows right away; opening loads the full image when available.
for (const btn of document.querySelectorAll('.still-trigger, .on-air-trigger')) {
  if (!MEDIA_BASE) {
    btn.disabled = true;
    continue;
  }
  btn.addEventListener('click', () => {
    clearLightbox();
    const isOnAir = btn.classList.contains('on-air-trigger');
    const { stillWeb, stillFull, stillSize } = btn.dataset;
    dialog.setAttribute('aria-label', isOnAir ? 'Marbler On Air' : 'Full-size print');
    dialogTitle.textContent = '';
    dialogMeta.textContent = '';
    dialogCaption.textContent = isOnAir && window.innerWidth <= 780 ? 'Scroll to pan across the panel and tank.' : '';
    if (isOnAir) dialogBody.classList.add('lightbox-body--pan');

    const img = document.createElement('img');
    img.alt = btn.querySelector('img')?.alt || '';
    const webHref = mediaUrl(stillWeb);
    const fullHref = mediaUrl(stillFull);
    img.src = fullHref || webHref;
    if (fullHref && webHref) {
      img.addEventListener('error', () => {
        if (img.src !== webHref) img.src = webHref;
      }, { once: true });
    }
    if (!isOnAir) {
      const dl = makeDownloadLink(stillFull, 'Download PNG');
      if (dl) dialogActions.append(dl);
    }
    dialogBody.append(img);
    dialog.showModal();
    if (isOnAir && window.innerWidth <= 780) {
      const centerOnPanel = () => {
        requestAnimationFrame(() => {
          dialogBody.scrollLeft = Math.round(Math.max(0, dialogBody.scrollWidth - dialogBody.clientWidth) * 0.62);
        });
      };
      centerOnPanel();
      img.addEventListener('load', centerOnPanel, { once: true });
    }
  });
}

// 1881 book plates lightbox.
for (const btn of document.querySelectorAll('.plate-trigger')) {
  if (!MEDIA_BASE) {
    btn.disabled = true;
    continue;
  }
  btn.addEventListener('click', () => {
    clearLightbox();
    const { plateWeb, plateTitle, plateCaption } = btn.dataset;
    dialogTitle.textContent = plateTitle || 'Woolnough 1881 plate';
    dialogMeta.textContent = 'C. W. Woolnough, The Whole Art of Marbling (1881)';
    dialogCaption.textContent = plateCaption || '';

    const img = document.createElement('img');
    img.src = mediaUrl(plateWeb);
    img.alt = btn.querySelector('img')?.alt || plateTitle || '';
    dialogBody.append(img);
    dialog.showModal();
  });
}

// Full-resolution videos: hide section and nav link entirely when no remote host is configured.
const recordingsSection = document.getElementById('recordings');
const recordingsNav = document.querySelector('.topnav a[href="#recordings"]');
if (!MEDIA_BASE) {
  if (recordingsSection) recordingsSection.hidden = true;
  if (recordingsNav) recordingsNav.hidden = true;
} else {
  for (const card of document.querySelectorAll('.video-card')) {
    const actions = card.querySelector('.video-actions');
    if (!actions) continue;
    const { videoFile, videoDuration, videoSize, videoPoster } = card.dataset;
    const streamUrl = mediaUrl(videoFile);
    const dlLabel = 'Download';
    const dlLink = makeDownloadLink(videoFile, dlLabel);
    if (!streamUrl || !dlLink) continue;

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn btn-ghost btn-sm';
    playBtn.textContent = videoDuration ? `▶ Play · ${videoDuration}` : '▶ Play full video';
    playBtn.addEventListener('click', () => {
      clearLightbox();
      dialog.setAttribute('aria-label', 'Full-resolution video');
      dialogTitle.textContent = '';
      dialogMeta.textContent = '';
      dialogCaption.textContent = '';

      const video = document.createElement('video');
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      video.preload = 'metadata';
      if (videoPoster) video.poster = mediaUrl(videoPoster);
      video.src = streamUrl;
      video.addEventListener('error', () => {
        const msg = document.createElement('p');
        msg.className = 'lightbox-error';
        msg.textContent = 'Your browser could not stream this video inline. You can download the full-resolution file directly.';
        dialogBody.replaceChildren(msg);
      }, { once: true });

      const modalDl = makeDownloadLink(videoFile, dlLabel);
      if (modalDl) dialogActions.append(modalDl);
      dialogBody.append(video);
      dialog.showModal();
      video.play().catch(() => {});
    });

    dlLink.className = 'btn btn-ghost btn-sm';
    actions.append(playBtn, dlLink);
  }
}
