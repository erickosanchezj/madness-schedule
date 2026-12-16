// scripts/admin-avisos-a11y.test.cjs
// Unit tests for admin mobile logout ARIA, Avisos focus preservation, and reel preview semantics.
// Guards WCAG 2.2 SC 4.1.2, 2.4.3, 2.4.6, and 2.5.3 regressions in admin.html and Avisos controllers.
// RELEVANT FILES: admin.html, styles/admin-shell.css, scripts/admin/core.js, scripts/admin/reels.js, scripts/admin/daily-messages.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function createHarness() {
  let activeElement = null;
  const elements = new Map();
  const makeNode = (tag, attrs = {}, parent = null) => {
    const node = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      disabled: Boolean(attrs.disabled),
      hidden: Boolean(attrs.hidden),
      isConnected: true,
      parent,
      children: [],
      textContent: '',
      value: '',
      checked: false,
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      scrollIntoView() {},
      getBoundingClientRect() { return {}; },
      querySelector() { return { style: {}, getBoundingClientRect() { return {}; } }; },
      hasAttribute(k) { return k in this.attrs; },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      focus() { activeElement = this; },
      contains(target) {
        let cur = target;
        while (cur) { if (cur === this) return true; cur = cur.parent; }
        return false;
      },
      closest(sel) {
        let cur = this;
        while (cur) { if (cur.tagName === sel.toUpperCase()) return cur; cur = cur.parent; }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of n.children) {
            if (sel === 'article' && c.tagName === 'ARTICLE') out.push(c);
            else if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
            else if (sel === 'button[data-reel-action="edit"]' && c.tagName === 'BUTTON' && c.attrs['data-reel-action'] === 'edit') out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    let html = '';
    Object.defineProperty(node, 'innerHTML', {
      get() { return html; },
      set(val) {
        // Mark old descendants disconnected so isConnected checks reflect DOM replacement.
        const disconnect = n => { n.children.forEach(c => { c.isConnected = false; disconnect(c); }); };
        disconnect(node);
        html = String(val);
        node.children = [];
        if (activeElement && !activeElement.isConnected) activeElement = document.body;
        // Parse <article> blocks and their <button ...> children for focus restoration tests.
        const articles = html.match(/<article[\s\S]*?<\/article>/g) || [];
        for (const artHtml of articles) {
          const art = makeNode('article', {}, node);
          node.children.push(art);
          const btnRegex = /<button([^>]*)>([\s\S]*?)<\/button>/g;
          let m;
          while ((m = btnRegex.exec(artHtml))) {
            const rawAttrs = m[1];
            const parsed = {};
            for (const am of rawAttrs.matchAll(/([a-z-]+)="([^"]*)"/g)) parsed[am[1]] = am[2];
            if (/\bdisabled\b/.test(rawAttrs)) parsed.disabled = true;
            const btn = makeNode('button', parsed, art);
            btn.textContent = m[2].replace(/<[^>]+>/g, '').trim();
            art.children.push(btn);
          }
        }
      },
    });
    return node;
  };

  const body = makeNode('body');
  activeElement = body;
  const register = (id, tag = 'div', attrs = {}) => {
    const n = makeNode(tag, { id, ...attrs }, body);
    elements.set(id, n);
    return n;
  };

  const reelsList = register('reels-list', 'div');
  const dailyList = register('daily-messages-list', 'div');
  const reelNewBtn = register('reel-new-btn', 'button');
  const dailyText = register('daily-message-text', 'textarea');
  const reelForm = register('reel-form', 'form', { hidden: true });
  const reelPlayBtn = register('reel-play-btn', 'button', { 'aria-pressed': 'false' });
  reelForm.children.push(reelPlayBtn);
  reelPlayBtn.parent = reelForm;
  for (const id of [
    'reel-eyebrow', 'reel-title', 'reel-highlight', 'reel-description', 'reel-cta-text',
    'reel-cta-url', 'reel-footer', 'reel-seconds', 'reel-active', 'reel-logo', 'reel-form-title',
    'reel-preview-content', 'reel-preview-steps', 'reel-preview-copy', 'reel-preview-action',
    'reel-preview-cta', 'reel-preview-footer', 'reel-preview-seconds', 'toast-container'
  ]) {
    const el = register(id, id === 'reel-title' ? 'textarea' : 'input');
    if (id.startsWith('reel-')) { el.parent = reelForm; reelForm.children.push(el); }
  }

  const document = {
    body,
    get activeElement() { return activeElement; },
    set activeElement(v) { activeElement = v; },
    getElementById: id => elements.get(id) || null,
    querySelector: sel => sel.startsWith('#') ? elements.get(sel.slice(1)) || null : null,
  };
  const context = vm.createContext({
    document,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    DOMPurify: { sanitize: s => String(s).replace(/<[^>]*>/g, '') },
    lucide: { createIcons() {} },
    reelChoices: { frequency: [['daily3', '3 veces al día']] },
    window: {
      madnessReel: {
        defaults: { title: 'Default' },
        options: {},
        seconds: r => Number(r.seconds) || 5,
        layout: () => ({ frequency: 'daily3', logo: true }),
        className: () => '',
        copyHTML: () => '',
      },
    },
  });
  vm.runInContext(read('scripts/admin/core.js'), context);
  vm.runInContext(read('scripts/admin/reels.js'), context);
  vm.runInContext(read('scripts/admin/daily-messages.js'), context);
  const AdminPanel = vm.runInContext('AdminPanel', context);
  return { AdminPanel, document, reelsList, dailyList, reelNewBtn, dailyText, reelForm, reelPlayBtn };
}

test('admin.html logout button and admin-shell.css keep accessible name on mobile viewports', () => {
  const html = read('admin.html');
  assert.match(html, /<button id="logout-btn"[^>]*aria-label="Cerrar sesión"/);
  assert.match(html, /<button id="logout-btn"[\s\S]*?<i data-lucide="log-out"[^>]*aria-hidden="true"><\/i><span>Cerrar sesión<\/span>/);
  const css = read('styles/admin-shell.css');
  assert.doesNotMatch(css, /\.admin-logout span\s*\{\s*display:\s*none;/);
  assert.match(css, /\.admin-logout span\s*\{[^}]*position:\s*absolute[^}]*clip:\s*rect\(0,\s*0,\s*0,\s*0\)/);
});

test('views/reels.js exposes region landmark and aria-pressed toggle on #reel-play-btn', () => {
  const view = read('scripts/admin/views/reels.js');
  assert.match(view, /<div class="admin-reel-phone" role="region" aria-label="Vista previa del reel">/);
  assert.match(view, /<button type="button" id="reel-play-btn" aria-pressed="false"[^>]*><span aria-hidden="true">▶<\/span> Reproducir activos<\/button>/);
});

test('renderReelList adds escaped contextual aria-labels and preserves focus across toggle, boundary reorder, and delete', () => {
  const h = createHarness();
  h.AdminPanel.state.reels = [
    { id: 'r1', order: 1, title: 'Promo "Verano"', highlight: '<b>Hoy</b>', active: true, seconds: 5 },
    { id: 'r2', order: 2, title: 'Horario Especial', active: false, seconds: 6 },
  ];
  h.AdminPanel.renderReelList();

  const btns = h.reelsList.querySelectorAll('button');
  const editR1 = btns.find(b => b.getAttribute('data-id') === 'r1' && b.getAttribute('data-reel-action') === 'edit');
  assert.equal(editR1.getAttribute('aria-label'), 'Editar reel: Promo &quot;Verano&quot; Hoy');
  for (const b of btns) {
    const label = b.getAttribute('aria-label');
    assert.ok(label && label.includes('reel: '), `missing contextual label on ${b.textContent}`);
    if (!['↑', '↓'].includes(b.textContent)) assert.ok(label.startsWith(b.textContent));
  }

  // Toggle preserves focus on same button.
  const toggleR2 = btns.find(b => b.getAttribute('data-id') === 'r2' && b.getAttribute('data-reel-action') === 'toggle');
  toggleR2.focus();
  h.AdminPanel.state.reels[1].active = true;
  h.AdminPanel.renderReelList();
  assert.equal(h.document.activeElement.getAttribute('data-id'), 'r2');
  assert.equal(h.document.activeElement.getAttribute('data-reel-action'), 'toggle');

  // Reorder r2 up to index 0 disables its "up" button -> focus moves to "down" on r2.
  const upR2 = h.reelsList.querySelectorAll('button').find(b => b.getAttribute('data-id') === 'r2' && b.getAttribute('data-reel-action') === 'up');
  upR2.focus();
  h.AdminPanel.state.reels.reverse();
  h.AdminPanel.renderReelList();
  assert.equal(h.document.activeElement.getAttribute('data-id'), 'r2');
  assert.equal(h.document.activeElement.getAttribute('data-reel-action'), 'down');
  assert.equal(h.document.activeElement.disabled, false);

  // Deleting r2 moves focus to surviving adjacent row (r1), then deleting r1 falls back to #reel-new-btn.
  const delR2 = h.reelsList.querySelectorAll('button').find(b => b.getAttribute('data-id') === 'r2' && b.getAttribute('data-reel-action') === 'delete');
  delR2.focus();
  h.AdminPanel.state.reels = [h.AdminPanel.state.reels[1]];
  h.AdminPanel.renderReelList();
  assert.equal(h.document.activeElement.getAttribute('data-id'), 'r1');
  assert.equal(h.document.activeElement.getAttribute('data-reel-action'), 'delete');

  h.AdminPanel.state.reels = [];
  h.AdminPanel.renderReelList();
  assert.equal(h.document.activeElement, h.reelNewBtn);
});

test('renderDailyMessages adds escaped contextual aria-labels and preserves focus on toggle and delete', () => {
  const h = createHarness();
  h.AdminPanel.state.dailyMessages = [
    { id: 'm1', message: 'Aviso "importante" para la clase de hoy', isActive: true },
    { id: 'm2', message: 'Segundo aviso de prueba', isActive: false },
  ];
  h.AdminPanel.renderDailyMessages();

  const btns = h.dailyList.querySelectorAll('button');
  const delM1 = btns.find(b => b.getAttribute('data-id') === 'm1' && b.getAttribute('data-daily-action') === 'delete');
  assert.equal(delM1.getAttribute('aria-label'), 'Eliminar mensaje: Aviso &quot;importante&quot; para la clase de hoy');
  for (const b of btns) assert.ok(b.getAttribute('aria-label').startsWith(b.textContent));

  // Toggle keeps focus on m1 toggle; deleting both falls back to #daily-message-text.
  const toggleM1 = btns.find(b => b.getAttribute('data-id') === 'm1' && b.getAttribute('data-daily-action') === 'toggle');
  toggleM1.focus();
  h.AdminPanel.state.dailyMessages[0].isActive = false;
  h.AdminPanel.renderDailyMessages();
  assert.equal(h.document.activeElement.getAttribute('data-id'), 'm1');
  assert.equal(h.document.activeElement.getAttribute('data-daily-action'), 'toggle');

  h.AdminPanel.state.dailyMessages = [];
  h.AdminPanel.renderDailyMessages();
  assert.equal(h.document.activeElement, h.dailyText);
});

test('openReelEditor/closeReelEditor restore trigger focus and playReels toggles aria-pressed', () => {
  const h = createHarness();
  h.AdminPanel.state.reels = [{ id: 'r1', order: 1, title: 'Activo', active: true, seconds: 5 }];
  h.AdminPanel.renderReelList();

  // Opening from #reel-new-btn and closing restores focus to #reel-new-btn.
  h.reelNewBtn.focus();
  h.AdminPanel.openReelEditor(null);
  assert.equal(h.document.activeElement, h.document.getElementById('reel-title'));
  h.AdminPanel.closeReelEditor();
  assert.equal(h.document.activeElement, h.reelNewBtn);

  // Opening from row Edit, removing the reel, and closing falls back to #reel-new-btn.
  const editBtn = h.reelsList.querySelectorAll('button').find(b => b.getAttribute('data-reel-action') === 'edit');
  editBtn.focus();
  h.AdminPanel.openReelEditor(h.AdminPanel.state.reels[0]);
  h.AdminPanel.playReels();
  assert.equal(h.reelPlayBtn.getAttribute('aria-pressed'), 'true');
  assert.match(h.reelPlayBtn.innerHTML, /<span aria-hidden="true">■<\/span> Detener/);
  h.AdminPanel.state.reels = [];
  h.AdminPanel.renderReelList();
  h.AdminPanel.closeReelEditor();
  assert.equal(h.reelPlayBtn.getAttribute('aria-pressed'), 'false');
  assert.match(h.reelPlayBtn.innerHTML, /<span aria-hidden="true">▶<\/span> Reproducir activos/);
  assert.equal(h.document.activeElement, h.reelNewBtn);
});
