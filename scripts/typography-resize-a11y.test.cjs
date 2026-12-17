// scripts/typography-resize-a11y.test.cjs
// Unit tests for WCAG 2.2 SC 1.4.4 resize text and SC 1.4.12 text spacing CSS/JS invariants.
// Prevents regressions to rem typography, iOS 16px input floor, unclipped wrapping, and calendar geometry.
// RELEVANT FILES: styles/tokens.css, styles/app.css, styles/admin.css, scripts/admin/calendar.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildCalendarHarness } = require('./admin-calendar-a11y-harness.cjs');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('base typography and form controls use rem units with 16px floor and expandable nav-bar', () => {
  const tokensCss = read('styles/tokens.css');
  const appCss = read('styles/app.css');

  assert.match(tokensCss, /--text-wrap-safe:\s*anywhere;/);
  assert.match(tokensCss, /--nav-height:\s*4\.5rem;/);
  assert.match(appCss, /body\s*\{[^}]*font:\s*400\s+1rem\/1\.5\s+var\(--font-body\);/);
  assert.doesNotMatch(appCss, /body\s*\{[^}]*font:\s*400\s+16px/);
  assert.match(appCss, /input,\s*select,\s*textarea\s*\{[^}]*font-size:\s*max\(16px,\s*1rem\)/);
  assert.doesNotMatch(appCss, /input,\s*select,\s*textarea\s*\{[^}]*font-size:\s*16px/);
  assert.match(appCss, /#nav-bar\s*\{[^}]*min-height:\s*var\(--nav-height\);[^}]*height:\s*auto;/);
  assert.doesNotMatch(appCss, /\.booking-section\s+\[data-action='scroll-to-schedule'\]\s*\{[^}]*white-space:\s*nowrap/);
});

test('member profile email and admin reel titles wrap without single-line truncation', () => {
  const memberScreensCss = read('styles/member-screens.css');
  const adminShellCss = read('styles/admin-shell.css');
  const reelsJs = read('scripts/admin/reels.js');

  assert.match(memberScreensCss, /body\[data-app='member'\]\s+\.profile-me\s+p\s*\{[^}]*overflow-wrap:\s*var\(--text-wrap-safe,\s*anywhere\);/);
  assert.doesNotMatch(memberScreensCss, /body\[data-app='member'\]\s+\.profile-me\s+p\s*\{[^}]*(white-space:\s*nowrap|text-overflow:\s*ellipsis|overflow:\s*hidden)/);
  assert.doesNotMatch(memberScreensCss, /body\[data-app='member'\]\s+\.agenda-hello\s+time\s*\{[^}]*white-space:\s*nowrap/);
  assert.doesNotMatch(memberScreensCss, /body\[data-app='member'\]\s+\.schedule-soon\s*\{[^}]*white-space:\s*nowrap/);
  assert.doesNotMatch(memberScreensCss, /body\[data-app='member'\]\s+\.profile-tag\s*\{[^}]*white-space:\s*nowrap/);

  assert.match(adminShellCss, /\.admin-reel-row\s+p\s*\{[^}]*overflow-wrap:\s*var\(--text-wrap-safe,\s*anywhere\);/);
  assert.doesNotMatch(adminShellCss, /\.admin-reel-row\s+p\s*\{[^}]*(white-space:\s*nowrap|text-overflow:\s*ellipsis|overflow:\s*hidden)/);
  assert.doesNotMatch(reelsJs, /<p class="font-semibold truncate">/);
});

test('admin calendar geometry uses rem units, non-overlapping duration blocks, and CSS custom property for current-time-line', () => {
  const adminCss = read('styles/admin.css');
  const calendarJs = read('scripts/admin/calendar.js');
  const adminHtml = read('admin.html');
  const indexHtml = read('index.html');

  assert.match(adminCss, /:root\s*\{[^}]*--hour-height:\s*4\.75rem;/);
  assert.match(adminCss, /@media\s*\(max-width:\s*640px\)\s*\{[^}]*--hour-height:\s*4rem;/);
  assert.match(adminCss, /\.calendar-header\s*\{[^}]*grid-template-columns:\s*4\.5rem\s+repeat\(7,\s*minmax\(8rem,\s*1fr\)\);/);
  assert.match(adminCss, /\.calendar-grid\s*\{[^}]*grid-template-columns:\s*4\.5rem\s+repeat\(7,\s*minmax\(8rem,\s*1fr\)\);/);
  assert.match(adminCss, /\.current-time-line\s*\{[^}]*top:\s*calc\(var\(--current-time-hour,\s*0\)\s*\*\s*var\(--hour-height\)\);/);
  assert.match(adminCss, /\.class-block\s*\{[^}]*height:\s*max\(44px,\s*calc\(var\(--class-duration-hours\)\s*\*\s*var\(--hour-height\)\)\);/);
  assert.doesNotMatch(adminCss, /\.class-block\s*\{[^}]*height:\s*auto;/);
  assert.match(adminCss, /\.class-block\s*\{[^}]*overflow-y:\s*auto;/);
  assert.doesNotMatch(adminCss, /#logout-btn,\s*#gen-classes-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.doesNotMatch(adminCss, /\.class-block\s+\.class-start\s*\{[^}]*white-space:\s*nowrap/);
  assert.equal(calendarJs.includes("getPropertyValue('--hour-height')"), false);
  assert.match(adminHtml, /styles\/admin\.css\?v=20261217-rem/);
  assert.match(adminHtml, /scripts\/admin\/calendar\.js\?v=20261217-rem/);
  assert.match(indexHtml, /styles\/tokens\.css\?v=20261217-rem/);
  assert.match(indexHtml, /styles\/app\.css\?v=20261217-rem/);
  assert.match(indexHtml, /styles\/member-screens\.css\?v=20261217-rem/);

  const h = buildCalendarHarness({ today: '2026-12-15', isMobile: false });
  h.AdminPanel.renderCalendarGrid();
  const line = h.calendarGrid.querySelector('.current-time-line');
  assert.ok(line, 'expected .current-time-line to be rendered');
  // Harness time is 12:30 with calendarStartHour = 6 => 6.5 hours from start.
  assert.equal(line.style.getPropertyValue('--current-time-hour'), '6.5');
  assert.equal(line.style.top, '');
});
