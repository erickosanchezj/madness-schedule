// scripts/member/listeners.js
// Live Firestore listeners for classes, bookings, waitlists, attendance and the user.
// Keeps the agenda in sync and refreshes it when the app comes back to the front.
// RELEVANT FILES: scripts/member/state.js, scripts/member/auth.js, scripts/member/render.js

// Firestore listeners
const AGENDA_REFRESH_MIN_MS = 60000;
const CLASSES_WINDOW_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MEMBER_HISTORY_LOOKBACK_DAYS = 15;
const MEMBER_HISTORY_LOOKBACK_MS = MEMBER_HISTORY_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
const MEMBER_BOOKINGS_LIMIT = 100;
const MEMBER_WAITLISTS_LIMIT = 50;
const MEMBER_ATTENDANCE_LIMIT = 100;
const AGENDA_SCREENS = ['agenda', 'history', 'classDetails'];
let unsubClasses=null, unsubMyBookings=null, unsubWaitlist=null, unsubUser=null, unsubDailyMessage=null, unsubAttendance=null, listenersAttached=false;
let lastAgendaResumeRefreshAt = 0;
let classesListenerStartedAt = 0;
let liveBookingsCutoffDate = null;
let liveAttendanceCutoffYMD = '';
let attendanceListenerLoaded = false;
let historyBackfillGeneration = 0;
let pendingAgendaResumeRefresh = false;
let resumeRefreshHandlersAttached = false;
function dayKeyForTimestamp(ms){
  const dt = new Date(ms);
  if (typeof dateHelper !== 'undefined' && typeof dateHelper.getYYYYMMDD === 'function') {
    return dateHelper.getYYYYMMDD(dt);
  }
  return `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
}
function isClassesWindowStale(now){
  if (!classesListenerStartedAt) return true;
  if (now - classesListenerStartedAt > CLASSES_WINDOW_MAX_AGE_MS) return true;
  return dayKeyForTimestamp(classesListenerStartedAt) !== dayKeyForTimestamp(now);
}
// Subscribes or replaces only the time-bounded classes listener without clearing cached state.
function attachClassesListener(now = Date.now()){
  if (unsubClasses){ try{unsubClasses();}catch{}; unsubClasses=null; }
  classesListenerStartedAt = now;
  const nowMinus5 = new Date(now - 5 * 60 * 1000);
  unsubClasses = db.collection('classes').where('startAt','>=',nowMinus5).orderBy('startAt','asc').limit(100)
    .onSnapshot(snap=>{
      state.errors.classes = false;
      state.classes = snap.docs.map(d=>({id:d.id,...d.data()}));
      state.loading.classes = false;
      scheduleAgendaDataRender();
    }, err=>{
      state.errors.classes = true;
      console.error('Error clases:', err);
      state.loading.classes = false;
      scheduleAgendaDataRender();
    });
}
function detachListeners(){
  if (unsubClasses){ try{unsubClasses();}catch{}; unsubClasses=null; }
  if (unsubMyBookings){ try{unsubMyBookings();}catch{}; unsubMyBookings=null; }
  if (unsubWaitlist){ try{unsubWaitlist();}catch{}; unsubWaitlist=null; }
  if (unsubUser){ try{unsubUser();}catch{}; unsubUser=null; }
  if (unsubDailyMessage){ try{unsubDailyMessage();}catch{}; unsubDailyMessage=null; }
  if (unsubAttendance){ try{unsubAttendance();}catch{}; unsubAttendance=null; }
  stopDailyMessageRotation();
  state.dailyMessage = null;
  state.classes = [];
  state.myBookings = [];
  state.waitlistEntries = [];
  state.attendanceRecords = {};
  historyBackfillGeneration += 1;
  if (typeof createEmptyHistoryBackfill === 'function') {
    state.historyBackfill = createEmptyHistoryBackfill();
  }
  if (state.errors){
    state.errors.classes = false;
    state.errors.bookings = false;
  }
  if (state.loading){
    state.loading.classes = true;
    state.loading.bookings = true;
  }
  scheduleRender();
  listenersAttached=false;
  classesListenerStartedAt = 0;
  liveBookingsCutoffDate = null;
  liveAttendanceCutoffYMD = '';
  attendanceListenerLoaded = false;
  pendingAgendaResumeRefresh=false;
}
function refreshAgendaListenersOnResume(force=false){
  if (!state.currentUser) return;
  const forceRefresh = force === true;

  const isAgendaScreen = AGENDA_SCREENS.includes(state.currentScreen);
  if (!isAgendaScreen) {
    pendingAgendaResumeRefresh = listenersAttached;
    return;
  }

  const now = Date.now();
  pendingAgendaResumeRefresh = false;

  if (!listenersAttached) {
    lastAgendaResumeRefreshAt = now;
    attachAgendaListeners();
    return;
  }

  const hasListenerError = Boolean(state.errors?.classes || state.errors?.bookings);
  if (!forceRefresh && !hasListenerError && now - lastAgendaResumeRefreshAt < AGENDA_REFRESH_MIN_MS) {
    if (typeof pruneExpiredDailyMessages === 'function' && pruneExpiredDailyMessages(now)) {
      scheduleAgendaDataRender();
    }
    return;
  }
  lastAgendaResumeRefreshAt = now;

  if (forceRefresh || hasListenerError) {
    detachListeners();
    attachAgendaListeners();
    return;
  }

  // Keep healthy listeners attached; prune expired announcements and roll stale classes windows.
  if (typeof pruneExpiredDailyMessages === 'function') {
    pruneExpiredDailyMessages(now);
  }
  if (isClassesWindowStale(now)) {
    attachClassesListener(now);
  }
  scheduleAgendaDataRender();
}
// Copies subscription, TotalPass and strike fields from the user doc into state.
// Returns true only when one of the six UI fields changed, so metadata-only snapshots skip re-renders.
function applyUserData(data){
  const source = data || {};
  const nextIsTotalPass = !!source.totalPass;
  const nextSubscriptionType = typeof source.subscriptionType === 'string' ? source.subscriptionType : 'monthly';
  const nextSubscriptionStatus = typeof source.subscriptionStatus === 'string' ? source.subscriptionStatus : 'unpaid';
  const graceRaw = source.subscriptionGraceUntil;
  let nextGraceUntil = null;
  if (graceRaw?.toDate) {
    nextGraceUntil = graceRaw.toDate();
  } else if (graceRaw instanceof Date && !Number.isNaN(graceRaw.getTime())) {
    nextGraceUntil = graceRaw;
  } else if (graceRaw) {
    const parsedGrace = new Date(graceRaw);
    if (!Number.isNaN(parsedGrace.getTime())) {
      nextGraceUntil = parsedGrace;
    }
  }
  const strikesRaw = Number(source.lateCancellations);
  const nextCancellationStrikes = Number.isFinite(strikesRaw) && strikesRaw > 0 ? strikesRaw : 0;
  const nextIsBlacklisted = source.blacklisted === true;

  const prevGraceMs = state.subscriptionGraceUntil instanceof Date && !Number.isNaN(state.subscriptionGraceUntil.getTime())
    ? state.subscriptionGraceUntil.getTime()
    : null;
  const nextGraceMs = nextGraceUntil instanceof Date && !Number.isNaN(nextGraceUntil.getTime())
    ? nextGraceUntil.getTime()
    : null;

  const changed = state.isTotalPass !== nextIsTotalPass
    || state.subscriptionType !== nextSubscriptionType
    || state.subscriptionStatus !== nextSubscriptionStatus
    || prevGraceMs !== nextGraceMs
    || state.cancellationStrikes !== nextCancellationStrikes
    || state.isBlacklisted !== nextIsBlacklisted;

  state.isTotalPass = nextIsTotalPass;
  state.subscriptionType = nextSubscriptionType;
  state.subscriptionStatus = nextSubscriptionStatus;
  state.subscriptionGraceUntil = nextGraceUntil;
  state.cancellationStrikes = nextCancellationStrikes;
  state.isBlacklisted = nextIsBlacklisted;
  return changed;
}
function attachAgendaListeners(){
  if (listenersAttached || !state.currentUser) return;
  state.loading.classes = true;
  state.loading.bookings = true;
  scheduleAgendaDataRender();
  const now = Date.now();
  // Use a 15-day UTC cutoff to cover the 14-day history window across Mexico City timezone boundaries.
  const cutoffDate = new Date(now - MEMBER_HISTORY_LOOKBACK_MS);
  const cutoffYMD = cutoffDate.toISOString().slice(0, 10);
  liveBookingsCutoffDate = cutoffDate;
  liveAttendanceCutoffYMD = cutoffYMD;
  attendanceListenerLoaded = false;
  attachClassesListener(now);
  unsubMyBookings = db.collection('bookings')
    .where('userId', '==', state.currentUser.uid)
    .where('startAt', '>=', cutoffDate)
    .orderBy('startAt', 'desc')
    .limit(MEMBER_BOOKINGS_LIMIT)
    .onSnapshot(snap=>{
      state.errors.bookings = false;
      state.myBookings = snap.docs.map(d=>({id:d.id,...d.data()}));
      state.loading.bookings = false;
      if (state.currentScreen === 'history' && typeof ensureHistoryBackfill === 'function') ensureHistoryBackfill();
      scheduleAgendaDataRender();
    }, err=>{
      state.errors.bookings = true;
      console.error('Error mis reservas:', err);
      state.loading.bookings = false;
      scheduleAgendaDataRender();
    });
  unsubWaitlist = db.collection('waitlists')
    .where('userId', '==', state.currentUser.uid)
    .where('createdAt', '>=', cutoffDate)
    .orderBy('createdAt', 'desc')
    .limit(MEMBER_WAITLISTS_LIMIT)
    .onSnapshot(snap => {
      state.waitlistEntries = snap.docs.map(d=>({id:d.id,...d.data()}));
      scheduleAgendaDataRender();
    }, err => {
      console.error('Error lista de espera:', err);
    });
  unsubAttendance = db.collection('attendance')
    .where('userId', '==', state.currentUser.uid)
    .where('classDate', '>=', cutoffYMD)
    .orderBy('classDate', 'desc')
    .limit(MEMBER_ATTENDANCE_LIMIT)
    .onSnapshot(snap => {
      const records = {};
      snap.forEach(doc => {
        const data = doc.data() || {};
        if (!data.classId) return;
        const rawStatus = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
        records[data.classId] = { status: rawStatus };
      });
      state.attendanceRecords = records;
      attendanceListenerLoaded = true;
      if (state.currentScreen === 'history' && typeof ensureHistoryBackfill === 'function') ensureHistoryBackfill();
      scheduleAgendaDataRender();
    }, err => {
      attendanceListenerLoaded = true;
      console.error('Error asistencia usuario:', err);
      if (state.currentScreen === 'history' && typeof ensureHistoryBackfill === 'function') ensureHistoryBackfill();
    });
  unsubUser = db.collection('users').doc(state.currentUser.uid)
    .onSnapshot(doc => {
      if (applyUserData(doc.data() || {})) scheduleRender();
    });
  unsubDailyMessage = db.collection('dailyMessages')
    .orderBy('createdAt', 'desc')
    .limit(10)
    .onSnapshot(snap => {
      const dismissed = readDismissedMessages();
      const activeMessages = snap.docs.map(doc => {
        const data = doc.data() || {};
        const rawText = typeof data.message === 'string' ? data.message.trim() : '';
        return { id: doc.id, ...data, message: rawText };
      }).filter(msg => msg.isActive && msg.message && !isDailyMessageExpired(msg) && !dismissed.includes(dismissKey(msg)));
      if (!activeMessages.length){
        stopDailyMessageRotation();
        state.dailyMessage = null;
        scheduleAgendaDataRender();
        return;
      }
      if (activeMessages.length === 1){
        stopDailyMessageRotation();
        state.dailyMessage = activeMessages[0];
        scheduleAgendaDataRender();
        return;
      }
      startDailyMessageRotation(activeMessages);
    }, err => {
      console.error('Error mensaje diario:', err);
      stopDailyMessageRotation();
      state.dailyMessage = null;
      scheduleAgendaDataRender();
    });
  listenersAttached=true;
}
