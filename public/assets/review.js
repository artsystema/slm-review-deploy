import {
  MODEL_RANKS,
  areaSeries,
  argonSeries,
  buildRailHover,
  chartLayerPosition,
  clampWindow,
  curveSeries,
  formatScanDuration,
  decimate,
  detectorFindings,
  elapsedSeries,
  elapsedTicks,
  eligible,
  formatBuildEta,
  gridColumns,
  formatElapsed,
  followingLabelKey,
  highestReceived,
  isWholeBuild,
  layerNearestBuildFraction,
  layerScanTime,
  layerTicks,
  loadedColumns,
  longPauses,
  nextFinding,
  nextPlaySpeed,
  niceTicks,
  normalizeBuild,
  normalizePlaySpeed,
  quantile,
  recordedChannels,
  scanSeries,
  isFlagged,
  layerCutHeight,
  modelRank,
  parseGeometry,
  scrollOffsetFor,
  scrubScale,
  severityColumns,
  severityPyramid,
  severityToken,
  tickDecimals,
  timeBasis,
  uniformLayers,
  visibleWindow,
  visibleBuildEta,
  windowAround,
  zoomWindow,
// The `?v=` on these two is a cache break, not a version number, and it is here
// because the HTML cannot put one on them: it cache-busts `review.js` by mtime,
// but the specifiers below live inside this file and nothing rewrites them.
//
// On 2026-09-12 a deploy added exports to review-core.js. Browsers holding a
// heuristically-cached copy of the old one loaded the new review.js against it,
// and an ES module with missing imports does not degrade -- it fails to
// instantiate, so the viewer rendered nothing while every API answered 200.
//
// `assets/.htaccess` now makes these revalidate, which stops it recurring. This
// token is what rescues the browsers that cached a copy before that existed.
// This update imports a new status helper and translation tokens, so both
// module URLs change with it even in browsers holding an older cached copy.
// 2026-10-14: review-core.js gained gridColumns, so its token moved again.
// 2026-10-17: chart axis helpers and new translation keys; both tokens moved.
// 2026-10-29: chart details and optional-channel visibility added core helpers.
// 2026-11-25: the layer's scan time added a core helper and translation keys;
// the time-per-layer chart added scanSeries/quantile and more keys (-2),
// then skipped planned-0 layers (-3).
// 2026-12-07: build-rail hover and playback speed helpers, and their keys;
// then 4x playback, the curve's bed share and the 3D card's keys (-2);
// then the 3D preview's geometry helpers and keys (-3). review-3d.js has no
// imports of its own, so it carries a token only here. Then 3D pan, idle orbit
// and centring, and the pan and touch-hint keys: review-3d.js and
// review-i18n.js moved to -4; review-core.js did not change.
} from './review-core.js?v=20261209';
import { localeFor, normalizeLanguage, translate } from './review-i18n.js?v=20261220-2';
import { sessionStorageControls } from './session-storage.js?v=20261220';
import { createModelView, estimatedSupports } from './review-3d.js?v=20261216';
import { createDecisionPanel } from './decision-panel.js?v=20261206';

const LANGUAGE_KEY = 'slm-review-language';
const THEME_KEY = 'slm-review-theme';
const PLAY_SPEED_KEY = 'slm-review-play-speed';

function readPreference(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function writePreference(key, value) {
  try { window.localStorage.setItem(key, value); } catch { /* Storage can be unavailable. */ }
}

let language = normalizeLanguage(readPreference(LANGUAGE_KEY) || navigator.language);
let theme = readPreference(THEME_KEY);
if (theme !== 'light' && theme !== 'dark') {
  theme = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

const t = (key, variables = {}) => translate(key, language, variables);

function valueLabel(value) {
  const raw = String(value ?? 'unknown');
  const key = `value.${raw.toLowerCase()}`;
  const translated = t(key);
  return translated === key ? raw : translated;
}

function mediaLabel(role) {
  const key = `role.${role}`;
  const translated = t(key);
  return translated === key ? role : translated;
}

const state = {
  sessions: [],
  layers: [],
  selectedId: null,
  selectedMediaRole: null,
  // The session index is the timeline; detail arrives per layer looked at.
  detail: new Map(),
  detailPending: new Set(),
  truncated: false,
  // What the printer's job descriptor says this build will be, or null
  // when no monitor publishing here has read one. It is the only thing
  // that tells this service what its layers are counting towards.
  build: null,
  sessionStatus: null,
  latestId: 0,
  loading: false,
  follow: true,
  scrubbing: false,
  stageAspect: null,
  pollDelay: 0,
  pollTimer: null,
  unseen: 0,
  fill: false,
  grid: false,
  playing: false,
  playDirection: 1,
  // A multiple of PLAY_INTERVAL_MS's pace, kept between visits.
  playSpeed: normalizePlaySpeed(readPreference(PLAY_SPEED_KEY)),
  // Which run of layers the strip is showing. The navigator always shows all
  // of them, so zooming never costs the sense of where you are in the build.
  window: { from: 0, count: 0 },
  playTimer: null,
};

// Zoom and pan survive both layer and view changes on purpose: the whole point
// of this viewer is to magnify one defect and then scrub layers, or flip
// between raw and analysis, watching that same spot.
const view = { scale: 1, x: 0, y: 0 };

const el = id => document.getElementById(id);
const select = el('session-select');
const notice = el('notice');
const filmstrip = el('filmstrip');
const followToggle = el('follow-toggle');
const selectedGrid = document.querySelector('.selected-grid');
const stage = el('stage');
const viewport = el('stage-viewport');
const stageImage = el('stage-image');
const stageEmpty = el('stage-empty');
const layerPosition = el('layer-position');
const layerViewNote = el('layer-view-note');
const scrubber = el('scrubber');
const scrubCanvas = el('scrub-canvas');
const playhead = el('scrub-playhead');
const bubble = el('scrub-bubble');
const buildRail = el('build-rail');
const buildRailName = el('build-rail-name');
const buildRailTrack = el('build-rail-track');
const buildRailReceived = el('build-rail-received');
const buildRailMark = el('build-rail-mark');
const buildRailCount = el('build-rail-count');
const buildRailCountValue = el('build-rail-count-value');
const buildRailEta = el('build-rail-eta');
const buildRailBubble = el('build-rail-bubble');
const fillToggle = el('fill-toggle');
const gridToggle = el('grid-toggle');
const playToggle = el('play-toggle');
const playBack = el('play-back');
const playSpeedButton = el('play-speed');
const stepBackButton = el('step-back');
const stepForwardButton = el('step-forward');
const findingBack = el('finding-back');
const findingForward = el('finding-forward');
const stageGrid = el('stage-grid');
const navigator_ = el('navigator');
const navigatorCanvas = el('navigator-canvas');
const navigatorWindow = el('navigator-window');
const languageSelect = el('language-select');
const themeToggle = el('theme-toggle');
const chamberLive = el('chamber-live');
const chamberPlayer = el('chamber-live-player');
const chamberStatus = el('chamber-live-status');
const chamberMedia = el('chamber-media');
const chamberBadge = el('chamber-badge');
const chamberBadgeLabel = el('chamber-badge-label');
const chamberMeta = el('chamber-meta');
const chamberEnlarge = el('chamber-lightbox-open');
const chamberClose = el('chamber-lightbox-close');
const chamberBackdrop = el('chamber-lightbox-backdrop');
const deleteSessionOpen = el('delete-session-open');
const deleteSessionDialog = /** @type {HTMLDialogElement} */ (el('delete-session-dialog'));
const deleteSessionForm = /** @type {HTMLFormElement} */ (el('delete-session-form'));
const deleteSessionConfirmation = /** @type {HTMLInputElement} */ (el('delete-session-confirmation'));
const deleteSessionToken = /** @type {HTMLInputElement} */ (el('delete-session-token'));
const deleteSessionStatus = el('delete-session-status');
const chamberPlayerUrl = chamberPlayer?.dataset.streamUrl || '';
const basePath = window.location.pathname.replace(/\/$/, '');
const storage = sessionStorageControls({ api, basePath, t, refresh: () => loadSessions(true) });
let chamberAccessRequest = null;
let chamberRetryTimer = null;
let chamberWatchdog = null;
let chamberVideoWatchdog = null;
let chamberRetryCount = 0;
let chamberView = { state: 'connecting', video: null };

// One table for what each state looks like. The first block comes from this
// page's own handoff; the second from the relay player's reports, so the state
// is shown in the reviewer's language rather than the player's English caption.
// `opened` is a player that does not report yet (an older relay upload): it
// shows its own status, so nothing is laid over it.
const CHAMBER_STATES = {
  unconfigured: { badge: 'off', message: 'chamber.unconfigured' },
  connecting: { badge: 'connecting', message: 'chamber.connecting', loading: true },
  reconnecting: { badge: 'connecting', message: 'chamber.reconnecting', loading: true },
  unavailable: { badge: 'offline', message: 'chamber.unavailable' },
  paused: { badge: 'paused', message: 'chamber.paused' },
  opened: { badge: 'connected', message: null },
  live: { badge: 'live', message: null },
  standby: { badge: 'starting', message: 'chamber.standby', loading: true },
  idle: { badge: 'idle', message: 'chamber.idle' },
  offline: { badge: 'offline', message: 'chamber.offline' },
  interrupted: { badge: 'offline', message: 'chamber.interrupted' },
  status_unavailable: { badge: 'offline', message: 'chamber.status_unavailable' },
  unsupported: { badge: 'offline', message: 'chamber.unsupported' },
  stale: { badge: 'stale', message: 'chamber.stale' },
};
// Player report state -> page state. `expired` is absent: the player follows it
// with an access failure, which already starts a fresh handoff.
const CHAMBER_PLAYER_STATES = {
  live: 'live',
  standby: 'standby',
  idle: 'idle',
  offline: 'offline',
  interrupted: 'interrupted',
  unavailable: 'status_unavailable',
  unsupported: 'unsupported',
};
// The player reports every 5 s while it plays; three missed reports means the
// picture can no longer be trusted to be current.
const CHAMBER_REPORT_STALE_MS = 15000;

function chamberState(state, video = null) {
  chamberView = { state, video };
  renderChamber();
}

function renderChamber() {
  const { state, video } = chamberView;
  const view = CHAMBER_STATES[state];
  chamberStatus.dataset.state = state;
  if (view.message) chamberStatus.dataset.i18n = view.message;
  else delete chamberStatus.dataset.i18n;
  chamberStatus.textContent = view.message ? t(view.message) : '';
  chamberStatus.hidden = !view.message;
  chamberBadge.dataset.state = view.badge;
  chamberBadgeLabel.dataset.i18n = `chamber.badge.${view.badge}`;
  chamberBadgeLabel.textContent = t(`chamber.badge.${view.badge}`);
  chamberMedia.classList.toggle('is-loading', Boolean(view.loading));
  // The picture's own facts ride in the heading beside the kicker. With no
  // picture there is nothing to say there: the badge and the message on the
  // stage already carry the state.
  if (video) {
    const uploaded = new Date(video.uploadedAt);
    chamberMeta.textContent = t('chamber.meta', {
      width: video.width,
      height: video.height,
      fps: video.fps,
      time: Number.isNaN(uploaded.valueOf())
        ? t('time.unknown')
        : uploaded.toLocaleTimeString(localeFor(language), { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    });
  } else {
    chamberMeta.textContent = '';
  }
}

function clearChamberTimers() {
  clearTimeout(chamberRetryTimer);
  clearTimeout(chamberWatchdog);
  clearTimeout(chamberVideoWatchdog);
  chamberRetryTimer = null;
  chamberWatchdog = null;
  chamberVideoWatchdog = null;
}

// Unload on hidden/page exit so HLS requests stop; returning to the tab gets
// a fresh one-use grant. The relay player handles its own segment retry.
function stopChamberPlayer(state) {
  clearChamberTimers();
  chamberAccessRequest?.abort();
  chamberAccessRequest = null;
  chamberPlayer.removeAttribute('src');
  chamberPlayer.hidden = true;
  chamberRetryCount = 0;
  chamberState(state);
}

function retryChamberPlayer() {
  if (document.visibilityState !== 'visible' || !chamberPlayerUrl) return;
  clearChamberTimers();
  chamberPlayer.removeAttribute('src');
  chamberPlayer.hidden = true;
  chamberState('unavailable');
  const delay = Math.min(5000 * 2 ** chamberRetryCount, 30000);
  chamberRetryCount += 1;
  chamberRetryTimer = setTimeout(() => {
    chamberRetryTimer = null;
    syncChamberPlayer();
  }, delay);
}

function syncChamberPlayer() {
  if (!chamberPlayerUrl) {
    stopChamberPlayer('unconfigured');
    return;
  }
  if (document.visibilityState !== 'visible') {
    stopChamberPlayer('paused');
    return;
  }
  if (chamberAccessRequest || chamberRetryTimer || chamberPlayer.hasAttribute('src')) return;
  chamberState(chamberRetryCount ? 'reconnecting' : 'connecting');
  const controller = new AbortController();
  chamberAccessRequest = controller;
  (async () => {
    try {
      const response = await fetch(`${basePath}/api/v1/chamber/access`, {
        method: 'POST',
        headers: { 'X-SLM-Chamber-Access': '1' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('chamber access unavailable');
      const { url } = await response.json();
      const handoff = new URL(url);
      if (handoff.origin !== new URL(chamberPlayerUrl).origin || handoff.pathname !== '/chamber/access' || !handoff.hash) {
        throw new Error('invalid chamber handoff');
      }
      if (controller.signal.aborted || document.visibilityState !== 'visible') return;
      chamberPlayer.hidden = false;
      chamberPlayer.src = handoff.href;
      chamberWatchdog = setTimeout(retryChamberPlayer, 15000);
    } catch {
      if (!controller.signal.aborted) retryChamberPlayer();
    } finally {
      if (chamberAccessRequest === controller) chamberAccessRequest = null;
    }
  })();
}

function chamberVideoReport(data) {
  const state = CHAMBER_PLAYER_STATES[data.state];
  if (!state) return;
  clearTimeout(chamberVideoWatchdog);
  chamberVideoWatchdog = null;
  if (state !== 'live') {
    chamberState(state);
    return;
  }
  const video = {
    width: Number(data.width) || 0,
    height: Number(data.height) || 0,
    fps: Number(data.fps) || 0,
    uploadedAt: String(data.uploadedAt ?? ''),
  };
  chamberState('live', video);
  chamberVideoWatchdog = setTimeout(() => {
    chamberVideoWatchdog = null;
    chamberState('stale', video);
  }, CHAMBER_REPORT_STALE_MS);
}

document.addEventListener('visibilitychange', syncChamberPlayer);
window.addEventListener('pagehide', () => stopChamberPlayer('paused'));
window.addEventListener('message', (event) => {
  if (!chamberPlayer.hasAttribute('src') || event.source !== chamberPlayer.contentWindow || !chamberPlayerUrl) return;
  const playerOrigin = new URL(chamberPlayerUrl).origin;
  if (event.origin !== playerOrigin) return;
  if (event.data?.type === 'slm-chamber-video') {
    chamberVideoReport(event.data);
    return;
  }
  if (event.data?.type !== 'slm-chamber-access') return;
  if (event.data.state === 'ready') {
    clearTimeout(chamberWatchdog);
    chamberWatchdog = null;
    chamberRetryCount = 0;
    // A reporting player hides its own caption once told this page shows the
    // state; an older player ignores this and keeps its caption.
    chamberPlayer.contentWindow.postMessage({ type: 'slm-chamber-host' }, playerOrigin);
    if (!['live', 'stale'].includes(chamberView.state)) chamberState('opened');
  } else if (event.data.state === 'failed') {
    retryChamberPlayer();
  }
});
syncChamberPlayer();

function closeChamberLightbox() {
  if (!chamberLive.classList.contains('is-lightbox')) return;
  chamberLive.classList.remove('is-lightbox');
  chamberLive.removeAttribute('role');
  chamberLive.removeAttribute('aria-modal');
  chamberBackdrop.hidden = true;
  chamberClose.hidden = true;
  document.body.classList.remove('chamber-lightbox-active');
  chamberEnlarge.focus();
}
chamberEnlarge.addEventListener('click', () => {
  chamberLive.classList.add('is-lightbox');
  chamberLive.setAttribute('role', 'dialog');
  chamberLive.setAttribute('aria-modal', 'true');
  chamberBackdrop.hidden = false;
  chamberClose.hidden = false;
  document.body.classList.add('chamber-lightbox-active');
  chamberClose.focus();
});
chamberClose.addEventListener('click', closeChamberLightbox);
chamberBackdrop.addEventListener('click', closeChamberLightbox);
// While enlarged the only control is Close (the enlarge button is hidden), so
// Tab stays on it rather than escaping to the page behind the backdrop.
document.addEventListener('keydown', (event) => {
  if (!chamberLive.classList.contains('is-lightbox')) return;
  if (event.key === 'Escape') closeChamberLightbox();
  if (event.key === 'Tab') { event.preventDefault(); chamberClose.focus(); }
});

const decisionPanel = createDecisionPanel({
  basePath,
  getLayer: () => selected(),
  getDetail: () => state.detail.get(selected()?.id),
  isMoving: () => moving(),
  translate: (key, values) => t(key, values),
  locale: () => localeFor(language),
});
const POLL_MIN_MS = 10000;
const POLL_MAX_MS = 60000;
const MAX_SCALE = 8;
const PREFETCH_RADIUS = 6;
// Detail for the selection and its neighbours, so stepping and scrubbing find
// the next frame's facts already here. Kept under the API's own id cap.
const DETAIL_RADIUS = 12;
// How close the selection may get to unfetched detail before the next window is
// asked for. Smaller than the radius so one request covers several steps.
const DETAIL_CORE = 3;
// A rise of at least this much in the combined reserve is a bottle being
// changed, not the needle wandering. Mirrors the monitor's argon.TANK_CHANGE_RISE.
const TANK_CHANGE_RISE = 1.0;
// The runway fit needs a real span to divide by; below this it would turn layer
// scatter into a dramatic figure. Mirrors argon.MIN_HOURS_FOR_RATE.
const RUNWAY_MIN_HOURS = 0.25;
const RUNWAY_MIN_POINTS = 5;
const RUNWAY_WINDOW = 40;
// Short enough to read as a tick, long enough that the motor actually renders
// it: an 8 ms pulse is below the spin-up time of most phone vibrators and is
// felt as nothing.
// One layer roughly every sixth of a second: fast enough to read as motion
// through the build, slow enough to see a layer go by.
const PLAY_INTERVAL_MS = 160;
// Ticks nearer than this are the same column of the strip; a stoppage would
// otherwise stack a day of them on one pixel.
const TICK_MIN_GAP_PX = 62;
const PAUSE_MIN_GAP_PX = 14;
// The ruler sits in the lower part of the playhead's band, leaving the top of
// it for the handle.
const RULER_TICK_PX = 4;
const RULER_FONT = '9px Consolas, "Courier New", monospace';

// What the elapsed figures may be called. The timestamps are analysis times:
// the frame's own on a live run, the replay's on a batch one. Saying "print
// time" over a replay would be inventing the build's history, and saying
// nothing at all over a live run would waste what the page does know.
const ELAPSED_QUALIFIER = {
  print: '',
  replay: 'time.replay_qualifier',
  mixed: 'time.mixed_qualifier',
  unknown: '',
};
const ELAPSED_MEANING = {
  print: 'time.print',
  replay: 'time.replay',
  mixed: 'time.mixed',
  unknown: 'time.unknown_basis',
};
const SCRUB_HAPTIC_MS = 20;
const SCRUB_HAPTIC_INTERVAL_MS = 40;

// Toggle order reads as a pipeline: what the camera saw, then the verdict, then
// the intermediate evidence behind it.
const mediaOrder = [
  'raw_before',
  'raw_after',
  'diagnostic_overlay',
  'key_view',
  'underfill_residual',
  'renewal_unrenewed',
  'underfill_mask',
  'underfill_texture',
  'underfill_baseline',
];
const defaultRoles = ['diagnostic_overlay', 'key_view', 'raw_after', 'raw_before'];
// Roles that are published but are not channels to look through.
//
// `thumbnail` is a chip-sized, softened copy of whatever Analysis already
// shows, published so the filmstrip does not decode a full evidence frame per
// layer; the chips reach it by their own preview_url, never through here.
// `illumination_flattened` remains valid historical evidence but the operator
// does not need a separate channel for it in the filmstrip/view selector.
//
// `renewal_unrenewed` is the renewal channel's own rendering, and the region it
// draws is composited into the Analysis overlay already. What was NOT anywhere
// else is the number it was measured against, so that moved to the sidebar --
// see renewalFact(). Removing the tab without that would have taken renewal's
// only measurement out of the remote review entirely.
const HIDDEN_ROLES = new Set(['thumbnail', 'illumination_flattened', 'renewal_unrenewed']);
const channelColors = ['#4fc3c8', '#e0a63a', '#b57af2', '#ef718a'];
// How far a measured, quiet stretch is muted when its frames are not held
// locally. Findings and unverdicted stretches are never muted; see
// renderScrubber().
const UNHELD_QUIET_ALPHA = 0.45;
const severityColors = {
  none: '#2f5b46',
  clear: '#2f5b46',
  info: '#4da3ff',
  warning: '#e0a63a',
  critical: '#e0523a',
  emergency: '#e0523a',
};

// ---------- helpers ----------

function setNotice(message, error = false) {
  notice.textContent = message;
  notice.classList.toggle('error', error);
}

function applyStaticTranslations() {
  document.documentElement.lang = language;
  document.title = t('page.title');
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of document.querySelectorAll('[data-i18n-aria]')) {
    node.setAttribute('aria-label', t(node.dataset.i18nAria));
  }
  for (const node of document.querySelectorAll('[data-i18n-title]')) {
    node.title = t(node.dataset.i18nTitle);
  }
}

function setTheme(next, persist = true) {
  theme = next === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  const action = theme === 'dark' ? 'theme.light' : 'theme.dark';
  themeToggle.dataset.i18nAria = action;
  themeToggle.setAttribute('aria-label', t(action));
  themeToggle.querySelector('span').textContent = theme === 'dark' ? '☀' : '☾';
  if (persist) writePreference(THEME_KEY, theme);
  chartBases.clear();
  if (state.layers.length) {
    renderScrubber();
    renderNavigator();
    renderDefectChart();
    renderArgonChart();
    renderScanChart();
  }
  renderChamberLogChart();
  model.view?.setColors(modelColors());
}

function setLanguage(next) {
  language = normalizeLanguage(next);
  writePreference(LANGUAGE_KEY, language);
  languageSelect.value = language;
  applyStaticTranslations();
  renderChamber();
  decisionPanel.sync();
  setTheme(theme, false);
  renderSessionOptions(true);
  render();
  if (state.layers.length) reportCounts();
  else if (!state.sessions.length) setNotice(t('notice.empty'));
}

function cssColor(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

async function api(path, options = {}) {
  const response = await fetch(`${basePath}${path}`, {
    ...options,
    headers: { Accept: 'application/json', ...options.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `HTTP ${response.status}`);
    error.status = response.status;
    // This application always answers with a JSON `error`. A refusal without
    // one came from in front of it: cPanel Directory Privacy or the host's
    // firewall. See recoverSiteAccess().
    error.fromSite = typeof body.error !== 'string';
    throw error;
  }
  return body;
}

function selected() { return state.layers.find(layer => layer.id === state.selectedId) || state.layers.at(-1) || null; }
function selectedIndex() { const i = state.layers.findIndex(layer => layer.id === state.selectedId); return i < 0 ? state.layers.length - 1 : i; }
function escaped(value) { const element = document.createElement('span'); element.textContent = String(value); return element.innerHTML; }
function clamp(value, low, high) { return Math.min(high, Math.max(low, value)); }
function numeric(value) { return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : t('unknown'); }
/**
 * Renewal's measurement, which has no other home in this viewer.
 *
 * The Analysis overlay draws renewal's region, but deliberately the
 * unsuppressed one -- a picture of the layer rather than a restatement of the
 * number. The counted figure and its confidence used to exist only burned into
 * the renewal_unrenewed image, so dropping that channel would have taken them
 * with it. They ride in the published metrics dict, which nothing else reads.
 *
 * A layer where renewal did not run is not a layer measured at zero, and says
 * so: the channel failing to report is itself worth seeing.
 */
function renewalFact(layer) {
  const metrics = layer?.analysis?.metrics;
  const missing = { value: t('renewal.not_reported'), note: null, missing: true };
  if (!metrics || typeof metrics !== 'object') return missing;
  const fraction = metrics.renewal_before_after_unrenewed_frac;
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return missing;
  const confidence = metrics.renewal_before_after_confidence;
  const note = typeof confidence === 'number' && Number.isFinite(confidence)
    ? t('renewal.confidence', { value: confidence.toFixed(2) })
    : null;
  return { value: percent(fraction), note, missing: false };
}

function thresholdTone(value, warning, critical) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  if (typeof critical === 'number' && Number.isFinite(critical) && value >= critical) return 'critical';
  if (typeof warning === 'number' && Number.isFinite(warning) && value >= warning) return 'warning';
  return '';
}

function severityTone(value) {
  const token = String(value ?? '').toLowerCase();
  if (token === 'critical' || token === 'emergency' || Number(value) >= 3) return 'critical';
  if (token === 'warning' || Number(value) === 2) return 'warning';
  return '';
}

function percent(value) { return typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : t('unknown'); }

function shortStamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? t('time.unknown') : date.toLocaleTimeString(localeFor(language), { hour: '2-digit', minute: '2-digit' });
}

/**
 * Date and time, for the hover bubbles over the timeline and the build rail.
 * A build runs over days, so the time of day alone does not say which.
 */
function hoverStamp(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? t('time.unknown')
    : date.toLocaleString(localeFor(language), { dateStyle: 'medium', timeStyle: 'short' });
}

function ageLabel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return t('age.unknown');
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.round(value / 60000)} min`;
}

/**
 * How long the argon lasts, from the committed layers alone.
 *
 * The monitor cannot tell the reviewer a runway without a schema change, so it
 * is fitted here from the same per-layer combined reserve the argon chart
 * already plots: a least-squares slope of reserve against time over the trailing
 * window, restarted at any bottle change, then latest reserve / that rate. It is
 * hours to empty at the recent draw, in the gauge's own pressure units -- never
 * a volume, and never projected past what the layers actually show.
 */
function argonRunway() {
  const points = [];
  for (const layer of state.layers) {
    const combined = layer.argon_snapshot?.combined;
    const value = combined && combined.state === 'complete' ? combined.value : null;
    const at = Date.parse(layer.captured_at);
    if (typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(at)) continue;
    // A refill resets the level; the fit must not read the jump as a gain.
    if (points.length && value - points[points.length - 1].value >= TANK_CHANGE_RISE) {
      points.length = 0;
    }
    points.push({ value, at });
  }
  const recent = points.slice(-RUNWAY_WINDOW);
  if (recent.length < RUNWAY_MIN_POINTS) {
    return { hours: null, ratePerHour: null, reason: 'argon.reason.points' };
  }
  const hoursOf = (ms) => (ms - recent[0].at) / 3_600_000;
  const spanHours = hoursOf(recent[recent.length - 1].at);
  if (spanHours < RUNWAY_MIN_HOURS) {
    return { hours: null, ratePerHour: null, reason: 'argon.reason.time' };
  }
  const n = recent.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const point of recent) {
    const x = hoursOf(point.at);
    sx += x; sy += point.value; sxx += x * x; sxy += x * point.value;
  }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return { hours: null, ratePerHour: null, reason: 'argon.reason.span' };
  const slope = (n * sxy - sx * sy) / denom;
  const ratePerHour = -slope;
  if (ratePerHour <= 0) {
    return { hours: null, ratePerHour, reason: 'argon.reason.steady' };
  }
  const latest = recent[recent.length - 1].value;
  return { hours: latest > 0 ? latest / ratePerHour : 0, ratePerHour, reason: null };
}

// The channels an operator may look through, which is not every role that was
// published: see HIDDEN_ROLES. A role missing from mediaOrder sorts to -1 and
// would lead the row, under its raw name for want of a label -- so anything
// filtered here is filtered before it can do that, and before renderGrid()
// counts it among "all views".
function layerMedia(layer) {
  const media = Array.isArray(layer.media)
    ? layer.media.filter(item => item && typeof item.role === 'string' && typeof item.url === 'string' && !HIDDEN_ROLES.has(item.role))
    : [];
  if (media.length) {
    return [...media].sort((left, right) => mediaOrder.indexOf(left.role) - mediaOrder.indexOf(right.role));
  }
  return layer.key_view_url ? [{ role: 'key_view', stage: null, url: layer.key_view_url }] : [];
}

function preferredMedia(layer) {
  const media = layerMedia(layer);
  return defaultRoles.map(role => media.find(item => item.role === role)).find(Boolean) || media[0] || null;
}

/** Media for the role the operator is holding, falling back only when this layer lacks it. */
function currentMedia(layer) {
  if (!layer) return null;
  const media = layerMedia(layer);
  return media.find(item => item.role === state.selectedMediaRole) || preferredMedia(layer);
}

/** Build order, not arrival order: the same key the server sorts on. */
function byBuildOrder(left, right) {
  return (left.run_local_id ?? 0) - (right.run_local_id ?? 0)
    || left.index - right.index
    || left.id - right.id;
}

function mergeLayers(incoming) {
  const byId = new Map(state.layers.map(layer => [layer.id, layer]));
  let added = 0;
  for (const layer of incoming) {
    if (!byId.has(layer.id)) added += 1;
    byId.set(layer.id, layer);
  }
  state.layers = [...byId.values()].sort(byBuildOrder);
  invalidateSeries();
  return added;
}

// ---------- derived series ----------
// Everything here is a function of the loaded layers and nothing else -- the
// plotted series, the counts in the notice, how long the argon lasts, the units
// it is measured in. So it is computed when layers arrive rather than when the
// selection moves. Refitting a build's argon runway on every arrow press is
// both slow and a statement about the code that is not true: the runway is a
// property of the build, not of which layer is being looked at.

let seriesCache = null;

function invalidateSeries() { seriesCache = null; }

function series() {
  if (seriesCache) return seriesCache;
  let eligibleCount = 0;
  let flaggedCount = 0;
  for (const layer of state.layers) {
    if (eligible(layer)) eligibleCount += 1;
    if (isFlagged(layer)) flaggedCount += 1;
  }
  seriesCache = {
    area: areaSeries(state.layers),
    curve: curveSeries(state.layers),
    scan: scanSeries(state.layers),
    argon: argonSeries(state.layers),
    eligibleCount,
    flaggedCount,
    runway: argonRunway(),
    units: argonUnits(),
    elapsed: elapsedSeries(state.layers),
    basis: timeBasis(state.layers),
  };
  return seriesCache;
}

// ---------- image cache ----------
// Scrubbing swaps the stage image many times a second. Assigning a src that the
// browser has not decoded yet paints a blank frame first, which reads as a
// flicker, so decoded images are kept and only decoded ones are shown at once.

const imageCache = new Map();
// Budgeted in pixels rather than frames, because the frames are not small: a
// 1280x960 evidence frame is about five megabytes once decoded, so a cache of
// a hundred and twenty of them is most of a gigabyte on the phone that is
// meant to be reviewing a build in a corridor. This budget is roughly twenty
// full frames -- comfortably more than the prefetch radius and the all-views
// grid ask for at once.
const IMAGE_CACHE_PIXELS = 24e6;
const ASSUMED_PIXELS = 1280 * 960;
let cachedPixels = 0;

function trimImageCache() {
  // Insertion-ordered, so the oldest entries are the front of the map. The
  // frame on screen is re-inserted by showImage and so is never evicted.
  for (const [url, entry] of imageCache) {
    if (cachedPixels <= IMAGE_CACHE_PIXELS) break;
    if (url === stageImage.dataset.pending) continue;
    cachedPixels -= entry.pixels;
    imageCache.delete(url);
  }
}

function cached(url) {
  if (!url) return null;
  let entry = imageCache.get(url);
  if (!entry) {
    const image = new Image();
    entry = { image, ready: false, pixels: ASSUMED_PIXELS };
    imageCache.set(url, entry);
    cachedPixels += entry.pixels;
    image.decoding = 'async';
    image.addEventListener('load', () => {
      entry.ready = true;
      if (imageCache.get(url) === entry) {
        cachedPixels += (image.naturalWidth * image.naturalHeight) - entry.pixels;
        entry.pixels = image.naturalWidth * image.naturalHeight;
      }
      if (stageImage.dataset.pending === url) showImage(url);
    });
    image.addEventListener('error', () => { entry.failed = true; });
    image.src = url;
    trimImageCache();
  }
  return entry;
}

function showImage(url) {
  if (!url) {
    stageImage.removeAttribute('src');
    stageImage.dataset.pending = '';
    return;
  }
  const entry = cached(url);
  stageImage.dataset.pending = url;
  if (entry.ready) {
    if (stageImage.getAttribute('src') !== url) stageImage.src = url;
    stage.classList.remove('is-loading');
    return;
  }
  if (entry.failed) { stage.classList.remove('is-loading'); return; }
  // Hold the previous frame rather than blanking the stage.
  stage.classList.add('is-loading');
  if (!stageImage.getAttribute('src')) stageImage.src = url;
}

function prefetchAround(index) {
  const role = state.selectedMediaRole;
  for (let offset = -PREFETCH_RADIUS; offset <= PREFETCH_RADIUS; offset += 1) {
    const layer = detailed(state.layers[index + offset]);
    if (!layer) continue;
    const media = layerMedia(layer).find(item => item.role === role) || preferredMedia(layer);
    if (media) cached(media.url);
  }
}

// ---------- stage geometry ----------

/**
 * One aspect ratio for every view, held for the whole session.
 *
 * Detector renderings and raw frames do not share a shape — renewal stages are
 * cropped to the bed — so letting each image size the stage made the panel jump
 * on every toggle. The box is fixed and images are contained inside it.
 */
function resolveStageAspect() {
  if (state.stageAspect) return state.stageAspect;
  for (const role of ['raw_after', 'diagnostic_overlay', 'raw_before', 'key_view']) {
    for (const layer of state.detail.values()) {
      const media = layerMedia(layer).find(item => item.role === role);
      if (media && media.width > 0 && media.height > 0) {
        state.stageAspect = media.width / media.height;
        return state.stageAspect;
      }
    }
  }
  return null;
}

// On the grid rather than the stage: the viewer's column is sized from the
// same ratio, so the stage fills it at full height with no dark bands.
function applyStageAspect() {
  const aspect = resolveStageAspect();
  selectedGrid.style.setProperty('--stage-aspect', aspect ? String(aspect) : '4 / 3');
}

function applyTransform() {
  stageImage.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`;
  stage.classList.toggle('is-zoomed', view.scale > 1.001);
  viewport.style.touchAction = view.scale > 1.001 ? 'none' : 'pan-y';
  el('zoom-reset').textContent = `${view.scale.toFixed(view.scale < 10 ? 1 : 0)}×`;
}

function clampPan() {
  const bounds = viewport.getBoundingClientRect();
  const slackX = Math.max(0, (bounds.width * view.scale - bounds.width) / 2);
  const slackY = Math.max(0, (bounds.height * view.scale - bounds.height) / 2);
  view.x = clamp(view.x, -slackX, slackX);
  view.y = clamp(view.y, -slackY, slackY);
}

/** Zoom about a viewport point so the pixel under the finger stays under it. */
function zoomAt(nextScale, clientX, clientY) {
  const bounds = viewport.getBoundingClientRect();
  const target = clamp(nextScale, 1, MAX_SCALE);
  const originX = clientX - bounds.left - bounds.width / 2;
  const originY = clientY - bounds.top - bounds.height / 2;
  const ratio = target / view.scale;
  view.x = originX - (originX - view.x) * ratio;
  view.y = originY - (originY - view.y) * ratio;
  view.scale = target;
  if (view.scale <= 1.001) { view.scale = 1; view.x = 0; view.y = 0; }
  clampPan();
  applyTransform();
}

function resetZoom() { view.scale = 1; view.x = 0; view.y = 0; applyTransform(); }

function setGrid(showing) {
  state.grid = showing;
  stage.classList.toggle('is-grid', showing);
  stageGrid.hidden = !showing;
  gridToggle.setAttribute('aria-pressed', String(showing));
  const action = showing ? 'view.single' : 'view.grid';
  gridToggle.dataset.i18nAria = action;
  gridToggle.setAttribute('aria-label', t(action));
  gridToggle.title = t(action);
  renderStage();
  writeHash();
}

function renderGrid(layer) {
  stageGrid.replaceChildren();
  const media = layerMedia(layer);
  stageGrid.style.setProperty('--grid-columns', String(gridColumns(media.length)));
  for (const item of media) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = `grid-tile ${item.role === state.selectedMediaRole ? 'is-current' : ''}`;
    tile.setAttribute('role', 'listitem');
    const image = document.createElement('img');
    image.loading = 'lazy';
    image.src = item.url;
    image.alt = `${t('layer', { index: layer.index })} ${mediaLabel(item.role)}`;
    const label = document.createElement('span');
    label.textContent = mediaLabel(item.role);
    tile.append(image, label);
    // Tapping a tile is how you go from comparing to inspecting.
    tile.addEventListener('click', () => {
      state.selectedMediaRole = item.role;
      setGrid(false);
      renderSelector();
    });
    stageGrid.append(tile);
  }
}

function setFill(filling) {
  state.fill = filling;
  stage.classList.toggle('is-filled', filling);
  fillToggle.setAttribute('aria-pressed', String(filling));
  const action = filling ? 'view.fit' : 'view.fill';
  fillToggle.dataset.i18nAria = action;
  fillToggle.setAttribute('aria-label', t(action));
  fillToggle.title = t(action);
}

// ---------- deep links ----------
// State lives in the fragment, not the query, so a shared link costs no round
// trip and cannot collide with the PHP router under a base-path install.
// A followed session is addressed as `live` rather than by whichever layer
// happened to be newest when the link was copied.


// Opening a shared link runs loads that would each write the hash, overwriting
// the link before it has been read. Writes are held until the link is applied.
let applyingHash = window.location.hash.length > 1;

function hashParams() {
  return new URLSearchParams(window.location.hash.replace(/^#/, ''));
}

function writeHash() {
  const chosen = currentSelection();
  if (chosen === null || applyingHash) return;
  const parameters = new URLSearchParams();
  parameters.set('m', chosen.monitor);
  parameters.set('s', chosen.session === null ? 'unassigned' : String(chosen.session));
  if (state.follow) {
    parameters.set('live', '1');
  } else {
    const layer = selected();
    if (layer) {
      parameters.set('r', String(layer.run_local_id));
      parameters.set('l', String(layer.index));
    }
  }
  if (state.selectedMediaRole) parameters.set('v', state.selectedMediaRole);
  if (state.grid) parameters.set('grid', '1');
  const next = `#${parameters}`;
  // replaceState does not fire hashchange, so this never re-enters applyHash.
  if (next !== window.location.hash) history.replaceState(null, '', next);
}

/** Select the session a link names, comparing parsed values rather than
 *  rebuilt JSON: the session id's type depends on the driver behind the API. */
function selectSessionFromHash(parameters) {
  const monitor = parameters.get('m');
  const session = parameters.get('s');
  if (!monitor || !session) return false;
  const option = [...select.options].find(item => {
    if (!item.value) return false;
    const chosen = JSON.parse(item.value);
    return String(chosen.monitor) === monitor
      && String(chosen.session ?? 'unassigned') === session;
  });
  if (!option || select.value === option.value) return Boolean(option);
  select.value = option.value;
  updateSessionControls();
  return true;
}

/**
 * Open the layer a link addresses.
 *
 * The session index carries the whole build, so this is a lookup rather than
 * the paging walk it used to be: a link into layer 3,000 of a long build no
 * longer costs a dozen round trips before it can answer, and a layer that is
 * genuinely absent is now known to be absent rather than merely not reached.
 */
function focusHashLayer(parameters) {
  const run = Number(parameters.get('r'));
  const index = Number(parameters.get('l'));
  if (!parameters.get('r') || !parameters.get('l') || !Number.isFinite(run) || !Number.isFinite(index)) {
    return false;
  }
  const layer = state.layers.find(item => item.run_local_id === run && item.index === index);
  if (layer) {
    setFollow(false);
    activateLayer(layer, false);
    return true;
  }
  setNotice(t('notice.link_missing', { layer: index, run }), true);
  return false;
}

async function applyHash() {
  const parameters = hashParams();
  applyingHash = true;
  try {
    if (parameters.get('m')) {
      if (selectSessionFromHash(parameters)) await loadLayers();
      const role = parameters.get('v');
      if (role) state.selectedMediaRole = role;
      await focusHashLayer(parameters);
      if (parameters.get('grid') === '1') setGrid(true);
      else { renderSelector(); renderStage(); }
    }
  } catch (error) {
    // A deep link is a convenience, and a stale one must cost nothing. The
    // session it names may be gone, the layer id may have been republished
    // under a different number, the network may simply have blinked. Failing
    // here used to take the whole live loop down with it, because the poll was
    // scheduled after this step rather than independently of it.
    setNotice(t('notice.link_error', { error: error.message }), true);
  } finally {
    applyingHash = false;
  }
  writeHash();
}

// ---------- data loading ----------

async function loadSessions(preserve = false) {
  const payload = await api('/api/v1/sessions?limit=100');
  state.sessions = payload.sessions;
  if (renderSessionOptions(preserve)) return;
  await loadLayers();
}

function renderSessionOptions(preserve = false) {
  const previous = select.value;
  select.replaceChildren();
  if (!state.sessions.length) {
    select.append(new Option(t('session.empty'), ''));
    updateSessionControls();
    setNotice(t('notice.empty'));
    return true;
  }
  for (const session of state.sessions) {
    const value = JSON.stringify({ monitor: session.monitor_instance_id, session: session.session_local_id });
    const title = session.session_name || t('session.unassigned');
    const label = session.archive ? t(`archive.${session.archive.state}`)
      : session.session_state === 'ended' ? t('session.ended') : '';
    const status = label ? ' / ' + label : '';
    select.append(new Option(`${title} / ${t('session.layers', { count: session.layer_count })}${status}`, value));
  }
  if (preserve && [...select.options].some(option => option.value === previous)) {
    select.value = previous;
    updateSessionControls();
    return true;
  }
  updateSessionControls();
  return false;
}

/** The chosen session, or null while the picker still holds its placeholder. */
function currentSelection() {
  if (!select.value) return null;
  try {
    return JSON.parse(select.value);
  } catch {
    return null;
  }
}

function currentSessionRecord() {
  const chosen = currentSelection();
  return chosen === null ? null : state.sessions.find(session => (
    session.monitor_instance_id === chosen.monitor && session.session_local_id === chosen.session
  )) || null;
}

function updateSessionControls() {
  const session = currentSessionRecord();
  const eligible = session && !session.storage_unavailable && session.session_local_id !== null
    && typeof session.session_name === 'string' && session.session_name
    && session.session_state === 'ended';
  deleteSessionOpen.hidden = !eligible || (session.archive && session.archive.state !== 'ready');
  storage.render(eligible ? session : null);
}

let deletionTarget = null;
function openSessionDeletion() {
  const session = currentSessionRecord();
  if (!session || session.session_local_id === null || !session.session_name || session.session_state !== 'ended') return;
  // A session poll must never change what the operator confirmed.
  deletionTarget = session;
  deleteSessionConfirmation.value = '';
  deleteSessionToken.value = '';
  deleteSessionStatus.textContent = '';
  el('delete-session-description').textContent = t(session.archive ? 'delete.archived' : 'delete.description', {
    name: session.session_name || t('session.unassigned'), count: session.layer_count,
  });
  deleteSessionDialog.showModal();
  deleteSessionConfirmation.focus();
}

async function deleteCurrentSession(event) {
  event.preventDefault();
  const session = deletionTarget;
  if (!session || session.session_local_id === null || !session.session_name || session.session_state !== 'ended') {
    deleteSessionStatus.textContent = t('delete.ended_only');
    return;
  }
  if (deleteSessionConfirmation.value !== session.session_name) {
    deleteSessionStatus.textContent = t('delete.name_mismatch');
    return;
  }
  const submit = el('delete-session-confirm');
  submit.disabled = true;
  deleteSessionStatus.textContent = t('delete.working');
  try {
    const result = await api('/api/v1/sessions', {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'X-SLM-Session-Delete-Action': '1',
        'X-SLM-Session-Delete-Authorization': `Bearer ${deleteSessionToken.value}`,
      },
      body: JSON.stringify({
        ...(session.archive ? { expected_archive_id: session.archive.id } : {}),
        expected_layer_count: Number(session.layer_count),
        expected_session_name: session.session_name,
        monitor_instance_id: session.monitor_instance_id,
        session_local_id: Number(session.session_local_id),
      }),
    });
    deleteSessionToken.value = '';
    deleteSessionDialog.close();
    window.location.hash = '';
    window.location.reload();
    return result;
  } catch (error) {
    deleteSessionStatus.textContent = t('delete.error', { error: error.message });
  } finally {
    submit.disabled = false;
  }
}

function sessionParameters(limit = '250') {
  const chosen = currentSelection();
  if (chosen === null) return null;
  const parameters = new URLSearchParams({ monitor_instance_id: chosen.monitor });
  if (limit !== null) parameters.set('limit', limit);
  if (chosen.session === null) parameters.set('unassigned', 'true');
  else parameters.set('session_id', chosen.session);
  return parameters;
}

// Selecting a session while the previous load is still in flight used to be
// dropped by the in-flight guard: the picker moved, the layers did not, and the
// viewer showed one session's frames under another's name. A reset always
// supersedes, and a superseded response is discarded when it lands.
let loadToken = 0;

/**
 * Load the whole session's timeline in one request.
 *
 * The index carries only what the strip, the severity scrubber, the charts and
 * the argon runway read -- about 161 bytes a layer against the 4,517 the full
 * row costs, most of which is a metrics dict nothing here displays. A build of
 * thousands used to arrive fifteen pages at a time, and the operator had to
 * keep pressing for them; worse, the defect rate and the hours of argon left
 * were fitted over however many pages had been pressed for, so the figures
 * moved when the button was pressed. Over the whole build they are properties
 * of the build.
 *
 * Per-layer detail -- the media, the metrics, the processor, the reading ages
 * -- is fetched for the layers actually being looked at. See ensureDetail().
 */
async function loadLayers() {
  if (!select.value) return;
  const token = ++loadToken;
  state.loading = true;
  if (state.playing) setPlaying(false);
  try {
    const parameters = sessionParameters(null);
    if (parameters === null) return;
    const payload = await api(`/api/v1/layers/index?${parameters}`);
    if (token !== loadToken) return;
    state.layers = [];
    state.detail.clear();
    state.stageAspect = null;
    state.selectedMediaRole = null;
    imageCache.clear();
    cachedPixels = 0;
    resetZoom();
    mergeLayers(payload.layers);
    state.truncated = Boolean(payload.truncated);
    state.build = normalizeBuild(payload.build);
    state.sessionStatus = null;
    applySessionStatus(payload.session);
    state.latestId = payload.latest_id || 0;
    state.follow = true;
    state.unseen = 0;
    state.window = { from: 0, count: state.layers.length };
    state.selectedId = state.layers.at(-1)?.id ?? null;
    // Every way of changing session passes through here; the chamber log
    // follows, and starts empty rather than drawing the last session's rows.
    if (chamberLogKey() !== chamberLog.key) loadChamberLog(true);
    loadGeometry();
    reportCounts();
    render();
    // The address bar is the share affordance, so it carries a usable link from
    // the first load rather than only after the operator touches something.
    writeHash();
    if (state.selectedId != null) {
      requestAnimationFrame(() => revealLayerChip(state.selectedId, 'auto'));
      await ensureDetail(selectedIndex());
    }
  } finally {
    // A superseded load must not clear the flag out from under the newer one.
    if (token === loadToken) state.loading = false;
  }
}

// ---------- per-layer detail ----------

// Detail rows are the heavy ones -- the metrics dict alone is a third of a
// layer -- so what has been fetched is bounded like the image cache is. A drag
// across a long build would otherwise pull the whole thing back in behind the
// index that exists precisely to avoid that.
const DETAIL_CACHE_LIMIT = 400;

function rememberDetail(layer) {
  state.detail.delete(layer.id);
  state.detail.set(layer.id, layer);
  // Insertion-ordered, so the front is the least recently fetched. The layer on
  // screen was just re-inserted and so is never the one dropped.
  while (state.detail.size > DETAIL_CACHE_LIMIT) {
    state.detail.delete(state.detail.keys().next().value);
  }
}

/**
 * Fetch the detail for the selection and the layers either side of it.
 *
 * Called when the selection settles, not while it is moving: a drag passes
 * hundreds of layers the operator is not stopping on, and asking for each of
 * them put a hundred requests on the uplink for frames nobody looked at. The
 * neighbours come in the same request as the selection, so stepping and
 * releasing a drag find the next layer's facts already here.
 *
 * Requests in flight are not repeated, and a failure leaves the timeline alone
 * -- the strip and the charts are drawn from the index, which is already here.
 */
async function ensureDetail(index) {
  // Scrubbing only. A drag passes hundreds of layers a second and must not ask
  // for any of them; playing passes six, and a window of detail covers several
  // seconds of it -- roughly one request per four seconds of playback. Not
  // fetching while playing was why a build played back in one view kept
  // flicking to another: layers whose detail had not arrived fell back to the
  // index's preview, which is the analysis view whatever view is being held.
  if (state.scrubbing) return;
  const known = offset => {
    const layer = state.layers[index + offset];
    return !layer || state.detail.has(layer.id) || state.detailPending.has(layer.id);
  };
  // Only go back to the server when the layers about to be stepped onto are
  // missing, not whenever the edge of the window is. Asking on every keypress
  // would put one request per arrow press on a plant uplink to fetch one layer.
  let atEdge = false;
  for (let offset = -DETAIL_CORE; offset <= DETAIL_CORE; offset += 1) {
    if (!known(offset)) { atEdge = true; break; }
  }
  if (!atEdge) return;
  const wanted = [];
  for (let offset = -DETAIL_RADIUS; offset <= DETAIL_RADIUS; offset += 1) {
    const layer = state.layers[index + offset];
    if (!layer || state.detail.has(layer.id) || state.detailPending.has(layer.id)) continue;
    wanted.push(layer.id);
  }
  if (!wanted.length) return;
  const parameters = sessionParameters(null);
  if (parameters === null) return;
  parameters.set('ids', wanted.join(','));
  for (const id of wanted) state.detailPending.add(id);
  try {
    const payload = await api(`/api/v1/layers?${parameters}`);
    applySessionStatus(payload.session);
    for (const layer of payload.layers) rememberDetail(layer);
    applyStageAspect();
    // Only the parts that read detail; the layers did not change. The strip is
    // redrawn because which of it is held locally just did.
    renderSelector();
    renderStage();
    renderSidebar();
    decisionPanel.sync();
    renderScrubber();
  } catch (error) {
    setNotice(t('notice.detail_error', { error: error.message }), true);
  } finally {
    for (const id of wanted) state.detailPending.delete(id);
  }
}

/**
 * The layer with its detail where that has arrived.
 *
 * A detail row is a superset of an index row, so this is the index row until
 * the fetch lands and the full row afterwards. Callers that need media must
 * check `detailLoaded` rather than an empty media list: not loaded yet and
 * nothing was published are different answers, and the second one is a fault.
 */
function detailed(layer) {
  if (!layer) return null;
  return state.detail.get(layer.id) ?? layer;
}

function detailLoaded(layer) {
  return Boolean(layer && state.detail.has(layer.id));
}

/**
 * Whether the selection is travelling rather than settled.
 *
 * Both a drag and playback fall back to each layer's preview where its detail
 * has not arrived, and neither is a moment to poll for new layers. They differ
 * in what they may ask the server for: see ensureDetail().
 */
function moving() {
  return state.scrubbing || state.playing;
}

function reportCounts(extra = '') {
  const { eligibleCount: completed, flaggedCount: flagged } = series();
  const unavailable = state.layers.length - completed;
  const behind = state.unseen && !state.follow
    ? t('notice.behind', {
      count: state.unseen,
      noun: t(state.unseen === 1 ? 'noun.layer' : 'noun.layers'),
    })
    : '';
  // A build past the index cap is said out loud. Every figure on this page is
  // computed over the layers named here, so a timeline that is quietly missing
  // its start would make the defect rate and the argon runway quietly wrong.
  const capped = state.truncated
    ? t('notice.truncated')
    : '';
  setNotice(
    `${t('notice.counts', { total: state.layers.length, completed, flagged, unavailable })}${behind}${capped}${extra}`,
    state.truncated,
  );
}

// ---------- live updates ----------

// At most one automatic reload per this long, so a site that keeps refusing
// cannot put the page into a reload loop.
const ACCESS_RELOAD_GAP_MS = 5 * 60 * 1000;
const ACCESS_RELOAD_KEY = 'slm-review-access-reload';

/** Whether reloading now would throw away something the reviewer is doing. */
function reloadWouldLoseWork() {
  const active = document.activeElement;
  return Boolean(
    document.querySelector('dialog[open]')
    || (active && ['INPUT', 'TEXTAREA'].includes(active.tagName))
    || decisionPanel.holdsUnsavedWork(),
  );
}

/**
 * A live poll the site itself refused, rather than this application.
 *
 * A 401 or 403 with no JSON body comes from cPanel Directory Privacy or the
 * host in front of PHP, and a background request cannot answer it: retrying
 * the same fetch only collects the same refusal, which is why the viewer used
 * to sit on "Retrying" forever while a manual reload fixed it. A navigation
 * can re-run the sign-in, so the page reloads itself -- the selection and view
 * are in the URL hash and survive. It first asks for the page itself: a 200
 * or a 401 (the password prompt a navigation shows) means a reload will land
 * somewhere useful, while a 403 for the page too means the site is refusing
 * this browser outright, and reloading would only swap this page for the
 * host's error page.
 *
 * Returns the notice key to show, or null when a reload has started.
 */
async function recoverSiteAccess() {
  const last = Number(window.sessionStorage?.getItem(ACCESS_RELOAD_KEY) || 0);
  if (Date.now() - last < ACCESS_RELOAD_GAP_MS || document.hidden || reloadWouldLoseWork()) {
    return 'notice.access_reload';
  }
  let pageStatus = 0;
  try {
    pageStatus = (await fetch(window.location.pathname, { cache: 'no-store' })).status;
  } catch { /* offline: retrying is the right answer, not a reload */ }
  if (pageStatus !== 200 && pageStatus !== 401) return 'notice.access_reload';
  window.sessionStorage?.setItem(ACCESS_RELOAD_KEY, String(Date.now()));
  writeHash();
  window.location.reload();
  return null;
}

function schedulePoll(delay = POLL_MIN_MS) {
  window.clearTimeout(state.pollTimer);
  state.pollDelay = delay;
  state.pollTimer = window.setTimeout(poll, delay);
}

async function poll() {
  if (document.hidden || !select.value || state.loading || moving()) {
    schedulePoll(POLL_MIN_MS);
    return;
  }
  try {
    const parameters = sessionParameters();
    if (parameters === null) { schedulePoll(POLL_MIN_MS); return; }
    parameters.set('since_id', String(state.latestId));
    // Never answered from the HTTP cache: the same URL repeats while a poll is
    // failing, and a cached refusal would outlive whatever caused it.
    const payload = await api(`/api/v1/layers?${parameters}`, { cache: 'no-store' });
    applySessionStatus(payload.session);
    // The poll returns full rows, so a layer that arrives live is already
    // detailed: following a build never waits for a second request.
    for (const layer of payload.layers) rememberDetail(layer);
    const wasWhole = isWholeBuild(state.window, state.layers.length);
    const added = mergeLayers(payload.layers);
    // A build being watched from end to end keeps showing all of itself as it
    // grows; one zoomed into a stretch is left where the operator put it.
    if (wasWhole) state.window = { from: 0, count: state.layers.length };
    state.latestId = Math.max(state.latestId, payload.latest_id || 0);
    // The total can appear mid-session: a session opened before its first
    // job-bearing layer landed has none until one does.
    const build = normalizeBuild(payload.build);
    if (build) state.build = build;
    // Not yet published, or a download that failed: look again now and then.
    if ((model.status === 'absent' || model.status === 'error')
      && Date.now() - model.checkedAt > MODEL_RECHECK_MS) loadGeometry();
    if (added) {
      applyStageAspect();
      const last = state.layers.at(-1);
      if (state.follow && last) {
        state.unseen = 0;
        state.selectedId = last.id;
        render();
        // The strip follows the new layer sideways; the page itself never
        // moves on its own, wherever the reviewer has scrolled to.
        revealLayerChip(last.id, 'smooth');
      } else {
        state.unseen += added;
        render();
      }
      updateFollowLabel();
    } else {
      // A live ETA expires while a printer is quiet, even without a new row.
      renderBuildRail();
    }
    // Recovering from a failed poll has to clear the error text, not just its
    // styling, even on a tick that brought nothing new.
    if (added || notice.classList.contains('error')) reportCounts();
    // A full page means the viewer is behind; drain it before idling again.
    schedulePoll(payload.more ? 250 : POLL_MIN_MS);
  } catch (error) {
    let key = 'notice.live_error';
    if (error.fromSite && [401, 403].includes(error.status)) {
      key = await recoverSiteAccess();
      if (!key) return;
    }
    setNotice(t(key, { error: error.message }), true);
    schedulePoll(Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, state.pollDelay * 2)));
  }
}

function updateFollowLabel() {
  const key = followingLabelKey(state.follow, state.unseen, state.sessionStatus?.state);
  const label = t(key, { count: state.unseen });
  followToggle.querySelector('.follow-text').textContent = label;
  followToggle.classList.toggle('has-backlog', !state.follow && state.unseen > 0);
}

function applySessionStatus(session) {
  if (!session || !['active', 'ended', 'unassigned'].includes(session.state)) return;
  if (state.sessionStatus?.state === session.state
      && state.sessionStatus?.ended_at === session.ended_at) return;
  state.sessionStatus = session;
  const selected = select.value;
  for (const entry of state.sessions) {
    const value = JSON.stringify({ monitor: entry.monitor_instance_id, session: entry.session_local_id });
    if (value === selected) {
      entry.session_state = session.state;
      entry.ended_at = session.ended_at;
      break;
    }
  }
  renderSessionOptions(true);
  updateFollowLabel();
  renderBuildRail();
}

function setFollow(following) {
  state.follow = following;
  if (following) state.unseen = 0;
  followToggle.setAttribute('aria-pressed', String(following));
  followToggle.classList.toggle('is-following', following);
  updateFollowLabel();
  if (following) {
    const last = state.layers.at(-1);
    if (last && last.id !== state.selectedId) activateLayer(last, false);
    schedulePoll(500);
  }
  writeHash();
}

// ---------- rendering ----------

/**
 * Everything that depends on which layer is selected, and nothing that does not.
 *
 * Stepping a layer moves a highlight, a frame and a playhead. It does not
 * change the timeline, the severity strip or build charts, so those are left
 * alone: redrawing them per keystroke cost most of a second on a long build.
 */
function renderSelection() {
  renderSelector();
  renderStage();
  renderSidebar();
  decisionPanel.sync();
  markSelectedChip();
  positionPlayhead();
  drawChartSelection();
  updateModelCut();
}

/** Everything above, plus the parts that change only when layers arrive. */
function render() {
  renderBuildRail();
  renderScrubber();
  renderNavigator();
  renderFilmstrip();
  renderDefectChart();
  renderArgonChart();
  renderScanChart();
  renderChamberLogChart();
  updateModelRanks();
  renderModel();
  renderSelection();
}

function activateLayer(layer, userDriven = true) {
  if (!layer) return;
  // Any deliberate move of the selection takes the transport back from the
  // player: it is a convenience, not something to fight for the timeline.
  if (userDriven && state.playing) setPlaying(false);
  state.selectedId = layer.id;
  if (state.layers.at(-1)?.id === layer.id) state.unseen = 0;
  updateFollowLabel();
  if (userDriven) {
    const isLast = state.layers.at(-1)?.id === layer.id;
    if (state.follow !== isLast) setFollow(isLast);
  }
  keepSelectionVisible();
  renderSelection();
  ensureDetail(selectedIndex());
  revealLayerChip(layer.id, state.scrubbing ? 'auto' : 'smooth');
  writeHash();
}

// ---------- playback ----------

/**
 * Walk forward through the build a layer at a time.
 *
 * A recoat fault reads as a shape that grows over a run of layers, and stepping
 * to it one arrow press at a time makes that hard to see. Playing shows each
 * layer's preview -- the same path a drag takes, for the same reason -- and
 * stops at the end of the build or the moment the operator takes over. The
 * evidence for wherever it stopped is loaded then.
 */
function setPlaying(playing, direction = state.playDirection) {
  const next = playing && state.layers.length > 1 && roomToPlay(direction);
  if (next === state.playing && direction === state.playDirection) {
    if (!next) stopPlayback();
    return;
  }
  state.playing = next;
  state.playDirection = direction;
  window.clearInterval(state.playTimer);
  updateTransport();
  if (next) {
    // Playing is a way of looking through a build, so it stops following the
    // live end rather than fighting the poll for the selection.
    if (state.follow) setFollow(false);
    startPlayTimer();
  } else {
    stopPlayback();
  }
}

function startPlayTimer() {
  window.clearInterval(state.playTimer);
  state.playTimer = window.setInterval(playTick, PLAY_INTERVAL_MS / state.playSpeed);
}

/** One step round the speeds; a build already playing changes pace in place. */
function cyclePlaySpeed() {
  state.playSpeed = nextPlaySpeed(state.playSpeed);
  writePreference(PLAY_SPEED_KEY, String(state.playSpeed));
  if (state.playing) startPlayTimer();
  renderPlaySpeed();
}

function renderPlaySpeed() {
  const label = `${String(state.playSpeed).replace('.', decimalSeparator())}×`;
  playSpeedButton.textContent = label;
  playSpeedButton.dataset.speed = String(state.playSpeed);
  playSpeedButton.setAttribute('aria-label', t('timeline.speed', { speed: label }));
  playSpeedButton.title = t('timeline.speed_title', { speed: label });
}

function decimalSeparator() {
  return (0.5).toLocaleString(localeFor(language)).replace(/\d/g, '') || '.';
}

/** Whether there is any build left in the direction asked for. */
function roomToPlay(direction) {
  const at = selectedIndex();
  return direction > 0 ? at < state.layers.length - 1 : at > 0;
}

/** The transport reflects both what it is doing and what it could do. */
function updateTransport() {
  const forward = state.playing && state.playDirection > 0;
  const backward = state.playing && state.playDirection < 0;
  playToggle.setAttribute('aria-pressed', String(forward));
  playBack.setAttribute('aria-pressed', String(backward));
  playToggle.setAttribute('aria-label', t(forward ? 'timeline.stop' : 'timeline.play'));
  playBack.setAttribute('aria-label', t(backward ? 'timeline.stop' : 'timeline.play_back'));
  // The shortcuts the footer used to spell out live on the controls they
  // stand for.
  playToggle.title = playToggle.getAttribute('aria-label');
  playBack.title = playBack.getAttribute('aria-label');
  stepBackButton.title = `${t('timeline.previous')} (←)`;
  stepForwardButton.title = `${t('timeline.next')} (→)`;
  findingBack.title = `${t('timeline.previous_finding')} (Shift+N)`;
  findingForward.title = `${t('timeline.next_finding')} (N)`;
  renderPlaySpeed();
  // A control that does nothing when pressed reads as a broken one.
  const total = state.layers.length;
  const at = selectedIndex();
  playToggle.disabled = total < 2 || (!forward && at >= total - 1);
  playBack.disabled = total < 2 || (!backward && at <= 0);
  stepForwardButton.disabled = total < 2 || at >= total - 1;
  stepBackButton.disabled = total < 2 || at <= 0;
  findingForward.disabled = nextFinding(state.layers, at, 1) == null;
  findingBack.disabled = nextFinding(state.layers, at, -1) == null;
}

function stopPlayback() {
  window.clearInterval(state.playTimer);
  state.playTimer = null;
  state.playing = false;
  updateTransport();
  // Settled: the frame the operator is now looking at earns its evidence.
  renderSelection();
  ensureDetail(selectedIndex());
  writeHash();
}

function playTick() {
  const next = state.layers[selectedIndex() + state.playDirection];
  if (!next) { setPlaying(false); return; }
  state.selectedId = next.id;
  keepSelectionVisible();
  // Keep the detail window ahead of the playhead. Without this, playback runs
  // off the end of what is held after a dozen layers and every layer after
  // that falls back to the index's preview -- which is the analysis view
  // whatever view the operator is holding, so a build played back in one view
  // starts flicking to another.
  ensureDetail(selectedIndex());
  // The parts that change per layer only. The hash is written once on stop
  // rather than a hundred times on the way there.
  renderStage();
  positionPlayhead();
  markSelectedChip();
  followSelectionCheaply();
  revealLayerChip(next.id, 'auto');
}

/**
 * The views that point at the selected layer and cost no layout: the charts'
 * marker (a cached bitmap blitted back plus one line each), the argon card's
 * readout (a few text nodes) and the 3D cut (a uniform and at most one redraw
 * per frame). A drag or playback moves them with the frame; the layer card
 * and decision panel still wait for it to stop.
 */
function followSelectionCheaply() {
  drawChartSelection();
  renderArgonReadout();
  updateModelCut();
}

/** Everything a drag moves frame by frame, whichever strip or chart it is on. */
function previewSelection() {
  renderStage();
  positionPlayhead();
  markSelectedChip();
  followSelectionCheaply();
}

playToggle.addEventListener('click', () => setPlaying(!(state.playing && state.playDirection > 0), 1));
playBack.addEventListener('click', () => setPlaying(!(state.playing && state.playDirection < 0), -1));
playSpeedButton.addEventListener('click', cyclePlaySpeed);
renderPlaySpeed();
stepBackButton.addEventListener('click', () => stepLayer(-1));
stepForwardButton.addEventListener('click', () => stepLayer(1));

/** Jump to the next flagged layer, which is what the strip is scanned for. */
function goToFinding(direction) {
  const at = nextFinding(state.layers, selectedIndex(), direction);
  if (at == null) return;
  activateLayer(state.layers[at]);
}

findingBack.addEventListener('click', () => goToFinding(-1));
findingForward.addEventListener('click', () => goToFinding(1));

function stepLayer(offset) {
  const next = state.layers[clamp(selectedIndex() + offset, 0, state.layers.length - 1)];
  if (next && next.id !== state.selectedId) activateLayer(next);
}

function renderSelector() {
  const selector = el('evidence-selector');
  const chosen = selected();
  const layer = detailed(chosen);
  const media = layer ? layerMedia(layer) : [];
  const current = currentMedia(layer);
  const shown = current?.role ?? state.selectedMediaRole;
  // While a layer's detail is still coming, keep the tabs already on screen.
  // Which views exist is a property of the session's publication set, not of
  // one layer, and emptying the row collapsed it -- taking 47px out of the
  // panel and putting it back a moment later, under the operator's thumb.
  if (!media.length && !detailLoaded(chosen) && selector.children.length) {
    for (const button of selector.children) {
      const isShown = button.dataset.role === shown;
      button.className = isShown ? 'selected' : '';
      button.setAttribute('aria-selected', String(isShown));
    }
    return;
  }
  selector.replaceChildren();
  for (const item of media) {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'tab';
    button.className = item.role === shown ? 'selected' : '';
    button.setAttribute('aria-selected', String(item.role === shown));
    button.textContent = mediaLabel(item.role);
    button.dataset.role = item.role;
    button.addEventListener('click', () => {
      state.selectedMediaRole = item.role;
      renderSelector();
      renderStage();
      writeHash();
    });
    selector.append(button);
  }
  // Keep the held view reachable: number keys and narrow phones both leave it
  // outside the visible run of the row.
  selector.classList.toggle('is-scrollable', selector.scrollWidth > selector.clientWidth + 1);
  revealInRow(selector, selector.querySelector('button.selected'));
}

/**
 * Bring an item into view along its own row only. `scrollIntoView` with
 * block 'nearest' also scrolls the page whenever the row is off screen, so
 * selecting a layer from the scrubber -- below the frame, with this row above
 * it -- threw the page back up to the tabs.
 */
function revealInRow(row, item) {
  if (!item || row.scrollWidth <= row.clientWidth) return;
  const box = row.getBoundingClientRect();
  const at = item.getBoundingClientRect();
  if (at.left < box.left) row.scrollLeft -= box.left - at.left;
  else if (at.right > box.right) row.scrollLeft += at.right - box.right;
}

/**
 * What the stage is showing of the selected layer, beside its heading.
 *
 * Nothing is drawn over the frame: a pill there covered text the printer burns
 * into the image. The layer number is the card's own heading, the position and
 * elapsed time sit in its kicker (positionPlayhead()), and this note follows
 * them -- a preview is a small image shown large, and nobody should read a
 * verdict off it.
 */
function setStageHint(layer, noteKey = null, values = {}) {
  layerViewNote.textContent = layer && noteKey ? t(noteKey, values) : '';
}

function renderStage() {
  const chosen = selected();
  const layer = detailed(chosen);
  if (!layer) {
    showImage(null);
    stageEmpty.hidden = false;
    stageEmpty.textContent = t('evidence.none_data');
    setStageHint(null);
    return;
  }
  const current = currentMedia(layer);
  if (!current) {
    // Frames follow the finger along the timeline, and a drag crosses hundreds
    // of layers whose detail is deliberately not fetched. The index names a
    // chip image for every layer, so the drag shows that and says it is doing
    // so; the evidence itself loads when the drag stops. It is captioned as a
    // preview because with a published thumbnail role it is a small image shown
    // large, and nobody should read a verdict off a softened picture.
    const preview = moving() ? chosen?.preview_url : null;
    if (preview) {
      stage.classList.remove('is-waiting');
      stageEmpty.hidden = true;
      setStageHint(layer, 'evidence.preview_note');
      stageImage.alt = t('evidence.preview_alt', { index: layer.index });
      showImage(preview);
      return;
    }
    // Waiting for this layer's detail and having none published are different
    // answers, and only the second is a fault worth reporting as one.
    if (!detailLoaded(chosen)) {
      // Hold whatever frame is on screen rather than blanking to a line of
      // text. The evidence is on its way, and clearing the panel to say so is
      // the most disruptive way of saying it -- and it would not be the held
      // view anyway. The shimmer carries the message instead.
      stage.classList.add('is-waiting');
      setStageHint(layer, 'evidence.loading_note');
      stageEmpty.hidden = Boolean(stageImage.getAttribute('src'));
      stageEmpty.textContent = t('evidence.loading');
      return;
    }
    stage.classList.remove('is-waiting');
    showImage(null);
    stageEmpty.hidden = false;
    stageEmpty.textContent = t('evidence.none_published');
    setStageHint(layer);
    return;
  }
  stage.classList.remove('is-waiting');
  stageEmpty.hidden = true;
  if (state.grid) {
    renderGrid(layer);
    const views = layerMedia(layer).length;
    setStageHint(layer, 'evidence.views_note', {
      count: views,
      noun: t(views === 1 ? 'noun.view' : 'noun.views'),
    });
    return;
  }
  setStageHint(layer);
  stageImage.alt = `${t('layer', { index: layer.index })} ${mediaLabel(current.role)}`;
  showImage(current.url);
  prefetchAround(selectedIndex());
}

function renderSidebar() {
  const chosen = selected();
  const layer = detailed(chosen);
  const waiting = Boolean(chosen) && !detailLoaded(chosen);
  const facts = el('layer-facts');
  const stats = el('layer-stats');
  const title = el('layer-title');
  const severityBadge = el('layer-severity');
  const reason = el('analysis-reason');
  // The argon snapshot is read out on the argon card, beside its chart.
  renderArgonReadout();
  if (!layer) {
    facts.innerHTML = '';
    stats.innerHTML = '';
    title.textContent = t('selected.none');
    severityBadge.textContent = t('unknown');
    severityBadge.className = 'severity-badge severity-unknown';
    reason.textContent = t('selected.prompt');
    return;
  }
  title.textContent = t('layer', { index: layer.index });
  severityBadge.textContent = valueLabel(layer.analysis.severity);
  severityBadge.className = `severity-badge severity-${severityToken(layer.analysis.severity)}`;
  // The session index answers the verdict; the explanation and the provenance
  // come with the detail. Saying "unknown" for a field that is merely still in
  // flight would read as the monitor having failed to record it.
  const pending = value => (waiting ? t('loading') : value);
  reason.textContent = waiting
    ? t('selected.reason_loading')
    : layer.analysis.reason || t('selected.reason_missing');
  const renewal = waiting ? { value: t('loading'), note: null, missing: false } : renewalFact(layer);
  const deficit = layer.analysis.deficit_area_frac;
  const metrics = layer.analysis.metrics || {};
  if (!waiting) {
    const findings = detectorFindings(metrics).map(({ channel, severity, held, available, currentSeverity }) => {
      const detail = held ? ` (${t('selected.held')}; ${available
        ? `${t('selected.current')}: ${valueLabel(currentSeverity || 'unknown')}`
        : t('selected.measurement_unavailable')})` : '';
      return `${t(`detector.${channel}`)}: ${valueLabel(severity)}${detail}`;
    });
    if (findings.length) reason.textContent += ` · ${t('selected.concurrent')}: ${findings.join('; ')}`;
  }
  const statValues = [
    {
      label: t('fact.deficit'), value: percent(deficit), missing: typeof deficit !== 'number',
      tone: thresholdTone(deficit, metrics.threshold_warn_area_frac, metrics.threshold_critical_area_frac),
    },
    {
      label: t('fact.unrenewed'), value: renewal.value, note: renewal.note, missing: renewal.missing,
      tone: thresholdTone(
        metrics.renewal_before_after_unrenewed_frac,
        metrics.renewal_threshold_warn_area_frac,
        metrics.renewal_threshold_critical_area_frac,
      ),
    },
    { label: t('fact.confidence'), value: pending(numeric(layer.analysis.confidence)) },
    { label: t('fact.state'), value: pending(valueLabel(layer.analysis.state)), tone: severityTone(layer.analysis.severity) },
  ];
  const curve = chosen.analysis?.dark_curve;
  if (curve && [curve.skeleton_pixels, curve.span_px, curve.severity].some(value => typeof value === 'number')) {
    const severity = ['none', 'info', 'warning', 'critical'][Math.max(0, Math.min(3, Math.round(curve.severity ?? 0)))] || 'unknown';
    const measurements = [
      typeof curve.skeleton_pixels === 'number' ? t('curve.length_value', { value: Math.round(curve.skeleton_pixels) }) : null,
      typeof curve.span_px === 'number' ? t('curve.span_value', { value: Math.round(curve.span_px) }) : null,
    ].filter(Boolean).join(' / ');
    // Driver 5 is the recorded dark-curve verdict. During quiet recovery
    // the current candidate can be elsewhere than the held warning.
    const held = metrics.severity_driver === 5 && layer.analysis.state === 'fading'
      && metrics.dark_curve_associated_continuation === 0 && curve.severity >= 2;
    statValues.push({
      label: t('fact.dark_curve'),
      value: held ? `${valueLabel(severity)} (${t('selected.held')})` : valueLabel(severity),
      note: held ? null : measurements || null,
      tone: severityTone(curve.severity),
    });
  }
  const frontState = metrics.powder_front_state_code;
  if (typeof frontState === 'number' && Number.isFinite(frontState)) {
    const frontKeys = {
      '-1': 'powder_front.unavailable',
      '0': 'powder_front.enrolling',
      '1': 'powder_front.stable',
      '2': 'powder_front.erosion',
      '3': 'powder_front.increase',
      '4': 'powder_front.mixed',
    };
    const drift = metrics.powder_front_median_drift_px;
    const agreement = metrics.powder_front_moving_segment_frac;
    const note = typeof drift === 'number' && Number.isFinite(drift)
      ? t('powder_front.drift_value', {
        value: `${drift >= 0 ? '+' : ''}${drift.toFixed(1)}`,
        agreement: typeof agreement === 'number' && Number.isFinite(agreement)
          ? `${Math.round(agreement * 100)}%`
          : t('unknown'),
      })
      : t('powder_front.visible_boundary');
    statValues.push({
      label: t('fact.powder_front'),
      value: t(frontKeys[String(Math.round(frontState))] || 'unknown'),
      note,
      missing: frontState < 0,
      tone: frontState === 2 || frontState === 3 ? 'warning' : '',
    });
  }
  stats.innerHTML = statValues.map(({ label, value, note, missing, tone }) => {
    const shown = value ?? t('unknown');
    const whole = escaped([`${label}: ${shown}`, note].filter(Boolean).join(' · ')).replace(/"/g, '&quot;');
    return `<div class="layer-stat${missing ? ' is-missing' : ''}${tone ? ` is-${tone}` : ''}" title="${whole}"><span>${escaped(label)}</span>`
      + `<b>${escaped(shown)}</b><small>${note ? escaped(note) : ''}</small></div>`;
  }).join('');
  // How long the printer spent exposing this layer, straight after when it was
  // captured. The metrics come with the detail, so it waits for that.
  const scan = layerScanTime(metrics);
  const technicalValues = [
    [t('fact.captured'), new Date(layer.captured_at).toLocaleString(localeFor(language))],
    [t('fact.scan_time'), pending(t(scan.key, scan)), waiting ? '' : t('scan.title')],
    [t('fact.status'), valueLabel(layer.analysis.status)],
    [t('fact.processor'), pending(layer.run ? `${layer.run.processor} ${layer.run.processor_version}` : t('unknown'))],
    [t('fact.rules'), pending(layer.run?.rules_version || t('unknown'))],
    [t('fact.profile'), pending(layer.run?.profile_name || t('unknown'))],
    // Which build published this layer. Two monitors feeding the same reviewer
    // are otherwise indistinguishable, and a stale one shows up only as fewer
    // views than expected -- which reads as a fault in this page rather than in
    // the machine that sent the bundle.
    [t('fact.monitor'), pending(layer.monitor_software_version || t('unknown'))],
  ];
  facts.innerHTML = technicalValues.map(([key, value, hint]) => (
    `<dt>${escaped(key)}</dt><dd${hint ? ` title="${escaped(hint).replace(/"/g, '&quot;')}"` : ''}>${escaped(value ?? t('unknown'))}</dd>`
  )).join('');
}

/**
 * The selected layer's argon snapshot, on the argon card.
 *
 * The combined reserve is the card's pill, named for its layer because the
 * pills beside it report the build's latest; each channel's reading sits in
 * the legend beside its colour, with how old the gauge reading was in its
 * title. Cheap enough to run on every frame of a drag.
 */
function renderArgonReadout() {
  const label = el('argon-label');
  const chosen = selected();
  if (!chosen) { label.textContent = '--'; label.title = ''; }
  const layer = detailed(chosen) || chosen;
  const snapshot = layer?.argon_snapshot || {};
  const combined = snapshot.combined || {};
  const byChannel = new Map((snapshot.channels || []).map(channel => [channel.channel, channel]));
  if (chosen) {
    const reading = combined.value == null
      ? valueLabel(combined.state || 'unknown')
      : `${numeric(combined.value)} ${combined.units || series().units || ''}`.trimEnd();
    label.textContent = `L${chosen.index} · ${reading}`;
    label.title = t('argon.title');
  }
  const waiting = Boolean(chosen) && !detailLoaded(chosen);
  for (const entry of el('argon-legend').querySelectorAll('span[data-channel]')) {
    const value = entry.querySelector('b');
    if (!value) continue;
    const channel = byChannel.get(Number(entry.dataset.channel));
    const name = t('argon.channel', { channel: entry.dataset.channel });
    // A channel this layer did not record (switched off, say) is dimmed with
    // no value; one it recorded but could not read is a warning.
    entry.classList.toggle('is-absent', Boolean(chosen) && !channel);
    if (!chosen) {
      value.textContent = '';
      entry.classList.remove('is-unread');
      entry.title = '';
    } else if (!channel) {
      value.textContent = '';
      entry.classList.remove('is-unread');
      entry.title = `${name}: ${t('chart.tooltip_not_reported')}`;
    } else {
      const units = channel.units || combined.units || series().units || '';
      value.textContent = channel.value == null
        ? valueLabel(channel.reading_status)
        : `${numeric(channel.value)} ${units}`.trimEnd();
      entry.classList.toggle('is-unread', channel.value == null);
      // The index knows the reading; how old it was arrives with the detail.
      entry.title = `${name} / ${waiting ? t('argon.age_loading') : ageLabel(channel.age_ms)}`;
    }
  }
}

function renderRunway() {
  const node = el('argon-runway');
  if (!node) return;
  const { hours, ratePerHour, reason } = series().runway;
  if (hours == null) {
    node.textContent = t('argon.left', { reason: t(reason) });
    node.dataset.state = 'muted';
    return;
  }
  const units = series().units;
  node.dataset.state = 'ok';
  const left = hours < 10 ? hours.toFixed(1) : Math.round(hours);
  node.textContent = t('argon.runway', { hours: left, rate: ratePerHour.toFixed(2), units }).trimEnd();
}

// ---------- scrubber ----------

function renderScrubber() {
  const total = state.layers.length;
  const ratio = window.devicePixelRatio || 1;
  const width = scrubber.clientWidth;
  const height = scrubber.clientHeight;
  if (width <= 0 || height <= 0) return;
  scrubCanvas.width = Math.max(1, Math.round(width * ratio));
  scrubCanvas.height = Math.max(1, Math.round(height * ratio));
  const context = scrubCanvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  scrubber.setAttribute('aria-valuemax', String(Math.max(0, total - 1)));
  if (!total) { positionPlayhead(); return; }

  // One column per device pixel rather than one per layer: a build of thousands
  // has more layers than the strip has columns, and each column is given to the
  // worst layer that falls in it. The reduction is chosen so that a single
  // flagged layer still paints -- losing it in an average is the one outcome
  // this strip may not have.
  const visible = windowed();
  const columns = severityColumns(visible, Math.max(1, Math.round(width * ratio)));
  const columnWidth = width / columns.length;
  const barWidth = Math.max(1, columnWidth - (columnWidth > 3 ? 1 : 0));
  // The bars start below the playhead's gutter, so its handle has somewhere to
  // sit that is not on top of the layer it is pointing at.
  const gutter = Number.parseFloat(
    getComputedStyle(scrubber).getPropertyValue('--playhead-gutter'),
  ) || 0;
  const barArea = Math.max(1, height - gutter);

  // Stretches whose frames are held locally read at full strength; the rest are
  // muted. No colour is added and no hue is changed -- severity is still the
  // only thing the strip's colour says, and this is only how strongly it says
  // it.
  //
  // Muting is applied only to stretches that were measured and found quiet --
  // the strip's "nothing to see here". Most of a long build is not held at any
  // moment, so dimming everything unheld would dim nearly every bar, and the
  // flagged ones are exactly those the operator has not reached yet. A finding
  // is drawn at full strength wherever it is, and so is a stretch with no
  // verdict: not knowing is something the operator needs to see, not the
  // absence of something.
  const held = loadedColumns(visible, columns.length, layer => state.detail.has(layer.id));

  for (let column = 0; column < columns.length; column += 1) {
    const { token, eligible: measured, quiet } = columns[column];
    context.globalAlpha = measured && quiet && !held[column] ? UNHELD_QUIET_ALPHA : 1;
    context.fillStyle = measured ? (severityColors[token] || cssColor('--text-dim')) : cssColor('--canvas-muted');
    const barHeight = quiet ? barArea * 0.42 : barArea;
    context.fillRect(
      column * columnWidth, gutter + (barArea - barHeight) / 2, barWidth, barHeight,
    );
  }
  context.globalAlpha = 1;

  // Time along a strip indexed by layers: a ruler in the band above the bars,
  // where it does not sit on the data at all, with a hairline dropped through
  // them for the eye to follow. The marks spread where the machine was quick
  // and crowd where it was not, which is the only thing on this page that shows
  // the build's pace. Nothing here is coloured, because the strip's colours
  // mean verdicts and a clock is not one.
  // Labelled, because the interval changes with the zoom: an unlabelled notch
  // means one thing at the whole build and another an hour into it, and the
  // operator has no way to tell which they are looking at. The marks are
  // absolute times from the build's first layer, so they stay put as the
  // window pans.
  context.font = RULER_FONT;
  context.textBaseline = 'top';
  for (const tick of elapsedTicks(series().elapsed, state.window, width, TICK_MIN_GAP_PX)) {
    const x = xOfIndex(tick.index, width);
    context.fillStyle = cssColor('--canvas-ruler-soft');
    context.fillRect(x, gutter - RULER_TICK_PX, 1, RULER_TICK_PX);
    context.fillStyle = cssColor('--canvas-ruler-line');
    context.fillRect(x, gutter, 1, barArea);
    const label = formatElapsed(tick.elapsedMs);
    // Kept inside the strip at the right-hand end rather than clipped away.
    const room = width - x - 3;
    context.fillStyle = cssColor('--canvas-ruler');
    if (context.measureText(label).width <= room) {
      context.fillText(label, x + 3, 1);
    }
  }

  // Where the machine stopped, drawn as a break in the strip rather than a
  // colour on it. Nothing is wrong with the layers either side -- the time
  // between them is the finding, and there is no bad layer to shade. Amber
  // would have said "warning", which this is not.
  // Not on a replay: its gaps are the breaks between replay runs, and drawing
  // them here would say the machine stopped when it was not even running.
  const stops = series().basis === 'replay'
    ? []
    : longPauses(visible, { width, minGapPx: PAUSE_MIN_GAP_PX });
  for (const pause of stops) {
    const x = xOfIndex(state.window.from + pause.index, width);
    context.fillStyle = cssColor('--canvas-pause');
    context.fillRect(x - 2, gutter, 4, barArea);
    context.fillStyle = cssColor('--canvas-ruler');
    context.fillRect(x - 2, gutter, 4, 1.5);
    context.fillRect(x - 2, gutter + barArea - 1.5, 4, 1.5);
  }
  positionPlayhead();
}

/** The layers the strip is currently drawing. */
function windowed() {
  const { from, count } = state.window;
  return state.layers.slice(from, from + count);
}

/** Where a layer position falls along the strip, in CSS pixels. */
function xOfIndex(index, width) {
  const { from, count } = state.window;
  return ((index - from) / Math.max(1, count - 1)) * width;
}

/**
 * Bring the selection into view, if it is not already.
 *
 * Called where the selection is deliberately moved -- stepping, playing,
 * jumping to a finding -- and nowhere else. Doing it on every repaint made the
 * window snap back to the playhead the instant the operator panned or zoomed
 * somewhere else, which is to say it made the view controls not work.
 */
function keepSelectionVisible() {
  const nudged = windowAround(state.window, selectedIndex(), state.layers.length);
  if (nudged !== state.window) setWindow(nudged);
}

function setWindow(next, { redraw = true } = {}) {
  const clamped = clampWindow(next.from, next.count, state.layers.length);
  if (clamped.from === state.window.from && clamped.count === state.window.count) return;
  state.window = clamped;
  if (redraw) { renderScrubber(); renderNavigator(); }
}

/** Zoom about a fraction of the strip's width, keeping that layer still. */
function zoomStrip(factor, at) {
  setWindow(zoomWindow(state.window, factor, at, state.layers.length));
}

function fitWholeBuild() {
  setWindow({ from: 0, count: state.layers.length });
}

/** The parts of the timeline that move with the selection alone. */
function positionPlayhead() {
  const total = state.layers.length;
  const at = selectedIndex();
  // Elapsed since the session's first layer. Deliberately not called print time:
  // captured_at is the analysis timestamp, which is the frame's time on a live
  // run and the replay's time on a batch one, and this page cannot yet tell
  // which it is looking at.
  const elapsed = total ? series().elapsed[at] : null;
  const basis = total ? series().basis : 'unknown';
  const qualifierKey = ELAPSED_QUALIFIER[basis] ?? '';
  const qualifier = qualifierKey ? t(qualifierKey) : '';
  const since = elapsed == null ? '' : ` · ${formatElapsed(elapsed)}${qualifier}`;
  // In the selected layer's kicker, so neither the frame nor the transport row
  // carries it. The slider's aria-valuetext still spells the layer out for
  // anything reading the page aloud.
  layerPosition.textContent = total ? `${at + 1}/${total}${since}` : '';
  layerPosition.title = elapsed == null ? '' : t(ELAPSED_MEANING[basis]);
  scrubber.setAttribute('aria-valuenow', String(total ? at : 0));
  const current = selected();
  scrubber.setAttribute('aria-valuetext', current
    ? t('timeline.value', { index: current.index, severity: valueLabel(current.analysis.severity) })
    : t('timeline.none_aria'));
  updateTransport();
  positionBuildMark();
  if (!total) { playhead.hidden = true; return; }
  const { from, count } = state.window;
  const within = (at - from + 0.5) / Math.max(1, count);
  playhead.hidden = within < 0 || within > 1;
  playhead.style.left = `${within * 100}%`;
}

// ---------- build rail ----------
//
// The scrubber spans the layers this service holds. This spans the layers the
// job says will exist, so the distance between the two is the upload lag and
// the gaps are layers genuinely not here. It is the only element on the page
// that can be honest about what is missing, because it is the only one with a
// denominator that did not come from the same rows it is drawing.

function buildNumber(value) {
  return Number(value).toLocaleString(localeFor(language));
}

function renderBuildRail() {
  // Nothing to divide by, or nothing to place on it.
  if (!state.build || !state.layers.length) {
    buildRail.hidden = true;
    buildRailEta.hidden = true;
    return;
  }
  buildRail.hidden = false;
  const { total, name, material, thickness } = state.build;
  const received = state.layers.length;
  const top = highestReceived(state.layers);
  const reached = clamp(top / total, 0, 1);
  const percent = Math.round(reached * 100);

  buildRailName.textContent = name ? t('build.name', { name }) : t('build.untitled');
  // Material and layer height are context, not headline: they belong on hover
  // rather than in a rail that has to stay one line on a phone.
  const context = [material, thickness == null ? '' : `${Math.round(thickness * 1000)} µm`];
  buildRailName.title = context.filter(Boolean).join(' · ');

  buildRailReceived.style.width = `${reached * 100}%`;
  buildRailCountValue.textContent = t('build.count', {
    received: buildNumber(received),
    total: buildNumber(total),
  });
  // Layers held versus layers the build will have. Those differ both while the
  // print is still going and where a bundle has not arrived, so the count says
  // how many are here and the tooltip says how many are not.
  const behind = Math.max(0, total - received);
  buildRailCount.dataset.complete = behind === 0 ? 'true' : 'false';
  const eta = state.sessionStatus?.state === 'ended'
    ? null : visibleBuildEta(state.build, state.layers, Date.now());
  buildRailEta.hidden = !eta;
  if (eta) {
    buildRailEta.textContent = t('build.eta', { time: formatBuildEta(eta.seconds) });
    buildRailEta.title = t('build.eta_title', { layer: eta.layer });
  }
  // On the count, not the track: the track has its own bubble, and the
  // browser's tooltip would land on top of it.
  buildRailCountValue.title = [
    t('build.title', { received: buildNumber(received), total: buildNumber(total), percent }),
    behind === 0 ? t('build.complete') : t('build.behind', { count: buildNumber(behind) }),
  ].join(' ');
  buildRailTrack.setAttribute('aria-valuemax', String(total));
  positionBuildMark();
}

/** Where the selected layer sits in the whole build. */
function positionBuildMark() {
  if (!state.build) return;
  const current = selected();
  if (!current) { buildRailMark.hidden = true; return; }
  buildRailMark.hidden = false;
  buildRailMark.style.left = `${clamp(current.index / state.build.total, 0, 1) * 100}%`;
  buildRailTrack.setAttribute('aria-valuenow', String(current.index));
  buildRailTrack.setAttribute('aria-valuetext', t('build.count', {
    received: buildNumber(current.index),
    total: buildNumber(state.build.total),
  }));
}

let railPointer = null;
let railFrame = 0;
let railTarget = 0;

/** Jump to the held layer nearest a point in the build, at most once a frame. */
function seekBuild(fraction) {
  railTarget = fraction;
  if (railFrame) return;
  railFrame = requestAnimationFrame(() => {
    railFrame = 0;
    const layer = layerNearestBuildFraction(state.layers, state.build?.total ?? 0, railTarget);
    if (layer) activateLayer(layer);
  });
}

function railFraction(event) {
  const rect = buildRailTrack.getBoundingClientRect();
  if (!rect.width) return 0;
  return clamp((event.clientX - rect.left) / rect.width, 0, 1);
}

buildRailTrack.addEventListener('pointerdown', event => {
  if (!state.build || !state.layers.length) return;
  railPointer = event.pointerId;
  buildRailTrack.setPointerCapture(event.pointerId);
  showRailBubble(event);
  seekBuild(railFraction(event));
  event.preventDefault();
});

buildRailTrack.addEventListener('pointermove', event => {
  // A mouse gets the bubble on hover, as over the timeline; a finger only
  // while it drags.
  if (event.pointerType === 'mouse' || railPointer === event.pointerId) showRailBubble(event);
  if (railPointer !== event.pointerId) return;
  seekBuild(railFraction(event));
});

/**
 * The layer under the pointer and when it was captured. Past the newest layer
 * here, or in a gap, there is no capture to date, and the bubble says so rather
 * than lending that point the nearest layer's time.
 */
function showRailBubble(event) {
  const total = state.build?.total ?? 0;
  const width = buildRailTrack.getBoundingClientRect().width;
  const hover = width > 0 ? buildRailHover(state.layers, total, railFraction(event), total / width) : null;
  if (!hover) { buildRailBubble.hidden = true; return; }
  const name = t('layer.short', { index: hover.index });
  buildRailBubble.textContent = hover.layer
    ? `${name} · ${hoverStamp(hover.layer.captured_at)}`
    : `${name} · ${t(hover.index > highestReceived(state.layers) ? 'build.hover_ahead' : 'build.hover_missing')}`;
  buildRailBubble.dataset.severity = hover.layer ? severityToken(hover.layer.analysis.severity) : 'missing';
  buildRailBubble.hidden = false;
  placeBubble(buildRailBubble, event.clientX - buildRailTrack.getBoundingClientRect().left, width);
}

buildRailTrack.addEventListener('pointerleave', event => {
  if (railPointer !== event.pointerId) buildRailBubble.hidden = true;
});

function releaseRail(event) {
  if (railPointer !== event.pointerId) return;
  railPointer = null;
  if (buildRailTrack.hasPointerCapture(event.pointerId)) {
    buildRailTrack.releasePointerCapture(event.pointerId);
  }
  if (event.pointerType !== 'mouse') buildRailBubble.hidden = true;
}

buildRailTrack.addEventListener('pointerup', releaseRail);
buildRailTrack.addEventListener('pointercancel', releaseRail);

// The rail is a slider, so it answers the keys a slider answers. Stepping moves
// between layers that are *here*, not between build positions: a step that
// landed on a layer this service does not hold would select nothing.
buildRailTrack.addEventListener('keydown', event => {
  if (!state.layers.length) return;
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (step !== 0) {
    activateLayer(state.layers[clamp(selectedIndex() + step, 0, state.layers.length - 1)]);
    event.preventDefault();
    return;
  }
  if (event.key === 'Home') { activateLayer(state.layers[0]); event.preventDefault(); }
  if (event.key === 'End') { activateLayer(state.layers.at(-1)); event.preventDefault(); }
});

/**
 * The whole build, always, with the strip's window drawn over it.
 *
 * This is what makes zooming affordable: the overview the strip used to be is
 * still here, a rail high, so magnifying part of the build never costs the
 * sense of where that part is in it.
 */
function renderNavigator() {
  const total = state.layers.length;
  navigator_.hidden = total < 2;
  if (total < 2) return;
  const ratio = window.devicePixelRatio || 1;
  const width = navigator_.clientWidth;
  const height = navigator_.clientHeight;
  if (width <= 0 || height <= 0) return;
  navigatorCanvas.width = Math.max(1, Math.round(width * ratio));
  navigatorCanvas.height = Math.max(1, Math.round(height * ratio));
  const context = navigatorCanvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);

  const columns = severityColumns(state.layers, Math.max(1, Math.round(width * ratio)));
  const columnWidth = width / columns.length;
  for (let column = 0; column < columns.length; column += 1) {
    const { token, eligible: measured, quiet } = columns[column];
    context.fillStyle = measured ? (severityColors[token] || cssColor('--text-dim')) : cssColor('--canvas-muted');
    const barHeight = quiet ? height * 0.4 : height;
    context.fillRect(column * columnWidth, (height - barHeight) / 2,
      Math.max(1, columnWidth), barHeight);
  }

  const { from, count } = state.window;
  navigatorWindow.style.left = `${(from / total) * 100}%`;
  navigatorWindow.style.width = `${(count / total) * 100}%`;
  navigator_.classList.toggle('is-whole', isWholeBuild(state.window, total));
}

// Drag the middle to pan, an end to zoom. Which one is decided at the press,
// from how near the grips the finger landed, so the gesture never changes
// meaning half way through.
let navigatorDrag = null;
const NAVIGATOR_GRIP_PX = 18;

navigator_.addEventListener('pointerdown', event => {
  const total = state.layers.length;
  if (total < 2) return;
  const bounds = navigator_.getBoundingClientRect();
  if (bounds.width <= 0) return;
  navigator_.setPointerCapture(event.pointerId);
  event.preventDefault();
  const perLayer = bounds.width / total;
  const startX = state.window.from * perLayer;
  const endX = (state.window.from + state.window.count) * perLayer;
  const x = event.clientX - bounds.left;
  let grabbed = 'body';
  if (Math.abs(x - startX) <= NAVIGATOR_GRIP_PX) grabbed = 'start';
  else if (Math.abs(x - endX) <= NAVIGATOR_GRIP_PX) grabbed = 'end';
  else if (x < startX || x > endX) {
    // Tapping outside brings the window to the finger, then pans with it.
    setWindow({ from: x / perLayer - state.window.count / 2, count: state.window.count });
  }
  navigatorDrag = { grabbed, x, window: { ...state.window }, perLayer };
});

navigator_.addEventListener('pointermove', event => {
  if (!navigatorDrag) return;
  event.preventDefault();
  const bounds = navigator_.getBoundingClientRect();
  const moved = (event.clientX - bounds.left - navigatorDrag.x) / navigatorDrag.perLayer;
  const start = navigatorDrag.window;
  if (navigatorDrag.grabbed === 'body') {
    setWindow({ from: start.from + moved, count: start.count });
  } else if (navigatorDrag.grabbed === 'start') {
    const edge = start.from + start.count;
    setWindow({ from: start.from + moved, count: start.count - moved });
    // Keep the far edge pinned while the near one is dragged.
    setWindow({ from: Math.min(state.window.from, edge - state.window.count), count: state.window.count });
  } else {
    setWindow({ from: start.from, count: start.count + moved });
  }
});

function endNavigatorDrag(event) {
  if (!navigatorDrag) return;
  if (navigator_.hasPointerCapture?.(event.pointerId)) navigator_.releasePointerCapture(event.pointerId);
  navigatorDrag = null;
}

navigator_.addEventListener('pointerup', endNavigatorDrag);
navigator_.addEventListener('pointercancel', endNavigatorDrag);

function indexFromPointer(clientX) {
  const bounds = scrubber.getBoundingClientRect();
  if (bounds.width <= 0 || !state.layers.length) return 0;
  const fraction = clamp((clientX - bounds.left) / bounds.width, 0, 0.999999);
  const { from, count } = state.window;
  return clamp(from + Math.floor(fraction * count), 0, state.layers.length - 1);
}

function showBubble(index, clientX) {
  const layer = state.layers[index];
  if (!layer) { bubble.hidden = true; return; }
  const bounds = scrubber.getBoundingClientRect();
  bubble.hidden = false;
  const fine = scrubAnchor?.rung
    ? ` · ${t('timeline.fine', { scale: scrubAnchor.layersPerPx < 1 ? '1:1' : `${Math.round(scrubAnchor.layersPerPx)}/px` })}`
    : '';
  bubble.textContent = `${t('layer.short', { index: layer.index })} · ${hoverStamp(layer.captured_at)}${fine}`;
  bubble.dataset.severity = severityToken(layer.analysis.severity);
  placeBubble(bubble, clientX - bounds.left, bounds.width);
}

/**
 * Centre a bubble on the pointer but keep all of it over its strip: with the
 * date in it, it is too wide for a fixed inset to stop it spilling off an end.
 */
function placeBubble(node, x, width) {
  const half = Math.max(28, node.offsetWidth / 2);
  node.style.left = `${clamp(x, half, Math.max(half, width - half))}px`;
}

let scrubFrame = 0;
let scrubTarget = null;
let lastScrubHapticAt = -Infinity;
// Where the drag last re-anchored, and at what gearing. Re-anchoring on every
// change of rung is what keeps the layer under the finger from jumping when the
// gearing changes -- the finger stays on the layer it was on and simply starts
// moving through them more slowly.
let scrubAnchor = null;
// The selection a drag began from, so a pinch can restore it.
let selectionBeforeScrub = null;

function naturalLayersPerPx() {
  const width = scrubber.clientWidth;
  // The window's scale, not the build's: zooming in already makes the drag
  // finer, and the gearing should reckon from where it actually is.
  return width > 0 ? state.window.count / width : 0;
}

/** The layer a drag has reached, geared by how far the finger has moved away. */
function scrubIndexFrom(event) {
  if (!scrubAnchor) return indexFromPointer(event.clientX);
  const away = event.clientY - scrubAnchor.originY;
  const geared = scrubScale(away, naturalLayersPerPx());
  if (geared.rung !== scrubAnchor.rung) {
    // Re-anchor here, at the layer currently under the finger.
    scrubAnchor = { ...scrubAnchor, x: event.clientX, index: selectedIndex(), rung: geared.rung };
  }
  scrubAnchor.layersPerPx = geared.layersPerPx;
  const moved = (event.clientX - scrubAnchor.x) * geared.layersPerPx;
  return clamp(Math.round(scrubAnchor.index + moved), 0, state.layers.length - 1);
}

function tickScrubber(pointerType) {
  // A pinch is two fingers on the strip changing the view, not one crossing
  // layers; ticking through it buzzes continuously for nothing.
  if (scrubPointers.size > 1 || pinch) return;
  if (pointerType !== 'touch'
    || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    || typeof navigator.vibrate !== 'function') return;
  const now = performance.now();
  if (now - lastScrubHapticAt < SCRUB_HAPTIC_INTERVAL_MS) return;
  lastScrubHapticAt = now;
  // Call it straight from the pointer handler, not a deferred callback: the
  // Vibration API is gated on the page having been activated by a gesture, and
  // a call made inside requestAnimationFrame has tripped that check on some
  // Chrome builds. vibrate() returns false rather than throwing when the
  // platform declines (no motor, battery saver, permission) -- nothing to do
  // about that here, but the try/catch stays for engines that do throw.
  try {
    navigator.vibrate(SCRUB_HAPTIC_MS);
  } catch {
    // Some browsers expose the API but reject vibration in the current context.
  }
}

function scrubTo(index, clientX) {
  scrubTarget = { index, clientX };
  if (scrubFrame) return;
  scrubFrame = requestAnimationFrame(() => {
    scrubFrame = 0;
    const target = scrubTarget;
    if (!target) return;
    const layer = state.layers[target.index];
    showBubble(target.index, target.clientX);
    if (layer && layer.id !== state.selectedId) {
      state.selectedId = layer.id;
      // Only the parts that change per frame; the sidebar follows on release
      // so a fast drag is not re-laying out the whole page each frame. The
      // severity strip is a function of the layers, not of the selection, so
      // the drag moves the playhead over a bitmap that is already drawn.
      previewSelection();
    }
  });
}

scrubber.addEventListener('pointerdown', event => {
  if (!state.layers.length) return;
  // A second finger means the strip is being zoomed, not scrubbed. Without
  // this the second touch started a drag of its own and the frame jumped to
  // wherever it happened to land.
  if (scrubPointers.size > 1 || pinch) return;
  // Capture is what keeps a drag alive once the finger leaves the strip, which
  // fine scrubbing depends on -- but a failure to obtain it must not abandon
  // the drag half-configured and leave the strip dead to the touch.
  try {
    scrubber.setPointerCapture(event.pointerId);
  } catch {
    // Some engines refuse for a pointer they no longer consider active.
  }
  if (state.playing) setPlaying(false);
  state.scrubbing = true;
  scrubber.classList.add('is-scrubbing');
  // preventDefault stops the drag selecting text, and takes the focus with it,
  // so the slider is focused explicitly and keeps its arrow-key stepping.
  event.preventDefault();
  // Focused so the slider keeps its arrow-key stepping, but marked as pointer
  // focus so the ring is not drawn over a tap. Any key restores it.
  scrubber.classList.add('is-pointer-focus');
  scrubber.focus({ preventScroll: true });
  const index = indexFromPointer(event.clientX);
  scrubAnchor = {
    x: event.clientX, originY: event.clientY, index, rung: 0,
    layersPerPx: naturalLayersPerPx(),
  };
  selectionBeforeScrub = state.selectedId;
  if (index !== selectedIndex()) tickScrubber(event.pointerType);
  scrubTo(index, event.clientX);
});

scrubber.addEventListener('pointermove', event => {
  if (!state.scrubbing) {
    if (state.layers.length && event.pointerType === 'mouse') showBubble(indexFromPointer(event.clientX), event.clientX);
    return;
  }
  event.preventDefault();
  const index = scrubIndexFrom(event);
  // Against the last committed selection, not the pending one: the visual
  // update is throttled to one per frame, but a fast drag still crosses layer
  // boundaries between frames and each one should tick (rate-limited inside).
  if (index !== selectedIndex()) tickScrubber(event.pointerType);
  scrubTo(index, event.clientX);
});

/**
 * Abandon a drag that turned out to be the start of a pinch.
 *
 * The first finger of a pinch lands as an ordinary press and moves the
 * selection under it. When the second arrives the gesture is revealed as a view
 * change, so the frame goes back to the one the operator was looking at:
 * zooming the timeline is not a way of choosing a layer.
 */
function cancelScrub(event) {
  if (!state.scrubbing) return;
  state.scrubbing = false;
  scrubber.classList.remove('is-scrubbing');
  try {
    if (event && scrubber.hasPointerCapture?.(event.pointerId)) {
      scrubber.releasePointerCapture(event.pointerId);
    }
  } catch {
    // See endScrub: a capture that was never granted is not a failure.
  }
  bubble.hidden = true;
  scrubAnchor = null;
  if (scrubFrame) { cancelAnimationFrame(scrubFrame); scrubFrame = 0; }
  scrubTarget = null;
  if (selectionBeforeScrub != null && state.selectedId !== selectionBeforeScrub) {
    state.selectedId = selectionBeforeScrub;
    renderSelection();
  }
  selectionBeforeScrub = null;
}

function endScrub(event) {
  if (!state.scrubbing) return;
  state.scrubbing = false;
  scrubber.classList.remove('is-scrubbing');
  try {
    if (event && scrubber.hasPointerCapture?.(event.pointerId)) {
      scrubber.releasePointerCapture(event.pointerId);
    }
  } catch {
    // Releasing a capture that was never granted is not a failure worth having.
  }
  bubble.hidden = true;
  scrubAnchor = null;
  // A tap presses and releases inside one frame, so the scrub's pending target
  // may not have been committed yet. Acting on the selection before committing
  // it meant a tap moved the playhead but left the filmstrip where it was,
  // showing one layer and pointing at another.
  if (scrubFrame) { cancelAnimationFrame(scrubFrame); scrubFrame = 0; }
  const pending = scrubTarget ? state.layers[scrubTarget.index] : null;
  if (pending) state.selectedId = pending.id;
  scrubTarget = null;
  selectionBeforeScrub = null;
  const layer = selected();
  if (layer) activateLayer(layer);
}

scrubber.addEventListener('keydown', () => scrubber.classList.remove('is-pointer-focus'));
scrubber.addEventListener('blur', () => scrubber.classList.remove('is-pointer-focus'));

// Two fingers zoom and pan the window; one finger always scrubs, so the
// gesture that moves the selection never becomes the one that moves the view.
const scrubPointers = new Map();
let pinch = null;

function pinchOf() {
  const [a, b] = [...scrubPointers.values()];
  const bounds = scrubber.getBoundingClientRect();
  return {
    spread: Math.abs(a.x - b.x),
    at: bounds.width > 0
      ? clamp(((a.x + b.x) / 2 - bounds.left) / bounds.width, 0, 1)
      : 0.5,
  };
}

scrubber.addEventListener('pointerdown', event => {
  scrubPointers.set(event.pointerId, { x: event.clientX });
  if (scrubPointers.size === 2) {
    // The drag that was under way is abandoned, and the frame it moved to is
    // handed back: this is a view gesture now.
    cancelScrub(event);
    pinch = { ...pinchOf(), window: { ...state.window } };
  }
}, true);

scrubber.addEventListener('pointermove', event => {
  if (!scrubPointers.has(event.pointerId)) return;
  scrubPointers.set(event.pointerId, { x: event.clientX });
  if (scrubPointers.size < 2 || !pinch || pinch.spread <= 0) return;
  event.preventDefault();
  const now = pinchOf();
  zoomFrom(pinch.window, now.spread / pinch.spread, now.at);
}, true);

function forgetScrubPointer(event) {
  scrubPointers.delete(event.pointerId);
  if (scrubPointers.size < 2) pinch = null;
}

scrubber.addEventListener('pointerup', forgetScrubPointer, true);
scrubber.addEventListener('pointercancel', forgetScrubPointer, true);

/** Zoom relative to a window captured when the gesture began. */
function zoomFrom(fromWindow, factor, at) {
  setWindow(zoomWindow(fromWindow, factor, at, state.layers.length));
}

// A wheel over the strip zooms about the pointer, which is what every editing
// timeline on a desktop does.
scrubber.addEventListener('wheel', event => {
  if (state.layers.length < 2) return;
  event.preventDefault();
  const bounds = scrubber.getBoundingClientRect();
  const at = bounds.width > 0 ? clamp((event.clientX - bounds.left) / bounds.width, 0, 1) : 0.5;
  zoomStrip(Math.exp(-event.deltaY * 0.0016), at);
}, { passive: false });

// Double-tap the strip, or the navigator, to see the whole build again.
scrubber.addEventListener('dblclick', event => { event.preventDefault(); fitWholeBuild(); });
navigator_.addEventListener('dblclick', event => { event.preventDefault(); fitWholeBuild(); });

scrubber.addEventListener('pointerup', endScrub);
scrubber.addEventListener('pointercancel', endScrub);
scrubber.addEventListener('pointerleave', () => { if (!state.scrubbing) bubble.hidden = true; });

// ---------- filmstrip ----------

/**
 * The filmstrip renders a window, not a build.
 *
 * A rail as wide as the whole session gives the scrollbar its true length, and
 * only the chips over the viewport are in the document -- about thirty of them,
 * reused in place as the strip scrolls. Building a chip per layer put 36,000
 * nodes and 4,000 thumbnail decodes on the page for a long build, which is what
 * made loading the earlier batches feel like the tab had stopped.
 *
 * Each chip stays a real focusable option; `aria-setsize` and `aria-posinset`
 * tell assistive technology where it sits in the build, which is how a listbox
 * that renders a window is expected to describe itself.
 */
const CHIP_OVERSCAN = 6;
const chipPool = [];
let chipRail = null;
let scrollFrame = 0;
let renderedFirst = -1;
let renderedCount = 0;
// Where the strip has been told to go but has not arrived yet. A smooth scroll
// takes several frames, and until it lands the scroll position still describes
// where the operator was, not the layer now selected -- so the window covers
// both and the selected chip is never missing from the document.
let targetScrollLeft = null;

function chipMetrics() {
  const styles = getComputedStyle(filmstrip);
  const width = Number.parseFloat(styles.getPropertyValue('--chip-width')) || 116;
  const gap = Number.parseFloat(styles.getPropertyValue('--chip-gap')) || 5;
  return { width, pitch: width + gap };
}

function ensureRail() {
  if (chipRail) return chipRail;
  chipRail = document.createElement('div');
  chipRail.className = 'filmstrip-rail';
  filmstrip.append(chipRail);
  return chipRail;
}

function buildChip() {
  const chip = document.createElement('button');
  chip.className = 'layer-chip';
  chip.type = 'button';
  chip.role = 'option';
  chip.innerHTML = '<img alt="" decoding="async"><div class="chip-missing" hidden>NO KEY VIEW</div>'
    + '<span class="chip-copy"><span><b></b><span class="severity-label"></span></span>'
    + '<span class="chip-meta"><span></span><span></span></span></span>';
  return chip;
}

/** Point an already-built chip at a different layer. No nodes are created. */
function fillChip(chip, layer, position, pitch, total) {
  chip.style.transform = `translateX(${position * pitch}px)`;
  chip.dataset.layerId = String(layer.id);
  chip.dataset.severity = severityToken(layer.analysis.severity);
  chip.ariaSetSize = String(total);
  chip.ariaPosInSet = String(position + 1);
  const isSelected = layer.id === state.selectedId;
  chip.classList.toggle('selected', isSelected);
  chip.ariaSelected = String(isSelected);
  // The index names the chip's image directly -- a published thumbnail where
  // the monitor sent one, otherwise the same view the chip would have chosen.
  // The chip does not wait for the layer's detail to know what to show.
  const preview = layer.preview_url ?? null;
  const image = chip.querySelector('img');
  const missing = chip.querySelector('.chip-missing');
  missing.textContent = t('timeline.no_key_view');
  if (preview) {
    if (image.getAttribute('src') !== preview) image.src = preview;
    image.alt = t('timeline.preview_alt', { index: layer.index });
    image.hidden = false;
    missing.hidden = true;
  } else {
    image.removeAttribute('src');
    image.hidden = true;
    missing.hidden = false;
  }
  const deficit = typeof layer.analysis.deficit_area_frac === 'number'
    ? t('fact.deficit_short', { value: percent(layer.analysis.deficit_area_frac) })
    : valueLabel(layer.analysis.status);
  const [title, severityLabel] = chip.querySelectorAll('.chip-copy b, .severity-label');
  title.textContent = t('layer', { index: layer.index });
  severityLabel.textContent = valueLabel(layer.analysis.severity);
  const [stamp, measure] = chip.querySelectorAll('.chip-meta span');
  stamp.textContent = shortStamp(layer.captured_at);
  measure.textContent = deficit || t('unknown');
}

/** The chips on screen, plus the ones a scroll in flight is heading for. */
function chipWindow(total, pitch) {
  const live = visibleWindow(filmstrip.scrollLeft, filmstrip.clientWidth, pitch, total, CHIP_OVERSCAN);
  if (targetScrollLeft === null) return live;
  const target = visibleWindow(targetScrollLeft, filmstrip.clientWidth, pitch, total, CHIP_OVERSCAN);
  if (!live.count || !target.count) return live.count ? live : target;
  const first = Math.min(live.first, target.first);
  const count = Math.max(live.first + live.count, target.first + target.count) - first;
  // A manual scroll during a programmed one could stretch the union across the
  // build; past a few screenfuls the destination is abandoned rather than
  // rendered, since the operator has taken the strip somewhere else.
  if (count > live.count * 4) {
    targetScrollLeft = null;
    return live;
  }
  return { first, count };
}

function renderFilmstrip(force = true) {
  const total = state.layers.length;
  const rail = ensureRail();
  const { width, pitch } = chipMetrics();
  rail.style.width = `${Math.max(0, total * pitch - (pitch - width))}px`;
  const { first, count } = chipWindow(total, pitch);
  if (!force && first === renderedFirst && count === renderedCount) return;
  for (let offset = 0; offset < count; offset += 1) {
    let chip = chipPool[offset];
    if (!chip) {
      chip = buildChip();
      chipPool[offset] = chip;
      rail.append(chip);
    } else if (chip.parentNode !== rail) {
      rail.append(chip);
    }
    fillChip(chip, state.layers[first + offset], first + offset, pitch, total);
  }
  for (let offset = count; offset < chipPool.length; offset += 1) {
    // Left in the pool but out of the document, so the browser can drop the
    // decoded thumbnail behind it rather than holding a build's worth of them.
    chipPool[offset].remove();
    chipPool[offset].querySelector('img').removeAttribute('src');
  }
  renderedFirst = first;
  renderedCount = count;
}

// One listener on the strip instead of one per layer: a chip is identified by
// the layer id it is currently pointed at, and the pool reuses the nodes.
filmstrip.addEventListener('click', event => {
  const chip = event.target.closest?.('.layer-chip');
  if (!chip || !filmstrip.contains(chip)) return;
  const layer = state.layers.find(item => String(item.id) === chip.dataset.layerId);
  if (layer) activateLayer(layer);
});

filmstrip.addEventListener('scroll', () => {
  if (targetScrollLeft !== null && Math.abs(filmstrip.scrollLeft - targetScrollLeft) <= 1) {
    targetScrollLeft = null;
  }
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; renderFilmstrip(false); });
}, { passive: true });

function markSelectedChip() {
  for (const chip of chipPool) {
    if (!chip.parentNode) continue;
    const isSelected = chip.dataset.layerId === String(state.selectedId);
    chip.classList.toggle('selected', isSelected);
    chip.ariaSelected = String(isSelected);
  }
}

function revealLayerChip(layerId, behavior) {
  const index = state.layers.findIndex(layer => layer.id === layerId);
  if (index < 0) return;
  const { width, pitch } = chipMetrics();
  const left = scrollOffsetFor(index, pitch, width, filmstrip.clientWidth, state.layers.length);
  targetScrollLeft = left;
  // Gliding across a build the strip is not rendering would run over blanks,
  // and after a scrubber drag the destination is usually a long way off. Past a
  // screenful the strip jumps, which is what "take me there" means anyway.
  const far = Math.abs(left - filmstrip.scrollLeft) > filmstrip.clientWidth;
  if (behavior === 'auto' || far) filmstrip.scrollLeft = left;
  else filmstrip.scrollTo({ left, behavior });
  // The scroll event settles the window, but a chip revealed without moving the
  // strip -- the selection was already on screen -- would never fire one.
  renderFilmstrip(false);
}

// ---------- stage gestures ----------

const pointers = new Map();
let pinchStart = null;
let swipe = null;
let lastTap = 0;

viewport.addEventListener('pointerdown', event => {
  // Guarded for the same reason as the scrubber's: capture sits ahead of the
  // state a pinch needs, so a refusal would abandon the gesture half set up
  // and leave the frame unresponsive to it.
  try {
    viewport.setPointerCapture(event.pointerId);
  } catch {
    // Some engines refuse for a pointer they no longer consider active.
  }
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchStart = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale: view.scale };
    swipe = null;
    return;
  }
  swipe = { x: event.clientX, y: event.clientY, axis: null, panX: view.x, panY: view.y };
  if (event.pointerType === 'mouse') return;
  const now = performance.now();
  if (now - lastTap < 300) { toggleZoomAt(event.clientX, event.clientY); lastTap = 0; }
  else lastTap = now;
});

viewport.addEventListener('pointermove', event => {
  if (!pointers.has(event.pointerId)) return;
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

  if (pointers.size >= 2 && pinchStart) {
    const [a, b] = [...pointers.values()];
    const distance = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinchStart.distance > 0) {
      event.preventDefault();
      zoomAt(pinchStart.scale * (distance / pinchStart.distance), (a.x + b.x) / 2, (a.y + b.y) / 2);
    }
    return;
  }
  if (!swipe) return;
  const deltaX = event.clientX - swipe.x;
  const deltaY = event.clientY - swipe.y;

  if (view.scale > 1.001) {
    event.preventDefault();
    view.x = swipe.panX + deltaX;
    view.y = swipe.panY + deltaY;
    clampPan();
    applyTransform();
    return;
  }
  // Unzoomed, a horizontal drag steps layers and a vertical one is left to the
  // page so the viewer never traps a scroll.
  if (!swipe.axis && Math.hypot(deltaX, deltaY) > 8) {
    swipe.axis = Math.abs(deltaX) > Math.abs(deltaY) ? 'x' : 'y';
  }
  if (swipe.axis === 'x') {
    event.preventDefault();
    stage.classList.add('is-swiping');
    stageImage.style.transform = `translate3d(${deltaX * 0.35}px, 0, 0) scale(1)`;
  }
});

function endPointer(event) {
  pointers.delete(event.pointerId);
  try {
    if (viewport.hasPointerCapture?.(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
  } catch {
    // Releasing a capture that was never granted is not a failure worth having.
  }
  if (pointers.size === 1 && pinchStart) {
    const [remaining] = [...pointers.values()];
    swipe = { x: remaining.x, y: remaining.y, axis: null, panX: view.x, panY: view.y };
  }
  if (pointers.size < 2) pinchStart = null;
  if (!swipe) return;
  const deltaX = event.clientX - swipe.x;
  stage.classList.remove('is-swiping');
  if (swipe.axis === 'x' && view.scale <= 1.001) {
    const threshold = Math.max(40, viewport.clientWidth * 0.12);
    if (Math.abs(deltaX) > threshold) stepLayer(deltaX < 0 ? 1 : -1);
    applyTransform();
  }
  swipe = null;
}

viewport.addEventListener('pointerup', endPointer);
viewport.addEventListener('pointercancel', endPointer);

function toggleZoomAt(clientX, clientY) {
  if (view.scale > 1.001) resetZoom();
  else zoomAt(2.5, clientX, clientY);
}

viewport.addEventListener('dblclick', event => { event.preventDefault(); toggleZoomAt(event.clientX, event.clientY); });
viewport.addEventListener('wheel', event => {
  if (!event.ctrlKey && view.scale <= 1.001) return;
  event.preventDefault();
  zoomAt(view.scale * Math.exp(-event.deltaY * 0.0022), event.clientX, event.clientY);
}, { passive: false });
viewport.addEventListener('contextmenu', event => { if (view.scale > 1.001) event.preventDefault(); });

el('zoom-in').addEventListener('click', () => zoomCentre(view.scale * 1.6));
el('zoom-out').addEventListener('click', () => zoomCentre(view.scale / 1.6));
el('zoom-reset').addEventListener('click', resetZoom);

function zoomCentre(nextScale) {
  const bounds = viewport.getBoundingClientRect();
  zoomAt(nextScale, bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
}

// ---------- charts ----------

function canvasContext(id) {
  const canvas = document.querySelector(id);
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  context.clearRect(0, 0, width, height);
  return { canvas, context, width, height, ratio };
}

// The plotted series change only when layers arrive; the marker moves with
// every keystroke. Keeping the drawn series on an offscreen copy means moving
// the marker costs one blit rather than replotting a build. The plot frame is
// kept beside it, because the marker has to land where the series were drawn.
const CHART_IDS = ['#defect-chart', '#argon-chart', '#scan-chart', '#chamber-log-chart'];
const chartBases = new Map();
const chartFrames = new Map();
const chartTooltips = new Map();

function keepChartBase(id, surface, frame = null) {
  let base = chartBases.get(id);
  if (!base) { base = document.createElement('canvas'); chartBases.set(id, base); }
  base.width = surface.canvas.width;
  base.height = surface.canvas.height;
  if (base.width && base.height) base.getContext('2d').drawImage(surface.canvas, 0, 0);
  chartFrames.set(id, frame);
  if (frame) drawSelection(surface.context, frame);
  const held = chartTooltips.get(id);
  if (!frame) {
    hideChartTooltip(id);
  } else if (held && !held.tooltip.hidden && held.layerId != null) {
    const position = framePosition(frame, held.layerId);
    if (position < 0) hideChartTooltip(id);
    else showChartTooltip(id, surface.canvas.getBoundingClientRect().left + xAt(frame, position));
  }
}

function drawChartSelection() {
  for (const id of CHART_IDS) {
    const base = chartBases.get(id);
    const frame = chartFrames.get(id);
    const canvas = document.querySelector(id);
    if (!base || !canvas || !base.width || !base.height) continue;
    const context = canvas.getContext('2d');
    const ratio = window.devicePixelRatio || 1;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(base, 0, 0);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (frame) drawSelection(context, frame);
  }
}

const AXIS_FONT = '9px "Segoe UI", system-ui, sans-serif';
// Both charts share these, so with equal canvas heights their plots line up
// across the row: a caption band over each lane, a band of layer numbers under
// the last one.
const CAPTION_BAND = 12;
const LAYER_BAND = 15;
const LANE_GAP = 22;

/**
 * Lay out a chart's lanes, each with its own value axis, over one layer axis.
 *
 * The left gutter is sized to the widest tick label any lane needs, so a
 * pressure axis in tenths and an area axis in hundredths of a percent both fit
 * without clipping, and the plot starts where the labels end.
 *
 * @param {Array<{axis: {min: number, max: number, step: number, ticks: number[]}, format: (v: number) => string, caption: string, weight: number}>} lanes
 */
function chartFrame(context, width, height, lanes) {
  context.font = AXIS_FONT;
  let widest = 0;
  for (const lane of lanes) {
    for (const tick of lane.axis.ticks) widest = Math.max(widest, context.measureText(lane.format(tick)).width);
  }
  const left = Math.ceil(Math.max(22, widest + 7));
  const right = width - 6;
  const bottom = height - LAYER_BAND;
  const available = bottom - CAPTION_BAND - LANE_GAP * (lanes.length - 1);
  const totalWeight = lanes.reduce((sum, lane) => sum + lane.weight, 0) || 1;
  let top = 0;
  const placed = lanes.map((lane, index) => {
    top += index === 0 ? CAPTION_BAND : LANE_GAP;
    const laneHeight = Math.max(12, Math.floor(available * lane.weight / totalWeight));
    const placedLane = { ...lane, top, height: laneHeight };
    top += laneHeight;
    return placedLane;
  });
  // Rounding leaves a pixel or two; the last lane takes them so it meets the
  // layer band exactly.
  const last = placed.at(-1);
  if (last) last.height = bottom - last.top;
  return { left, right, plotWidth: Math.max(1, right - left), bottom, height, lanes: placed };
}

function laneY(lane, value) {
  const span = lane.axis.max - lane.axis.min || 1;
  return lane.top + (1 - clamp((value - lane.axis.min) / span, 0, 1)) * lane.height;
}

/**
 * Where a held tooltip's layer now sits on a chart: a camera layer by id, or a
 * log-only layer of the chamber chart (`log:<index>`) by its printer layer.
 */
function framePosition(frame, key) {
  if (typeof key === 'string' && key.startsWith('log:')) {
    return frame.indices ? frame.indices.indexOf(Number(key.slice(4)), state.layers.length) : -1;
  }
  return state.layers.findIndex(layer => layer.id === key);
}

// Every chart plots the camera layers, except that the chamber chart may run
// on past them (see chamberLogAxis); its frame then carries its own count and
// layer numbers, and everything positioning on a frame reads them from there.
function xAt(frame, position) {
  const count = frame.count ?? state.layers.length;
  return count < 2 ? frame.left + frame.plotWidth / 2 : frame.left + position * frame.plotWidth / (count - 1);
}

/** Grid lines, tick labels and the caption for each lane, then the layer axis. */
function drawAxes(context, frame) {
  context.font = AXIS_FONT;
  context.lineWidth = 1;
  context.fillStyle = cssColor('--text-dim');
  context.strokeStyle = cssColor('--canvas-grid');
  for (const lane of frame.lanes) {
    context.textAlign = 'left';
    context.textBaseline = 'bottom';
    context.fillText(lane.caption, frame.left, lane.top - 3);
    context.textAlign = 'right';
    context.textBaseline = 'middle';
    for (const tick of lane.axis.ticks) {
      const y = Math.round(laneY(lane, tick)) + 0.5;
      context.beginPath();
      context.moveTo(frame.left, y);
      context.lineTo(frame.right, y);
      context.stroke();
      context.fillText(lane.format(tick), frame.left - 4, y);
    }
  }
  // Layer numbers: round ones where the build's numbering rises, never closer
  // than a label's width, and clear of the axis title at the right-hand end.
  const title = t('chart.layer_axis');
  const titleWidth = context.measureText(title).width;
  const labelY = frame.height - 1;
  context.textBaseline = 'bottom';
  context.textAlign = 'right';
  context.fillText(title, frame.right, labelY);
  context.textAlign = 'center';
  const ticks = layerTicks(frame.indices ?? state.layers.map(layer => layer.index), frame.plotWidth, 48);
  for (const { position, label } of ticks) {
    const x = Math.round(xAt(frame, position)) + 0.5;
    const text = String(label);
    const half = context.measureText(text).width / 2;
    if (x + half > frame.right - titleWidth - 6) continue;
    context.beginPath();
    context.moveTo(x, frame.bottom);
    context.lineTo(x, frame.bottom + 3);
    context.stroke();
    context.fillText(text, Math.max(frame.left + half, x), labelY);
  }
}

function drawSelection(context, frame) {
  const index = state.layers.findIndex(layer => layer.id === state.selectedId);
  if (index < 0 || state.layers.length < 2) return;
  const x = xAt(frame, index);
  context.strokeStyle = cssColor('--accent');
  context.globalAlpha = .55;
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(x, frame.lanes[0]?.top ?? 0);
  context.lineTo(x, frame.bottom);
  context.stroke();
  context.globalAlpha = 1;
}

/** Tick labels for a fraction axis, as percent with as many places as the step needs. */
function percentTick(axis) {
  const decimals = tickDecimals(axis.step * 100);
  return value => `${(value * 100).toFixed(decimals)}%`;
}

function seriesHigh(...all) {
  let high = -Infinity;
  for (const points of all) {
    for (const value of points) if (value != null && value > high) high = value;
  }
  return high === -Infinity ? 0 : high;
}

function legendEntry(label, color, missing = false) {
  const item = document.createElement('span');
  const dot = document.createElement('i');
  dot.className = 'channel-dot';
  dot.style.setProperty('--channel-color', color);
  item.append(dot, label);
  if (missing) { item.classList.add('is-missing'); item.title = t('renewal.not_reported'); }
  return item;
}

/**
 * The two areas a layer is judged from, layer by layer.
 *
 * A rolling share of flagged layers used to sit above these. It said less than
 * the areas themselves -- a 40-layer window smears one bad stretch across forty
 * layers either side -- so it was dropped; the flagged layers are marked on the
 * timeline and counted in the notice.
 */
function renderDefectChart() {
  // The dark curve has no card of its own: where a build recorded it, it is a
  // second lane here, as a share of the bed width rather than raw pixels.
  const { curve: curveRecorded } = syncMetricCards();
  const surface = canvasContext('#defect-chart');
  const { context, width, height } = surface;
  const { area, curve, eligibleCount } = series();
  const latest = area.deficit.findLast(value => value != null);
  el('defect-label').textContent = latest == null ? '--' : percent(latest);
  const note = t('quality.note', { eligible: eligibleCount, total: state.layers.length });
  el('defect-note').textContent = curveRecorded ? `${note} ${t('quality.curve_note')}` : note;
  const colors = {
    deficit: cssColor('--series-deficit'),
    unrenewed: cssColor('--series-unrenewed'),
    curve: cssColor('--series-curve'),
  };
  // A build where renewal never reported keeps its legend entry, dimmed, so
  // the empty lane reads as "not measured" rather than "measured at zero". The
  // same goes for a curve traced before its bed scale was recorded.
  const legend = [
    legendEntry(t('fact.deficit'), colors.deficit, !area.deficit.some(value => value != null)),
    legendEntry(t('fact.unrenewed'), colors.unrenewed, !area.unrenewed.some(value => value != null)),
  ];
  if (curveRecorded) {
    legend.push(legendEntry(t('quality.curve'), colors.curve, !curve.plate.some(value => value != null)));
  }
  el('defect-legend').replaceChildren(...legend);
  if (!state.layers.length) { keepChartBase('#defect-chart', surface); return; }
  const areaAxis = niceTicks(0, seriesHigh(area.deficit, area.unrenewed), 3, 0.001);
  const lanes = [{ axis: areaAxis, format: percentTick(areaAxis), caption: t('quality.lane_area'), weight: curveRecorded ? 2 : 1 }];
  if (curveRecorded) {
    // Its own axis: a curve a third of the bed wide would otherwise flatten
    // deficit areas of a percent or two onto the floor of a shared one.
    const curveAxis = niceTicks(0, seriesHigh(curve.plate), 2, 0.05);
    lanes.push({ axis: curveAxis, format: percentTick(curveAxis), caption: t('quality.lane_curve'), weight: 1 });
  }
  const frame = chartFrame(context, width, height, lanes);
  drawAxes(context, frame);
  const [areaLane, curveLane] = frame.lanes;
  drawLine(context, area.deficit, frame, areaLane, colors.deficit);
  drawLine(context, area.unrenewed, frame, areaLane, colors.unrenewed);
  if (curveLane) drawLine(context, curve.plate, frame, curveLane, colors.curve);
  keepChartBase('#defect-chart', surface, frame);
}

function renderArgonChart() {
  const availability = syncMetricCards();
  if (!availability.argon) return;
  const surface = canvasContext('#argon-chart');
  const { context, width, height } = surface;
  const byChannel = series().argon;
  const legend = el('argon-legend');
  legend.replaceChildren();
  renderRunway();
  let low = Infinity;
  let high = -Infinity;
  for (const points of byChannel.values()) {
    for (const value of points) {
      if (value == null) continue;
      if (value < low) low = value;
      if (value > high) high = value;
    }
  }
  for (const channel of byChannel.keys()) {
    const entry = legendEntry(t('argon_chart.channel', { channel }), channelColors[(channel - 1) % channelColors.length]);
    entry.dataset.channel = String(channel);
    entry.append(document.createElement('b'));
    legend.append(entry);
  }
  renderArgonReadout();
  if (low === Infinity) { keepChartBase('#argon-chart', surface); return; }
  const units = series().units;
  // A floor on the span: two gauges holding one steady pressure would otherwise
  // get an axis a hundredth of a unit tall, and draw sensor noise as a cliff.
  const axis = niceTicks(low, high, 4, Math.max(0.05, Math.abs(high) * 0.01));
  const decimals = tickDecimals(axis.step);
  const caption = units ? `${t('argon_chart.lane')} · ${units}` : t('argon_chart.lane');
  const frame = chartFrame(context, width, height, [
    { axis, format: value => value.toFixed(decimals), caption, weight: 1 },
  ]);
  drawAxes(context, frame);
  for (const [channel, points] of byChannel) {
    drawLine(context, points, frame, frame.lanes[0], channelColors[(channel - 1) % channelColors.length], true);
  }
  keepChartBase('#argon-chart', surface, frame);
}

/**
 * Minutes per layer: the measured scan, the planned scan, the layer cycle.
 *
 * One lane, because all three are the same quantity. The axis stops at the
 * 98th percentile of what is plotted: a recoater stop or an operator pause is
 * one layer of hours, and an axis scaled to it would draw every ordinary layer
 * on the floor. Such a value is clamped onto the top edge, and the tooltip
 * gives its real figure.
 */
function renderScanChart() {
  const availability = syncMetricCards();
  if (!availability.scan) return;
  const surface = canvasContext('#scan-chart');
  const { context, width, height } = surface;
  const values = series().scan;
  const colors = {
    measured: cssColor('--series-scan-measured'),
    planned: cssColor('--series-scan-planned'),
    cycle: cssColor('--series-layer-cycle'),
  };
  const has = points => points.some(value => value != null);
  el('scan-legend').replaceChildren(
    legendEntry(t('scan_chart.measured'), colors.measured, !has(values.measured)),
    legendEntry(t('scan_chart.planned'), colors.planned, !has(values.planned)),
    legendEntry(t('scan_chart.cycle'), colors.cycle, !has(values.cycle)),
  );
  // Planned-0 layers are left out of the plot, the axis and the label alike.
  const shown = points => points.map((value, position) => (values.skip[position] ? null : value));
  const measured = shown(values.measured);
  const planned = shown(values.planned);
  const cycle = shown(values.cycle);
  const latest = [...measured].reverse().find(value => value != null);
  el('scan-label').textContent = latest == null ? '--' : t('scan.measured', { measured: formatScanDuration(latest) });
  if (!state.layers.length) { keepChartBase('#scan-chart', surface); return; }
  const minutes = points => points.map(value => (value == null ? null : value / 60));
  const cap = quantile([...measured, ...planned, ...cycle], 0.98) ?? 0;
  const axis = niceTicks(0, cap / 60, 4, 1);
  const decimals = tickDecimals(axis.step);
  const frame = chartFrame(context, width, height, [
    { axis, format: value => value.toFixed(decimals), caption: t('scan_chart.lane'), weight: 1 },
  ]);
  drawAxes(context, frame);
  const [lane] = frame.lanes;
  const skip = values.skip;
  drawLine(context, minutes(cycle), frame, lane, colors.cycle, false, [], skip);
  drawLine(context, minutes(measured), frame, lane, colors.measured, false, [], skip);
  // Dashed and on top: the plan usually sits on the measurement, and drawn
  // underneath it would vanish.
  drawLine(context, minutes(planned), frame, lane, colors.planned, false, [4, 3], skip);
  keepChartBase('#scan-chart', surface, frame);
}

// ---------- chamber log ----------
//
// The printer's own job log, summarised by the monitor per printer layer: for
// each chamber channel the lowest, highest and mean reading over the layer,
// and how many readings that was. It is a second source beside the camera
// layers, so it is fetched on its own and keyed by printer layer number; the
// chart draws it on the camera layers' axis so the selection and the tooltip
// line up with every other chart. The camera analysis falls behind while the
// printer runs short layers -- by fifty layers, twenty minutes, on job 241126 --
// and the log does not wait for it: log layers past the newest camera layer
// run on at the right as a marked, log-only stretch.

const CHAMBER_LOG_POLL_MS = 60000;
// The log reaches the relay up to a minute behind the printer and the relay is
// polled once a minute; past this, silence is worth saying out loud.
const CHAMBER_LOG_STALE_S = 10 * 60;
// Chamber humidity is in the log and in what the relay stores, but not drawn:
// it sits near 5.5 % through a build and has not yet told an operator anything.
const CHAMBER_LOG_CHANNELS = [
  { key: 'oxygen_pct', label: 'chamber_log.oxygen', unit: '%', color: '--series-oxygen', lane: 'oxygen' },
  { key: 'chamber_pressure_mbar', label: 'chamber_log.pressure', unit: 'mbar', color: '--series-pressure', lane: 'pressure' },
  { key: 'chamber_temp_c', label: 'chamber_log.chamber_temp', unit: '°C', color: '--series-chamber-temp', lane: 'chamber_temp' },
  { key: 'build_plate_temp_c', label: 'chamber_log.plate_temp', unit: '°C', color: '--series-plate-temp', lane: 'plate_temp' },
  { key: 'env_flow_pct', label: 'chamber_log.env_flow', unit: '%', color: '--series-env-flow', lane: 'flow' },
];
const CHAMBER_LOG_LANES = [
  { id: 'oxygen', caption: 'chamber_log.lane_oxygen', minSpan: 0.1 },
  { id: 'pressure', caption: 'chamber_log.lane_pressure', minSpan: 1 },
  // Apart: a plate held at 80 °C beside a chamber at 39 °C would flatten both.
  { id: 'chamber_temp', caption: 'chamber_log.lane_chamber_temp', minSpan: 2 },
  { id: 'plate_temp', caption: 'chamber_log.lane_plate_temp', minSpan: 2 },
  { id: 'flow', caption: 'chamber_log.lane_flow', minSpan: 2 },
];
// `pending` names the session a request is out for, so a request still out for
// the previous session does not hold back the first one for the next.
const chamberLog = { key: null, rows: new Map(), cursor: null, pending: null, failed: false };

function chamberLogKey() {
  const chosen = currentSelection();
  return chosen && chosen.session !== null ? select.value : null;
}

/**
 * Fetch the session's chamber summaries: all of them on a session change, then
 * only those stored since the last answer. A failure keeps what is drawn and
 * says so under the chart; the next tick tries again.
 */
async function loadChamberLog(reset = false) {
  const key = chamberLogKey();
  if (reset || key !== chamberLog.key) {
    chamberLog.key = key;
    chamberLog.rows = new Map();
    chamberLog.cursor = null;
    chamberLog.failed = false;
    renderChamberLogChart();
  }
  if (key === null || chamberLog.pending === key) return;
  const chosen = currentSelection();
  const parameters = new URLSearchParams({ monitor_instance_id: chosen.monitor, session_id: String(chosen.session) });
  if (chamberLog.cursor) parameters.set('since', chamberLog.cursor);
  chamberLog.pending = key;
  try {
    const payload = await api(`/api/v1/chamber-layers?${parameters}`, { cache: 'no-store' });
    if (chamberLog.key !== key) return;
    for (const row of payload.layers || []) chamberLog.rows.set(row.layer_index, row);
    chamberLog.cursor = payload.cursor ?? chamberLog.cursor;
    chamberLog.failed = false;
  } catch {
    if (chamberLog.key !== key) return;
    chamberLog.failed = true;
  } finally {
    if (chamberLog.pending === key) chamberLog.pending = null;
  }
  renderChamberLogChart();
}

/**
 * The chamber chart's positions: every camera layer, then each log layer past
 * the newest of them, in printer-layer order. `layer` is null on the log-only
 * stretch. With no camera layers at all, the chart is the log alone.
 */
function chamberLogAxis() {
  const axis = state.layers.map(layer => ({ index: layer.index, layer }));
  let newest = -Infinity;
  for (const layer of state.layers) newest = Math.max(newest, layer.index);
  const ahead = [...chamberLog.rows.keys()].filter(index => index > newest).sort((a, b) => a - b);
  for (const index of ahead) axis.push({ index, layer: null });
  return axis;
}

/** Per chart position, one channel's statistics, or null where the log has none. */
function chamberLogSeries(key, axis) {
  return axis.map(({ index }) => {
    const stats = chamberLog.rows.get(index)?.channels?.[key];
    return stats && Number.isFinite(stats.mean) ? stats : null;
  });
}

function chamberLogTooltip(position) {
  const entry = chamberLogAxis()[position];
  if (!entry) return null;
  const row = chamberLog.rows.get(entry.index);
  const rows = CHAMBER_LOG_CHANNELS.map(channel => {
    const stats = row?.channels?.[channel.key];
    return {
      label: t(channel.label),
      value: chamberLogValue(stats && Number.isFinite(stats.mean) ? stats : null, channel.unit),
      color: cssColor(channel.color),
    };
  });
  return {
    title: t('chart.tooltip_layer', { layer: entry.layer?.label ?? entry.index }),
    meta: entry.layer
      ? t('chart.tooltip_state', {
        status: valueLabel(entry.layer.analysis?.status),
        severity: valueLabel(entry.layer.analysis?.severity),
      })
      : t('chamber_log.log_only'),
    rows,
  };
}

/** Shade the log-only stretch and mark where the camera layers end. */
function drawLogOnlyStretch(context, frame, cameraCount) {
  const total = frame.count;
  if (!cameraCount || total <= cameraCount) return;
  const top = frame.lanes[0]?.top ?? 0;
  const edge = (xAt(frame, cameraCount - 1) + xAt(frame, cameraCount)) / 2;
  context.fillStyle = cssColor('--canvas-grid');
  context.globalAlpha = .35;
  context.fillRect(edge, top, frame.right - edge, frame.bottom - top);
  context.globalAlpha = 1;
  context.strokeStyle = cssColor('--text-dim');
  context.lineWidth = 1;
  context.setLineDash([3, 3]);
  context.beginPath();
  context.moveTo(Math.round(edge) + 0.5, top);
  context.lineTo(Math.round(edge) + 0.5, frame.bottom);
  context.stroke();
  context.setLineDash([]);
  context.font = AXIS_FONT;
  context.fillStyle = cssColor('--text-dim');
  context.textAlign = 'right';
  context.textBaseline = 'bottom';
  context.fillText(t('chamber_log.ahead', { count: total - cameraCount }), frame.right, top - 3);
}

/** The log row the relay has seen last, as an instant, or null. */
function chamberLogLatest() {
  let latest = null;
  for (const row of chamberLog.rows.values()) {
    const at = Date.parse(row.last_row_at);
    if (Number.isFinite(at) && (latest === null || at > latest.at)) latest = { at, row };
  }
  return latest;
}

function chamberLogValue(stats, unit) {
  if (!stats) return t('chart.tooltip_not_reported');
  if (stats.min === stats.max) return `${numeric(stats.mean)} ${unit}`;
  return t('chamber_log.tooltip_value', {
    mean: numeric(stats.mean), min: numeric(stats.min), max: numeric(stats.max), unit,
  });
}

/**
 * Each layer's lowest-to-highest reading as a shaded band.
 *
 * Reduced to the chart's pixel columns first, taking the lowest minimum and the
 * highest maximum in each, so a spike inside one layer of thousands survives.
 * A layer with no reading breaks the band; nothing is bridged.
 */
function drawBand(context, stats, frame, lane, color) {
  const columns = Math.max(1, Math.round(frame.plotWidth));
  const perColumn = Math.max(1, stats.length / columns);
  const runs = [];
  let run = [];
  for (let start = 0; start < stats.length; start += perColumn) {
    const from = Math.floor(start);
    const to = Math.min(stats.length, Math.floor(start + perColumn));
    let low = Infinity;
    let high = -Infinity;
    for (let index = from; index < to; index += 1) {
      const item = stats[index];
      if (!item) continue;
      low = Math.min(low, item.min);
      high = Math.max(high, item.max);
    }
    if (low === Infinity) {
      if (run.length) runs.push(run);
      run = [];
      continue;
    }
    run.push({ x: xAt(frame, Math.min(stats.length - 1, Math.floor((from + to - 1) / 2))), low, high });
  }
  if (run.length) runs.push(run);
  context.fillStyle = color;
  context.strokeStyle = color;
  context.globalAlpha = .22;
  context.lineWidth = 2;
  for (const points of runs) {
    if (points.length === 1) {
      const [point] = points;
      context.beginPath();
      context.moveTo(point.x, laneY(lane, point.low));
      context.lineTo(point.x, laneY(lane, point.high));
      context.stroke();
      continue;
    }
    context.beginPath();
    points.forEach((point, index) => {
      const y = laneY(lane, point.high);
      if (index === 0) context.moveTo(point.x, y); else context.lineTo(point.x, y);
    });
    for (let index = points.length - 1; index >= 0; index -= 1) {
      context.lineTo(points[index].x, laneY(lane, points[index].low));
    }
    context.closePath();
    context.fill();
  }
  context.globalAlpha = 1;
}

function renderChamberLogAge() {
  const age = el('chamber-log-age');
  const latest = chamberLogLatest();
  if (!latest) {
    age.textContent = chamberLog.failed ? t('chamber_log.load_error') : '';
    age.dataset.state = chamberLog.failed ? 'stale' : 'fresh';
    return;
  }
  // The age matters only while the build runs; an ended build's log simply
  // ends, and is dated instead.
  const active = state.sessionStatus?.state === 'active';
  const seconds = Math.max(0, (Date.now() - latest.at) / 1000);
  const stale = active && seconds > CHAMBER_LOG_STALE_S;
  const time = active
    ? new Date(latest.at).toLocaleTimeString(localeFor(language), { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : new Date(latest.at).toLocaleString(localeFor(language), { dateStyle: 'medium', timeStyle: 'short' });
  let text = t(stale ? 'chamber_log.stale' : (active ? 'chamber_log.age' : 'chamber_log.last'), { time, age: formatScanDuration(seconds) });
  if (chamberLog.failed) text = `${text} ${t('chamber_log.load_error')}`;
  age.textContent = text;
  age.dataset.state = stale || chamberLog.failed ? 'stale' : 'fresh';
}

function renderChamberLogChart() {
  const card = el('chamber-log-card');
  const current = chamberLog.key !== null && chamberLog.key === chamberLogKey();
  // A session the log never reached, or a server without the endpoint, shows
  // no card at all; a refresh failing after rows arrived is said under it.
  const shown = current && chamberLog.rows.size > 0;
  card.hidden = !shown;
  if (!shown) { hideChartTooltip('#chamber-log-chart'); return; }
  renderChamberLogAge();
  const latest = chamberLogLatest();
  const oxygen = latest?.row.channels?.oxygen_pct;
  const temperature = latest?.row.channels?.chamber_temp_c;
  el('chamber-log-label').textContent = latest
    ? t('chamber_log.label', {
      layer: latest.row.layer_index,
      oxygen: oxygen ? numeric(oxygen.mean) : t('unknown'),
      temperature: temperature ? numeric(temperature.mean) : t('unknown'),
    })
    : '--';
  const axis = chamberLogAxis();
  const channels = CHAMBER_LOG_CHANNELS.map(channel => ({
    ...channel,
    stats: chamberLogSeries(channel.key, axis),
    paint: cssColor(channel.color),
  }));
  el('chamber-log-legend').replaceChildren(...channels.map(channel => legendEntry(
    t(channel.label), channel.paint, !channel.stats.some(Boolean),
  )));
  const surface = canvasContext('#chamber-log-chart');
  const { context, width, height } = surface;
  if (!axis.length || !channels.some(channel => channel.stats.some(Boolean))) {
    keepChartBase('#chamber-log-chart', surface);
    return;
  }
  // A lane none of whose channels the log reported is left out rather than
  // drawn empty; the legend still lists the channel, dimmed.
  const lanes = CHAMBER_LOG_LANES.filter(lane => channels.some(channel => (
    channel.lane === lane.id && channel.stats.some(Boolean)
  ))).map(lane => {
    let low = Infinity;
    let high = -Infinity;
    for (const channel of channels) {
      if (channel.lane !== lane.id) continue;
      for (const item of channel.stats) {
        if (!item) continue;
        low = Math.min(low, item.min);
        high = Math.max(high, item.max);
      }
    }
    const axis = niceTicks(low, high, 2, lane.minSpan);
    const decimals = tickDecimals(axis.step);
    return { id: lane.id, axis, format: value => value.toFixed(decimals), caption: t(lane.caption), weight: 1 };
  });
  const frame = chartFrame(context, width, height, lanes);
  frame.count = axis.length;
  frame.indices = axis.map(entry => entry.index);
  drawAxes(context, frame);
  drawLogOnlyStretch(context, frame, state.layers.length);
  for (const channel of channels) {
    const lane = frame.lanes.find(candidate => candidate.id === channel.lane);
    if (!lane) continue;
    drawBand(context, channel.stats, frame, lane, channel.paint);
    drawLine(context, channel.stats.map(item => item?.mean ?? null), frame, lane, channel.paint);
  }
  keepChartBase('#chamber-log-chart', surface, frame);
}

function syncMetricCards() {
  const { argon, curve, scan } = recordedChannels(state.layers);
  el('argon-chart-card').hidden = !argon;
  el('scan-chart-card').hidden = !scan;
  // Named after the chart cards shown, in this order; review.css sets them
  // side by side under the printer log.
  const shown = ['quality', argon && 'argon', scan && 'scan'].filter(Boolean);
  el('metrics-grid').dataset.layout = shown.length === 1 ? 'quality-only' : shown.join('-');
  return { argon, curve, scan };
}

function tooltipValue(value, formatter) {
  return typeof value === 'number' && Number.isFinite(value)
    ? formatter(value)
    : t('chart.tooltip_not_reported');
}

function chartTooltipRows(id, position) {
  if (id === '#chamber-log-chart') return chamberLogTooltip(position);
  const layer = state.layers[position];
  if (!layer) return null;
  const derived = series();
  const rows = [];
  if (id === '#defect-chart') {
    rows.push(
      { label: t('fact.deficit'), value: tooltipValue(derived.area.deficit[position], percent), color: cssColor('--series-deficit') },
      { label: t('fact.unrenewed'), value: tooltipValue(derived.area.unrenewed[position], percent), color: cssColor('--series-unrenewed') },
    );
    // Only when the chart drew the curve lane: the frame knows without a
    // second pass over the build on every pointer move.
    if ((chartFrames.get('#defect-chart')?.lanes.length ?? 0) > 1) {
      const share = derived.curve.plate[position];
      const length = derived.curve.length[position];
      const severity = derived.curve.severity[position];
      rows.push(
        {
          label: t('quality.curve_label'),
          value: share != null
            ? t('quality.curve_value', { share: percent(share), px: Math.round(length) })
            : length != null ? t('quality.curve_unscaled', { px: Math.round(length) }) : t('chart.tooltip_not_reported'),
          color: cssColor('--series-curve'),
        },
        {
          label: t('quality.curve_rule'),
          value: tooltipValue(severity, value => valueLabel(['none', 'info', 'warning', 'critical'][Math.max(0, Math.min(3, Math.round(value)))])),
          color: cssColor('--series-curve'),
        },
      );
    }
  } else if (id === '#argon-chart') {
    for (const channel of [...derived.argon.keys()].sort((left, right) => left - right)) {
      const value = derived.argon.get(channel)?.[position];
      rows.push({
        label: t('argon_chart.channel', { channel }),
        value: tooltipValue(value, reading => `${numeric(reading)} ${derived.units}`.trim()),
        color: channelColors[(channel - 1) % channelColors.length],
      });
    }
  } else if (id === '#scan-chart') {
    rows.push(
      { label: t('scan_chart.measured'), value: tooltipValue(derived.scan.measured[position], formatScanDuration), color: cssColor('--series-scan-measured') },
      { label: t('scan_chart.planned'), value: tooltipValue(derived.scan.planned[position], formatScanDuration), color: cssColor('--series-scan-planned') },
      { label: t('scan_chart.cycle'), value: tooltipValue(derived.scan.cycle[position], formatScanDuration), color: cssColor('--series-layer-cycle') },
    );
  }
  return {
    title: t('chart.tooltip_layer', { layer: layer.label ?? layer.index }),
    meta: t('chart.tooltip_state', {
      status: valueLabel(layer.analysis?.status),
      severity: valueLabel(layer.analysis?.severity),
    }),
    rows,
  };
}

function chartTooltipElements(id, canvas) {
  let held = chartTooltips.get(id);
  if (held) return held;
  const card = canvas.closest('.chart-card');
  const guide = document.createElement('i');
  guide.className = 'chart-tooltip-guide';
  guide.hidden = true;
  const tooltip = document.createElement('div');
  tooltip.className = 'chart-tooltip';
  tooltip.id = `${canvas.id}-tooltip`;
  tooltip.setAttribute('role', 'status');
  tooltip.hidden = true;
  card.append(guide, tooltip);
  canvas.setAttribute('aria-describedby', tooltip.id);
  held = { card, guide, tooltip, activePointer: null, position: -1, layerId: null };
  chartTooltips.set(id, held);
  return held;
}

function hideChartTooltip(id) {
  const held = chartTooltips.get(id);
  if (!held) return;
  held.tooltip.hidden = true;
  held.guide.hidden = true;
  held.position = -1;
  held.layerId = null;
}

function showChartTooltip(id, clientX) {
  const canvas = document.querySelector(id);
  const frame = chartFrames.get(id);
  const count = frame?.count ?? state.layers.length;
  if (!canvas || !frame || !count) { hideChartTooltip(id); return; }
  const canvasBounds = canvas.getBoundingClientRect();
  const localX = clientX - canvasBounds.left;
  const position = chartLayerPosition(localX, frame.left, frame.plotWidth, count);
  const content = chartTooltipRows(id, position);
  if (!content) { hideChartTooltip(id); return; }
  const held = chartTooltipElements(id, canvas);
  held.position = position;
  held.layerId = state.layers[position]?.id ?? `log:${frame.indices?.[position]}`;
  const title = document.createElement('strong');
  title.textContent = content.title;
  const meta = document.createElement('small');
  meta.textContent = content.meta;
  const list = document.createElement('dl');
  for (const row of content.rows) {
    const term = document.createElement('dt');
    const dot = document.createElement('i');
    dot.style.setProperty('--tooltip-series', row.color);
    term.append(dot, row.label);
    const value = document.createElement('dd');
    value.textContent = row.value;
    list.append(term, value);
  }
  held.tooltip.replaceChildren(title, meta, list);
  held.tooltip.hidden = false;
  held.guide.hidden = false;

  const cardBounds = held.card.getBoundingClientRect();
  const pointX = canvasBounds.left - cardBounds.left + xAt(frame, position);
  const plotTop = canvasBounds.top - cardBounds.top + (frame.lanes[0]?.top ?? 0);
  held.guide.style.left = `${pointX}px`;
  held.guide.style.top = `${plotTop}px`;
  held.guide.style.height = `${Math.max(1, frame.bottom - (frame.lanes[0]?.top ?? 0))}px`;
  const tooltipWidth = held.tooltip.offsetWidth;
  let tooltipLeft = pointX + 10;
  if (tooltipLeft + tooltipWidth > held.card.clientWidth - 5) tooltipLeft = pointX - tooltipWidth - 10;
  held.tooltip.style.left = `${clamp(tooltipLeft, 5, Math.max(5, held.card.clientWidth - tooltipWidth - 5))}px`;
  held.tooltip.style.top = `${Math.max(5, canvasBounds.top - cardBounds.top + 5)}px`;
}

// ---------- scrubbing on a chart ----------
//
// A press on any chart scrubs the build as the timeline does: the frame, the
// playhead, the filmstrip, the 3D cut and every chart's marker follow the
// pointer frame by frame, and the layer card and the evidence load when it
// lets go. A click is a scrub that did not move. The chamber log's
// printer-only stretch past the last camera layer has no images to show, so
// pointing there moves nothing.
//
// A finger is not previewed until it moves sideways or lifts: a chart is also
// where a thumb lands to scroll the page, and the browser takes a vertical
// swipe over (pointercancel), which puts the selection back where it was.

let chartScrub = null;

/** The camera layer under the pointer on a chart, or null past the last one. */
function chartLayerAt(id, clientX) {
  const canvas = document.querySelector(id);
  const frame = chartFrames.get(id);
  const count = frame?.count ?? state.layers.length;
  if (!canvas || !frame || !count) return null;
  const bounds = canvas.getBoundingClientRect();
  return state.layers[chartLayerPosition(clientX - bounds.left, frame.left, frame.plotWidth, count)] || null;
}

function chartScrubTo(layer) {
  if (!chartScrub || !layer) return;
  chartScrub.target = layer.id;
  if (chartScrub.frame) return;
  chartScrub.frame = requestAnimationFrame(() => {
    if (!chartScrub) return;
    chartScrub.frame = 0;
    if (chartScrub.target == null || chartScrub.target === state.selectedId) return;
    state.selectedId = chartScrub.target;
    // The timeline may be zoomed onto another stretch of the build; it slides
    // to keep its playhead on the layer, as a drag along it would.
    keepSelectionVisible();
    previewSelection();
  });
}

function startChartScrub(id, canvas, event) {
  if (chartScrub || !state.layers.length) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  try {
    canvas.setPointerCapture(event.pointerId);
  } catch {
    // A pointer the engine no longer considers active: the drag still works
    // inside the chart, it just ends at the chart's edge.
  }
  // Stops a mouse drag selecting the page's text. A finger is left alone so
  // that the page can still scroll under it.
  if (event.pointerType === 'mouse') event.preventDefault();
  if (state.playing) setPlaying(false);
  state.scrubbing = true;
  chartScrub = { id, canvas, pointerId: event.pointerId, before: state.selectedId, target: null, frame: 0, touch: event.pointerType !== 'mouse' };
  if (!chartScrub.touch) chartScrubTo(chartLayerAt(id, event.clientX));
}

/** Let go: commit to the layer reached, or, cancelled, go back to where it began. */
function endChartScrub(event, commit) {
  const scrub = chartScrub;
  if (!scrub || scrub.pointerId !== event.pointerId) return;
  if (commit) {
    const layer = chartLayerAt(scrub.id, event.clientX);
    if (layer) scrub.target = layer.id;
  }
  chartScrub = null;
  if (scrub.frame) cancelAnimationFrame(scrub.frame);
  state.scrubbing = false;
  try {
    if (scrub.canvas.hasPointerCapture?.(event.pointerId)) scrub.canvas.releasePointerCapture(event.pointerId);
  } catch {
    // Releasing a capture that was never granted is not a failure worth having.
  }
  const layer = commit && scrub.target != null ? state.layers.find(item => item.id === scrub.target) : null;
  if (layer) { activateLayer(layer); return; }
  if (state.selectedId !== scrub.before && state.layers.some(item => item.id === scrub.before)) {
    state.selectedId = scrub.before;
    renderSelection();
  }
}

// The canvas normally holds the pointer until release. Where capture was
// refused, a release outside the chart still ends the drag here, so the page
// never stays in a scrub that stops it polling for new layers.
window.addEventListener('pointerup', event => endChartScrub(event, true));
window.addEventListener('pointercancel', event => endChartScrub(event, false));

function wireChartTooltip(id) {
  const canvas = document.querySelector(id);
  chartTooltipElements(id, canvas);
  canvas.addEventListener('pointerdown', event => {
    const held = chartTooltips.get(id);
    held.activePointer = event.pointerId;
    showChartTooltip(id, event.clientX);
    startChartScrub(id, canvas, event);
  });
  canvas.addEventListener('pointermove', event => {
    const held = chartTooltips.get(id);
    if (event.pointerType === 'mouse' || held.activePointer === event.pointerId) {
      showChartTooltip(id, event.clientX);
    }
    if (chartScrub?.id === id && chartScrub.pointerId === event.pointerId) {
      chartScrubTo(chartLayerAt(id, event.clientX));
    }
  });
  canvas.addEventListener('pointerup', event => {
    const held = chartTooltips.get(id);
    if (held.activePointer === event.pointerId) held.activePointer = null;
    if (event.pointerType === 'mouse') hideChartTooltip(id);
    endChartScrub(event, true);
  });
  canvas.addEventListener('pointerleave', event => {
    if (event.pointerType === 'mouse') hideChartTooltip(id);
  });
  canvas.addEventListener('pointercancel', event => {
    const held = chartTooltips.get(id);
    held.activePointer = null;
    hideChartTooltip(id);
    endChartScrub(event, false);
  });
}

/**
 * The units the gauges report in, from the first layer that states them.
 *
 * The session index carries them once per layer beside the combined reserve
 * rather than on every channel, so both places are looked at; a chart labelled
 * with a bare number would not say what it is a number of.
 */
function argonUnits() {
  for (const layer of state.layers) {
    for (const channel of layer.argon_snapshot?.channels || []) {
      if (channel.units) return channel.units;
    }
    const combined = layer.argon_snapshot?.combined;
    if (combined?.units) return combined.units;
  }
  return '';
}

/**
 * Plot a per-layer series into the width available.
 *
 * Two things keep this bounded on a long build. The series is first reduced to
 * the chart's own columns, keeping each column's extremes so a single-layer
 * spike still shows. Then each unbroken run is stroked once, rather than once
 * per point: stroking inside the loop re-rasterises the whole path every time,
 * which turned a four-thousand-layer argon chart into half a second of work.
 */
/**
 * `skip` (optional, per layer) names positions to leave out without breaking
 * the line: the line joins the values either side. A plain null is a gap.
 */
function drawLine(context, points, frame, lane, color, stepped = false, dash = [], skip = null) {
  context.strokeStyle = color;
  context.lineWidth = 2;
  context.setLineDash(dash);
  context.lineJoin = 'round';
  const samples = decimate(points, Math.max(1, Math.round(frame.plotWidth)));
  let open = false;
  let previousY = 0;
  for (const { index, value } of samples) {
    if (value == null && skip?.[index]) continue;
    if (value == null) {
      if (open) context.stroke();
      open = false;
      continue;
    }
    const x = xAt(frame, index);
    const y = laneY(lane, value);
    if (!open) { context.beginPath(); context.moveTo(x, y); open = true; }
    else if (stepped) { context.lineTo(x, previousY); context.lineTo(x, y); }
    else { context.lineTo(x, y); }
    previousY = y;
  }
  if (open) context.stroke();
  context.setLineDash([]);
}

// ---------- 3D build preview ----------

// Geometry for the session's job, if the monitor has published one. Looked up
// on every session load and, while it is still absent or its download failed,
// again every few minutes: a build's geometry usually lands a minute or two
// after its first layers. A file once loaded is kept by its hash for the life
// of the page.
const MODEL_RECHECK_MS = 5 * 60 * 1000;
const modelStage = el('model-stage');
const modelLabel = el('model-label');
const modelEmpty = el('model-empty');
const modelCaption = el('model-caption');
const modelLegend = el('model-legend');
const modelHint = el('model-hint');
const modelHelp = el('model-help');
const modelHeading = el('model-heading');
const modelControls = el('model-controls');
const modelPan = el('model-pan');
const modelSupports = el('model-supports');
// A finger has no right button, Shift or wheel: its hint names what it has.
const coarsePointer = window.matchMedia?.('(hover: none) and (pointer: coarse)');
const model = {
  status: 'absent',
  key: null,
  info: null,
  geometry: null,
  showSupports: false,
  estimated: false,
  uniform: true,
  error: '',
  checkedAt: 0,
  token: 0,
  view: null,
  files: new Map(),
};

function modelViewer() {
  if (model.view) return model.view;
  model.view = createModelView(modelStage, {
    onStatus(status, error) {
      if (status === 'ready') model.status = model.geometry ? 'ready' : model.status;
      else {
        model.status = status;
        model.error = error?.message || '';
      }
      renderModel();
    },
  });
  if (!model.view.supported && model.status !== 'failed') model.status = 'unsupported';
  return model.view;
}

async function loadGeometry() {
  const chosen = currentSelection();
  const key = chosen && chosen.session !== null ? `${chosen.monitor}:${chosen.session}` : null;
  const token = ++model.token;
  if (key !== model.key) {
    model.key = key;
    model.info = null;
    model.geometry = null;
    model.estimated = false;
    model.showSupports = false;
    model.view?.setShowSupports(false);
    model.status = 'absent';
    renderModel();
  }
  model.checkedAt = Date.now();
  if (key === null) return;
  try {
    const parameters = new URLSearchParams({ monitor_instance_id: chosen.monitor, session_id: chosen.session });
    const { geometry: info } = await api(`/api/v1/geometry?${parameters}`, { cache: 'no-store' });
    if (token !== model.token) return;
    if (!info) {
      model.status = 'absent';
      renderModel();
      return;
    }
    if (model.info?.sha256 === info.sha256 && model.geometry) return;
    model.info = info;
    if (typeof DecompressionStream !== 'function' || !modelViewer().supported) {
      model.status = model.status === 'failed' ? 'failed' : 'unsupported';
      renderModel();
      return;
    }
    model.status = 'loading';
    renderModel();
    let parsed = model.files.get(info.sha256);
    if (!parsed) {
      const response = await fetch(info.url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const inflated = response.body.pipeThrough(new DecompressionStream('gzip'));
      parsed = parseGeometry(await new Response(inflated).arrayBuffer());
      model.files.clear();
      model.files.set(info.sha256, parsed);
    }
    if (token !== model.token) return;
    model.geometry = parsed;
    model.uniform = uniformLayers(parsed);
    model.status = 'ready';
    model.view.setColors(modelColors());
    const footprints = parsed.thickness > 0 ? estimatedSupports(parsed.parts) : [];
    model.estimated = footprints.length > 0;
    model.showSupports = model.estimated;
    model.view.setGeometry(parsed, footprints);
    model.view.setShowSupports(model.showSupports);
    updateModelRanks();
    updateModelCut();
    renderModel();
  } catch (error) {
    if (token !== model.token) return;
    model.status = 'error';
    model.error = error.message;
    renderModel();
  }
}

/** The colour tokens as linear-ish [r, g, b] in 0..1, read through a 2D context. */
function rgbOf(name) {
  const probe = rgbOf.context || (rgbOf.context = document.createElement('canvas').getContext('2d'));
  probe.fillStyle = '#000';
  probe.fillStyle = cssColor(name) || '#888';
  const value = probe.fillStyle;
  if (value.startsWith('#')) return [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16) / 255);
  const channels = value.match(/[\d.]+/g) || ['136', '136', '136'];
  return channels.slice(0, 3).map(channel => Number(channel) / 255);
}

function modelColors() {
  return {
    palette: ['--model-normal', '--model-missing', '--model-no-verdict', '--model-info', '--model-warning', '--model-critical'].map(rgbOf),
    ring: rgbOf('--model-ring'),
    ghost: rgbOf('--model-ghost'),
    support: rgbOf('--model-support'),
    plate: rgbOf('--model-plate'),
    background: rgbOf('--model-bg'),
  };
}

function updateModelRanks() {
  if (!model.geometry || !model.view) return;
  const count = model.geometry.z.length || state.build?.total || 1;
  model.view.setRanks(severityPyramid(state.layers, count));
}

function updateModelCut() {
  if (!model.geometry || !model.view) return;
  const layer = selected();
  const height = layer ? layerCutHeight(model.geometry, layer.index) : null;
  model.view.setCut(height ?? model.geometry.header.bounds.max[2], layer ? modelRank(layer) : 0);
  renderModelLabel();
}

function renderModelLabel() {
  const layer = selected();
  if (model.status === 'ready' && layer) {
    const height = layerCutHeight(model.geometry, layer.index);
    modelLabel.textContent = height === null
      ? t('model.cut_unknown', { layer: layer.index })
      : t('model.cut', { layer: layer.index, z: height.toLocaleString(localeFor(language), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) });
  } else if (model.status === 'loading') modelLabel.textContent = t('model.loading');
  else if (model.status === 'absent') modelLabel.textContent = t('model.unavailable');
  else modelLabel.textContent = t('model.label_error');
}

function renderModel() {
  const ready = model.status === 'ready';
  const hasSupports = ready && (model.estimated || model.geometry.parts.some(part => part.isSupport));
  const supportLabel = model.estimated ? 'model.estimated_supports' : 'model.supports';
  modelStage.dataset.state = model.status;
  modelControls.hidden = !ready;
  modelSupports.hidden = !hasSupports;
  modelSupports.title = model.estimated ? t('model.estimate_hint') : t('model.supports');
  modelSupports.setAttribute('aria-pressed', String(hasSupports && model.showSupports));
  modelLegend.hidden = !ready;
  modelCaption.hidden = !ready;
  if (!ready) {
    setModelHelp(false);
    modelHeading.title = '';
  }
  const messages = {
    absent: t('model.empty'),
    loading: t('model.loading'),
    unsupported: t('model.unsupported'),
    failed: t('model.failed', { error: model.error }),
    lost: t('model.lost'),
    error: t('model.load_failed', { error: model.error }),
  };
  modelEmpty.textContent = messages[model.status] ?? '';
  renderModelLabel();
  if (!ready) return;
  const header = model.geometry.header;
  const triangles = model.geometry.parts.reduce((sum, part) => sum + (part.isSupport ? 0 : part.triangles), 0)
    .toLocaleString(localeFor(language));
  const cell = header.simplification?.cell_mm;
  // What the picture is and is not -- the job's plan, not the part as built --
  // stays with it, but out of the way: read out with the stage, and the
  // heading's hover title. The controls are a corner of the stage itself.
  modelCaption.textContent = [
    t(hasSupports && !model.estimated ? 'model.caption' : 'model.caption_parts', { job: header.job_name || model.info?.job_name || '?' }),
    model.estimated ? t('model.estimate_hint') : '',
    cell ? t('model.simplified', { cell: cell.toLocaleString(localeFor(language)), triangles }) : t('model.exact', { triangles }),
    model.uniform ? '' : t('model.nonuniform'),
  ].filter(Boolean).join(' ');
  modelHeading.title = modelCaption.textContent;
  modelHint.textContent = t(coarsePointer?.matches ? 'model.hint_touch' : 'model.hint');
  const entries = [
    ...MODEL_RANKS.map(rank => [`model.legend.${rank}`, `--model-${rank.replace('_', '-')}`, '']),
    ['model.legend.current', '--model-ring', ''],
    ['model.legend.ghost', '--model-ghost', 'is-ghost'],
    ...(hasSupports && model.showSupports ? [[supportLabel, '--model-support', model.estimated ? 'is-estimate' : '']] : []),
  ];
  modelLegend.replaceChildren(...entries.map(([key, color, extra]) => {
    const item = document.createElement('span');
    const swatch = document.createElement('i');
    swatch.style.setProperty('--swatch', `var(${color})`);
    if (extra) swatch.className = extra;
    item.append(swatch, t(key));
    return item;
  }));
}

function setModelHelp(open) {
  modelHint.hidden = !open;
  modelHelp.setAttribute('aria-expanded', String(open));
}

modelHelp.addEventListener('click', () => setModelHelp(modelHint.hidden));
modelHelp.addEventListener('blur', () => setModelHelp(false));
modelHelp.addEventListener('keydown', event => {
  if (event.key === 'Escape') setModelHelp(false);
});
el('model-zoom-in').addEventListener('click', () => model.view?.zoomBy(1.25));
el('model-zoom-out').addEventListener('click', () => model.view?.zoomBy(1 / 1.25));
el('model-reset').addEventListener('click', () => model.view?.resetView());
modelSupports.addEventListener('click', () => {
  model.showSupports = !model.showSupports;
  model.view.setShowSupports(model.showSupports);
  renderModel();
});
// Pan mode makes a plain drag (and one finger) move the view; it stays on
// until pressed again, and a reset recentres without leaving it.
modelPan.addEventListener('click', () => {
  if (!model.view) return;
  modelPan.setAttribute('aria-pressed', String(model.view.setPanMode(!model.view.panMode)));
});

// ---------- wiring ----------

for (const id of CHART_IDS) wireChartTooltip(id);
document.addEventListener('pointerdown', event => {
  if (event.target.closest?.('.chart-card canvas')) return;
  for (const id of chartTooltips.keys()) hideChartTooltip(id);
});

select.addEventListener('change', () => {
  updateSessionControls();
  writeHash();
  loadLayers().then(() => schedulePoll(POLL_MIN_MS)).catch(error => setNotice(error.message, true));
});
deleteSessionOpen.addEventListener('click', openSessionDeletion);
el('delete-session-cancel').addEventListener('click', () => deleteSessionDialog.close());
deleteSessionDialog.addEventListener('close', () => {
  deleteSessionToken.value = '';
  deletionTarget = null;
});
deleteSessionForm.addEventListener('submit', deleteCurrentSession);
followToggle.addEventListener('click', () => setFollow(!state.follow));
fillToggle.addEventListener('click', () => setFill(!state.fill));
gridToggle.addEventListener('click', () => setGrid(!state.grid));
languageSelect.addEventListener('change', () => setLanguage(languageSelect.value));
themeToggle.addEventListener('click', () => setTheme(theme === 'dark' ? 'light' : 'dark'));
// A link pasted into the open tab should move the viewer, not reload it.
window.addEventListener('hashchange', () => { applyHash().catch(error => setNotice(error.message, true)); });

new ResizeObserver(() => { renderScrubber(); renderNavigator(); }).observe(scrubber);
// The layer card holds its verdict and the camera side by side only where the
// side column is wide enough for both; narrower, it spans the page under the
// viewer (review.css, .is-narrow-side). Measured on the 3D card, whose width
// is the side column's in either arrangement, so the switch cannot feed back
// on itself.
new ResizeObserver(() => {
  const below = Number.parseFloat(getComputedStyle(selectedGrid).getPropertyValue('--side-stack-below')) || 0;
  selectedGrid.classList.toggle('is-narrow-side', el('model-card').getBoundingClientRect().width < below);
}).observe(el('model-card'));

window.addEventListener('resize', () => {
  if (state.layers.length) { renderScrubber(); renderFilmstrip(); renderDefectChart(); renderArgonChart(); renderScanChart(); }
  renderChamberLogChart();
  drawChartSelection();
  clampPan();
  applyTransform();
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) schedulePoll(300); });

window.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.target instanceof HTMLSelectElement) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    stepLayer(event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    activateLayer(event.key === 'Home' ? state.layers[0] : state.layers.at(-1));
    return;
  }
  if (event.key === 'n' || event.key === 'N') {
    // Shift walks back through them, the way a "find next" does everywhere.
    goToFinding(event.shiftKey ? -1 : 1);
    return;
  }
  if (event.key === '0') { resetZoom(); fitWholeBuild(); return; }
  if (event.key === 'e' || event.key === 'E') { setFill(!state.fill); return; }
  if (event.key === 'g' || event.key === 'G') { setGrid(!state.grid); return; }
  if (event.key === 'f' || event.key === 'F') { setFollow(!state.follow); return; }
  if (/^[1-9]$/.test(event.key)) {
    const media = layerMedia(selected() || { media: [] });
    const item = media[Number(event.key) - 1];
    if (item) { state.selectedMediaRole = item.role; renderSelector(); renderStage(); writeHash(); }
  }
});

languageSelect.value = language;
applyStaticTranslations();
setTheme(theme, false);
setFollow(true);
setFill(false);
setGrid(false);
applyTransform();
// The live loop starts whatever else happened. It is the one thing that can
// recover the page on its own -- a failed first load fixes itself on the next
// tick -- so nothing it does not depend on may prevent it starting.
loadSessions()
  .then(applyHash)
  .catch(error => setNotice(t('notice.load_error', { error: error.message }), true))
  .finally(() => schedulePoll(POLL_MIN_MS));
// New sessions appear without a reload too, just on a lazier clock than layers.
window.setInterval(() => { if (!document.hidden) loadSessions(true).catch(() => {}); }, 60000);
// The chamber log moves once a printer layer, so a minute is plenty; the age
// under its chart is redrawn on the same tick so staleness shows while idle.
window.setInterval(() => { if (!document.hidden) loadChamberLog(); }, CHAMBER_LOG_POLL_MS);
