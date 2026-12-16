// scripts/app-accessibility.js
// Shared live regions, connection announcements, overlay inertness, focus preservation, and dialogs.
// Keeps accessibility helpers separate from Firebase business rules across member and admin apps.
// RELEVANT FILES: index.html, admin.html, styles/app.css, scripts/member/render.js
(() => {
  const supportsInert = typeof HTMLElement !== 'undefined' && 'inert' in HTMLElement.prototype;
  const setInert = (el, value) => {
    if (el && supportsInert) el.inert = Boolean(value);
  };
  const safeFocus = (el, options) => {
    if (!el || typeof el.focus !== 'function' || el.disabled) return false;
    try {
      if (options) el.focus(options);
      else el.focus();
    } catch {
      el.focus();
    }
    return true;
  };
  const escapeAttrValue = (val) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(String(val)) : String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"'));

  // Persistent off-screen live regions so screen readers reliably announce programmatic updates.
  const createLiveRegion = (politeness) => {
    const el = document.createElement('div');
    el.className = 'sr-only';
    el.setAttribute('role', politeness === 'assertive' ? 'alert' : 'status');
    el.setAttribute('aria-live', politeness);
    el.setAttribute('aria-atomic', 'true');
    el.dataset.a11yLive = politeness;
    if (typeof document.body?.append === 'function') document.body.append(el);
    else document.body?.prepend?.(el);
    return el;
  };
  const politeRegion = createLiveRegion('polite');
  const assertiveRegion = createLiveRegion('assertive');
  const announceTimers = { polite: null, assertive: null };

  const announce = (message, politeness = 'polite') => {
    const mode = politeness === 'assertive' ? 'assertive' : 'polite';
    const region = mode === 'assertive' ? assertiveRegion : politeRegion;
    clearTimeout(announceTimers[mode]);
    region.textContent = '';
    if (!message) return;
    announceTimers[mode] = setTimeout(() => {
      region.textContent = String(message);
    }, 0);
  };

  // Connection banner stays mounted in the DOM and announces only real online/offline transitions.
  const OFFLINE_MESSAGE = 'Sin conexión. Los datos guardados pueden estar desactualizados. Reservar y confirmar cambios requiere internet.';
  const ONLINE_MESSAGE = 'Conexión restablecida.';
  const status = document.createElement('div');
  status.className = 'connection-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  let lastOnline = navigator.onLine;
  let statusWriteTimer = null;
  let statusHideTimer = null;
  status.hidden = lastOnline;
  status.textContent = lastOnline ? '' : OFFLINE_MESSAGE;
  document.body.prepend(status);

  const updateConnection = (event) => {
    const online = event?.type === 'offline' ? false : event?.type === 'online' ? true : navigator.onLine;
    if (online === lastOnline) return;
    lastOnline = online;
    clearTimeout(statusWriteTimer);
    clearTimeout(statusHideTimer);
    status.hidden = false;
    status.textContent = '';
    const message = online ? ONLINE_MESSAGE : OFFLINE_MESSAGE;
    statusWriteTimer = setTimeout(() => {
      if (lastOnline === online) status.textContent = message;
    }, 0);
    if (online) {
      statusHideTimer = setTimeout(() => {
        if (lastOnline) {
          status.hidden = true;
          status.textContent = '';
        }
      }, 3000);
    }
  };
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);

  // Captures and replays keyboard focus across destructive innerHTML / outerHTML updates.
  const FOCUS_ATTRS = [
    'data-action', 'data-filter', 'data-screen', 'data-class-id', 'data-user-id',
    'data-subscription-select', 'data-subscription-apply', 'data-token', 'data-uid'
  ];

  const captureFocusDescriptor = (el) => {
    if (!el || el === document.body || el === document.documentElement) return null;
    const id = el.id || null;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const cls = el.classList?.contains('prune-token-btn') ? '.prune-token-btn'
      : el.classList?.contains('send-noti-btn') ? '.send-noti-btn' : '';
    const attrs = FOCUS_ATTRS.reduce((acc, attr) => {
      const value = el.getAttribute?.(attr);
      if (value !== null && value !== undefined && value !== '') acc.push(`[${attr}="${escapeAttrValue(value)}"]`);
      return acc;
    }, []);
    const selector = attrs.length ? `${tag}${cls}${attrs.join('')}` : null;
    if (!id && !selector) return null;
    const userId = el.getAttribute?.('data-user-id')
      || el.getAttribute?.('data-subscription-select')
      || el.getAttribute?.('data-subscription-apply') || null;
    return { id, selector, userId };
  };

  const restoreFocusDescriptor = (descriptor, root = document, options = {}) => {
    if (!descriptor) return false;
    const focusOpts = options.preventScroll === false ? undefined : { preventScroll: true };
    const scope = root || document;
    if (descriptor.id) {
      const byId = document.getElementById(descriptor.id);
      if (byId && (scope === document || scope.contains(byId)) && safeFocus(byId, focusOpts)) return true;
    }
    if (descriptor.selector && typeof scope.querySelector === 'function') {
      const match = scope.querySelector(descriptor.selector);
      if (match && safeFocus(match, focusOpts)) return true;
    }
    return false;
  };

  const resolveFallback = (fallback, root, descriptor) => {
    if (!fallback) return null;
    if (typeof fallback === 'function') return fallback(root, descriptor);
    if (typeof fallback === 'string') {
      return (root && typeof root.querySelector === 'function' && root.querySelector(fallback))
        || document.querySelector(fallback);
    }
    return fallback;
  };

  const withPreservedFocus = (container, updateFn, options = {}) => {
    const active = document.activeElement;
    const hadFocus = Boolean(container && active && typeof container.contains === 'function' && container.contains(active));
    const blurredToBody = Boolean(options.restoreIfBlurred && (!active || active === document.body));
    if (!hadFocus && !blurredToBody) { updateFn(); return false; }
    const descriptor = hadFocus ? captureFocusDescriptor(active) : null;
    updateFn();
    const searchRoot = options.root || (container.isConnected ? container : document);
    if (descriptor && restoreFocusDescriptor(descriptor, searchRoot, options)) return true;
    const fallbackEl = resolveFallback(options.fallback, searchRoot, descriptor);
    if (!fallbackEl) return false;
    if (typeof fallbackEl.setAttribute === 'function' && !fallbackEl.hasAttribute?.('tabindex') && fallbackEl.tabIndex < 0) {
      fallbackEl.setAttribute('tabindex', '-1');
    }
    const focusOpts = options.preventScroll === false ? undefined : { preventScroll: true };
    return safeFocus(fallbackEl, focusOpts);
  };

  window.madnessA11y = { announce, captureFocusDescriptor, restoreFocusDescriptor, withPreservedFocus, setInert, safeFocus };

  window.madnessNameDialog = currentName => new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.id = 'name-dialog';
    dialog.setAttribute('aria-labelledby', 'name-dialog-title');
    dialog.innerHTML = `<form method="dialog">
      <h2 id="name-dialog-title">Editar nombre</h2>
      <label class="field-label" for="display-name">Nombre y apellido</label>
      <input id="display-name" name="displayName" autocomplete="name" required>
      <div class="actions">
        <button type="button">Cancelar</button>
        <button type="submit" class="btn-primary">Guardar</button>
      </div>
    </form>`;
    const previousFocus = document.activeElement;
    document.body.append(dialog);
    const input = dialog.querySelector('input');
    input.value = currentName;
    let value = null;
    dialog.querySelector('form').addEventListener('submit', event => {
      if (!input.value.trim()) { event.preventDefault(); input.setCustomValidity('Escribe tu nombre.'); input.reportValidity(); return; }
      value = input.value.trim();
    });
    input.addEventListener('input', () => input.setCustomValidity(''));
    dialog.querySelector('button[type="button"]').onclick = () => dialog.close();
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(value);
    }, { once: true });
    dialog.showModal();
    input.focus();
  });

  // Keeps background containers non-interactive while #loading-spinner covers the member viewport.
  const spinner = document.getElementById('loading-spinner');
  if (spinner) {
    const appContainer = document.getElementById('app-container');
    const authContainer = document.getElementById('auth-container');
    const genericModal = document.getElementById('generic-modal');
    const isVisible = el => Boolean(el && !el.hidden && (el.style?.display ? el.style.display !== 'none' : !el.classList?.contains('hidden')));
    let wasSpinnerVisible = false;
    let returnFocus = null;
    let returnDescriptor = null;
    const syncSpinnerInert = () => {
      const spinnerVisible = !spinner.classList.contains('hidden');
      const modalOpen = Boolean(genericModal && (genericModal.open || !genericModal.classList.contains('hidden')));
      const shouldBeInert = spinnerVisible || modalOpen;
      if (spinnerVisible && !wasSpinnerVisible) {
        const active = document.activeElement;
        if (active && (appContainer?.contains(active) || authContainer?.contains(active))) {
          returnFocus = active;
          returnDescriptor = captureFocusDescriptor(active);
        }
      }
      setInert(appContainer, shouldBeInert);
      setInert(authContainer, shouldBeInert);
      if (!spinnerVisible && wasSpinnerVisible) {
        const [el, desc] = [returnFocus, returnDescriptor];
        returnFocus = returnDescriptor = null;
        const active = document.activeElement;
        if (!shouldBeInert && (el || desc) && (!active || active === document.body || active === document.documentElement)) {
          const appVis = isVisible(appContainer);
          const authVis = isVisible(authContainer);
          const root = appVis && !authVis ? appContainer : authVis && !appVis ? authContainer : document;
          const elVis = el?.isConnected && !el.hidden && (!appContainer?.contains(el) || appVis) && (!authContainer?.contains(el) || authVis);
          const fallback = appVis ? (document.getElementById('main-content') || appContainer) : authVis ? authContainer : null;
          if (!(elVis && safeFocus(el, { preventScroll: true })) && !restoreFocusDescriptor(desc, root) && fallback) {
            safeFocus(fallback, { preventScroll: true });
          }
        }
      }
      wasSpinnerVisible = spinnerVisible;
    };
    if (typeof MutationObserver === 'function') new MutationObserver(syncSpinnerInert).observe(spinner, { attributes: true, attributeFilter: ['class'] });
    syncSpinnerInert();
  }
})();

// The staff modal keeps its existing save/cancel handlers and gains focus containment.
(() => {
  const modal = document.getElementById('class-modal');
  if (!modal) return;
  const main = document.getElementById('main-content');
  const panel = modal.firstElementChild;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'modal-title');
  let returnFocus;
  let returnClassId = null;
  let wasOpen = false;
  const focusables = () => [...modal.querySelectorAll('button, input, select, textarea, [tabindex="0"]')]
    .filter(el => !el.disabled && el.getClientRects().length);
  const captureTrigger = (target) => {
    if (wasOpen) return;
    const trigger = (target && typeof target.closest === 'function' && target.closest('button, a, [tabindex]'))
      || document.activeElement;
    if (trigger && !modal.contains(trigger)) {
      returnFocus = trigger;
      returnClassId = trigger.dataset?.classId || null;
    }
  };
  const sync = () => {
    const open = !modal.classList.contains('hidden');
    if (open === wasOpen) return;
    wasOpen = open;
    window.madnessA11y?.setInert(main, open);
    if (open) {
      if (!returnFocus && !modal.contains(document.activeElement)) captureTrigger(document.activeElement);
      focusables()[0]?.focus();
    } else {
      let target = returnFocus?.isConnected ? returnFocus : null;
      if (!target && returnClassId) {
        target = [...document.querySelectorAll('.class-block[data-class-id]')]
          .find(el => el.dataset.classId === returnClassId) || null;
      }
      if (!target && returnClassId) {
        target = document.getElementById('create-class-btn') || main;
      }
      target?.focus();
      returnFocus = null;
      returnClassId = null;
    }
  };
  // Capture the trigger on click or keyboard activation before modal focus moves.
  document.addEventListener('click', (event) => captureTrigger(event.target), true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') captureTrigger(event.target);
  }, true);
  new MutationObserver(sync).observe(modal, { attributes: true, attributeFilter: ['class'] });
  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') { document.getElementById('cancel-button').click(); return; }
    if (event.key !== 'Tab') return;
    const controls = focusables();
    if (document.activeElement === (event.shiftKey ? controls[0] : controls.at(-1))) {
      event.preventDefault();
      (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
    }
  });
})();
