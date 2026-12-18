// scripts/member/interactions.js
// Delegated click handler that maps data-action buttons to member actions.
// One listener handles every button rendered by the screens.
// RELEVANT FILES: scripts/member/actions.js, scripts/member/main.js, scripts/member/screens/agenda.js

const pendingBookingActions = new Map();
const bookingButtonContents = new WeakMap();

// Firestore snapshots can replace the buttons while a callable is still running.
function syncBookingActionButtons(){
  for (const button of mainContent.querySelectorAll('button[data-action="confirm-booking"], button[data-action="cancel-booking"]')) {
    const label = pendingBookingActions.get(button.dataset.classId);
    if (label && !bookingButtonContents.has(button)) {
      bookingButtonContents.set(button, [...button.childNodes]);
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = label;
    } else if (!label && bookingButtonContents.has(button)) {
      button.replaceChildren(...bookingButtonContents.get(button));
      bookingButtonContents.delete(button);
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

async function runBookingAction(classId, label, action){
  if (pendingBookingActions.has(classId)) return;
  pendingBookingActions.set(classId, label);
  syncBookingActionButtons();
  try {
    await action(classId);
  } finally {
    pendingBookingActions.delete(classId);
    syncBookingActionButtons();
  }
}

function handleInteraction(e){
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const { action, screen, filter, classId } = target.dataset;
  switch(action){
    case 'retry-agenda': refreshAgendaListenersOnResume(true); break;
    case 'scroll-to-schedule': {
      const scheduleHeader = document.getElementById('horario');
      if (scheduleHeader) {
        scheduleHeader.scrollIntoView({ behavior: 'smooth', block: 'start' });
        scheduleHeader.setAttribute('tabindex', '-1');
        try { scheduleHeader.focus({ preventScroll: true }); } catch { scheduleHeader.focus(); }
      }
      break;
    }
    case 'navigate': app.navigateTo(screen); break;
    case 'retry-screen': if (screen) app.navigateTo(screen); break;
    case 'navigate-details': app.navigateTo('classDetails',{classId}); break;
    case 'set-filter': app.setScheduleFilter(filter); break;
    case 'edit-name': app.editUserName(e); break;
    case 'logout': app.logout(); break;
    case 'confirm-booking': void runBookingAction(classId, 'Reservando…', app.confirmBooking); break;
    case 'cancel-booking': void runBookingAction(classId, 'Cancelando…', app.cancelBooking); break;
    case 'join-waitlist': target.disabled=true; app.joinWaitlist(classId).finally(()=>target.disabled=false); break;
    case 'leave-waitlist': target.disabled=true; app.leaveWaitlist(classId).finally(()=>target.disabled=false); break;
    case 'held-spot': showToast('Reservado para lista de espera. Intenta en unos minutos.', 'info', { duration: 5000 }); break;
    case 'pause-messages':
      dailyMessageRotation.paused = !dailyMessageRotation.paused;
      scheduleRender();
      break;
    case 'dismiss-message':
      // Remember every message currently in the queue, not just the visible one (per version, see dismissKey).
      rememberDismissedMessages(dailyMessageRotation.messages.length ? dailyMessageRotation.messages.map(dismissKey) : [dismissKey(state.dailyMessage)]);
      stopDailyMessageRotation();
      state.dailyMessage = null;
      scheduleRender();
      break;

    /* RESUELTO: usar deep-link + fallback web y confirmación modal
       Mantiene el nombre de acción existente: send-totalpass-daily */
    case 'send-totalpass-daily': {
      const classInfo = state.classes.find(c=>c.id===classId) || state.myBookings.find(b=>b.classId===classId);
      const className = classInfo?.name || classInfo?.className || '';
      const start = classInfo?.startAt
        ? asDate(classInfo.startAt)
        : (classInfo?.classDate ? new Date(`${classInfo.classDate}T${classInfo.time || '00:00'}:00Z`) : null);
      let classLabel = className;
      if (start && !Number.isNaN(start.getTime())) {
        // Match the history screen's Mexico City time, including UTC date rollover.
        const weekday = start.toLocaleDateString('es-MX', { timeZone: MX_TZ, weekday: 'short' }).replace(/\.$/, '');
        const day = start.toLocaleDateString('es-MX', { timeZone: MX_TZ, day: 'numeric' });
        classLabel = `${className} ${timeFmt.format(start)} - ${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${day}`.trim();
      }

      showModal({
        title: '¿Abrir WhatsApp?',
        message: 'Se abrirá WhatsApp para enviar tu código de TotalPass.',
        buttons: [
          { text: 'Cancelar', primary: false, callback: null },
          {
            text: 'Abrir WhatsApp',
            primary: true,
            callback: () => {
              const classContext = classLabel ? ` para la clase de ${classLabel}` : '';
              const txt = `¡Hola! Te comparto mi token de TotalPass${classContext}.\n\nToken: `;
              const message = encodeURIComponent(txt);

              // Deep link a la app nativa
              const deepLink = `whatsapp://send?phone=5215539887713&text=${message}`;
              // Fallback a web si la app no abre
              const webLink  = `https://api.whatsapp.com/send?phone=5215539887713&text=${message}`;

              const visibilityHandler = () => {
                document.removeEventListener('visibilitychange', visibilityHandler);
                clearTimeout(fallbackTimer);
              };

              const fallbackTimer = setTimeout(() => {
                if (document.visibilityState === 'visible') {
                  window.location.href = webLink;
                }
              }, 600);

              document.addEventListener('visibilitychange', visibilityHandler);
              window.location.href = deepLink;
              showToast('WhatsApp abierto para enviar token', 'success');
            }
          }
        ]
      });
      break;
    }
  }
}
