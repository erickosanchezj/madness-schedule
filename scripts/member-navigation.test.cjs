// scripts/member-navigation.test.cjs
// Verifies member screen navigation resets both container and document scroll offsets.
// Guards short-viewport and 400% zoom layouts where scrolling moves to the document.
// RELEVANT FILES: scripts/member/actions.js, styles/member-shell.css
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'member/actions.js'), 'utf8');

test('app.navigateTo resets #main-content and document scroll offsets', () => {
  const mainContent = { scrollTop: 180 };
  const scrollingElement = { scrollTop: 320 };
  const scrollCalls = [];
  const state = { currentScreen: 'agenda', selectedClassId: null };
  let renderCount = 0;

  const context = {
    state,
    AGENDA_SCREENS: ['agenda', 'classDetails'],
    pendingAgendaResumeRefresh: false,
    attachAgendaListeners: () => {},
    refreshAgendaListenersOnResume: () => {},
    render: () => { renderCount += 1; },
    mainContent,
    document: { scrollingElement },
    window: { scrollTo: (x, y) => scrollCalls.push([x, y]) }
  };

  vm.runInNewContext(`${source}\nthis.__app = app;`, context);
  context.__app.navigateTo('classDetails', { classId: 'cls-1' });

  assert.equal(state.currentScreen, 'classDetails');
  assert.equal(state.selectedClassId, 'cls-1');
  assert.equal(renderCount, 1);
  assert.equal(mainContent.scrollTop, 0);
  assert.equal(scrollingElement.scrollTop, 0);
  assert.deepEqual(scrollCalls, [[0, 0]]);
});
