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
let unsubHolidayMessages = null;
let lastAgendaResumeRefreshAt = 0;
let classesListenerStartedAt = 0;
let liveBookingsCutoffDate = null;
let liveAttendanceCutoffYMD = '';
let attendanceListenerLoaded = false;
let historyBackfillGeneration = 0;
let pendingAgendaResumeRefresh = false;
let resumeRefreshHandlersAttached = false;
let dailyMessageDocs = [];
function refreshVisibleDailyMessages(){
  const dismissed = readDismissedMessages();
  const activeMessages = dailyMessageDocs.map(doc => {
    const data = doc.data() || {};
    const message = typeof data.message === 'string' ? data.message.trim() : '';
    return { id: doc.id, ...data, message };
  }).filter(msg => !msg.startDate && !msg.endDate && msg.isActive && msg.message &&
    !isDailyMessageExpired(msg) && !dismissed.includes(dismissKey(msg)));
  if (!activeMessages.length){
    stopDailyMessageRotation();
    state.dailyMessage = null;
    scheduleRenderFor('dailyMessage');
  } else if (activeMessages.length === 1){
    stopDailyMessageRotation();
    state.dailyMessage = activeMessages[0];
    scheduleRenderFor('dailyMessage');
  } else {
    startDailyMessageRotation(activeMessages);
  }
}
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
// Stable comparison key for a single class, booking, or waitlist doc.
function docSignature(value){
  if (value === null || value === undefined) return String(value);
  if (typeof value !== 'object') return JSON.stringify(value);
  if (typeof value.toMillis === 'function') return `ts:${value.toMillis()}`;
  if (typeof value.toDate === 'function') return `ts:${value.toDate().getTime()}`;
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (Array.isArray(value)) return `[${value.map(docSignature).join(',')}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${docSignature(value[k])}`).join(',')}}`;
}
function selectedDetailsUnchanged(prevDoc, nextDoc, statusChanged = false){
  const hasSelected = typeof hasSelectedClass === 'function' ? hasSelectedClass() : Boolean(state.selectedClassId && state.classes?.some(c => c.id === state.selectedClassId));
  return state.currentScreen === 'classDetails' && hasSelected && !statusChanged && docSignature(prevDoc) === docSignature(nextDoc);
}
// Subscribes or replaces only the time-bounded classes listener without clearing cached state.
function attachClassesListener(now = Date.now()){
  if (unsubClasses){ try{unsubClasses();}catch{}; unsubClasses=null; }
  classesListenerStartedAt = now;
  const nowMinus5 = new Date(now - 5 * 60 * 1000);
  unsubClasses = db.collection('classes').where('startAt','>=',nowMinus5).orderBy('startAt','asc').limit(100)
    .onSnapshot(snap=>{
      const prevClass = state.currentScreen === 'classDetails' ? state.classes.find(c => c.id === state.selectedClassId) : null;
      const statusChanged = state.loading.classes || state.errors.classes;
      state.errors.classes = false;
      state.classes = snap.docs.map(d=>({id:d.id,...d.data()}));
      state.loading.classes = false;
      if (selectedDetailsUnchanged(prevClass, state.classes.find(c => c.id === state.selectedClassId), statusChanged)) return;
      scheduleRenderFor('classes');
    }, err=>{
      state.errors.classes = true;
      console.error('Error clases:', err);
      state.loading.classes = false;
      scheduleRenderFor('classes');
    });
}
function detachListeners(){
  if (unsubClasses){ try{unsubClasses();}catch{}; unsubClasses=null; }
  if (unsubMyBookings){ try{unsubMyBookings();}catch{}; unsubMyBookings=null; }
  if (unsubWaitlist){ try{unsubWaitlist();}catch{}; unsubWaitlist=null; }
  if (unsubUser){ try{unsubUser();}catch{}; unsubUser=null; }
  if (unsubDailyMessage){ try{unsubDailyMessage();}catch{}; unsubDailyMessage=null; }
  if (unsubHolidayMessages){ try{unsubHolidayMessages();}catch{}; unsubHolidayMessages=null; }
  dailyMessageDocs = [];
  if (unsubAttendance){ try{unsubAttendance();}catch{}; unsubAttendance=null; }
  stopDailyMessageRotation();
  state.dailyMessage = null;
  state.holidayMessages = [];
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
      scheduleRenderFor('dailyMessage');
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
  scheduleRenderFor('classes');
}
// Copies subscription, TotalPass and strike fields from the user doc into state.
// Returns affected render slices when UI fields changed, or null on metadata-only snapshots.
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

  const prevGraceMs = state.subscriptionGraceUntil instanceof Date && !Number.isNaN(state.subscriptionGraceUntil.getTime()) ? state.subscriptionGraceUntil.getTime() : null;
  const nextGraceMs = nextGraceUntil instanceof Date && !Number.isNaN(nextGraceUntil.getTime()) ? nextGraceUntil.getTime() : null;

  const totalPassChanged = state.isTotalPass !== nextIsTotalPass;
  const subscriptionChanged = state.subscriptionType !== nextSubscriptionType
    || state.subscriptionStatus !== nextSubscriptionStatus
    || prevGraceMs !== nextGraceMs;
  const strikesChanged = state.cancellationStrikes !== nextCancellationStrikes
    || state.isBlacklisted !== nextIsBlacklisted;

  state.isTotalPass = nextIsTotalPass;
  state.subscriptionType = nextSubscriptionType;
  state.subscriptionStatus = nextSubscriptionStatus;
  state.subscriptionGraceUntil = nextGraceUntil;
  state.cancellationStrikes = nextCancellationStrikes;
  state.isBlacklisted = nextIsBlacklisted;

  const slices = [];
  if (totalPassChanged) slices.push('userTotalPass');
  if (subscriptionChanged) slices.push('userSubscription');
  if (strikesChanged) slices.push('userStrikes');
  return slices.length ? slices : null;
}
function attachAgendaListeners(){
  if (listenersAttached || !state.currentUser) return;
  state.loading.classes = true;
  state.loading.bookings = true;
  scheduleRenderFor('classes');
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
      const prevBooking = state.currentScreen === 'classDetails' ? state.myBookings.find(b => b.classId === state.selectedClassId) : null;
      const statusChanged = state.loading.bookings || state.errors.bookings;
      state.errors.bookings = false;
      state.myBookings = snap.docs.map(d=>({id:d.id,...d.data()}));
      state.loading.bookings = false;
      if (state.currentScreen === 'history' && typeof ensureHistoryBackfill === 'function') ensureHistoryBackfill();
      if (selectedDetailsUnchanged(prevBooking, state.myBookings.find(b => b.classId === state.selectedClassId), statusChanged)) return;
      scheduleRenderFor('bookings');
    }, err=>{
      state.errors.bookings = true;
      console.error('Error mis reservas:', err);
      state.loading.bookings = false;
      scheduleRenderFor('bookings');
    });
  unsubWaitlist = db.collection('waitlists')
    .where('userId', '==', state.currentUser.uid)
    .where('createdAt', '>=', cutoffDate)
    .orderBy('createdAt', 'desc')
    .limit(MEMBER_WAITLISTS_LIMIT)
    .onSnapshot(snap => {
      const prevWait = state.currentScreen === 'classDetails' ? state.waitlistEntries.find(w => w.classId === state.selectedClassId) : null;
      state.waitlistEntries = snap.docs.map(d=>({id:d.id,...d.data()}));
      if (selectedDetailsUnchanged(prevWait, state.waitlistEntries.find(w => w.classId === state.selectedClassId))) return;
      scheduleRenderFor('waitlist');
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
      scheduleRenderFor('attendance');
    }, err => {
      attendanceListenerLoaded = true;
      console.error('Error asistencia usuario:', err);
      if (state.currentScreen === 'history' && typeof ensureHistoryBackfill === 'function') ensureHistoryBackfill();
    });
  unsubUser = db.collection('users').doc(state.currentUser.uid)
    .onSnapshot(doc => {
      const changedSlices = applyUserData(doc.data() || {});
      if (changedSlices) changedSlices.forEach(scheduleRenderFor);
    });
  unsubDailyMessage = db.collection('dailyMessages')
    .orderBy('createdAt', 'desc')
    .limit(10)
    .onSnapshot(snap => {
      dailyMessageDocs = snap.docs;
      refreshVisibleDailyMessages();
    }, err => {
      console.error('Error mensaje diario:', err);
      stopDailyMessageRotation();
      state.dailyMessage = null;
      scheduleRenderFor('dailyMessage');
    });
  // A separate date query keeps holiday notices visible even when newer daily messages exist.
  unsubHolidayMessages = db.collection('dailyMessages')
    .where('endDate', '>=', dateHelper.today)
    .onSnapshot(snap => {
      state.holidayMessages = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      scheduleRenderFor('dailyMessage');
    }, err => {
      console.error('Error aviso festivo:', err);
      state.holidayMessages = [];
      scheduleRenderFor('dailyMessage');
    });
  listenersAttached=true;
}
