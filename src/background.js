// background.js
// Main background script for the extension

// In Chrome service workers defaults.js must be loaded explicitly.
// In Firefox background scripts it is loaded before this file by the manifest.
if (typeof importScripts === 'function') {
  importScripts('defaults.js', 'naming.js', 'galleries.js', 'galleries/artstation.js', 'galleries/deviantart.js', 'galleries/pinterest.js');
}

/**
 * Pauses execution for a random amount of time to avoid overwhelming servers.
 * @param {number} minSeconds The minimum seconds to wait.
 * @param {number} maxSeconds The maximum seconds to wait.
 * @returns {Promise<void>}
 */
function delay(minSeconds, maxSeconds) {
  const ms = (Math.random() * (maxSeconds - minSeconds) + minSeconds) * 1000;
  console.log(`[Download] Waiting for ${Math.round(ms / 1000)}s...`);
  return new Promise(resolve => setTimeout(resolve, ms));
}
// Responsible for scanning tabs, downloading images, and closing tabs if needed
// Beginner-friendly documentation included



// For development: use chrome.storage.local instead of chrome.storage.sync
// TODO: Switch back to chrome.storage.sync for production/cross-device sync

// Listen for extension startup or tab updates
chrome.runtime.onInstalled.addListener(() => {
  console.log('Extension installed and background script running.');
});

/*
 * Firefox MV3 background scripts are event pages and Chrome's are service
 * workers: both are unloaded once they look idle, and a run that spends most
 * of its time inside setTimeout looks exactly like that. Losing the page
 * mid-run leaves the sidebar waiting on progress that will never arrive.
 * Touching an extension API on a timer resets that idle countdown, and the
 * heartbeat doubles as proof-of-life for the sidebar's watchdog.
 */
const KEEPALIVE_MS = 20000;
let keepAliveTimer = null;

function startKeepAlive() {
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
    } catch (error) { /* API shape differs; the call itself is what matters */ }
    broadcast('download-heartbeat');
  }, KEEPALIVE_MS);
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// State for the run in progress, so the sidebar can stop it. The harvest lives
// in a content script, so cancelling means telling that tab to stop too.
const runState = { cancelled: false, harvestTabId: null };

function isCancelled() {
  return runState.cancelled;
}

function cancelRun() {
  if (runState.cancelled) return;
  runState.cancelled = true;
  console.log('[Download] Stop requested.');
  if (runState.harvestTabId != null) {
    try {
      chrome.tabs.sendMessage(runState.harvestTabId, { command: 'cancel-harvest' }).catch(() => {});
    } catch (error) { /* tab gone */ }
  }
}

/*
 * Run log. The panel (sidebar, side panel or toolbar popup) can be closed and
 * reopened at any time - a popup closes as soon as it loses focus - while the
 * run carries on here. So the background owns the log rows and the running
 * flag, and a panel asks for them when it opens. They are mirrored to
 * storage.session because Chrome and Opera unload an idle background:
 * session storage is held in memory only, survives that, and is cleared when
 * the browser closes.
 */
const RUN_LOG_KEY = 'runLog';
const RUN_LOG_SAVE_MS = 1000;
const RUN_LOG_FINAL = new Set(['downloaded', 'skipped', 'error']);
const runLog = { rows: [], running: false, startedAt: null };
let runLogSaveTimer = null;

function sessionStore() {
  return (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) || null;
}

// A freshly started background has no run in flight, so a stored running flag
// belongs to a run the browser stopped by unloading us: keep its rows, but
// report it as finished.
const runLogLoaded = (async () => {
  try {
    const store = sessionStore();
    const stored = store && (await store.get(RUN_LOG_KEY))[RUN_LOG_KEY];
    if (stored && !runLog.running && !runLog.rows.length) {
      runLog.rows = Array.isArray(stored.rows) ? stored.rows : [];
      runLog.startedAt = stored.startedAt || null;
    }
  } catch (error) {
    console.warn('[RunLog] Could not restore:', error.message);
  }
})();

function saveRunLog(immediate = false) {
  const store = sessionStore();
  if (!store) return;
  clearTimeout(runLogSaveTimer);
  const write = () => {
    runLogSaveTimer = null;
    store.set({ [RUN_LOG_KEY]: runLog }).catch((error) => console.warn('[RunLog] Could not save:', error.message));
  };
  if (immediate) write();
  else runLogSaveTimer = setTimeout(write, RUN_LOG_SAVE_MS);
}

/** Insert or update a row by tab id; a row's `closed` mark survives updates. */
function recordRow(item) {
  if (!item || item.id == null) return;
  const row = runLog.rows.find((entry) => entry.id === item.id);
  if (row) Object.assign(row, item);
  else runLog.rows.push({ ...item });
  saveRunLog(RUN_LOG_FINAL.has(item.status));
}

function setRunning(running) {
  runLog.running = running;
  if (running) {
    runLog.rows = [];
    runLog.startedAt = Date.now();
  }
  saveRunLog(true);
}

// Broadcast progress/state messages to any open sidebar views.
function broadcast(type, item = {}) {
  if (type === 'download-progress') recordRow(item);
  try {
    chrome.runtime.sendMessage({ type, item }).catch(() => {
      // No receiving sidebar open; ignore.
    });
  } catch (e) {
    // Extension context invalidated, etc.
  }
}

// Earlier versions wrote run timestamps to permanent storage that nothing read;
// remove them from existing installs. Only settings belong in storage.local.
try {
  chrome.storage.local.remove(['downloadInProgress', 'lastDownloadComplete']);
} catch (error) { /* storage unavailable; nothing to clean */ }

function waitForDownloadComplete(downloadId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    let timer = null;

    function cleanup() {
      if (resolved) return;
      resolved = true;
      if (timer) clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(listener);
    }

    function listener(delta) {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === 'complete') {
        cleanup();
        resolve();
      }
      if (delta.error?.current) {
        cleanup();
        reject(new Error(delta.error.current));
      }
    }

    chrome.downloads.onChanged.addListener(listener);
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('Download completion timeout'));
    }, timeoutMs);
  });
}

function sanitizeSubfolder(subfolder) {
  if (!subfolder) return '';
  return subfolder
    .trim()
    .replace(/^[\\/]+|[\\/]+$/g, '')
    .replace(/[<>:"|?*\x00-\x1f]/g, '')
    .replace(/\.{2,}[/\\]?/g, '')
    .replace(/\s+/g, '_');
}

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'mkv']);

function normalizeExtension(ext) {
  if (!ext) return '';
  const lower = ext.toLowerCase();
  if (lower === 'jpeg') return 'jpg';
  if (lower === 'pjpeg' || lower === 'pjp') return 'jpg';
  if (lower === 'tif') return 'tiff';
  return lower;
}

/**
 * A file counts as a video by its extension; with the gallery's "Save GIF to
 * videos folder" option on, a .gif does too, for both the folder and the
 * toolbar media filter.
 */
function isVideoFilename(filename, gifAsVideo = false) {
  const ext = normalizeExtension(String(filename || '').split('.').pop());
  return VIDEO_EXTENSIONS.has(ext) || (gifAsVideo && ext === 'gif');
}

/**
 * Drop the media kinds the toolbar filter switched off ("Only images" /
 * "Only videos"). Filtering here rather than in the parsers keeps it one rule
 * for every gallery, and the dropped count is reported as skipped rather than
 * vanishing silently. `kinds`: { skipImages, skipVideos, gifAsVideo }.
 */
function filterKinds(images, kinds = {}) {
  const { skipImages = false, skipVideos = false, gifAsVideo = false } = kinds || {};
  if (!skipImages && !skipVideos) return { keep: images, dropped: 0 };
  const keep = images.filter((image) => (isVideoFilename(image.filename, gifAsVideo) ? !skipVideos : !skipImages));
  return { keep, dropped: images.length - keep.length };
}

/** Row reason for files the media filter dropped. */
function filteredReason(kinds) {
  return kinds && kinds.skipImages ? 'images' : 'videos';
}

function pickSubfolder(filename, galleryPath, gifAsVideo = false) {
  if (isVideoFilename(filename, gifAsVideo)) {
    return galleryPath?.videos || 'MOV';
  }
  return galleryPath?.images || 'PIC';
}

function buildFilename(filename, subfolder) {
  const clean = sanitizeSubfolder(subfolder);
  if (!clean) return filename;
  return `${clean}/${filename}`;
}

// Extensions a saved file may end with. Anything else gets .jpg appended, so a
// name taken from a page can never produce an executable or an HTML/SVG file.
const MEDIA_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'tiff', 'heic', 'heif', 'jfif',
  'mp4', 'webm', 'mov', 'mkv', 'm4v']);

/** One plain file name: no folders, no control or reserved characters, a media extension. */
function safeMediaFilename(filename) {
  let name = String(filename || '')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[. ]+$/, '')
    .slice(-180);
  if (!name) name = `${Date.now()}`;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return MEDIA_EXTENSIONS.has(ext) ? name : `${name}.jpg`;
}

/** Registered gallery ('pinterest.com', ...) a tab or page URL belongs to, or null. */
function galleryDomainOf(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname;
    return typeof findGalleryDomain === 'function' ? findGalleryDomain(host) : null;
  } catch (error) {
    return null;
  }
}

/** https page on the gallery's own site (deviation pages fetched for a gallery). */
function isGalleryPageUrl(rawUrl, galleryDomain) {
  try {
    return new URL(rawUrl).protocol === 'https:' && !!galleryDomain && galleryDomainOf(rawUrl) === galleryDomain;
  } catch (error) {
    return false;
  }
}

/** Thumbnails shown in the panel: only media from a supported gallery. */
function safeThumbUrl(url) {
  return url && typeof isAllowedMediaUrl === 'function' && isAllowedMediaUrl(url) ? url : '';
}

const BLOCKED_URL_MESSAGE = 'blocked: not a gallery media URL';

// Files this run has already written, by "<folder>/<file>". With "Skip
// downloaded" off an existing file is overwritten, but never one this run
// saved itself: two different files that happen to share a name (e.g. the same
// upload name in two ArtStation projects) must both be kept.
const runFiles = new Set();

// Download a single image into the configured folder.
// `skipDownloaded` on: a file already in the browser's download history is
// skipped, and a name clash on disk gets a numbered copy ("name (1).jpg").
// `skipDownloaded` off: the file is downloaded again and replaces the copy on
// disk (conflictAction 'overwrite'), except for names this run already used.
// `galleryDomain` is the gallery of the tab the URL came from; the URL must be
// https on that gallery's media hosts, otherwise nothing is requested at all.
// Success and duplicate results carry the download id and the path relative
// to Downloads, so the panel can show the file.
async function downloadImage(imageUrl, rawFilename, targetFolderArg, skipDownloaded, galleryDomain) {
  try {
    if (!imageUrl) {
      return { status: 'error', message: 'No image URL provided' };
    }
    if (!galleryDomain || typeof isAllowedMediaUrl !== 'function' || !isAllowedMediaUrl(imageUrl, galleryDomain)) {
      console.warn(`[Download] Blocked non-gallery media URL for ${galleryDomain || 'unknown gallery'}: ${String(imageUrl).slice(0, 200)}`);
      return { status: 'error', message: BLOCKED_URL_MESSAGE };
    }

    const filename = safeMediaFilename(rawFilename);
    const targetFolder = sanitizeSubfolder(targetFolderArg);
    const fullFilename = buildFilename(filename, targetFolder);

    if (skipDownloaded) {
      // Duplicate check based on browser download history.
      const existingDownloads = await chrome.downloads.search({ query: [filename], state: 'complete' });
      const targetSuffix = targetFolder ? `/${targetFolder}/${filename}` : `/${filename}`;
      const existing = existingDownloads.find(item => item.filename && item.filename.endsWith(targetSuffix));

      if (existing) {
        console.log(`[Download] Skipping duplicate: ${filename} (already exists).`);
        return { status: 'skipped', reason: 'duplicate', downloadId: existing.id || 0, path: fullFilename };
      }
    }

    const conflictAction = !skipDownloaded && !runFiles.has(fullFilename) ? 'overwrite' : 'uniquify';
    const downloadId = await withTimeout(chrome.downloads.download({
      url: imageUrl,
      filename: fullFilename,
      conflictAction,
      saveAs: false
    }), 60000, `starting download of ${filename}`);

    if (!downloadId) {
      return { status: 'error', message: 'Download was cancelled or blocked by the browser' };
    }
    runFiles.add(fullFilename);

    console.log(`[Download] Download started. Download ID: ${downloadId}, filename: ${fullFilename} (${conflictAction})`);

    return { status: 'success', downloadId, path: fullFilename };
  } catch (error) {
    console.error(`[Download] Error downloading ${rawFilename}: ${error.message}`);
    return { status: 'error', message: error.message };
  }
}

/** The last file a row saved (or found already saved), for the panel's folder button. */
function noteSavedFile(saved, result) {
  if (!result || !result.path || !result.downloadId) return;
  saved.fileId = result.downloadId;
  saved.savedAs = result.path;
  saved.count++;
}

/* -------------------------------------------------------------------------
   Adaptive rate-limit throttle

   DeviantArt applies adaptive rate limiting with no published ceiling, and
   their docs warn that continuing to request at a fixed rate while limited
   "will take much longer to get back to a state where your requests are not
   limited". So every rate-limit signal does two things: pause the run for a
   growing cooldown, and lengthen the inter-download delay (0.5 -> 1.0 -> 1.5).

   After a long clean streak the delay eases back one step at a time, so a
   single early hit does not slow a 10,000-image gallery for hours. Everything
   returns to the configured value once the gallery finishes.
   ------------------------------------------------------------------------- */

const RATE_LIMIT_STEP = 0.5;      // seconds added to the delay per escalation
const RATE_LIMIT_MAX_LEVEL = 10;  // ceiling, so the delay cannot run away
const RATE_LIMIT_RECOVERY = 50;   // clean downloads before easing back a step
const RATE_LIMIT_MAX_COOLDOWN = 300; // seconds; matches the usual CloudFront block
const CLOUDFRONT_BLOCK_COOLDOWN = 120; // seconds; first wait after a 403 block
// Give up rather than grind: DeviantArt warn that requesting at a fixed rate
// while limited "will take much longer to get back" to normal, so once the
// block is clearly sustained the only useful move is to stop and let it lapse.
const RATE_LIMIT_ABORT_STREAK = 5;

// chrome.downloads interrupt reasons that mean the image host pushed back.
// These come from the wixmp CDN rather than deviantart.com itself.
const RATE_LIMIT_DOWNLOAD_ERRORS = new Set(['SERVER_FORBIDDEN', 'SERVER_FAILED']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createThrottle(baseSeconds) {
  const base = Math.max(0, Number(baseSeconds) || 0);
  return { base, delaySeconds: base, level: 0, streak: 0, hits: 0 };
}

/**
 * Escalate one step and report how long to wait before trying again.
 * `minCooldown` raises the floor for heavier signals: a CloudFront 403 block
 * is not a gentle "slow down" like a 429, and is conventionally waited out for
 * minutes rather than seconds.
 */
function throttleHit(throttle, reason, minCooldown = 0) {
  throttle.hits++;
  throttle.streak = 0;
  if (throttle.level < RATE_LIMIT_MAX_LEVEL) throttle.level++;
  throttle.delaySeconds = throttle.base + RATE_LIMIT_STEP * throttle.level;
  const cooldown = Math.min(RATE_LIMIT_MAX_COOLDOWN,
    Math.max(minCooldown, 5 * Math.pow(2, throttle.level - 1)));
  console.warn(`[Download] Rate limited (${reason}). Level ${throttle.level}: `
    + `delay ${throttle.delaySeconds}s, cooling down ${cooldown}s`);
  return cooldown * 1000;
}

/** Cooldown for the current level, without escalating again. */
function throttleCooldownMs(throttle, minCooldown = 0) {
  const level = Math.max(1, throttle.level);
  return Math.min(RATE_LIMIT_MAX_COOLDOWN, Math.max(minCooldown, 5 * Math.pow(2, level - 1))) * 1000;
}

function throttleSuccess(throttle) {
  if (throttle.level === 0) return;
  throttle.streak++;
  if (throttle.streak >= RATE_LIMIT_RECOVERY) {
    throttle.streak = 0;
    throttle.level--;
    throttle.delaySeconds = throttle.base + RATE_LIMIT_STEP * throttle.level;
    console.log(`[Download] Recovered a step: delay now ${throttle.delaySeconds}s`);
  }
}

function throttleReset(throttle) {
  if (throttle.level) console.log(`[Download] Throttle reset to ${throttle.base}s`);
  throttle.level = 0;
  throttle.streak = 0;
  throttle.delaySeconds = throttle.base;
}

/**
 * Fetch a deviation page, backing off on the codes DeviantArt uses to push
 * back: 429 (adaptive rate limit) and 403 (CloudFront "Request blocked").
 * Plain network errors get one cheap retry without escalating the throttle.
 */
// A hung connection must never stall the run: the batch is awaited with
// Promise.all, so one socket that never answers would block every other page
// in it indefinitely. fetch() has no built-in timeout, hence the abort.
const FETCH_TIMEOUT_MS = 30000;

async function fetchWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { credentials: 'include', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Run a promise with a hard ceiling, so no single step can wedge the queue. */
function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs / 1000}s`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function fetchDeviationPage(url, throttle, maxAttempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetchWithTimeout(url);
      if (response.status === 429 || response.status === 403) {
        if (attempt >= maxAttempts) return { url, error: `HTTP ${response.status} (rate limited)` };
        // 403 here is CloudFront's "Request blocked", which also hits ordinary
        // browsing; back off for minutes, not seconds.
        const floor = response.status === 403 ? CLOUDFRONT_BLOCK_COOLDOWN : 0;
        await sleep(throttleHit(throttle, `HTTP ${response.status}`, floor));
        continue;
      }
      if (!response.ok) return { url, error: `HTTP ${response.status}` };
      const html = await withTimeout(response.text(), FETCH_TIMEOUT_MS, 'reading body');
      throttleSuccess(throttle);
      return { url, html };
    } catch (error) {
      const reason = error.name === 'AbortError' ? `no response in ${FETCH_TIMEOUT_MS / 1000}s` : error.message;
      console.warn(`[Download] Fetch attempt ${attempt}/${maxAttempts} failed for ${url}: ${reason}`);
      if (attempt >= maxAttempts) return { url, error: reason };
      await sleep(1000);
    }
  }
}

/**
 * Watch download interrupts for the duration of a run. The image host answers
 * through chrome.downloads rather than fetch, so its push-back only shows up
 * here. Non-blocking: it feeds the throttle without stalling the queue.
 */
function watchDownloadErrors(throttle) {
  const listener = (delta) => {
    const reason = delta.error?.current;
    if (reason && RATE_LIMIT_DOWNLOAD_ERRORS.has(reason)) {
      throttleHit(throttle, `download ${reason}`);
    }
  };
  chrome.downloads.onChanged.addListener(listener);
  return () => chrome.downloads.onChanged.removeListener(listener);
}

// A large video may legitimately take a while; past this we stop waiting and
// move on, but the download itself keeps going.
const DOWNLOAD_SETTLE_TIMEOUT_MS = 120000;
const DOWNLOAD_MAX_ATTEMPTS = 3;

/** Resolve once a download completes or is interrupted. */
function waitForDownload(downloadId, timeoutMs = DOWNLOAD_SETTLE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (state, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(listener);
      resolve({ state, error });
    };
    const listener = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === 'complete') finish('complete');
      else if (delta.state.current === 'interrupted') finish('interrupted', delta.error?.current);
    };
    timer = setTimeout(() => finish('timeout'), timeoutMs);
    chrome.downloads.onChanged.addListener(listener);
    // It may have settled before the listener was attached.
    Promise.resolve().then(() => chrome.downloads.search({ id: downloadId })).then((items) => {
      const item = items && items[0];
      if (item?.state === 'complete') finish('complete');
      else if (item?.state === 'interrupted') finish('interrupted', item.error);
    }).catch(() => {});
  });
}

/**
 * Download one file and wait for it to land. A server or network interrupt is
 * the image host pushing back, so it cools down, slows the run and retries;
 * after DOWNLOAD_MAX_ATTEMPTS it reports 'blocked'.
 */
async function downloadAndSettle(image, targetFolder, skipDownloaded, throttle, galleryDomain) {
  for (let attempt = 1; ; attempt++) {
    const result = await downloadImage(image.imageUrl, image.filename, targetFolder, skipDownloaded, galleryDomain);
    if (result.status !== 'success') return result;
    const settled = await waitForDownload(result.downloadId);
    if (settled.state !== 'interrupted') return result;
    // An interrupted file was not written: its retry may take the same name.
    runFiles.delete(result.path);
    const reason = settled.error || 'UNKNOWN';
    if (!/^(SERVER|NETWORK)_/.test(reason)) return { status: 'error', message: `download ${reason}` };
    // watchDownloadErrors has already escalated for these two.
    if (!RATE_LIMIT_DOWNLOAD_ERRORS.has(reason)) throttleHit(throttle, `download ${reason}`);
    if (attempt >= DOWNLOAD_MAX_ATTEMPTS || isCancelled()) {
      return { status: 'blocked', message: `download ${reason}` };
    }
    const wait = throttleCooldownMs(throttle);
    console.warn(`[Download] ${image.filename} interrupted (${reason}); retry ${attempt + 1}/`
      + `${DOWNLOAD_MAX_ATTEMPTS} in ${wait / 1000}s`);
    await sleep(wait);
  }
}

// Tooltip of a "Partial (x/y)" row; the row itself stays short.
const PARTIAL_MESSAGE = 'Some items are videos embedded from other sites (e.g. YouTube) and cannot be downloaded.';

function logItem(tab, status, extra = {}) {
  return {
    id: tab.id,
    url: tab.url,
    title: extra.title || tab.title || tab.url,
    filename: extra.filename || '',
    thumbUrl: safeThumbUrl(extra.thumbUrl),
    status,
    // Images in this tab with the reported status, and how many were found in
    // total. The sidebar renders these as "Downloaded (6)" / "Downloading (2/6)".
    count: extra.count || 0,
    total: extra.total || 0,
    // Gallery runs only: epoch ms, formatted in the sidebar so the estimate
    // follows the interface language rather than the worker's locale.
    // Search-result runs only: the ?q= term, shown as a chip on the card.
    searchQuery: extra.searchQuery || '',
    startedAt: extra.startedAt || 0,
    etaAt: extra.etaAt || 0,
    durationMs: extra.durationMs || 0,
    reason: extra.reason || '',
    message: extra.message || '',
    // Row order follows the tab strip (left to right).
    tabIndex: Number.isInteger(tab.index) ? tab.index : null,
    // The last file this row saved, or found already saved: its downloads id
    // (for "show in folder") and its path relative to Downloads, and how many.
    fileId: extra.fileId || 0,
    savedAs: extra.savedAs || '',
    savedCount: extra.savedCount || 0,
    timestamp: Date.now(),
  };
}

/*
 * Early stop for date-filtered gallery runs.
 *
 * A newest-first listing is ordered by publish date, so once a deviation is
 * older than the cutoff every later one is older still and there is nothing
 * left worth fetching. The grace day guards the boundary: DeviantArt's dates
 * are day-resolution and timezone-shifted, so stopping the instant we cross
 * maxDate could clip an item published the same day.
 *
 * Two conditions must both hold, because stopping early on a wrongly-ordered
 * list would silently miss artwork: the page must report newest-first, AND the
 * dates seen so far must actually have been non-increasing.
 */
const EARLY_STOP_GRACE_DAYS = 1;

function shiftDate(ymd, days) {
  const date = new Date(`${ymd}T00:00:00Z`);
  if (isNaN(date)) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().split('T')[0];
}

/**
 * Projected finish time from the rate achieved so far, or 0 while there is not
 * yet enough evidence. Deviations vary a lot in image count, so a handful of
 * samples first keeps the first estimate from being wildly optimistic.
 */
const ETA_MIN_SAMPLES = 3;

function projectFinish(startedAt, done, total) {
  if (done < ETA_MIN_SAMPLES || done >= total) return 0;
  const elapsed = Date.now() - startedAt;
  if (elapsed <= 0) return 0;
  const perItem = elapsed / done;
  return Date.now() + Math.round(perItem * (total - done));
}

/**
 * Expand one gallery / search index tab into its deviation pages and download
 * each of them without ever opening a tab: the page HTML is fetched directly
 * and the parser reads the embedded state out of the raw text (service workers
 * have no DOMParser, and none is needed).
 *
 * `credentials: 'include'` sends the browser's DeviantArt cookies, so
 * logged-in-only deviations resolve exactly as they do while browsing.
 * Links are processed in batches so a large gallery does not fire hundreds of
 * concurrent requests.
 */
async function downloadIndexTab(tab, links, ctx) {
  const { parser, galleryPath, throttle, skipDownloaded, preferPreview, maxDate, batchSize,
    searchQuery, kinds, sortOrder } = ctx;
  const cutoffDate = maxDate && sortOrder === 'newest'
    ? shiftDate(maxDate, -EARLY_STOP_GRACE_DAYS) : null;
  let previousDate = null;
  let datesDescending = true;
  let stoppedAtCutoff = false;
  const counts = { downloaded: 0, skipped: 0, error: 0 };
  let thumbUrl = '';
  const saved = { fileId: 0, savedAs: '', count: 0 };
  const startedAt = Date.now();
  let processed = 0;                     // deviations walked, for the progress row
  let blockedStreak = 0;                 // consecutive rate-limited pages
  let abandoned = false;                 // stopped early because we are blocked
  const skippedReasons = new Set();      // e.g. subscription locked, literature
  let lastError = '';                    // shown on the row so failures are explainable
  const size = Math.max(1, Number(batchSize) || DEFAULT_SETTINGS.batchSize);
  // Pages are fetched with the user's cookies, so only https pages on the
  // tab's own gallery site are ever requested.
  const galleryDomain = galleryDomainOf(tab.url);
  const offSite = links.filter((url) => !isGalleryPageUrl(url, galleryDomain));
  if (offSite.length) {
    console.warn(`[Download] Ignoring ${offSite.length} link(s) outside ${galleryDomain || 'the gallery'}`);
    links = links.filter((url) => isGalleryPageUrl(url, galleryDomain));
  }

  for (let start = 0; start < links.length && !isCancelled() && !abandoned && !stoppedAtCutoff;) {
    // Shrink the burst while throttled: concurrent fetches are exactly what an
    // adaptive limiter reacts to, so back-pressure should reduce them first.
    const burst = throttle.level > 0 ? Math.max(1, Math.floor(size / (throttle.level + 1))) : size;
    const batch = links.slice(start, start + burst);
    start += burst;

    const batchNo = Math.floor(start / Math.max(1, burst)) + 1;
    console.log(`[Download] Batch ${batchNo}: fetching ${batch.length} pages `
      + `(${processed}/${links.length} done, delay ${throttle.delaySeconds}s)`);
    const started = Date.now();
    const pages = await Promise.all(batch.map((url) => fetchDeviationPage(url, throttle)));
    console.log(`[Download] Batch ${batchNo}: fetched in ${Math.round((Date.now() - started) / 1000)}s`);

    for (const page of pages) {
      if (isCancelled()) break;
      // Progress counts deviations, matching `total`. The counters below are
      // per image, so a carousel would otherwise push this past the total.
      processed++;
      broadcast('download-progress', logItem(tab, 'downloading', {
        title: tab.title,
        filename: page.url,
        thumbUrl,
        count: processed,
        total: links.length,
        searchQuery,
        startedAt,
        etaAt: projectFinish(startedAt, processed - 1, links.length),
      }));

      if (page.error) {
        counts.error++;
        lastError = `could not load a deviation page: ${page.error}`;
        console.error(`[Download] Could not fetch ${page.url}: ${page.error}`);
        if (/rate limited|HTTP 403|HTTP 429/.test(page.error)) {
          blockedStreak++;
          if (blockedStreak >= RATE_LIMIT_ABORT_STREAK) {
            abandoned = true;
            console.error('[Download] DeviantArt is blocking requests; stopping this gallery. '
              + 'Wait a few minutes before trying again.');
            break;
          }
        }
        continue;
      }
      blockedStreak = 0;

      const parsed = parser.parseDeviationHtml(page.html, page.url, { preferPreview });
      if (!parsed) {
        counts.error++;
        lastError = 'could not read the deviation data on a page';
        console.warn(`[Download] Could not parse ${page.url}`);
        continue;
      }
      // Subscription-locked art, literature and journals are skipped quietly:
      // they are expected in any large gallery, not failures.
      if (parsed.unavailable || !parsed.images.length) {
        counts.skipped++;
        skippedReasons.add(parsed.unavailable || 'no downloadable media');
        console.log(`[Download] Skipping ${page.url}: ${parsed.unavailable || 'no downloadable media'}`);
        continue;
      }
      // Track the ordering as we go: a single out-of-order date is enough to
      // distrust the listing and fall back to walking all of it.
      if (parsed.pageDate) {
        if (previousDate && parsed.pageDate > previousDate) datesDescending = false;
        previousDate = parsed.pageDate;
      }

      if (maxDate && parsed.pageDate && parsed.pageDate < maxDate) {
        counts.skipped++;
        if (cutoffDate && datesDescending && parsed.pageDate < cutoffDate) {
          stoppedAtCutoff = true;
          console.log(`[Download] Reached ${parsed.pageDate}, past the ${maxDate} cutoff `
            + `(${EARLY_STOP_GRACE_DAYS}-day grace); stopping after ${processed}/${links.length}.`);
          break;
        }
        continue;
      }

      const { keep: wanted, dropped: filtered } = filterKinds(parsed.images, kinds);
      if (filtered) {
        counts.skipped += filtered;
        skippedReasons.add(filteredReason(kinds));
      }
      for (const image of wanted) {
        if (isCancelled()) break;
        const targetFolder = pickSubfolder(image.filename, galleryPath, kinds?.gifAsVideo);
        const result = await downloadImage(image.imageUrl, image.filename, targetFolder, skipDownloaded, galleryDomain);
        noteSavedFile(saved, result);
        if (result.status === 'success') {
          counts.downloaded++;
          throttleSuccess(throttle);
          if (!thumbUrl) thumbUrl = image.imageUrl;
          await delay(throttle.delaySeconds, throttle.delaySeconds);
        } else if (result.status === 'skipped') {
          counts.skipped++;
        } else {
          counts.error++;
          lastError = `download failed: ${result.message || 'unknown error'}`;
        }
      }
    }
  }

  const status = abandoned ? 'error'
    : counts.downloaded ? 'downloaded' : (counts.skipped ? 'skipped' : 'error');
  const throttled = throttle.hits ? ` (rate limited ${throttle.hits}x)` : '';
  const stopped = abandoned ? ` — BLOCKED after ${processed}/${links.length}, retry later`
    : stoppedAtCutoff ? ` — reached the ${maxDate} cutoff after ${processed}/${links.length}` : '';
  const why = skippedReasons.size ? `, skipped: ${Array.from(skippedReasons).join(', ')}` : '';
  const failed = counts.error && lastError ? ` — ${counts.error} failed (${lastError})` : '';
  broadcast('download-progress', logItem(tab, status, {
    title: tab.title,
    filename: `${links.length} deviations, ${counts.downloaded} images${why}${throttled}${stopped}${failed}`,
    message: lastError,
    thumbUrl,
    fileId: saved.fileId,
    savedAs: saved.savedAs,
    savedCount: saved.count,
    count: counts[status],
    searchQuery,
    startedAt,
    durationMs: Date.now() - startedAt,
  }));
  // Back to the configured delay for whatever comes next.
  throttleReset(throttle);
}

/**
 * Download every image found in one tab and report a single aggregated log
 * row for that tab. A tab counts as downloaded when at least one of its
 * images landed, so a partly-duplicate tab still reads as a success.
 */
// `kinds`: { skipImages, skipVideos, gifAsVideo } from the toolbar media filter
// and the gallery's GIF setting.
async function downloadTabImages(tab, response, galleryPath, throttle, skipDownloaded, kinds = {}, policy = null) {
  const { keep: images, dropped: filtered } = filterKinds(response.images, kinds);
  const allNames = response.images.map((image) => image.filename).join(', ');
  const counts = { downloaded: 0, skipped: filtered, error: 0 };
  let thumbUrl = '';
  const saved = { fileId: 0, savedAs: '', count: 0 };
  let lastReason = filtered ? filteredReason(kinds) : '';
  let lastMessage = '';
  let blockedStreak = 0;
  let abandoned = false;

  // Everything on this tab is of a kind the media filter switched off.
  if (!images.length) {
    broadcast('download-progress', logItem(tab, 'skipped', {
      title: response.title,
      filename: allNames,
      reason: filtered ? filteredReason(kinds) : 'nothing to download',
      count: counts.skipped,
    }));
    return;
  }

  // Items found on the page that cannot be downloaded (e.g. videos embedded
  // from YouTube). They count in every total shown, so progress reads
  // "Downloading (5/13)" and ends "Partial (12/13)", never 12 then 13.
  const unavailable = Number(response.unavailable) || 0;
  const galleryDomain = galleryDomainOf(tab.url);

  for (let i = 0; i < images.length; i++) {
    if (isCancelled()) break;
    const image = images[i];
    broadcast('download-progress', logItem(tab, 'downloading', {
      title: response.title,
      filename: image.filename,
      thumbUrl: thumbUrl || image.imageUrl,
      count: i + 1,
      total: images.length + unavailable,
    }));

    const targetFolder = pickSubfolder(image.filename, galleryPath, kinds?.gifAsVideo);
    const result = policy?.awaitCompletion
      ? await downloadAndSettle(image, targetFolder, skipDownloaded, throttle, galleryDomain)
      : await downloadImage(image.imageUrl, image.filename, targetFolder, skipDownloaded, galleryDomain);
    noteSavedFile(saved, result);

    if (result.status === 'success') {
      counts.downloaded++;
      blockedStreak = 0;
      throttleSuccess(throttle);
      if (!thumbUrl) thumbUrl = image.imageUrl;
      // Jitter only for paced galleries: a fixed beat is easy to spot.
      const pause = Math.max(throttle.delaySeconds, policy?.minDelaySeconds || 0);
      await delay(pause, policy ? pause * 1.5 : pause);
    } else if (result.status === 'blocked') {
      counts.error++;
      lastMessage = result.message;
      if (++blockedStreak >= RATE_LIMIT_ABORT_STREAK) {
        abandoned = true;
        console.error(`[Download] Tab ${tab.id}: the server keeps refusing downloads; stopping this tab.`);
        break;
      }
    } else if (result.status === 'skipped') {
      counts.skipped++;
      lastReason = result.reason;
      console.log(`[Download] Skipped ${image.filename} in tab ${tab.id}: ${result.reason}`);
    } else {
      counts.error++;
      lastMessage = result.message;
      console.error(`[Download] Error for ${image.filename} in tab ${tab.id}: ${result.message}`);
    }
  }

  let status = abandoned ? 'error'
    : counts.downloaded ? 'downloaded' : (counts.skipped ? 'skipped' : 'error');
  let count = counts[status];
  let total = images.length;
  // Some items on the page could not be downloaded at all: "Partial (got/all)".
  // Files already present count as got; files the media filter dropped do not.
  if (unavailable && status !== 'error') {
    status = 'partial';
    count = counts.downloaded + counts.skipped - filtered;
    total = images.length + unavailable;
    lastMessage = PARTIAL_MESSAGE;
  }
  broadcast('download-progress', logItem(tab, status, {
    title: response.title,
    filename: abandoned
      ? `${counts.downloaded}/${images.length} images — BLOCKED by the server, retry later`
      : allNames,
    thumbUrl: thumbUrl || images[0].imageUrl,
    count,
    total,
    reason: lastReason,
    message: lastMessage,
    fileId: saved.fileId,
    savedAs: saved.savedAs,
    savedCount: saved.count,
  }));
}

// Sequential download with delay
async function downloadImagesSequentially(tabs, folder, galleryPaths, rateLimitSeconds, selectedGallery, maxDate, skipDownloaded, preferPreview, expandGalleries, galleryPaginate, batchSize, kinds = {}) {
  console.log('[Download] Starting sequential download process.');

  runState.cancelled = false;
  runFiles.clear();
  runState.harvestTabId = null;
  startKeepAlive();
  const registry = (typeof self !== 'undefined' && self.GALLERY_PARSERS) || {};
  const throttle = createThrottle(
    Number.isFinite(Number(rateLimitSeconds)) ? Number(rateLimitSeconds) : DEFAULT_SETTINGS.rateLimit);
  const stopWatchingDownloads = watchDownloadErrors(throttle);

  for (const tab of tabs) {
    if (isCancelled()) break;
    // Without the "tabs" permission the browser reports a tab's address only
    // for sites in host_permissions, i.e. the supported galleries. Any other
    // tab has no url and is simply not ours.
    if (!tab.url) continue;
    try {
      const url = new URL(tab.url);
      // Match on the registered domain, not the bare hostname, so regional
      // hosts (es.pinterest.com) and www. prefixes resolve to the same gallery.
      const domain = typeof findGalleryDomain === 'function'
        ? findGalleryDomain(url.hostname)
        : null;
      const isSelectedGallery = domain === selectedGallery;
      const galleryPath = (domain && galleryPaths?.[domain]) || { images: folder || 'PIC', videos: folder || 'MOV' };

      console.log(`[Download] Tab ${tab.id}: host=${url.hostname}, domain=${domain}, selectedGallery=${isSelectedGallery}`);

      if (!isSelectedGallery) {
        console.log(`[Download] Skipping tab ${tab.id} (gallery not selected)`);
        continue;
      }

      broadcast('download-progress', logItem(tab, 'queued'));

      try {
        // Programmatically inject the gallery registry and content script to ensure it's available
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['naming.js', 'galleries.js', 'galleries/artstation.js', 'galleries/deviantart.js', 'galleries/pinterest.js', 'content.js'],
        });

        broadcast('download-progress', logItem(tab, 'scanning'));

        // A gallery / search index page is expanded into its deviations;
        // anything else is scanned for its own main image.
        const parser = registry[domain];
        const isIndex = parser
          && typeof parser.isIndexView === 'function'
          && parser.isIndexView(url.hostname, url.pathname)
          && typeof parser.extractIndexLinks === 'function'
          && expandGalleries;

        console.log(`[Download] Sending '${isIndex ? 'find-index-links' : 'find-main-image'}' to tab ${tab.id}`);
        if (isIndex) runState.harvestTabId = tab.id;
        const response = isIndex
          ? await chrome.tabs.sendMessage(tab.id, {
              command: 'find-index-links',
              options: { paginate: galleryPaginate, maxDate },
            })
          : await chrome.tabs.sendMessage(tab.id, {
              command: 'find-main-image',
              options: { preferPreview },
            });

        if (response && response.status === 'found-links') {
          if (!response.links.length) {
            console.log(`[Download] Gallery tab ${tab.id}: no deviation links found.`);
            broadcast('download-progress', logItem(tab, 'skipped', {
              title: response.title, reason: 'no gallery links',
            }));
          } else {
            console.log(`[Download] Gallery tab ${tab.id}: expanding ${response.links.length} deviations.`);
            await downloadIndexTab(tab, response.links, {
              parser: registry[domain], galleryPath, throttle,
              skipDownloaded, preferPreview, maxDate, batchSize,
              searchQuery: response.searchQuery || '', kinds,
              sortOrder: response.sortOrder || null,
            });
          }
        } else if (response && response.status === 'found-images' && response.images?.length) {
          // The max date filters galleries only (portfolios, albums, user
          // galleries, search results), item by item while they are walked. A
          // single artwork or pin the user opened is always downloaded.
          if (!response.isMainImageView) {
            console.log(`[Download] Skipping tab ${tab.id}: not a main image view.`);
            broadcast('download-progress', logItem(tab, 'skipped', {
              title: response.title,
              reason: 'not main image view'
            }));
          } else {
            await downloadTabImages(tab, response, galleryPath, throttle, skipDownloaded, kinds,
              parser?.downloadPolicy);
          }
        } else if (response && response.status === 'partial') {
          // Found items, none downloadable (e.g. only a YouTube embed).
          broadcast('download-progress', logItem(tab, 'partial', {
            title: response.title,
            count: response.count || 0,
            total: response.total || 0,
            message: PARTIAL_MESSAGE,
          }));
        } else if (response && response.status === 'skipped') {
          console.log(`[Download] Skipped tab ${tab.id}: ${response.reason}`);
          broadcast('download-progress', logItem(tab, 'skipped', {
            title: response.title,
            reason: response.reason
          }));
        } else if (response && response.status === 'error') {
          console.error(`[Download] Error in tab ${tab.id}: ${response.message}`);
          broadcast('download-progress', logItem(tab, 'error', {
            title: response.title,
            message: response.message
          }));
        } else {
          console.log(`[Download] No image found in tab ${tab.id}`);
          broadcast('download-progress', logItem(tab, 'skipped', {
            title: response?.title,
            reason: 'no image found'
          }));
        }
      } catch (error) {
        // This error can happen on special browser pages (e.g., about:, chrome://)
        // where content script injection is not allowed.
        console.log(`[Download] Could not inject or communicate with tab ${tab.id}: ${error.message}`);
        broadcast('download-progress', logItem(tab, 'error', {
          message: `Could not scan tab: ${error.message}`
        }));
      }
    } catch (e) {
      console.warn(`[Download] Skipping tab (invalid URL): ${e}`);
    }
  }
  stopWatchingDownloads();
  stopKeepAlive();
  setRunning(false);
  console.log(runState.cancelled ? '[Download] Stopped by user.' : '[Download] All downloads complete.');
  broadcast('download-complete');
}

/** Close the tabs whose downloads succeeded and mark their rows as closed. */
async function closeDownloadedTabs() {
  const ids = runLog.rows
    .filter((row) => row.status === 'downloaded' && !row.closed && typeof row.id === 'number' && row.id > 0)
    .map((row) => row.id);
  if (ids.length) {
    // A tab may already be gone; only report the ones that were still open.
    const open = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
    const toClose = ids.filter((id) => open.has(id));
    if (toClose.length) await chrome.tabs.remove(toClose);
    runLog.rows.forEach((row) => { if (ids.includes(row.id)) row.closed = true; });
    saveRunLog(true);
  }
  return ids;
}

/*
 * Who may send which command. Web pages cannot message the extension at all
 * (no externally_connectable), but each command is still accepted only from
 * the context that legitimately sends it:
 *   - panel commands (start, stop, clear, close tabs, read the log) only from
 *     the extension's own pages: sidebar, side panel, popup. Those have no tab.
 *   - page commands only from this extension's content script running in a
 *     tab of a supported gallery.
 */
const PANEL_COMMANDS = new Set(['get-run-state', 'reset-log', 'close-downloaded-tabs', 'stop-scan', 'scan-all-tabs',
  'open-link', 'show-file']);
const PAGE_COMMANDS = new Set(['page-state', 'page-fetch', 'harvest-progress']);

/*
 * Request headers a content script may ask the page-fetch bridge to send: only
 * the ones a gallery's own web API expects (Pinterest's /resource/ endpoints).
 * Anything else, and any oversized value, is dropped.
 */
const PAGE_FETCH_HEADERS = new Set(['accept', 'x-requested-with', 'x-pinterest-pws-handler', 'x-pinterest-source-url']);

function pageFetchHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => (
    PAGE_FETCH_HEADERS.has(String(name).toLowerCase()) && typeof value === 'string' && value.length <= 200
    && !/[\r\n]/.test(value))));
}

/**
 * Bring a row's tab to the front if it still shows that page, otherwise open
 * the page in a new tab. Only https pages of the supported galleries, the only
 * pages rows are made for.
 */
async function openLink(tabId, url) {
  let target;
  try {
    target = new URL(String(url || ''));
  } catch (error) {
    return false;
  }
  if (target.protocol !== 'https:' || !galleryDomainOf(target.href)) return false;
  const existing = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (existing && existing.url === target.href) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    return true;
  }
  await chrome.tabs.create({ url: target.href, active: true });
  return true;
}

function isOwnExtension(sender) {
  return !!sender && sender.id === chrome.runtime.id;
}

function isPanelSender(sender) {
  return isOwnExtension(sender) && !sender.tab;
}

function isGalleryTabSender(sender) {
  return isOwnExtension(sender) && !!sender.tab?.id && !!galleryDomainOf(sender.tab.url || sender.url);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const command = message && message.command;
  if ((PANEL_COMMANDS.has(command) && !isPanelSender(sender))
    || (PAGE_COMMANDS.has(command) && !isGalleryTabSender(sender))) {
    console.warn(`[Security] Refused '${command}' from an unexpected sender`);
    sendResponse({ error: 'Command not allowed from this sender' });
    return false;
  }

  // Chromium isolates content scripts from page globals, and DeviantArt's CSP
  // blocks the old inline-script bridge in Opera. Read only the one whitelisted
  // page global from the sender tab's MAIN world.
  if (message.command === 'page-state') {
    if (!sender.tab?.id) {
      sendResponse({ error: 'Page state requires a sender tab' });
      return false;
    }
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      world: 'MAIN',
      func: () => window.__INITIAL_STATE__ || null,
    }).then((results) => sendResponse({ state: results?.[0]?.result || null }))
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  // Chromium content scripts cannot make ArtStation's same-origin JSON request
  // with the page's Cloudflare session. Run it in the sender tab's MAIN world.
  // The in-page function accepts only the current origin, so this cannot be
  // used as a general cross-origin fetch proxy.
  if (message.command === 'page-fetch') {
    if (!sender.tab?.id || typeof message.url !== 'string') {
      sendResponse({ error: 'Page fetch requires a sender tab and URL' });
      return false;
    }
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      world: 'MAIN',
      func: async (rawUrl, headers) => {
        try {
          const url = new URL(rawUrl, location.href);
          if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin) {
            return { error: 'Cross-origin page fetch rejected' };
          }
          const response = await fetch(url.href, { credentials: 'include', headers });
          return { ok: response.ok, status: response.status, body: await response.text() };
        } catch (error) {
          return { error: error.message };
        }
      },
      args: [message.url, pageFetchHeaders(message.headers)],
    }).then((results) => sendResponse(results?.[0]?.result || { error: 'No page-fetch result' }))
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  // A panel opening (or reopening) asks for the current run so it can redraw it.
  if (message.command === 'get-run-state') {
    runLogLoaded.then(() => sendResponse({
      rows: runLog.rows, running: runLog.running, startedAt: runLog.startedAt,
    }));
    return true;
  }

  // Clear list: erase every trace of past runs. Settings are separate keys in
  // storage.local and are not touched. Refused mid-run, where the run's next
  // update would only bring the rows back.
  if (message.command === 'reset-log') {
    if (runLog.running) {
      sendResponse({ status: 'busy' });
      return false;
    }
    runLog.rows = [];
    runLog.startedAt = null;
    clearTimeout(runLogSaveTimer);
    runLogSaveTimer = null;
    const store = sessionStore();
    const done = () => sendResponse({ status: 'cleared' });
    if (store) store.remove(RUN_LOG_KEY).then(done, done);
    else done();
    return true;
  }

  if (message.command === 'close-downloaded-tabs') {
    closeDownloadedTabs()
      .then((ids) => sendResponse({ status: 'closed', ids }))
      .catch((error) => sendResponse({ status: 'error', message: error.message }));
    return true;
  }

  // A row's title: bring its tab to the front, or reopen the page.
  if (message.command === 'open-link') {
    openLink(message.tabId, message.url)
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  // A row's folder button: show the saved file in Finder / Explorer.
  if (message.command === 'show-file') {
    const id = Number(message.fileId);
    if (!Number.isInteger(id) || id <= 0) {
      sendResponse({ ok: false });
      return false;
    }
    try {
      chrome.downloads.show(id);
      sendResponse({ ok: true });
    } catch (error) {
      sendResponse({ ok: false, error: error.message });
    }
    return false;
  }

  if (message.command === 'stop-scan') {
    cancelRun();
    sendResponse({ status: 'stopping' });
    return false;
  }

  // Live link count while a gallery page is being walked. sender.tab gives the
  // row to update, which the content script itself cannot know.
  if (message.command === 'harvest-progress') {
    if (sender.tab) {
      broadcast('download-progress', logItem(sender.tab, 'scanning', {
        count: message.count, total: message.total || 0, searchQuery: message.searchQuery,
      }));
    }
    return false;
  }

  // Command from the popup to start scanning
  if (message.command === 'scan-all-tabs') {
    console.log('[Download] Received scan-all-tabs command.');
    // One run at a time: a reopened panel, or one in another window, must not
    // start a second run over the same tabs and double the request rate.
    if (runLog.running) {
      sendResponse({ status: 'busy' });
      return false;
    }
    // Claimed synchronously, before the settings read below, so a double click
    // cannot slip a second run in between.
    setRunning(true);
    // Answer straight away. Returning true without ever calling sendResponse
    // leaves the channel dangling, which Firefox reports as "Promised response
    // from onMessage listener went out of scope" once it is collected.
    sendResponse({ status: 'started' });
    // Explicitly get all settings from storage, falling back to defaults.
    // The Settings panel values are per gallery (gallerySettings); the old
    // shared keys are read too, as the fallback for a not yet migrated install.
    const perGallery = (typeof GALLERY_SETTINGS !== 'undefined' && GALLERY_SETTINGS) || null;
    const galleryKeys = perGallery ? perGallery.keys : [];
    chrome.storage.local.get(['folder', 'galleryPaths', 'gallery', 'maxDate', 'mediaFilter', 'gallerySettings', 'skipVideos', ...galleryKeys], (stored) => {
      if (chrome.runtime.lastError) {
        console.error('Error getting settings:', chrome.runtime.lastError);
        setRunning(false);
        broadcast('download-complete');
        return;
      }
      const selectedGallery = stored.gallery || DEFAULT_SETTINGS.gallery;
      // The selected gallery's own settings, flattened as the run expects them.
      const settings = { ...stored, ...(perGallery ? perGallery.forGallery(stored, selectedGallery) : {}) };
      console.log('[Download] Loaded settings:', settings);
      const folder = settings.folder ?? DEFAULT_SETTINGS.folder;
      const galleryPaths = settings.galleryPaths || DEFAULT_SETTINGS.galleryPaths;
      const rateLimitSeconds = settings.rateLimit ?? DEFAULT_SETTINGS.rateLimit;
      const maxDate = settings.maxDate || '';
      const skipDownloaded = settings.skipDownloaded ?? DEFAULT_SETTINGS.skipDownloaded;
      const preferPreview = settings.preferPreview ?? DEFAULT_SETTINGS.preferPreview;
      const expandGalleries = settings.expandGalleries ?? DEFAULT_SETTINGS.expandGalleries;
      const galleryPaginate = settings.galleryPaginate ?? DEFAULT_SETTINGS.galleryPaginate;
      const batchSize = settings.batchSize ?? DEFAULT_SETTINGS.batchSize;
      // Toolbar "Images & videos / Only images / Only videos", shared by every
      // gallery, plus this gallery's "Save GIF to videos folder".
      const mediaFilter = typeof MEDIA_FILTER !== 'undefined' ? MEDIA_FILTER.resolve(stored) : 'all';
      const kinds = {
        ...(typeof MEDIA_FILTER !== 'undefined' ? MEDIA_FILTER.flags(mediaFilter) : {}),
        gifAsVideo: settings.gifAsVideo === true,
      };
      chrome.tabs.query({ currentWindow: true }, (tabs) => {
        console.log(`[Download] Found ${tabs.length} tabs in the current window to scan.`);
        downloadImagesSequentially(tabs, folder, galleryPaths, rateLimitSeconds, selectedGallery, maxDate, skipDownloaded, preferPreview, expandGalleries, galleryPaginate, batchSize, kinds)
          // An unexpected throw must not leave the run claimed forever.
          .catch((error) => {
            console.error('[Download] Run failed:', error);
            stopKeepAlive();
            setRunning(false);
            broadcast('download-complete');
          });
      });
    });
    return false; // Already answered synchronously above.
  }

});

/*
 * Toolbar icon.
 * Firefox: opens the sidebar.
 * Chrome: the manifest declares a toolbar popup, because a declared popup
 * always wins the icon click and is the only UI in browsers that install from
 * the Chrome Web Store but have no side panel for extensions (Yandex). Where a
 * side panel does exist, the popup is removed at runtime so the icon opens the
 * side panel instead - side panel primary, popup only as the fallback.
 * Opera: no chrome.sidePanel; the popup stays and the sidebar is opened from
 * Opera's own sidebar icon.
 */
function preferSidePanel() {
  const sidePanel = chrome.sidePanel;
  if (typeof sidePanel.setPanelBehavior !== 'function' || typeof sidePanel.open !== 'function') return;
  sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    // Only drop the popup once the side panel has really taken the click.
    .then(() => chrome.action.setPopup({ popup: '' }))
    .catch((error) => console.error('Side panel unavailable; keeping the toolbar popup:', error));
}

if (typeof browser !== 'undefined' && browser.sidebarAction) {
  browser.action.onClicked.addListener(() => browser.sidebarAction.open());
} else if (typeof chrome !== 'undefined' && chrome.sidePanel) {
  preferSidePanel();
  // Runtime action settings do not outlast the browser session, and an idle
  // worker is not started by an icon click that opens a popup. onStartup wakes
  // the worker when the browser starts, so the first click already opens the
  // side panel.
  chrome.runtime.onStartup.addListener(preferSidePanel);
}
