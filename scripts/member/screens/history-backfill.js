// scripts/member/screens/history-backfill.js
// Lazily loads bounded earlier-this-month and parallel streak attendance backfill when History opens.
// Keeps startup live listeners bounded to 15 days while computing accurate monthly totals and streaks.
// RELEVANT FILES: scripts/member/screens/history.js, scripts/member/state.js, scripts/member/listeners.js, scripts/member/actions.js

const HISTORY_STREAK_CHUNK_DAYS = 56; // 8 weeks per bounded attendance query
const HISTORY_STREAK_CHUNK_LIMIT = 200;
const HISTORY_STREAK_MAX_CHUNKS = 10; // Caps streak backfill at ~80 consecutive weeks
const HISTORY_STREAK_WAVE_SIZE = 3; // Parallel 56-day streak queries per wave

// Attendance docs store UTC classDate + Mexico City classTime (UTC-6 year-round).
// Evening classes (>=18:00 MX) roll over to the next UTC day, so subtract 1 day.
function attendanceLocalYMD(att){
  const ymd = typeof att?.classDate === 'string' ? att.classDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '';
  const match = typeof att?.classTime === 'string' ? att.classTime.match(/^(\d{1,2}):/) : null;
  return match && Number(match[1]) >= 18 ? shiftYMD(ymd, -1) : ymd;
}

function findStreakBreakWeek(attendedWeeks, todayYMD){
  let week = historyWeek(todayYMD);
  if (!attendedWeeks.has(week)) week = shiftYMD(week, -7);
  while (attendedWeeks.has(week)) week = shiftYMD(week, -7);
  return week;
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
