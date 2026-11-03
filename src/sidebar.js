// UI logic for the Browser Images sidebar.
import { t, detectBrowserLanguage, UI_FLAGS } from './i18n.js';
import { LANGUAGES } from './languages.js';

const brw = typeof browser !== 'undefined' ? browser : chrome;
const DEFAULT_SETTINGS = window.DEFAULT_SETTINGS || {
  folder: '',
  galleryPaths: {},
  theme: 'dark',
  gallery: 'artstation.com',
  uiLang: 'en',
  maxDate: '',
  rateLimit: 0.5,
  skipDownloaded: true,
  preferPreview: false,
  mediaFilter: 'all',
  gifAsVideo: false,
  expandGalleries: false,
  galleryPaginate: true,
  batchSize: 10,
};

// galleries.js keeps this sorted by label; the fallback below is only used if
// that script failed to load, so it is sorted here too.
const SUPPORTED_GALLERIES = ((typeof window !== 'undefined' && window.SUPPORTED_GALLERIES) || [
  { key: 'artstation.com', label: 'ArtStation' },
  { key: 'deviantart.com', label: 'DeviantArt' },
  { key: 'pinterest.com', label: 'Pinterest' },
]).slice().sort((a, b) => a.label.localeCompare(b.label));

const state = {
  settings: null,
  log: [],
  filter: 'all',
  scanning: false,
  pickerView: new Date(),
  // Live updates that arrive while the run snapshot is being fetched are held
  // here and replayed in order on top of it, so none is lost or applied stale.
  restored: false,
  pending: [],
};

const els = {};

function $(id) {
  return document.getElementById(id);
}

function setText(el, value) {
  if (el) el.textContent = value;
}

/**
 * Text with <strong>…</strong> emphasis (the only markup the locales use),
 * built from DOM nodes rather than parsed as HTML.
 */
function setRichText(el, value) {
  if (!el) return;
  el.replaceChildren(...String(value).split(/(<strong>.*?<\/strong>)/).filter(Boolean).map((part) => {
    const bold = part.match(/^<strong>(.*)<\/strong>$/);
    if (!bold) return document.createTextNode(part);
    const strong = document.createElement('strong');
    strong.textContent = bold[1];
    return strong;
  }));
}

// Settings panel values kept per gallery (see defaults.js). Same defaults for
// every gallery; the fallback mirrors defaults.js in case it failed to load.
const GALLERY_SETTINGS = window.GALLERY_SETTINGS || {
  keys: ['rateLimit', 'skipDownloaded', 'preferPreview', 'gifAsVideo', 'expandGalleries', 'galleryPaginate', 'batchSize'],
  forGallery(stored, gallery) {
    const own = stored?.gallerySettings?.[gallery] || {};
    return Object.fromEntries(this.keys.map((k) => [k, own[k] ?? stored?.[k] ?? DEFAULT_SETTINGS[k]]));
  },
};

// Toolbar media filter, shared by every gallery (see defaults.js).
const MEDIA_FILTER = window.MEDIA_FILTER || {
  values: ['all', 'images', 'videos'],
  resolve: (stored) => (['all', 'images', 'videos'].includes(stored?.mediaFilter) ? stored.mediaFilter : 'all'),
};

async function loadSettings() {
  const defaults = {
    ...DEFAULT_SETTINGS,
    uiLang: detectBrowserLanguage(),
    maxDate: '',
  };
  const stored = await brw.storage.local.get([...Object.keys(defaults), 'gallerySettings', 'skipVideos']);
  state.settings = { ...defaults, ...stored };
  // The "Skip videos" checkbox of 1.1.1 became the toolbar media filter: a
  // ticked box for the selected gallery starts as "Only images".
  state.settings.mediaFilter = MEDIA_FILTER.resolve(stored);
  if (stored.mediaFilter !== state.settings.mediaFilter) {
    await brw.storage.local.set({ mediaFilter: state.settings.mediaFilter });
  }
  delete state.settings.skipVideos;
  if ('skipVideos' in stored) await brw.storage.local.remove('skipVideos');
  // Every gallery gets its own complete copy; values saved before settings
  // became per gallery seed all three, then the old shared keys are removed.
  state.settings.gallerySettings = Object.fromEntries(SUPPORTED_GALLERIES
    .map((g) => [g.key, GALLERY_SETTINGS.forGallery(stored, g.key)]));
  GALLERY_SETTINGS.keys.forEach((key) => delete state.settings[key]);
  const legacy = GALLERY_SETTINGS.keys.filter((key) => key in stored);
  if (legacy.length) {
    await brw.storage.local.set({ gallerySettings: state.settings.gallerySettings });
    await brw.storage.local.remove(legacy);
  }
  // Ensure every supported gallery has an { images, videos } path entry.
  if (!state.settings.galleryPaths) {
    state.settings.galleryPaths = {};
  }
  SUPPORTED_GALLERIES.forEach((g) => {
    const entry = state.settings.galleryPaths[g.key];
    if (!entry || typeof entry === 'string') {
      state.settings.galleryPaths[g.key] = {
        images: typeof entry === 'string' ? entry : 'PIC',
        videos: 'MOV',
      };
    } else if (!entry.images || !entry.videos) {
      state.settings.galleryPaths[g.key] = {
        images: entry.images || 'PIC',
        videos: entry.videos || 'MOV',
      };
    }
  });
}

async function saveSettings(updates) {
  state.settings = { ...state.settings, ...updates };
  await brw.storage.local.set(updates);
}

/** Settings panel values of the gallery currently selected. */
function currentGallerySettings() {
  return state.settings.gallerySettings[state.settings.gallery]
    || GALLERY_SETTINGS.forGallery({}, state.settings.gallery);
}

/** Save Settings panel values for the selected gallery only. */
async function saveGallerySettings(updates) {
  const gallery = state.settings.gallery;
  const gallerySettings = {
    ...state.settings.gallerySettings,
    [gallery]: { ...currentGallerySettings(), ...updates },
  };
  await saveSettings({ gallerySettings });
}

/** Show the selected gallery's values in the Settings panel. */
function renderGallerySettings() {
  const s = currentGallerySettings();
  $('rateLimit').value = s.rateLimit;
  $('skipDownloaded').checked = s.skipDownloaded !== false;
  $('preferPreview').checked = s.preferPreview === true;
  $('gifAsVideo').checked = s.gifAsVideo === true;
  $('expandGalleries').checked = s.expandGalleries === true;
  $('galleryPaginate').checked = s.galleryPaginate !== false;
  $('batchSize').value = s.batchSize ?? DEFAULT_SETTINGS.batchSize;
}

function applyTranslations() {
  const lang = state.settings.uiLang;
  document.title = t(lang, 'appTitle');

  $('maxDate').title = t(lang, 'maxDateLabel');
  setText($('downloadBtn'), t(lang, 'downloadBtn'));
  $('uiLangSelect').title = t(lang, 'uiLangLabel');
  $('gallerySelect').title = t(lang, 'galleryLabel');
  $('gallerySettingsBtn').title = t(lang, 'gallerySettingsLabel');
  $('themeToggle').title = t(lang, 'themeToggleLabel');
  setText($('calClear'), t(lang, 'calendarClear'));
  renderWeekdayHeader();

  // Owns #galleryPathsLabel and the per-kind rows, so their labels and
  // placeholders follow the language too.
  populateGalleryPaths();
  setText($('rateLimitLabel'), t(lang, 'rateLimitLabel'));
  setText($('skipDownloadedLabel'), t(lang, 'skipDownloadedLabel'));
  $('skipDownloadedLabel').title = t(lang, 'skipDownloadedTitle');
  setText($('preferPreviewLabel'), t(lang, 'preferPreviewLabel'));
  $('preferPreviewLabel').title = t(lang, 'preferPreviewTitle');
  setText($('gifAsVideoLabel'), t(lang, 'gifAsVideoLabel'));
  $('gifAsVideoLabel').title = t(lang, 'gifAsVideoTitle');
  $('mediaFilterSelect').title = t(lang, 'mediaFilterLabel');
  setText($('mediaFilterSelect').querySelector('option[value="all"]'), t(lang, 'mediaFilterAll'));
  setText($('mediaFilterSelect').querySelector('option[value="images"]'), t(lang, 'mediaFilterImages'));
  setText($('mediaFilterSelect').querySelector('option[value="videos"]'), t(lang, 'mediaFilterVideos'));
  setText($('expandGalleriesLabel'), t(lang, 'expandGalleriesLabel'));
  $('expandGalleriesLabel').title = t(lang, 'expandGalleriesTitle');
  setText($('galleryPaginateLabel'), t(lang, 'galleryPaginateLabel'));
  $('galleryPaginateLabel').title = t(lang, 'galleryPaginateTitle');
  setText($('batchSizeLabel'), t(lang, 'batchSizeLabel'));
  setText($('closeDownloadedTabsBtn'), t(lang, 'closeDownloadedTabsBtn'));
  setText($('resetLogBtn'), t(lang, 'resetLogBtn'));
  setText($('stopBtn'), t(lang, 'stopBtn'));
  setText($('noticeLabel'), t(lang, 'noticeLabel'));
  setText($('noticeText'), t(lang, 'noticeText'));

  setText($('summaryTotalLabel'), t(lang, 'summaryTotal'));
  setText($('summaryDownloadedLabel'), t(lang, 'summaryDownloaded'));
  setText($('summarySkippedLabel'), t(lang, 'summarySkipped'));
  setText($('summaryFailedLabel'), t(lang, 'summaryFailed'));

  setText($('filterAll'), t(lang, 'filterAll'));
  setText($('filterDownloaded'), t(lang, 'filterDownloaded'));
  setText($('filterSkipped'), t(lang, 'filterSkipped'));
  setText($('filterFailed'), t(lang, 'filterFailed'));

  if (!state.scanning) {
    setRichText($('welcomeText'), state.log.length === 0 ? t(lang, 'logEmptyHint') : '');
  }
}

function initUiLangSelect() {
  const select = $('uiLangSelect');
  select.innerHTML = '';
  LANGUAGES.forEach((lang) => {
    const option = document.createElement('option');
    option.value = lang.code;
    const flag = UI_FLAGS[lang.code] || '';
    option.textContent = `${flag} ${lang.code.toUpperCase()}`;
    option.selected = lang.code === state.settings.uiLang;
    select.appendChild(option);
  });
  select.addEventListener('change', async () => {
    await saveSettings({ uiLang: select.value });
    applyTranslations();
  });
}

function initGallerySelect() {
  const select = $('gallerySelect');
  select.innerHTML = '';
  SUPPORTED_GALLERIES.forEach((g) => {
    const option = document.createElement('option');
    option.value = g.key;
    option.textContent = g.label;
    select.appendChild(option);
  });

  const savedKey = state.settings.gallery;
  const validKey = SUPPORTED_GALLERIES.some((g) => g.key === savedKey) ? savedKey : SUPPORTED_GALLERIES[0]?.key;
  select.value = validKey;

  if (validKey !== savedKey) {
    state.settings.gallery = validKey;
    saveSettings({ gallery: validKey });
  }

  select.addEventListener('change', async () => {
    await saveSettings({ gallery: select.value });
    renderGallerySettings();
    applyTranslations();
  });
}

/** Toolbar choice of what to download, shared by every gallery (like the max date). */
function initMediaFilterSelect() {
  const select = $('mediaFilterSelect');
  select.value = MEDIA_FILTER.values.includes(state.settings.mediaFilter) ? state.settings.mediaFilter : 'all';
  select.addEventListener('change', () => saveSettings({ mediaFilter: select.value }));
}

function createPathInput(label, key, kind) {
  const selected = SUPPORTED_GALLERIES.find((g) => g.key === state.settings.gallery) || SUPPORTED_GALLERIES[0];
  const row = document.createElement('div');
  row.className = 'form-group site-row';

  const text = document.createElement('label');
  text.className = 'site-label';
  text.textContent = label;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'site-path';
  input.value = state.settings.galleryPaths[key]?.[kind] || '';
  input.placeholder = t(state.settings.uiLang, 'galleryPathPlaceholder') || 'Subfolder';
  input.title = t(state.settings.uiLang, 'galleryPathTitle') || 'Subfolder under Downloads';
  input.addEventListener('change', async () => {
    const entry = state.settings.galleryPaths[key] || { images: 'PIC', videos: 'MOV' };
    const galleryPaths = {
      ...state.settings.galleryPaths,
      [key]: { ...entry, [kind]: input.value.trim() },
    };
    state.settings.galleryPaths = galleryPaths;
    await saveSettings({ galleryPaths });
  });

  row.appendChild(text);
  row.appendChild(input);
  return row;
}

function populateGalleryPaths() {
  const container = $('sitesList');
  container.innerHTML = '';

  const selectedKey = state.settings.gallery;
  const selected = SUPPORTED_GALLERIES.find((g) => g.key === selectedKey) || SUPPORTED_GALLERIES[0];
  if (!selected) return;

  $('galleryPathsLabel').textContent = t(state.settings.uiLang, 'galleryPathsFor', selected.label);

  container.appendChild(createPathInput(
    t(state.settings.uiLang, 'galleryImagesPathLabel') || 'Images',
    selected.key,
    'images'
  ));
  container.appendChild(createPathInput(
    t(state.settings.uiLang, 'galleryVideosPathLabel') || 'Videos',
    selected.key,
    'videos'
  ));
}

function bindSettingsPanel() {
  const panel = $('gallerySettingsPanel');
  $('gallerySettingsBtn').addEventListener('click', () => {
    panel.hidden = !panel.hidden;
  });

  // valueAsNumber, not parseFloat(value): in a comma-decimal locale a typed
  // "2,5" leaves the input invalid, value reads back as "" and parseFloat
  // yields NaN — which used to save 0 and silently disable the delay entirely.
  // An unreadable entry now keeps the stored value instead.
  $('rateLimit').addEventListener('change', async () => {
    const input = $('rateLimit');
    const value = input.valueAsNumber;
    const next = Number.isFinite(value) && value >= 0 ? value : currentGallerySettings().rateLimit;
    input.value = next;
    await saveGallerySettings({ rateLimit: next });
  });

  // Each checkbox belongs to the gallery selected when it is changed.
  ['skipDownloaded', 'preferPreview', 'gifAsVideo', 'expandGalleries', 'galleryPaginate'].forEach((key) => {
    $(key).addEventListener('change', async () => {
      await saveGallerySettings({ [key]: $(key).checked });
    });
  });

  $('batchSize').addEventListener('change', async () => {
    const input = $('batchSize');
    const value = input.valueAsNumber;
    const next = Number.isFinite(value) && value >= 1 ? Math.min(100, Math.round(value)) : currentGallerySettings().batchSize;
    input.value = next;
    await saveGallerySettings({ batchSize: next });
  });
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Lucide "folder" (ISC), drawn in the button's text colour. */
function folderIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  const attrs = { viewBox: '0 0 24 24', width: '14', height: '14', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z');
  svg.appendChild(path);
  return svg;
}

/** Small magnifier that takes its colour from the surrounding text. */
function searchIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'log-search-icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16'
    + 'c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5'
    + 'S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z');
  svg.appendChild(path);
  return svg;
}

/** "steampunk truck" -> "Steampunk Truck" (the URL's + already decoded). */
function titleCase(text) {
  return String(text || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Clock time for an estimate. Same-day finishes show just the time; anything
 * later carries the date, since a large gallery can easily run overnight.
 */
function formatClock(ms, lang) {
  const when = new Date(ms);
  const sameDay = when.toDateString() === new Date().toDateString();
  return sameDay
    ? when.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
    : when.toLocaleString(lang, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}

/**
 * "Started 14:32 · ETA 16:05" for a gallery run, or the elapsed time once it
 * has finished. Returns '' for ordinary single-tab rows, which carry no timing.
 */
function formatTiming(entry) {
  if (!entry.startedAt) return '';
  const lang = state.settings.uiLang;
  const parts = [`${t(lang, 'startedLabel')} ${formatClock(entry.startedAt, lang)}`];
  if (entry.durationMs) {
    parts.push(`${t(lang, 'tookLabel')} ${formatDuration(entry.durationMs)}`);
  } else if (entry.etaAt) {
    parts.push(`${t(lang, 'etaLabel')} ${formatClock(entry.etaAt, lang)}`);
  } else {
    parts.push(`${t(lang, 'etaLabel')} …`);
  }
  return parts.join(' · ');
}

/**
 * Status label for one log row. A tab can hold several images, so the count
 * is appended in brackets: "Downloading (2/6)" while the tab is being worked
 * through, then "Downloaded (6)" for the images that actually landed.
 */
function formatStatus(entry) {
  const key = `status${entry.status.charAt(0).toUpperCase()}${entry.status.slice(1)}`;
  const label = t(state.settings.uiLang, key) || entry.status;
  if ((entry.status === 'downloading' || entry.status === 'scanning') && entry.total > 1) {
    return `${label} (${entry.count}/${entry.total})`;
  }
  // Got some (or none) of the items on the page: always "Partial (5/8)".
  if (entry.status === 'partial') {
    return `${label} (${entry.count || 0}/${entry.total || 0})`;
  }
  if (entry.count > 0) {
    return `${label} (${entry.count})`;
  }
  return label;
}

function renderLog() {
  const list = $('logList');
  list.innerHTML = '';

  let filtered = state.log;
  if (state.filter !== 'all') {
    filtered = state.log.filter((entry) => countedAs(entry) === state.filter);
  }

  if (filtered.length === 0) {
    if (!state.scanning) {
      $('welcomeText').style.display = '';
    }
    return;
  }
  $('welcomeText').style.display = 'none';

  // Same order as the tabs, left to right (stable for rows without a position).
  const position = (e) => (Number.isInteger(e.tabIndex) ? e.tabIndex : Number.MAX_SAFE_INTEGER);
  filtered = filtered.map((e, i) => ({ e, i }))
    .sort((a, b) => position(a.e) - position(b.e) || a.i - b.i).map((x) => x.e);
  const lang = state.settings.uiLang;

  filtered.forEach((entry) => {
    const row = document.createElement('div');
    row.className = 'log-row';

    const thumb = document.createElement('img');
    thumb.className = 'log-thumb';
    thumb.src = entry.thumbUrl || 'icons/icon-48.png';
    thumb.alt = '';

    const info = document.createElement('div');
    info.className = 'log-info';

    const title = document.createElement('div');
    title.className = 'log-title';
    const titleText = document.createElement('span');
    titleText.className = 'log-title-text';
    titleText.textContent = entry.title || entry.url || '—';
    // The title links back to the page: its tab comes to the front, or the
    // page reopens in a new tab if that tab was closed or moved on.
    if (/^https:\/\//.test(entry.url || '')) {
      titleText.classList.add('log-link');
      titleText.setAttribute('role', 'link');
      titleText.tabIndex = 0;
      titleText.title = entry.url;
      const open = (event) => {
        event.stopPropagation();
        brw.runtime.sendMessage({ command: 'open-link', tabId: entry.id, url: entry.url }).catch(() => {});
      };
      titleText.addEventListener('click', open);
      titleText.addEventListener('keydown', (event) => { if (event.key === 'Enter') open(event); });
    }
    title.appendChild(titleText);

    // Search runs carry their ?q= term, appended in brackets. It sits in the
    // title's own line so the card keeps its height, and is a separate node so
    // the gallery name truncates while the term stays fully readable.
    if (entry.searchQuery) {
      const term = document.createElement('span');
      term.className = 'log-search';
      term.title = `${t(state.settings.uiLang, 'searchTermLabel')}: ${entry.searchQuery}`;
      // "(" + magnifier + " Term)". An SVG rather than a glyph: ⌕ and friends
      // render tiny and faint at this size, and this one inherits currentColor.
      term.append('(', searchIcon(), ` ${titleCase(entry.searchQuery)})`);
      title.appendChild(term);
    }

    const filename = document.createElement('div');
    filename.className = 'log-filename';
    // A failed or skipped tab often has no file name; show why instead.
    const why = entry.status === 'error' || entry.status === 'skipped' ? (entry.message || entry.reason || '') : '';
    // Tab rows name the saved file; gallery rows (they carry a start time)
    // keep their summary line. The full list of names is the tooltip.
    const savedLine = entry.savedAs && !entry.startedAt
      ? (entry.savedCount > 1 ? t(lang, 'savedToMore', entry.savedAs, entry.savedCount - 1) : t(lang, 'savedTo', entry.savedAs))
      : '';
    // The text truncates with an ellipsis; the folder button right after it
    // stays visible.
    const filenameText = document.createElement('span');
    filenameText.className = 'log-filename-text';
    filenameText.textContent = savedLine || entry.filename || why;
    filename.appendChild(filenameText);
    // Saved rows: a folder button at the end of the file name reveals the
    // file in Finder / Explorer.
    if (entry.fileId) {
      const reveal = document.createElement('button');
      reveal.className = 'reveal-btn';
      reveal.title = t(lang, 'showFileTitle', entry.savedAs || '');
      reveal.appendChild(folderIcon());
      reveal.addEventListener('click', (event) => {
        event.stopPropagation();
        brw.runtime.sendMessage({ command: 'show-file', fileId: entry.fileId }).catch(() => {});
      });
      filename.appendChild(reveal);
    }
    if (savedLine && entry.filename) row.title = entry.filename;
    if (why) row.title = why;
    // A partial row stays short ("Partial (5/8)"); the explanation is a tooltip.
    if (entry.status === 'partial' && entry.message) row.title = entry.message;

    info.appendChild(title);
    info.appendChild(filename);

    const timing = formatTiming(entry);
    if (timing) {
      const line = document.createElement('div');
      line.className = 'log-timing';
      line.textContent = timing;
      info.appendChild(line);
    }

    const status = document.createElement('div');
    status.className = `log-status status-${entry.status}`;
    status.textContent = formatStatus(entry);

    row.appendChild(thumb);
    row.appendChild(info);
    row.appendChild(status);
    list.appendChild(row);
  });
}

/** Summary bucket of a row: a partial download is listed under Failed. */
function countedAs(entry) {
  return entry.status === 'partial' ? 'error' : entry.status;
}

function updateCounts() {
  const counts = { downloaded: 0, skipped: 0, error: 0 };
  state.log.forEach((e) => {
    const bucket = countedAs(e);
    if (counts[bucket] !== undefined) counts[bucket]++;
  });
  $('countTotal').textContent = state.log.length;
  $('countDownloaded').textContent = counts.downloaded;
  $('countSkipped').textContent = counts.skipped;
  $('countFailed').textContent = counts.error;
  updateCloseTabsButton();
}

function setScanning(scanning) {
  state.scanning = scanning;
  const statusText = $('statusText');
  // Stop is only meaningful mid-run; Download only outside one.
  $('downloadBtn').disabled = scanning;
  $('stopBtn').disabled = !scanning;
  // Clearing mid-run would be undone by the run's next update.
  $('resetLogBtn').disabled = scanning;
  if (scanning) {
    statusText.style.display = '';
    statusText.textContent = t(state.settings.uiLang, 'statusScanning');
    $('welcomeText').style.display = 'none';
    startWatchdog();
  } else {
    stopWatchdog();
    statusText.style.display = 'none';
    if (state.log.length === 0) {
      $('welcomeText').style.display = '';
    }
  }
}

function bindStop() {
  $('stopBtn').addEventListener('click', async () => {
    $('stopBtn').disabled = true;   // one press is enough; the run winds down
    try {
      await brw.runtime.sendMessage({ command: 'stop-scan' });
    } catch (error) {
      console.error('Failed to stop scan:', error);
    }
  });
}

function bindDownload() {
  $('downloadBtn').addEventListener('click', async () => {
    state.log = [];
    updateCounts();
    renderLog();
    setScanning(true);
    try {
      const reply = await brw.runtime.sendMessage({ command: 'scan-all-tabs' });
      // A run is already going (started from another panel or window): show
      // that one rather than an empty list.
      if (reply?.status === 'busy') await restoreRunState();
    } catch (error) {
      console.error('Failed to start scan:', error);
    }
  });

  // Progress comes only from the background, never from a content script.
  brw.runtime.onMessage.addListener((message, sender) => {
    if (!message?.type || sender?.id !== brw.runtime.id || sender.tab) return;
    if (!state.restored) {
      state.pending.push(message);
      return;
    }
    handleBackgroundMessage(message);
  });
}

function handleBackgroundMessage(message) {
  // Any traffic from the background counts as proof of life.
  noteBackgroundAlive();
  if (message.type === 'download-heartbeat') return;
  if (message.type === 'download-complete') {
    setScanning(false);
    updateCounts();
    renderLog();
    return;
  }
  if (message.type === 'download-progress' && message.item) {
    if (message.item.status === 'scanning' && message.item.count) {
      const seen = message.item.total
        ? `${message.item.count}/${message.item.total}`
        : `${message.item.count}`;
      $('statusText').textContent = `${t(state.settings.uiLang, 'statusScanning')} (${seen})`;
    }
    const existing = state.log.find((entry) => entry.id === message.item.id);
    if (existing) {
      Object.assign(existing, message.item);
    } else {
      state.log.push(message.item);
    }
    updateCounts();
    renderLog();
  }
}

/**
 * Redraw the run the background is holding. The panel may have been closed
 * (a popup closes as soon as it loses focus) while the run carried on.
 */
async function restoreRunState() {
  state.restored = false;
  try {
    const snapshot = await brw.runtime.sendMessage({ command: 'get-run-state' });
    if (snapshot) {
      state.log = Array.isArray(snapshot.rows) ? snapshot.rows : [];
      setScanning(snapshot.running === true);
    }
  } catch (error) {
    console.warn('Could not restore the current run:', error);
  }
  state.restored = true;
  state.pending.splice(0).forEach(handleBackgroundMessage);
  updateCounts();
  renderLog();
}

/*
 * The background can be unloaded mid-run by the browser. It heartbeats every
 * 20s while working, so silence for much longer than that means the run is
 * gone and the sidebar would otherwise show progress forever.
 */
const BACKGROUND_SILENCE_MS = 90000;
let lastBackgroundSignal = 0;
let watchdogTimer = null;

function noteBackgroundAlive() {
  lastBackgroundSignal = Date.now();
}

function startWatchdog() {
  stopWatchdog();
  noteBackgroundAlive();
  watchdogTimer = setInterval(() => {
    if (!state.scanning) return;
    if (Date.now() - lastBackgroundSignal < BACKGROUND_SILENCE_MS) return;
    const seconds = Math.round((Date.now() - lastBackgroundSignal) / 1000);
    console.warn(`[Sidebar] No signal from the background for ${seconds}s.`);
    $('statusText').textContent = t(state.settings.uiLang, 'statusStalled');
  }, 15000);
}

function stopWatchdog() {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

function bindFilters() {
  $('filterChips').addEventListener('click', (e) => {
    if (!e.target.classList.contains('chip')) return;
    state.filter = e.target.dataset.filter;
    document.querySelectorAll('.chip').forEach((btn) => btn.classList.remove('active'));
    e.target.classList.add('active');
    renderLog();
  });
}

function updateCloseTabsButton() {
  const hasDownloaded = state.log.some((entry) => entry.status === 'downloaded' && !entry.closed);
  // Reset shares the bar and stays usable, so only enablement changes here.
  const btn = $('closeDownloadedTabsBtn');
  if (btn) btn.disabled = !hasDownloaded;
}

async function resetLog() {
  if (state.scanning) return;
  // The background's stored copy goes first, or reopening the panel would
  // bring the list back. Settings are not touched.
  try {
    const reply = await brw.runtime.sendMessage({ command: 'reset-log' });
    // A run started from another panel meanwhile: show it instead.
    if (reply?.status === 'busy') {
      await restoreRunState();
      return;
    }
  } catch (error) {
    console.warn('Could not clear the stored log:', error);
  }
  state.log = [];
  state.pending = [];
  updateCounts();
  renderLog();
  $('welcomeText').style.display = '';
  $('statusText').textContent = '';
  $('statusText').style.display = 'none';
}

function bindResetLog() {
  $('resetLogBtn').addEventListener('click', resetLog);
}

async function closeDownloadedTabs() {
  try {
    // The background closes them and marks its rows, so the "closed" state
    // survives the panel being closed and reopened.
    const reply = await brw.runtime.sendMessage({ command: 'close-downloaded-tabs' });
    if (reply?.status !== 'closed') throw new Error(reply?.message || 'no reply');
    const ids = reply.ids || [];
    if (!ids.length) {
      updateCloseTabsButton();
      return;
    }
    state.log.forEach((entry) => {
      if (ids.includes(entry.id)) entry.closed = true;
    });
    $('statusText').textContent = t(state.settings.uiLang, 'closeDownloadedTabsDone') || 'Downloaded tabs closed.';
    $('statusText').style.display = '';
    updateCloseTabsButton();
  } catch (error) {
    console.error('Failed to close downloaded tabs:', error);
    $('statusText').textContent = t(state.settings.uiLang, 'closeDownloadedTabsError') || 'Could not close some tabs.';
    $('statusText').style.display = '';
  }
}

function bindCloseDownloadedTabs() {
  $('closeDownloadedTabsBtn').addEventListener('click', closeDownloadedTabs);
}

function formatDateDisplay(ymd) {
  if (!ymd) return '';
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}/${y}`;
}

function getYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function updateDatePickerInput() {
  const input = $('maxDate');
  if (!input) return;
  input.value = formatDateDisplay(state.settings.maxDate || '');
}

/**
 * Weekday initials for the calendar header, Monday-first, taken from the
 * selected interface language rather than a hard-coded English list.
 */
function renderWeekdayHeader() {
  const container = $('calWeekdays');
  if (!container) return;
  container.innerHTML = '';
  // 2024-01-01 was a Monday, so this walks Mon..Sun.
  for (let i = 0; i < 7; i++) {
    const cell = document.createElement('span');
    cell.textContent = new Date(2024, 0, 1 + i)
      .toLocaleDateString(state.settings.uiLang, { weekday: 'short' });
    container.appendChild(cell);
  }
}

function renderCalendar() {
  const view = state.pickerView;
  const year = view.getFullYear();
  const month = view.getMonth();
  const monthName = new Date(year, month, 1).toLocaleString(state.settings.uiLang, { month: 'long' });
  $('calMonthYear').textContent = `${monthName} ${year}`;

  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevDays = new Date(year, month, 0).getDate();
  const startOffset = (firstDay + 6) % 7;
  const selected = state.settings.maxDate;
  const container = $('calDays');
  container.innerHTML = '';

  for (let i = 0; i < startOffset; i++) {
    const cell = document.createElement('div');
    cell.className = 'calendar-day other-month';
    cell.textContent = prevDays - startOffset + i + 1;
    container.appendChild(cell);
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const cell = document.createElement('div');
    cell.className = 'calendar-day';
    cell.textContent = d;
    const dayIndex = (startOffset + d - 1) % 7;
    if (dayIndex === 5 || dayIndex === 6) {
      cell.classList.add('weekend');
    }
    const ymd = getYmd(new Date(year, month, d));
    if (selected === ymd) {
      cell.classList.add('selected');
    }
    cell.addEventListener('click', () => {
      state.settings.maxDate = ymd;
      saveSettings({ maxDate: ymd });
      updateDatePickerInput();
      $('maxDateCalendar').hidden = true;
    });
    container.appendChild(cell);
  }

  const totalCells = startOffset + daysInMonth;
  const trailing = (7 - (totalCells % 7)) % 7;
  for (let i = 1; i <= trailing; i++) {
    const cell = document.createElement('div');
    cell.className = 'calendar-day other-month';
    cell.textContent = i;
    container.appendChild(cell);
  }
}

function initDatePicker() {
  updateDatePickerInput();
  if (state.settings.maxDate) {
    state.pickerView = new Date(state.settings.maxDate + 'T00:00:00');
  }

  $('maxDate').addEventListener('click', () => {
    const cal = $('maxDateCalendar');
    cal.hidden = !cal.hidden;
    if (!cal.hidden) renderCalendar();
  });

  $('calPrev').addEventListener('click', () => {
    state.pickerView = new Date(state.pickerView.getFullYear(), state.pickerView.getMonth() - 1, 1);
    renderCalendar();
  });

  $('calNext').addEventListener('click', () => {
    state.pickerView = new Date(state.pickerView.getFullYear(), state.pickerView.getMonth() + 1, 1);
    renderCalendar();
  });

  $('calClear').addEventListener('click', () => {
    state.settings.maxDate = '';
    saveSettings({ maxDate: '' });
    updateDatePickerInput();
    $('maxDateCalendar').hidden = true;
  });

  document.addEventListener('click', (e) => {
    if (!$('maxDatePicker').contains(e.target)) {
      $('maxDateCalendar').hidden = true;
    }
  });
}

function applyLoadedSettings() {
  updateDatePickerInput();
  initUiLangSelect();
  initGallerySelect();
  initMediaFilterSelect();
  renderGallerySettings();
  applyTranslations();
}

document.addEventListener('DOMContentLoaded', async () => {
  els.uiLangSelect = $('uiLangSelect');
  els.gallerySelect = $('gallerySelect');
  els.maxDate = $('maxDate');
  els.downloadBtn = $('downloadBtn');
  els.gallerySettingsBtn = $('gallerySettingsBtn');
  els.gallerySettingsPanel = $('gallerySettingsPanel');
  els.rateLimit = $('rateLimit');
  els.sitesList = $('sitesList');
  els.logList = $('logList');
  els.welcomeText = $('welcomeText');
  els.statusText = $('statusText');
  els.actionsBar = $('actionsBar');
  els.closeDownloadedTabsBtn = $('closeDownloadedTabsBtn');
  els.resetLogBtn = $('resetLogBtn');

  await loadSettings();
  bindSettingsPanel();
  bindDownload();
  bindFilters();
  bindStop();
  bindCloseDownloadedTabs();
  bindResetLog();
  initDatePicker();
  applyLoadedSettings();
  await restoreRunState();
});
