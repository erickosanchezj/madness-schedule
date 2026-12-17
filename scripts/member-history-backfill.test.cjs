// scripts/member-history-backfill.test.cjs
// Verifies unblocked History rendering with inline loading chips and parallel streak query waves.
// Ensures progressive Wave 1/Wave 2 updates, early-month skeleton guard, stale-write protection, and error recovery.
// RELEVANT FILES: scripts/member/screens/history-backfill.js, scripts/member/screens/history.js, scripts/member-history-harness.cjs, scripts/member/state.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mountMemberHistory, makeClassRecord } = require('./member-history-harness.cjs');

test('History renders TotalPass card, 14-day strip, and recent classes while backfill is pending with inline chip loading', async () => {
  const nowMs = Date.parse('2026-05-25T20:00:00Z'); // Monday 2026-05-25 14:00 MX
  const uid = 'member-tp';
  const records = [
    // Today (finished class at 09:00 MX = 15:00 UTC) so TotalPass card appears.
    makeClassRecord(uid, 'may-25', '2026-05-25T15:00:00Z', { status: 'attended', className: 'HIIT' }),
    makeClassRecord(uid, 'may-18', '2026-05-18T15:00:00Z', { status: 'attended', className: 'TRX' }),
    makeClassRecord(uid, 'may-12', '2026-05-12T15:00:00Z', { status: 'attended', className: 'Yoga' }),
    // Early May (before 15-day cutoff 2026-05-10)
    makeClassRecord(uid, 'may-05', '2026-05-05T15:00:00Z', { status: 'attended' }),
    makeClassRecord(uid, 'may-03', '2026-05-03T15:00:00Z', { status: 'absent' }),
  ];
  // Extend streak across 14 consecutive weeks so a second streak wave is needed after Wave 1.
  for (let w = 4; w < 14; w += 1) {
    const dt = new Date(Date.parse('2026-05-25T15:00:00Z') - w * 7 * 24 * 60 * 60 * 1000);
    records.push(makeClassRecord(uid, `wk-${w}`, dt.toISOString(), { status: 'attended' }));
  }

  const pending = [];
  const flushAllPending = async () => {
    const batch = pending.splice(0, pending.length);
    batch.forEach(item => item.resolve(item.snap));
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
  };

  const env = mountMemberHistory({
    nowMs,
    uid,
    onGet: (entry, snap) => new Promise((resolve, reject) => {
      pending.push({ entry, snap, resolve, reject });
    }),
    collections: {
      classes: [],
      bookings: records.map(r => r.booking),
      waitlists: [],
      attendance: records.map(r => r.attendance).filter(Boolean),
      users: [{ id: uid, data: { totalPass: true } }],
      dailyMessages: [],
    },
  });

  env.app.navigateTo('history');
  // Wave 1 (month bookings + month attendance + 1st 56-day streak chunk) is in flight in parallel.
  assert.equal(pending.length, 3);
  assert.equal(env.state.historyBackfill.loading, true);
  assert.equal(env.state.historyBackfill.monthLoading, true);
  assert.equal(env.state.historyBackfill.streakLoading, true);

  const pendingHtml = env.historyHTML();
  assert.match(pendingHtml, /Enviar token del día/);
  assert.match(pendingHtml, /class="history-strip"/);
  assert.match(pendingHtml, /Últimos 14 días/);
  assert.equal((pendingHtml.slice(pendingHtml.indexOf('Últimos 14 días')).match(/class="schedule-row history-row"/g) || []).length, 3);
  assert.match(pendingHtml, /class="history-big"><b[^>]*aria-busy="true"/);
  assert.match(pendingHtml, /<small>Reservas<\/small><b[^>]*aria-busy="true"/);
  assert.match(pendingHtml, /<small>Faltas<\/small><b[^>]*aria-busy="true"/);
  assert.match(pendingHtml, /<small>Racha<\/small><b[^>]*aria-busy="true"/);

  // Resolve Wave 1: monthly totals render immediately while Wave 2 streak queries remain pending.
  await flushAllPending();
  assert.equal(env.state.historyBackfill.monthLoading, false);
  assert.equal(env.state.historyBackfill.streakLoading, true);
  assert.equal(env.state.historyBackfill.loading, true);
  assert.ok(pending.length > 0);

  const midHtml = env.historyHTML();
  assert.match(midHtml, /class="history-big"><b>4<\/b>/);
  assert.match(midHtml, /<small>Reservas<\/small><b>5<\/b>/);
  assert.match(midHtml, /<small>Faltas<\/small><b>1<\/b>/);
  assert.match(midHtml, /<small>Racha<\/small><b[^>]*aria-busy="true"/);

  // Resolve Wave 2: streak finishes and all loading indicators clear.
  await flushAllPending();
  assert.equal(env.state.historyBackfill.loading, false);
  assert.equal(env.state.historyBackfill.monthLoading, false);
  assert.equal(env.state.historyBackfill.streakLoading, false);

  const doneHtml = env.historyHTML();
  assert.doesNotMatch(doneHtml, /aria-busy="true"/);
  assert.match(doneHtml, /<small>Racha<\/small><b>14 sem\.<\/b>/);

  // Early-month-only member sees skeleton (never false empty state) while monthLoading is true,
  // and mid-flight detach drops stale writes cleanly.
  const earlyPending = [];
  const earlyRecords = [makeClassRecord(uid, 'early-may', '2026-05-02T15:00:00Z', { status: 'attended' })];
  const envEarly = mountMemberHistory({
    nowMs,
    uid,
    onGet: (entry, snap) => new Promise((resolve, reject) => {
      earlyPending.push({ entry, snap, resolve, reject });
    }),
    collections: {
      classes: [],
      bookings: earlyRecords.map(r => r.booking),
      waitlists: [],
      attendance: earlyRecords.map(r => r.attendance),
      users: [{ id: uid, data: {} }],
      dailyMessages: [],
    },
  });
  envEarly.app.navigateTo('history');
  const earlyLoadingHtml = envEarly.historyHTML();
  assert.match(earlyLoadingHtml, /animate-pulse/);
  assert.doesNotMatch(earlyLoadingHtml, /Todavía no tienes clases terminadas/);

  // Logout / detach mid-flight discards stale responses.
  envEarly.detach();
  earlyPending.splice(0).forEach(item => item.resolve(item.snap));
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(envEarly.state.historyBackfill.key, '');
  assert.equal(envEarly.state.historyBackfill.loading, false);
  assert.equal(envEarly.state.historyBackfill.monthLoading, false);
  assert.equal(envEarly.state.historyBackfill.streakLoading, false);

  // Firestore error resets loading, monthLoading, and streakLoading to false.
  const envErr = mountMemberHistory({
    nowMs,
    uid,
    onGet: () => Promise.reject(new Error('network error')),
    collections: {
      classes: [],
      bookings: records.slice(0, 5).map(r => r.booking),
      waitlists: [],
      attendance: records.slice(0, 5).map(r => r.attendance),
      users: [{ id: uid, data: {} }],
      dailyMessages: [],
    },
  });
  envErr.app.navigateTo('history');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(envErr.state.historyBackfill.loading, false);
  assert.equal(envErr.state.historyBackfill.monthLoading, false);
  assert.equal(envErr.state.historyBackfill.streakLoading, false);
});

test('32-week streak computes exact total in <= 2 sequential round-trip waves via parallel batching', async () => {
  const nowMs = Date.parse('2026-05-25T18:00:00Z'); // Monday 2026-05-25 12:00 MX
  const uid = 'member-streak';
  const records = [];
  // 32 consecutive attended weeks starting from week 2026-05-18 going backwards.
  const baseWeekMs = Date.parse('2026-05-20T15:00:00Z'); // Wed of week 2026-05-18
  for (let w = 0; w < 32; w += 1) {
    const dt = new Date(baseWeekMs - w * 7 * 24 * 60 * 60 * 1000);
    records.push(makeClassRecord(uid, `s-${w}`, dt.toISOString(), { status: 'attended' }));
  }

  let waveCount = 0;
  let waveScheduled = false;
  const env = mountMemberHistory({
    nowMs,
    uid,
    onGet: (_entry, snap) => new Promise(resolve => {
      if (!waveScheduled) {
        waveScheduled = true;
        waveCount += 1;
        setImmediate(() => { waveScheduled = false; });
      }
      setImmediate(() => resolve(snap));
    }),
    collections: {
      classes: [],
      bookings: records.map(r => r.booking),
      waitlists: [],
      attendance: records.map(r => r.attendance),
      users: [{ id: uid, data: {} }],
      dailyMessages: [],
    },
  });

  env.app.navigateTo('history');
  for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r));

  const html = env.historyHTML();
  assert.match(html, /<small>Racha<\/small><b>32 sem\.<\/b>/);
  assert.ok(waveCount <= 2, `Expected <= 2 sequential waves, got ${waveCount}`);
  assert.equal(env.state.historyBackfill.loading, false);
  assert.equal(env.state.historyBackfill.monthLoading, false);
  assert.equal(env.state.historyBackfill.streakLoading, false);
});
