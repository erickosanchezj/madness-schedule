// scripts/member/lazy-loader.js
// Deduplicated dynamic script loader for on-demand member screens, push setup, and feedback reels.
// Keeps secondary features off the cold-load critical path while handling offline errors cleanly.
// RELEVANT FILES: scripts/member/render.js, scripts/member/actions.js, scripts/member/auth.js, scripts/build-member-bundles.cjs

const MEMBER_BUNDLE_VERSION = '20261218-token-cap';
const FIREBASE_MESSAGING_SDK_SRC = 'https://www.gstatic.com/firebasejs/10.12.5/firebase-messaging-compat.js';

const LAZY_SCREEN_CHUNKS = {
  history: {
    src: `./scripts/dist/member-history.min.js?v=${MEMBER_BUNDLE_VERSION}`,
    isReady: () => typeof getHistoryScreenHTML === 'function',
  },
  profile: {
    src: `./scripts/dist/member-profile.min.js?v=${MEMBER_BUNDLE_VERSION}`,
    isReady: () => typeof getProfileScreenHTML === 'function',
  },
  classDetails: {
    src: `./scripts/dist/member-class-details.min.js?v=${MEMBER_BUNDLE_VERSION}`,
    isReady: () => typeof getClassDetailsScreenHTML === 'function',
  },
};

const PUSH_CHUNK_SRC = `./scripts/dist/member-push.min.js?v=${MEMBER_BUNDLE_VERSION}`;
const FEEDBACK_CHUNK_SRC = `./scripts/dist/member-feedback.min.js?v=${MEMBER_BUNDLE_VERSION}`;

const inFlightScriptLoads = new Map();
const inFlightScreenRequests = new Map();
const failedLazyScreens = new Set();
let pushChunkPromise = null;
let feedbackChunkPromise = null;

// Injects a script tag once, deduplicating concurrent requests and cleaning up on error so retries work.
function loadScriptOnce(src, isReady) {
  if (typeof isReady === 'function' && isReady()) return Promise.resolve();
  if (inFlightScriptLoads.has(src)) return inFlightScriptLoads.get(src);

  const existing = document.querySelector?.(`script[src="${src}"]`);
  if (existing) {
    const existingPromise = new Promise((resolve, reject) => {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', (err) => {
        inFlightScriptLoads.delete(src);
        reject(err || new Error(`Failed to load ${src}`));
      }, { once: true });
    });
    inFlightScriptLoads.set(src, existingPromise);
    return existingPromise;
  }

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = (err) => {
      inFlightScriptLoads.delete(src);
      script.remove?.();
      reject(err || new Error(`Failed to load ${src}`));
    };
    (document.head || document.documentElement).appendChild(script);
  });
  inFlightScriptLoads.set(src, promise);
  return promise;
}

function ensureScreenChunk(screen) {
  const entry = LAZY_SCREEN_CHUNKS[screen];
  if (!entry || entry.isReady()) return Promise.resolve(true);
  return loadScriptOnce(entry.src, entry.isReady).then(() => true);
}

// Loads firebase-messaging-compat.js and push.js on demand, then starts permission observation once.
function ensurePushChunk() {
  if (typeof ensureFreshFcmToken === 'function' && typeof firebase?.messaging === 'function') {
    if (typeof watchNotificationPermission === 'function') watchNotificationPermission();
    return Promise.resolve();
  }
  if (pushChunkPromise) return pushChunkPromise;
  pushChunkPromise = loadScriptOnce(
    FIREBASE_MESSAGING_SDK_SRC,
    () => typeof firebase?.messaging === 'function'
  )
    .then(() => loadScriptOnce(PUSH_CHUNK_SRC, () => typeof ensureFreshFcmToken === 'function'))
    .then(() => {
      if (typeof watchNotificationPermission === 'function') watchNotificationPermission();
    })
    .catch((err) => {
      pushChunkPromise = null;
      throw err;
    });
  return pushChunkPromise;
}

function ensureFeedbackChunk() {
  if (window.madnessFeedback) return Promise.resolve();
  if (feedbackChunkPromise) return feedbackChunkPromise;
  feedbackChunkPromise = loadScriptOnce(FEEDBACK_CHUNK_SRC, () => Boolean(window.madnessFeedback))
    .catch((err) => {
      feedbackChunkPromise = null;
      throw err;
    });
  return feedbackChunkPromise;
}

// Requests a lazy screen chunk and re-renders once ready; shows an inline retry toast on offline misses.
function requestScreenChunk(screen) {
  const entry = LAZY_SCREEN_CHUNKS[screen];
  if (!entry || entry.isReady() || failedLazyScreens.has(screen)) return Promise.resolve(false);
  if (inFlightScreenRequests.has(screen)) return inFlightScreenRequests.get(screen);
  const req = ensureScreenChunk(screen)
    .then(() => {
      inFlightScreenRequests.delete(screen);
      failedLazyScreens.delete(screen);
      if (screen === 'history' && state.currentScreen === 'history' && typeof ensureHistoryBackfill === 'function') {
        ensureHistoryBackfill();
      }
      if (state.currentScreen === screen && typeof scheduleRender === 'function') {
        scheduleRender();
      }
      return true;
    })
    .catch((err) => {
      inFlightScreenRequests.delete(screen);
      failedLazyScreens.add(screen);
      console.warn(`Lazy screen chunk failed (${screen}):`, err?.message || err);
      if (typeof showToast === 'function') {
        showToast(
          `<span>Sin conexión para cargar esta vista.</span> <button type="button" data-action="retry-screen" data-screen="${screen}" class="underline font-semibold ml-2">Reintentar</button>`,
          'error',
          { html: true, duration: 6000 }
        );
      }
      return false;
    });
  inFlightScreenRequests.set(screen, req);
  return req;
}

window.madnessLoader = {
  MEMBER_BUNDLE_VERSION,
  LAZY_SCREEN_CHUNKS,
  loadScriptOnce,
  ensureScreenChunk,
  ensurePushChunk,
  ensureFeedbackChunk,
  requestScreenChunk,
  clearScreenFailure: (screen) => failedLazyScreens.delete(screen),
};
