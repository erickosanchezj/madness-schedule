// scripts/member/firebase.js
// Starts Firebase and creates the Firestore, Auth, Messaging and callable handles.
// One place for the public client config shared by every member script.
// RELEVANT FILES: index.html, service-worker.js, scripts/member/main.js

// ---- Firebase config
const firebaseConfig = {
  apiKey: "AIzaSyBvvPDDlWsRqV4LdmNeZBuLfBn8k3_mI2A",
  authDomain: "madnessscheds.firebaseapp.com",
  projectId: "madnessscheds",
  storageBucket: "madnessscheds.firebasestorage.app",
  messagingSenderId: "788538690861",
  appId: "1:788538690861:web:ce19ead5929a8867c197a4"
};
firebase.initializeApp(firebaseConfig);

const db = firebase.firestore();
const auth = firebase.auth();
const FIREBASE_AUTH_MODULAR_URL = 'https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js';
let authRecaptchaInitPromise = null;

// Loads Firebase's supported initializeRecaptchaConfig(auth) API so Audit and Enforce modes send assessments.
function ensureAuthRecaptchaReady(loadModularAuth) {
  if (!auth) return Promise.resolve();
  if (authRecaptchaInitPromise) return authRecaptchaInitPromise;
  const loadSdk = typeof loadModularAuth === 'function'
    ? loadModularAuth
    : (url) => import(url);
  authRecaptchaInitPromise = Promise.resolve()
    .then(() => loadSdk(FIREBASE_AUTH_MODULAR_URL))
    .then((mod) => (typeof mod?.initializeRecaptchaConfig === 'function'
      ? mod.initializeRecaptchaConfig(auth)
      : undefined))
    .catch((err) => {
      authRecaptchaInitPromise = null;
      console.warn('reCAPTCHA Enterprise init skipped:', err?.code || err?.message || err);
    });
  return authRecaptchaInitPromise;
}

function resetAuthRecaptchaReady() {
  authRecaptchaInitPromise = null;
}

const functionsSvc = firebase.app().functions('us-central1');
const cancelBookingCallable = functionsSvc.httpsCallable('cancelBooking');
const createBookingCallable = functionsSvc.httpsCallable('createBooking');
const joinWaitlistCallable = functionsSvc.httpsCallable('joinWaitlist');
const leaveWaitlistCallable = functionsSvc.httpsCallable('leaveWaitlist');
