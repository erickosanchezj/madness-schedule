// scripts/admin/core.js
// AdminPanel object: shared state, date formatters, small helpers and toasts.
// Every other admin script adds its methods to this object.
// RELEVANT FILES: admin.html, scripts/admin/init.js, scripts/admin/main.js

const AdminPanel = {
  db: null,
  auth: null,
  functions: null,
  DEFAULT_TICKET_PRICE: 120,
  calendarStartHour: 6,
  calendarEndHour: 22,
  currentTimeTicker: null,
  state: {
    classes: [],
    bookingsMap: new Map(),
    waitlistsMap: new Map(),
    weeklySchedule: {},
    weekDates: [],
    recentNotifications: [],
    currentAttendance: {},
    selectedClass: null,
    selectedMobileDay: null, // active weekday (0-6) shown on <=768px screens
    attendanceCharts: {},
    unsubClasses: null,
    unsubBookings: [],
    unsubWaitlists: [],
    unsubRecentNotifs: null,
    attendanceData: null,
    attendanceLastAt: 0,
    unsubCapacity: null,
    attendanceRangeKey: '',
    attendanceTickTimer: null,
    attendanceFetchSeq: 0,
    attendanceInFlightKey: '',
    latestBookingsSnap: null,
    weeklyClassesReady: false,
    userSearchResults: [], // the member open in the detail card (0 or 1 docs)
    todayAttendance: new Set(), // ids of today's classes that already have attendance saved
    todayAttendanceKey: '',
    unsubTodayAttendance: null,
    unsubTicketPrice: null, // live listener on appSettings/reports (price per class)
    reels: [],              // all reels, sorted by order (scripts/admin/reels.js)
    unsubReels: null,
    editingReelId: null,
    reelEditorTrigger: null, // button that opened #reel-form, restored on close
    reelPlayTimer: null, // "Reproducir" in the reel preview (scripts/admin/reels.js)
    unsubBanner: null,      // live listener on appSettings/feedbackBanner (scripts/admin/banner.js)
    bannerDirty: false,     // true while staff have unsaved banner edits
    analyticsTracker: {
      bookingTimeline: {}
    },
    dashboardContainers: {},
    selectedMetrics: new Set(['attended','absent','booked','utilization','revenue']),
    selectedPeriod: 'range',
    selectedClassType: 'all',
    selectedInstructor: 'all',
    dailyMessages: [],
    unsubDailyMessages: null,
    userCache: new Map(),
    subscriptionAllUsers: [], // everyone the live listener returned
    subscriptionUsers: [],    // the same list after the search box filter
    unsubSubscriptionUsers: null
  },

  // --- Helpers ---
  timeFmt: new Intl.DateTimeFormat('es-MX',{ timeZone: 'America/Mexico_City', hour:'2-digit',minute:'2-digit',hour12:false }),
  timePartsFmt: new Intl.DateTimeFormat('es-MX',{ timeZone: 'America/Mexico_City', hour:'2-digit',minute:'2-digit',hour12:false }),
  dayShortFmt: new Intl.DateTimeFormat('es-MX',{ timeZone: 'America/Mexico_City', day:'2-digit',month:'short' }),
  weekdayNameFmt: new Intl.DateTimeFormat('es-MX',{ timeZone: 'America/Mexico_City', weekday:'long' }),
  weekdayShortFmt: new Intl.DateTimeFormat('es-MX',{ timeZone: 'America/Mexico_City', weekday:'short' }),
  fullDateFmt: new Intl.DateTimeFormat('es-MX',{ timeZone: 'America/Mexico_City', dateStyle:'medium', timeStyle:'short' }),
  dateHelper: {
    ymd(date){ return new Intl.DateTimeFormat('en-CA',{ timeZone: 'America/Mexico_City', year:'numeric', month:'2-digit', day:'2-digit' }).format(date); },
    today(){ return this.ymd(new Date()); }
  },
  normalizeStr(s=''){
    return s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
  },
  formatWeekdayLabel(dateStr=''){
    // Converts an ISO date into "Lunes - 26" so the calendar headers show the active day number.
    if (!dateStr) return null;
    const base = new Date(`${dateStr}T00:00:00`);
    if (Number.isNaN(base.getTime())) return null;
    const weekdayRaw = this.weekdayNameFmt.format(base) || '';
    const prettyWeekday = weekdayRaw ? `${weekdayRaw.charAt(0).toUpperCase()}${weekdayRaw.slice(1)}` : '';
    return `${prettyWeekday} - ${base.getDate()}`.trim();
  },

  formatWeekdayShortLabel(dateStr=''){
    // Returns a short weekday string (e.g. "Lun") for chart labels.
    if (!dateStr) return '';
    const base = new Date(`${dateStr}T00:00:00-06:00`);
    if (Number.isNaN(base.getTime())) return '';
    const raw = this.weekdayShortFmt.format(base) || '';
    const cleaned = raw.replace('.', '');
    if (!cleaned) return '';
    return `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`;
  },

  // Escapes &, ", ', <, and > for safe interpolation inside HTML attributes without mutating text.
  escapeHtmlAttr(value = ''){
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  },

  // Validates optional custom class image URLs: must be https:// without whitespace, quotes, or angle brackets (<=500 chars).
  isValidHttpsImageUrl(value = ''){
    const raw = String(value ?? '').trim();
    if (!raw || raw.length > 500 || /[\s"'<>`\u0000-\u001f\u007f]/.test(raw)) return false;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  },

  // Sanitizes text and escapes quotes/angle brackets for safe HTML attribute interpolation.
  escapeAttr(value = ''){
    return DOMPurify.sanitize(String(value), { ALLOWED_TAGS: [] })
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  },

  // Re-renders a list container while keeping keyboard focus on the matching control,
  // a sibling action in the same row, the adjacent row, or a fallback selector.
  renderPreservingFocus(container, renderFn, fallbackSelector){
    const active = document.activeElement;
    if (!container || !active || !container.contains(active)){
      renderFn();
      return;
    }
    const actionAttr = ['data-reel-action', 'data-daily-action', 'data-action'].find(attr => active.hasAttribute(attr));
    const actionVal = actionAttr ? active.getAttribute(actionAttr) : null;
    const itemId = active.getAttribute('data-id');
    const rowsBefore = [...container.querySelectorAll('article')];
    const activeRow = typeof active.closest === 'function' ? active.closest('article') : null;
    const rowIndex = activeRow ? rowsBefore.indexOf(activeRow) : -1;

    renderFn();

    const isFocusable = el => Boolean(el && !el.disabled && typeof el.focus === 'function');
    const findControl = (root, id, action) => [...root.querySelectorAll('button')].find(el =>
      isFocusable(el)
      && (!id || el.getAttribute('data-id') === id)
      && (!action || (actionAttr && el.getAttribute(actionAttr) === action))
    ) || null;

    let target = null;
    if (itemId){
      if (actionVal) target = findControl(container, itemId, actionVal);
      // When a reorder button reaches a boundary and becomes disabled, move to the opposite direction or Edit.
      if (!target && actionVal === 'up') target = findControl(container, itemId, 'down');
      if (!target && actionVal === 'down') target = findControl(container, itemId, 'up');
      if (!target) target = findControl(container, itemId, 'edit');
      if (!target) target = findControl(container, itemId, null);
    }
    if (!target && rowIndex >= 0){
      const rowsAfter = [...container.querySelectorAll('article')];
      if (rowsAfter.length){
        const adjRow = rowsAfter[Math.min(rowIndex, rowsAfter.length - 1)];
        target = (actionVal && findControl(adjRow, null, actionVal))
          || findControl(adjRow, null, 'edit')
          || findControl(adjRow, null, null);
      }
    }
    if (!target && fallbackSelector){
      const fallback = document.querySelector(fallbackSelector);
      if (isFocusable(fallback)) target = fallback;
    }
    if (target) target.focus();
  },

  // --- TOASTS ---
  showToast({ title='Hecho', message='', variant='success', timeout=3000 }){
    const color = variant==='error'?'rose': variant==='warn'?'amber':'emerald';
    const wrap = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = 'toast max-w-md mx-auto bg-zinc-800 border border-zinc-700 rounded-xl p-4 shadow-lg flex items-start gap-3';
    const safeTitle = DOMPurify.sanitize(title);
    const safeMessage = DOMPurify.sanitize(message);
    el.innerHTML = `
      <div class="w-10 h-10 rounded-lg bg-${color}-500/20 text-${color}-300 flex items-center justify-center shrink-0">
        <i data-lucide="${variant==='error'?'alert-triangle':variant==='warn'?'alert-circle':'check'}" class="w-6 h-6"></i>
      </div>
      <div class="flex-1">
        <p class="font-semibold">${safeTitle}</p>
        ${safeMessage?`<p class="text-sm text-zinc-400 mt-0.5">${safeMessage}</p>`:''}
      </div>
      <button class="shrink-0 text-zinc-400 hover:text-zinc-200" aria-label="Cerrar notificación">
        <i data-lucide="x" class="w-5 h-5"></i>
      </button>`;
    wrap.appendChild(el);
    lucide.createIcons({ attrs:{'aria-hidden':'true'} });
    const close = () => el.remove();
    el.querySelector('button').addEventListener('click', close);
    if (timeout) setTimeout(close, timeout);
  },
};
