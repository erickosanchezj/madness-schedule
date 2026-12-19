// /service-worker.js (scope: "/")
// Service Worker for push notifications and offline support.
// Needed so the app works offline and shows notifications.
// Relevant files: sw-firebase-config.js, index.html, vendor/firebase-messaging-compat-10.12.5.js

var window = self; // <- requerido por firebase-*-compat en SW

// Firebase libs desde tu origen (para evitar CSP/CORS en SW)
// MODIFIED: Removed "/madness-schedule" from paths
importScripts("/vendor/firebase-app-compat-10.12.5.js");
importScripts("/vendor/firebase-messaging-compat-10.12.5.js");

// Inicializa Firebase (no changes needed here)
firebase.initializeApp({
  apiKey: "AIzaSyBvvPDDlWsRqV4LdmNeZBuLfBn8k3_mI2A",
  authDomain: "madnessscheds.firebaseapp.com",
  projectId: "madnessscheds",
  storageBucket: "madnessscheds.firebasestorage.app",
  messagingSenderId: "788538690861",
  appId: "1:788538690861:web:ce19ead5929a8867c197a4"
});

const messaging = firebase.messaging();

// -------- util de log --------
const LOG = true;
const log = (...a) => { if (LOG) console.log("[SW]", ...a); };

// Notificaciones en background
messaging.onBackgroundMessage((payload) => {
  log("onBackgroundMessage payload:", payload);

  const hasNotification =
    !!payload?.notification &&
    (!!payload.notification.title || !!payload.notification.body);

  if (hasNotification) {
    log("Payload trae notification → dejo que el navegador muestre la suya y NO duplico.");
    return;
  }

  const data = payload?.data || {};
  const title = data.title || "Recordatorio de clase";
  const body = data.body || "";
  const url = data.url || "/";
  const classId = data.classId || "";
  const tag = classId ? `class-${classId}` : undefined;
  // MODIFIED: Changed icon path to root
  const icon = "/images/icon-192x192.png";

  log("Mostrando notificación manual (data-only):", {
    title,
    body,
    url,
    classId,
  });
  self.registration.showNotification(title, {
    body,
    icon,
    badge: icon,
    data: {
      url,
      classId,
    },
    tag,
    renotify: true,
  });
});

// Click → enfocamos pestaña existente del scope o abrimos una nueva
self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const data = event.notification?.data || {};
  const classId = data.classId;
  const targetUrl = classId
    ? `/?screen=classDetails&classId=${classId}`
    : data.url || "/";

  event.waitUntil((async () => {
    const list = await clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = list.find(c => c.url.startsWith(self.registration.scope));
    if (existing) {
      log("Focus a tab existente:", existing.url);
      await existing.navigate(targetUrl);
      return existing.focus();
    }
    log("Abriendo nueva ventana:", targetUrl);
    return clients.openWindow(targetUrl);
  })());
});

// -------- App shell cache (cache-first for versioned images, stale-while-revalidate for other assets, network-first for navigations) --------
const SHELL_CACHE = "madness-shell-v9";
const PRECACHE_URLS = [
  "/index.html",
  "/manifest.json",
  "/styles/member-bundle.min.css?v=20261218-token-cap",
  "/scripts/dist/member-core.min.js?v=20261218-token-cap",
  "/images/icon-192x192.png",
  "/images/backgrounds/madness-texture-mobile.webp?v=20261218-img",
  "/images/madness-cross-training-logo.webp?v=20261218-img",
  "/images/thumbs/functional.webp?v=20261218-img",
  "/images/thumbs/capoeira.webp?v=20261218-img",
  "/images/thumbs/HIIT.webp?v=20261218-img",
  "/images/thumbs/trx.webp?v=20261218-img",
  "/images/thumbs/yoga.webp?v=20261218-img",
];

// Activación rápida para que el SW nuevo tome control y precachee el shell
self.addEventListener("install", (event) => {
  log("SW install → precache shell & skipWaiting()");
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .catch((err) => log("Precache warning:", err))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  log("SW activate → prune old caches & clients.claim()");
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== SHELL_CACHE).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// Guarda una respuesta válida en caché sin romper la respuesta de red si falla el almacenamiento
const putInCache = (cache, request, response) =>
  cache.put(request, response).catch((err) => log("Cache write warning:", err));

// Intercepta solo GET del mismo origen; deja pasar APIs externas (Firebase, Turnstile, GA) y mutaciones
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/service-worker.js") return;

  // Navegaciones: network-first con respaldo en caché para arranques rápidos y tolerancia a red inestable
  if (request.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.ok && networkResponse.type === "basic") {
          event.waitUntil(putInCache(cache, request, networkResponse.clone()));
        }
        return networkResponse;
      } catch {
        const cached = await cache.match(request);
        if (cached) return cached;
        if (!url.pathname.endsWith("/admin.html")) {
          return (await cache.match("/index.html")) || (await cache.match("/"));
        }
        return Response.error();
      }
    })());
    return;
  }

  // Imágenes versionadas bajo /images/: cache-first sin revalidación en segundo plano
  if (url.pathname.startsWith("/images/") && url.searchParams.has("v")) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;

      try {
        const networkResponse = await fetch(request);
        if (networkResponse && networkResponse.ok && networkResponse.type === "basic") {
          event.waitUntil(putInCache(cache, request, networkResponse.clone()));
        }
        return networkResponse;
      } catch {
        return Response.error();
      }
    })());
    return;
  }

  // Recursos estáticos del shell: stale-while-revalidate
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(request);
    let cacheWritePromise = Promise.resolve();
    const networkPromise = fetch(request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.ok && networkResponse.type === "basic") {
          cacheWritePromise = putInCache(cache, request, networkResponse.clone());
        }
        return networkResponse;
      })
      .catch(() => null);

    if (cached) {
      event.waitUntil(networkPromise.then(() => cacheWritePromise));
      return cached;
    }

    const networkResponse = await networkPromise;
    event.waitUntil(cacheWritePromise);
    return networkResponse || Response.error();
  })());
});
