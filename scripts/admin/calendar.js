// scripts/admin/calendar.js
// Weekly calendar grid: class blocks, today column and current-time line.
// Main staff view of the week; clicking a block opens the class modal.
// RELEVANT FILES: scripts/admin/listeners.js, scripts/admin/class-modal.js, styles/admin.css

Object.assign(AdminPanel, {

  // --- RENDER ---
  renderAll(){
    this.renderTodayPanel();
    this.renderCalendarGrid();
    this.renderDailyBookings();
    this.renderManualBookingsList(this.state.selectedClass?.id || null);
  },

  isClassRunningNow(cls){
    if (!cls || !cls.classDate || !cls.time) return false;
    const todayStr = this.dateHelper.today();
    if (cls.localDate !== todayStr) return false;
    const start = new Date(`${cls.classDate}T${cls.time}:00Z`).getTime();
    const end   = start + (Number(cls.duration||60)*60000);
    const now = Date.now();
    return now>=start && now<=end;
  },

  getLocalTimeParts(cls){
    if (!cls) return { hour:null, minutes:null };
    const localMatch = /^(\d{2}):(\d{2})/.exec(cls.localTime || '');
    if (localMatch){
      return { hour:Number(localMatch[1]), minutes:Number(localMatch[2]) };
    }
    if (cls.classDate && cls.time){
      const base = new Date(`${cls.classDate}T${cls.time}:00Z`);
      if (!Number.isNaN(base.getTime())){
        const parts = this.timePartsFmt.formatToParts(base);
        const hour = Number(parts.find(p=>p.type==='hour')?.value || '0');
        const minutes = Number(parts.find(p=>p.type==='minute')?.value || '0');
        if (!Number.isNaN(hour) && !Number.isNaN(minutes)){
          return { hour, minutes };
        }
      }
    }
    return { hour:null, minutes:null };
  },

  getCalendarDayContainers(){
    return {
      1: document.getElementById('monday-grid'),
      2: document.getElementById('tuesday-grid'),
      3: document.getElementById('wednesday-grid'),
      4: document.getElementById('thursday-grid'),
      5: document.getElementById('friday-grid'),
      6: document.getElementById('saturday-grid'),
      0: document.getElementById('sunday-grid')
    };
  },

  getTodayDayIndex(){
    const today = new Date(`${this.dateHelper.today()}T00:00:00-06:00`);
    return Number.isNaN(today.getTime()) ? -1 : today.getUTCDay();
  },

  highlightTodayColumn(){
    const dow = this.getTodayDayIndex();
    const headerOrder = [1, 2, 3, 4, 5, 6, 0];
    document.querySelectorAll('.calendar-header .day-label').forEach((label, index) => {
      label.classList.toggle('today-label', dow >= 0 && headerOrder[index] === dow);
    });
    document.querySelectorAll('.day-grid').forEach(grid => {
      grid.classList.toggle('today-column', Number(grid.dataset.dayIndex) === dow);
    });
  },

  // Updates which weekday column is shown on <=768px viewports without resetting on live syncs.
  selectCalendarDay(dayIndex){
    const fallback = this.getTodayDayIndex();
    const target = Number.isInteger(dayIndex) && dayIndex >= 0 && dayIndex <= 6
      ? dayIndex
      : (Number.isInteger(this.state.selectedMobileDay) ? this.state.selectedMobileDay : (fallback >= 0 ? fallback : 1));
    this.state.selectedMobileDay = target;
    const headerOrder = [1, 2, 3, 4, 5, 6, 0];
    document.querySelectorAll('.calendar-header .day-label').forEach((label, index) => {
      label.classList.toggle('active-mobile-day', headerOrder[index] === target);
    });
    document.querySelectorAll('.day-grid').forEach(grid => {
      grid.classList.toggle('active-mobile-day', Number(grid.dataset.dayIndex) === target);
    });
    document.querySelectorAll('.calendar-day-picker .day-picker-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.dayIndex) === target));
    });
    this.updateCurrentTimeIndicator();
  },

  // Keeps the current-time indicator aligned with the Mexico City schedule.
  updateCurrentTimeIndicator(){
    const calendarGrid = document.querySelector('.calendar-grid');
    if (!calendarGrid) return;
    calendarGrid.querySelector('.current-time-line')?.remove();
    if (!this.dateHelper.today()) return;

    const dow = this.getTodayDayIndex();
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px)')?.matches && this.state.selectedMobileDay !== dow) return;
    const timeParts = this.timePartsFmt.formatToParts(new Date());
    const hour = Number(timeParts.find(p => p.type === 'hour')?.value);
    const minutes = Number(timeParts.find(p => p.type === 'minute')?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minutes)) return;

    const minutesFromStart = ((hour * 60) + minutes) - (this.calendarStartHour * 60);
    const totalMinutes = (this.calendarEndHour - this.calendarStartHour) * 60;
    if (minutesFromStart < 0 || minutesFromStart > totalMinutes) return;

    const hourHeight = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hour-height')) || 64;
    const line = document.createElement('div');
    line.className = 'current-time-line';
    line.style.top = `${(minutesFromStart / 60) * hourHeight}px`;
    line.setAttribute('aria-hidden', 'true');
    const todayContainer = dow >= 0 ? this.getCalendarDayContainers()[dow] : null;
    if (todayContainer){
      const gridRect = calendarGrid.getBoundingClientRect();
      const dayRect = todayContainer.getBoundingClientRect();
      const dotOffset = dayRect && gridRect ? (dayRect.left - gridRect.left) + (dayRect.width / 2) : 12;
      line.style.setProperty('--current-time-indicator-x', `${Math.max(dotOffset, 12)}px`);
    }
    calendarGrid.appendChild(line);
  },

  ensureCurrentTimeTicker(){
    if (this.currentTimeTicker) return;
    this.currentTimeTicker = setInterval(() => {
      this.renderTodayPanel();
      this.highlightTodayColumn();
      this.updateCurrentTimeIndicator();
    }, 60000);
  },

  stopCurrentTimeTicker(){
    if (this.currentTimeTicker){
      clearInterval(this.currentTimeTicker);
      this.currentTimeTicker = null;
    }
    document.querySelector('.calendar-grid .current-time-line')?.remove();
  },

  renderCalendarGrid(){
    this.updateCalendarHours(); // hides empty early hours (calendar-hours.js)
    const fallbackLabels = ['Lunes','Martes','Miércoles','Jueves','Viernes','Sábado','Domingo'];
    document.querySelectorAll('.calendar-header .day-label').forEach((label, index) => {
      label.textContent = this.formatWeekdayLabel(this.state.weekDates[index]) || fallbackLabels[index] || label.textContent;
    });

    const dayContainers = this.getCalendarDayContainers();
    const dayEvents = {};
    Object.values(dayContainers).forEach(container => {
      if (!container) return;
      container.innerHTML = '';
      container.classList.remove('today-column');
    });

    const sorted = [...this.state.classes].sort((a,b) =>
      new Date(`${a.classDate}T${a.time}:00Z`).getTime() - new Date(`${b.classDate}T${b.time}:00Z`).getTime()
    );

    const START_HOUR = this.calendarStartHour;
    const TOTAL_MINUTES = Math.max((this.calendarEndHour - START_HOUR) * 60, 1);

    for (const cls of sorted){
      const localDateStr = cls.localDate || cls.classDate;
      if (!localDateStr) continue;
      const localDate = new Date(`${localDateStr}T00:00:00`);
      const dayOfWeek = Number.isNaN(localDate.getTime()) ? null : localDate.getDay();
      const container = dayOfWeek !== null ? dayContainers[dayOfWeek] : null;
      if (!container) continue;

      const startDate = new Date(`${cls.classDate}T${cls.time}:00Z`);
      if (Number.isNaN(startDate.getTime())) continue;
      const durationRaw = Number(cls.duration || 60);
      const durationMinutes = Number.isFinite(durationRaw) ? durationRaw : 60;
      const { hour, minutes } = this.getLocalTimeParts(cls);
      if (hour === null || minutes === null) continue;
      const startMinutesFromStart = ((hour * 60) + minutes) - (START_HOUR * 60);
      const event = {
        cls,
        startMs: startDate.getTime(),
        endMs: startDate.getTime() + (durationMinutes * 60000),
        durationMinutes,
        startMinutesFromStart,
        column: 0,
        overlapSpan: 1
      };
      if (!dayEvents[dayOfWeek]) dayEvents[dayOfWeek] = [];
      dayEvents[dayOfWeek].push(event);
    }

    Object.entries(dayContainers).forEach(([dayKey, container]) => {
      if (!container) return;
      const events = (dayEvents[dayKey] || []).sort((a,b)=>a.startMs - b.startMs);
      if (!events.length){
        container.innerHTML = '<div class="empty-day-message">Sin clases</div>';
        return;
      }

      const columns = [];
      const active = [];
      events.forEach(event => {
        for (let i = active.length - 1; i >= 0; i--){
          if (active[i].endMs <= event.startMs){ active.splice(i,1); }
        }
        let columnIndex = columns.findIndex(end => end <= event.startMs);
        if (columnIndex === -1){
          columnIndex = columns.length;
          columns.push(event.endMs);
        } else {
          columns[columnIndex] = event.endMs;
        }
        event.column = columnIndex;
        event.overlapSpan = Math.max(active.length + 1, 1);
        active.push(event);
        const overlapSize = active.length;
        active.forEach(item => {
          item.overlapSpan = Math.max(item.overlapSpan || 1, overlapSize);
        });
      });

      const fragment = document.createDocumentFragment();
      events.forEach(event => {
        const { cls } = event;
        const eventStart = event.startMinutesFromStart;
        const eventEnd = event.startMinutesFromStart + event.durationMinutes;
        const visibleStart = Math.max(eventStart, 0);
        const visibleEnd = Math.min(eventEnd, TOTAL_MINUTES);
        if (visibleEnd <= 0 || visibleStart >= TOTAL_MINUTES) return;

        const widthPercent = 100 / Math.max(event.overlapSpan || 1, 1);
        const leftPercent = widthPercent * event.column;

        const block = document.createElement('button');
        block.type = 'button';
        block.className = 'class-block';
        if (this.isClassRunningNow(cls)) block.classList.add('running');
        // CSS units stay aligned when orientation changes the hour-height token.
        block.style.setProperty('--class-start-hour', String(visibleStart / 60));
        block.style.setProperty('--class-duration-hours', String((visibleEnd - visibleStart) / 60));
        block.dataset.overlap = String(event.overlapSpan || 1);
        if (cls.id) block.dataset.classId = cls.id;
        block.style.left = `calc(${leftPercent}% + 3px)`;
        block.style.width = `calc(${widthPercent}% - 6px)`;

        const enrolled = Number(cls.enrolledCount || 0);
        const capacity = Number(cls.capacity || 0);
        const safeName = DOMPurify.sanitize(cls.name || '');
        const safeInstructor = DOMPurify.sanitize(cls.instructor || '');
        const startLabel = DOMPurify.sanitize(this.timeFmt.format(new Date(event.startMs)));
        const endLabel = DOMPurify.sanitize(this.timeFmt.format(new Date(event.endMs)));
        const full = capacity > 0 && enrolled >= capacity;
        block.title = `${safeName}: ${startLabel} - ${endLabel}`;

        block.innerHTML = `
          <span class="class-meta">
            <strong class="text-sm text-white leading-tight">${safeName}</strong>
            <time class="class-start">${startLabel}</time>
            <span class="class-booked${full ? ' is-full' : ''}" title="Lugares reservados">${enrolled}/${capacity || '—'}</span>
          </span>
          <span class="class-capacity text-xs text-zinc-300">${safeInstructor || 'Instructor por asignar'}</span>
          <span class="sr-only">, termina ${endLabel}, editar clase</span>
        `;
        block.onclick = () => this.showClassModal(cls);
        fragment.appendChild(block);
      });

      container.appendChild(fragment);
      if (!container.children.length){
        container.innerHTML = '<div class="empty-day-message">Sin clases</div>';
      }
    });

    const picker = document.querySelector('.calendar-day-picker');
    if (picker && !picker.dataset.bound){
      picker.dataset.bound = '1';
      picker.addEventListener('click', (evt) => {
        const btn = evt.target.closest?.('.day-picker-btn');
        if (btn) this.selectCalendarDay(Number(btn.dataset.dayIndex));
      });
    }
    this.highlightTodayColumn();
    this.selectCalendarDay(this.state.selectedMobileDay);
    this.ensureCurrentTimeTicker();
  },
});
