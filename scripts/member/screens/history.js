// scripts/member/screens/history.js
// History screen: TotalPass token card, this month's summary with a 14-day strip, and finished classes grouped by day.
// Shows members their attendance at a glance and lets TotalPass members send today's token.
// RELEVANT FILES: scripts/member/screens/class-helpers.js, scripts/member/interactions.js, styles/member-screens.css, docs/mockups/history-mockup.html

const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_STREAK_CHUNK_DAYS = 56; // 8 weeks per bounded attendance query
const HISTORY_STREAK_CHUNK_LIMIT = 200;
const HISTORY_STREAK_MAX_CHUNKS = 10; // Caps streak backfill at ~80 consecutive weeks
const HISTORY_STREAK_WAVE_SIZE = 3; // Parallel 56-day streak queries per wave

// Attendance of one booking: 'att' (attended), 'abs' (absence recorded) or 'none' (staff did not take attendance).
function historyStatus(booking){
  const raw = state.attendanceRecords?.[booking.classId]?.status
    ?? state.historyBackfill?.attendanceRecords?.[booking.classId]?.status
    ?? (typeof booking.attendanceStatus === 'string' ? booking.attendanceStatus : '');
  const status = String(raw).trim().toLowerCase();
  return status === 'attended' ? 'att' : status === 'absent' ? 'abs' : 'none';
}

// Shifts a "YYYY-MM-DD" date by deltaDays using UTC noon so dates never drift.
function shiftYMD(ymd, deltaDays){
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays, 12)).toISOString().slice(0, 10);
}
function historyYMD(daysAgo){ return shiftYMD(dateHelper.today, -daysAgo); }

// Attendance docs store UTC classDate + Mexico City classTime (UTC-6 year-round).
// Evening classes (>=18:00 MX) roll over to the next UTC day, so subtract 1 day.
function attendanceLocalYMD(att){
  const ymd = typeof att?.classDate === 'string' ? att.classDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '';
  const match = typeof att?.classTime === 'string' ? att.classTime.match(/^(\d{1,2}):/) : null;
  return match && Number(match[1]) >= 18 ? shiftYMD(ymd, -1) : ymd;
}

// Monday of the week that contains a "YYYY-MM-DD" day, as "YYYY-MM-DD".
function historyWeek(ymd){
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, 12));
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

function findStreakBreakWeek(attendedWeeks, todayYMD){
  let week = historyWeek(todayYMD);
  if (!attendedWeeks.has(week)) week = shiftYMD(week, -7);
  while (attendedWeeks.has(week)) week = shiftYMD(week, -7);
  return week;
}

// Combines live bookings with any earlier-this-month backfill, keeping live docs on conflict.
function getMergedHistoryBookings(){
  const extra = state.historyBackfill?.monthBookings || [];
  if (!extra.length) return state.myBookings.filter(Boolean);
  const byId = new Map(extra.filter(b => b?.id).map(b => [b.id, b]));
  state.myBookings.forEach(b => { if (b?.id) byId.set(b.id, b); });
  return [...byId.values()];
}

function getFinishedHistoryItems(now, bookings = getMergedHistoryBookings()){
  return bookings.filter(Boolean).map(booking => {
    const start = classStart(booking);
    if (Number.isNaN(start.getTime())) return null;
    const related = state.classes.find(cls => cls.id === booking.classId);
    return { booking, related, start, end: start.getTime() + classDuration(booking, related) * 60000, ymd: dateHelper.getYYYYMMDD(start), status: historyStatus(booking) };
  }).filter(item => item && now > item.end).sort((a, b) => b.start - a.start);
}

function fetchAttendanceRange(uid, startYMD, endYMD, limit){
  return db.collection('attendance').where('userId', '==', uid).where('classDate', '>=', startYMD).where('classDate', '<', endYMD).orderBy('classDate', 'desc').limit(limit).get();
}

function collectAttendanceDocs(snap, targetRecords, streakWeeks){
  snap.forEach(doc => {
    const data = doc.data() || {};
    const status = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
    if (targetRecords && data.classId) targetRecords[data.classId] = { status };
    if (status === 'attended') { const localYMD = attendanceLocalYMD(data); if (localYMD) streakWeeks.add(historyWeek(localYMD)); }
  });
}

// Lazily loads bounded earlier-this-month records and older streak attendance chunks only when History is opened.
function ensureHistoryBackfill(){
  const uid = state.currentUser?.uid;
  if (!uid || typeof db === 'undefined' || state.loading?.bookings) return Promise.resolve();
  if (typeof attendanceListenerLoaded !== 'undefined' && !attendanceListenerLoaded) return Promise.resolve();

  const todayYMD = dateHelper.today;
  const fallbackLookback = typeof MEMBER_HISTORY_LOOKBACK_MS === 'number' ? MEMBER_HISTORY_LOOKBACK_MS : 15 * DAY_MS;
  const cutoffDate = (typeof liveBookingsCutoffDate !== 'undefined' && liveBookingsCutoffDate) || new Date(Date.now() - fallbackLookback);
  const cutoffYMD = (typeof liveAttendanceCutoffYMD !== 'undefined' && liveAttendanceCutoffYMD) || cutoffDate.toISOString().slice(0, 10);
  const monthStartYMD = `${todayYMD.slice(0, 7)}-01`;
  const monthStartDate = new Date(`${monthStartYMD}T00:00:00Z`);
  const backfill = state.historyBackfill || (state.historyBackfill = createEmptyHistoryBackfill());
  if (backfill.loading) return Promise.resolve();

  const baseKey = `${uid}|${todayYMD}|${cutoffYMD}`;
  const isSameBase = backfill.key === baseKey;
  const knownWeeks = new Set(
    getFinishedHistoryItems(Date.now(), isSameBase ? getMergedHistoryBookings() : state.myBookings.filter(Boolean))
      .filter(item => item.status === 'att').map(item => historyWeek(item.ymd))
  );
  if (isSameBase) backfill.streakAttendedWeeks.forEach(w => knownWeeks.add(w));

  const needsMonthBackfill = !isSameBase && (monthStartDate < cutoffDate || monthStartYMD < cutoffYMD);
  const currentCovered = isSameBase && backfill.coveredFromYMD ? backfill.coveredFromYMD : cutoffYMD;
  const needsStreakBackfill = findStreakBreakWeek(knownWeeks, todayYMD) < currentCovered && !(isSameBase && backfill.streakExhausted);
  if (!needsMonthBackfill && !needsStreakBackfill) {
    if (!isSameBase) { backfill.key = baseKey; backfill.coveredFromYMD = cutoffYMD; }
    return Promise.resolve();
  }

  const generation = typeof historyBackfillGeneration === 'number' ? historyBackfillGeneration : 0;
  const isStale = () => state.currentUser?.uid !== uid || (typeof historyBackfillGeneration === 'number' ? historyBackfillGeneration : 0) !== generation;
  backfill.monthLoading = needsMonthBackfill;
  backfill.streakLoading = needsStreakBackfill;
  backfill.loading = needsMonthBackfill || needsStreakBackfill;
  scheduleRenderFor('attendance');

  return (async () => {
    try {
      let monthBookings = isSameBase ? backfill.monthBookings.slice() : [];
      const extraAttendance = isSameBase ? { ...backfill.attendanceRecords } : {};
      const streakWeeks = new Set(isSameBase ? backfill.streakAttendedWeeks : []);
      let coveredFromYMD = currentCovered;
      let chunksFetched = isSameBase ? Number(backfill.streakChunksFetched || 0) : 0;
      const commitBackfill = (monthLoading, streakLoading) => {
        state.historyBackfill = {
          key: baseKey, loading: monthLoading || streakLoading, monthLoading, streakLoading,
          monthBookings, attendanceRecords: extraAttendance, streakAttendedWeeks: [...streakWeeks],
          coveredFromYMD, streakChunksFetched: chunksFetched, streakExhausted: chunksFetched >= HISTORY_STREAK_MAX_CHUNKS,
        };
        scheduleRenderFor('attendance');
      };

      if (needsMonthBackfill) {
        const queries = [];
        if (monthStartDate < cutoffDate) {
          queries.push(
            db.collection('bookings')
              .where('userId', '==', uid).where('startAt', '>=', monthStartDate).where('startAt', '<', cutoffDate)
              .orderBy('startAt', 'desc').limit(typeof MEMBER_BOOKINGS_LIMIT === 'number' ? MEMBER_BOOKINGS_LIMIT : 100)
              .get().then(snap => { monthBookings = snap.docs.map(d => ({ id: d.id, ...d.data() })); })
          );
        }
        if (monthStartYMD < cutoffYMD) {
          queries.push(
            fetchAttendanceRange(uid, monthStartYMD, cutoffYMD, typeof MEMBER_ATTENDANCE_LIMIT === 'number' ? MEMBER_ATTENDANCE_LIMIT : 100)
              .then(snap => { collectAttendanceDocs(snap, extraAttendance, streakWeeks); })
          );
        }
        // Run the first 56-day streak chunk alongside the month batch when the streak crosses cutoffYMD.
        const firstStreakEndYMD = monthStartYMD < cutoffYMD ? monthStartYMD : coveredFromYMD;
        const firstStreakStartYMD = shiftYMD(firstStreakEndYMD, -HISTORY_STREAK_CHUNK_DAYS);
        const runFirstStreakChunk = needsStreakBackfill && chunksFetched < HISTORY_STREAK_MAX_CHUNKS;
        if (runFirstStreakChunk) {
          queries.push(
            fetchAttendanceRange(uid, firstStreakStartYMD, firstStreakEndYMD, HISTORY_STREAK_CHUNK_LIMIT)
              .then(snap => { collectAttendanceDocs(snap, null, streakWeeks); })
          );
        }
        await Promise.all(queries);
        if (isStale()) return;
        if (runFirstStreakChunk) { coveredFromYMD = firstStreakStartYMD; chunksFetched += 1; }
        else if (monthStartYMD < cutoffYMD) { coveredFromYMD = monthStartYMD; }
        for (const b of monthBookings) {
          const start = classStart(b);
          if (Number.isNaN(start.getTime())) continue;
          const raw = state.attendanceRecords?.[b.classId]?.status ?? extraAttendance?.[b.classId]?.status ?? (typeof b.attendanceStatus === 'string' ? b.attendanceStatus : '');
          if (String(raw).trim().toLowerCase() === 'attended') streakWeeks.add(historyWeek(dateHelper.getYYYYMMDD(start)));
        }
      }

      const combinedWeeks = new Set([...knownWeeks, ...streakWeeks]);
      const needsMoreStreak = () => chunksFetched < HISTORY_STREAK_MAX_CHUNKS && findStreakBreakWeek(combinedWeeks, todayYMD) < coveredFromYMD;
      // Render monthly totals immediately while any extra streak waves finish in the background.
      if (needsMonthBackfill && needsMoreStreak()) commitBackfill(false, true);

      // Fetch remaining streak chunks in parallel waves of 3 bounded 56-day queries.
      while (needsMoreStreak()) {
        const waveCount = Math.min(HISTORY_STREAK_WAVE_SIZE, HISTORY_STREAK_MAX_CHUNKS - chunksFetched);
        const waveRanges = [];
        let cursorYMD = coveredFromYMD;
        for (let i = 0; i < waveCount; i += 1) {
          const startYMD = shiftYMD(cursorYMD, -HISTORY_STREAK_CHUNK_DAYS);
          waveRanges.push([startYMD, cursorYMD]);
          cursorYMD = startYMD;
        }
        const snaps = await Promise.all(waveRanges.map(([s, e]) => fetchAttendanceRange(uid, s, e, HISTORY_STREAK_CHUNK_LIMIT)));
        if (isStale()) return;
        snaps.forEach(snap => collectAttendanceDocs(snap, null, streakWeeks));
        streakWeeks.forEach(wk => combinedWeeks.add(wk));
        coveredFromYMD = cursorYMD;
        chunksFetched += waveCount;
      }

      if (isStale()) return;
      commitBackfill(false, false);
    } catch (err) {
      console.error('Error cargando resumen de historial:', err);
      if (isStale()) return;
      if (state.historyBackfill) {
        state.historyBackfill.loading = false;
        state.historyBackfill.monthLoading = false;
        state.historyBackfill.streakLoading = false;
      }
      scheduleRenderFor('attendance');
    }
  })();
}

// Weeks in a row with at least one attended class. The current week does not break it while it is still empty.
function historyStreak(items){
  const weeks = new Set(items.filter(item => item.status === 'att').map(item => historyWeek(item.ymd)));
  for (const week of (state.historyBackfill?.streakAttendedWeeks || [])) weeks.add(week);
  const cursor = new Date(`${historyWeek(dateHelper.today)}T12:00:00Z`);
  if (!weeks.has(cursor.toISOString().slice(0, 10))) cursor.setUTCDate(cursor.getUTCDate() - 7);
  let streak = 0;
  while (weeks.has(cursor.toISOString().slice(0, 10))){ streak += 1; cursor.setUTCDate(cursor.getUTCDate() - 7); }
  return streak;
}

function getHistoryScreenHTML(){
  const now = Date.now();
  const month = new Date().toLocaleDateString('es-MX', { timeZone: MX_TZ, month: 'long' });
  const header = `<header class="agenda-hello"><h1 class="heading-display">Tu historial</h1><time>${DOMPurify.sanitize(month)}</time></header>`;
  const wrap = body => `<div class="history-screen screen-layout p-6 space-y-6">${header}${body}</div>`;
  if (state.errors.bookings) return wrap('<div class="card-panel p-4" role="alert"><p>No pudimos cargar tu historial. Revisa tu conexión.</p><button type="button" data-action="retry-agenda" class="btn-primary px-4 mt-3">Reintentar</button></div>');
  if (state.loading?.bookings) return wrap(skeletonLoaders.bookingCard());

  // Finished bookings (class already ended), newest first.
  const finished = getFinishedHistoryItems(now);

  if (!finished.length){
    if (state.historyBackfill?.monthLoading) return wrap(skeletonLoaders.bookingCard());
    return wrap(`
      <div class="history-panel history-empty">
        <p>Todavía no tienes clases terminadas.</p>
        <button type="button" data-action="navigate" data-screen="agenda" class="btn-primary px-4">Reservar una clase</button>
      </div>`);
  }

  const todays = finished.filter(item => item.ymd === dateHelper.today);
  const recent = finished.filter(item => now - item.start.getTime() <= 14 * DAY_MS);
  return wrap(`${historyTokenHTML(todays)}${historySummaryHTML(finished)}${historyListHTML(recent)}`);
}

// TotalPass: send today's token after a finished class (opens WhatsApp, see interactions.js).
function historyTokenHTML(todays){
  if (!state.isTotalPass || !todays.length) return '';
  const last = todays[0];
  const name = DOMPurify.sanitize(last.booking.className || last.related?.name || 'tu clase');
  return `
      <section class="history-token" aria-labelledby="token-title">
        <h2 id="token-title" class="agenda-eyebrow">TotalPass</h2>
        <p>Terminaste <b>${name} de las ${timeFmt.format(last.start)}</b>. Envía tu token para que tu visita cuente.</p>
        <button type="button" data-action="send-totalpass-daily" data-class-id="${DOMPurify.sanitize(last.booking.classId || '')}" class="w-full btn-primary">Enviar token del día</button>
      </section>`;
}

// "Este mes": classes attended, bookings, absences, streak and one mark per day for the last 14 days.
function historySummaryHTML(finished){
  const monthKey = dateHelper.today.slice(0, 7);
  const thisMonth = finished.filter(item => item.ymd.startsWith(monthKey));
  const attended = thisMonth.filter(item => item.status === 'att').length;
  const absent = thisMonth.filter(item => item.status === 'abs').length;
  const streak = historyStreak(finished);
  const words = { att: 'asististe', abs: 'falta', none: 'sin registro' };

  // One mark per day, oldest first. Several classes: the number goes inside; the color is the best result of the day.
  const strip = Array.from({ length: 14 }, (_, i) => historyYMD(13 - i)).map(ymd => {
    const day = finished.filter(item => item.ymd === ymd);
    const statuses = day.map(item => item.status);
    const top = statuses.includes('att') ? 'att' : statuses.includes('abs') ? 'abs' : statuses.length ? 'none' : '';
    const date = new Date(`${ymd}T12:00:00Z`);
    const letter = date.toLocaleDateString('es-MX', { timeZone: 'UTC', weekday: 'narrow' });
    const label = `${DOMPurify.sanitize(shortDate(date))}: ${day.length ? `${day.length} ${day.length === 1 ? 'clase' : 'clases'}, ${statuses.map(s => words[s]).join(', ')}` : 'sin clase'}`;
    return `<li class="${ymd === dateHelper.today ? 'is-today' : ''}" title="${label}">
          <span class="history-dot${top ? ` is-${top}` : ''}" aria-hidden="true">${day.length > 1 ? day.length : ''}</span><span aria-hidden="true">${letter}</span><span class="sr-only">${label}</span></li>`;
  }).join('');

  const monthLoading = Boolean(state.historyBackfill?.monthLoading);
  const streakLoading = Boolean(state.historyBackfill?.streakLoading);
  const pendingValue = '<b class="animate-pulse" aria-busy="true" aria-label="Cargando">…</b>';

  return `
      <section aria-labelledby="month-title">
        <h2 id="month-title" class="agenda-eyebrow">Este mes</h2>
        <div class="history-panel">
          <p class="history-big">${monthLoading ? pendingValue : `<b>${attended}</b>`}<span>${monthLoading ? 'clases a las que asististe' : attended === 1 ? 'clase a la que asististe' : 'clases a las que asististe'}</span></p>
          <ul class="class-facts history-facts">
            <li class="class-fact"><small>Reservas</small>${monthLoading ? pendingValue : `<b>${thisMonth.length}</b>`}</li>
            <li class="class-fact"><small>Faltas</small>${monthLoading ? pendingValue : `<b>${absent}</b>`}</li>
            <li class="class-fact"><small>Racha</small>${streakLoading ? pendingValue : `<b>${streak ? `${streak} sem.` : '—'}</b>`}</li>
          </ul>
          <ul class="history-strip" aria-label="Asistencia de los últimos 14 días">${strip}</ul>
          <p class="history-legend" aria-hidden="true"><span><i class="is-att"></i>Asististe</span><span><i class="is-abs"></i>Falta</span><span><i class="is-none"></i>Sin registro</span><span><i></i>Sin clase</span></p>
        </div>
      </section>`;
}

// Finished classes of the last 14 days, grouped by day ("Hoy", "Ayer", "lun 16 nov"), same rows as the Agenda.
// Status words match the legend above (Asististe, Falta, Sin registro); color already marks the result, so no ✓ / ✕.
function historyListHTML(recent){
  const chips = { att: ['ok', 'Asististe'], abs: ['full', 'Falta'], none: ['none', 'Sin registro'] };
  const yesterday = historyYMD(1);
  const days = [...new Set(recent.map(item => item.ymd))];
  const groups = days.map(ymd => {
    const items = recent.filter(item => item.ymd === ymd);
    const title = ymd === dateHelper.today ? 'Hoy' : ymd === yesterday ? 'Ayer' : shortDate(items[0].start);
    const rows = items.map(({ booking, related, start, status }) => {
      const name = DOMPurify.sanitize(booking.className || related?.name || '');
      const instructor = DOMPurify.sanitize(related?.instructor || '');
      const cover = related ? coverHelper.forClass(related) : coverHelper.forClassName(booking.className || '');
      const [tone, text] = chips[status];
      return `
          <div class="schedule-row history-row">
            <time class="schedule-time">${timeFmt.format(start)}</time>
            <span class="schedule-card">
              <img src="${cover}" alt="" loading="lazy" decoding="async">
              <span class="schedule-info">
                <span class="schedule-name">${name}${instructor ? ` <span>· ${instructor}</span>` : ''}</span>
                <span class="schedule-status is-${tone}">${text}</span>
              </span>
            </span>
          </div>`;
    }).join('');
    return `<div><h3 class="history-day">${DOMPurify.sanitize(title)}</h3><div class="schedule-list">${rows}</div></div>`;
  }).join('');
  return `
      <section aria-labelledby="recent-title">
        <h2 id="recent-title" class="agenda-eyebrow">Últimos 14 días</h2>
        ${groups ? `<div class="history-groups">${groups}</div>` : '<div class="card-panel p-5 text-center text-zinc-400">No terminaste clases en los últimos 14 días.</div>'}
      </section>`;
}
