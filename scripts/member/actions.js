// scripts/member/actions.js
// Member actions: auth, name edit, navigation, booking, cancelling and waitlist calls.
// All server calls go through Cloud Functions callables from here.
// RELEVANT FILES: scripts/member/interactions.js, scripts/member/firebase.js, functions/src/memberBooking.js

const BOT_AUTH_ERROR_CODES = new Set([
  'auth/captcha-check-failed',
  'auth/missing-recaptcha-token',
  'auth/invalid-recaptcha-token',
  'auth/invalid-recaptcha-action',
  'auth/invalid-recaptcha-client-type',
  'auth/invalid-recaptcha-version',
  'auth/recaptcha-not-enabled',
]);

function isRetryableRecaptchaError(code) {
  return code === 'auth/internal-error' || BOT_AUTH_ERROR_CODES.has(code);
}

function formatMemberAuthError(err) {
  const code = err?.code;
  if (code === 'auth/internal-error') {
    return 'No se pudo cargar la verificación de seguridad (reCAPTCHA). Revisa tu conexión o desactiva bloqueadores de anuncios e intenta de nuevo.';
  }
  if (BOT_AUTH_ERROR_CODES.has(code)) {
    return 'No se pudo completar la verificación de seguridad. Desactiva bloqueadores de anuncios o recarga la página e intenta de nuevo.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Demasiados intentos. Espera unos minutos antes de volver a intentarlo.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Error de conexión. Revisa tu internet e intenta de nuevo.';
  }
  return err?.message || 'No se pudo completar la autenticación. Intenta de nuevo.';
}

function setMemberAuthError(message) {
  const errEl = document.getElementById('auth-error');
  if (!errEl) {
    if (message) alert(message);
    return;
  }
  if (!message) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
    return;
  }
  errEl.textContent = message;
  errEl.classList.remove('hidden');
}

const app = {
  handleAuth: async (isLogin)=>{
    const email = document.getElementById('email-input').value.trim();
    const pass  = document.getElementById('password-input').value;
    setMemberAuthError('');
    if (!email || !pass){ setMemberAuthError('Por favor, ingresa correo y contraseña.'); return; }
    loadingSpinner.classList.remove('hidden');
    // Ensure reCAPTCHA Enterprise config is initialized before auth (required for Audit mode assessments).
    if (typeof ensureAuthRecaptchaReady === 'function') {
      await ensureAuthRecaptchaReady();
    }
    // Bot protection is enforced server-side by Firebase Identity Platform (reCAPTCHA Enterprise).
    try {
      await (isLogin ? auth.signInWithEmailAndPassword(email,pass) : auth.createUserWithEmailAndPassword(email,pass));
    } catch (err) {
      if (isRetryableRecaptchaError(err?.code) && typeof resetAuthRecaptchaReady === 'function') {
        resetAuthRecaptchaReady();
      }
      setMemberAuthError(formatMemberAuthError(err));
      loadingSpinner.classList.add('hidden');
    }
  },
  logout: ()=> auth.signOut(),
  editUserName: async (event)=>{
    event.preventDefault();
    const newName = await window.madnessNameDialog(state.currentUser.displayName || '');
    if (newName && newName.trim()!==''){
      loadingSpinner.classList.remove('hidden');
      const trimmedName = newName.trim();
      const uid = state.currentUser?.uid;
      try {
        // Wait for first-time user doc creation so merge write does not race initial profile setup.
        if (state.profileReady && uid) {
          const profile = await state.profileReady;
          if (!profile || state.currentUser?.uid !== uid) throw new Error('No se pudo configurar tu perfil.');
        }
        // Update both Firebase Auth profile and Firestore user document to keep the display name consistent.
        await Promise.all([
          state.currentUser.updateProfile({ displayName: trimmedName }),
          db.collection('users').doc(uid).set({ displayName: trimmedName }, { merge: true })
        ]);
        scheduleRender();
      } catch (err) {
        alert('Error: '+err.message);
      } finally {
        loadingSpinner.classList.add('hidden');
      }
    }
  },
  navigateTo: (screen, data={})=>{
    state.currentScreen = screen;
    if (data.classId) state.selectedClassId = data.classId;
    if (typeof window !== 'undefined' && window.madnessLoader?.clearScreenFailure) {
      window.madnessLoader.clearScreenFailure(screen);
    }
    // Keep listeners alive while logged in so tab changes reuse cached state.
    // Perfil should not start agenda reads, but it also should not detach them.
    if (AGENDA_SCREENS.includes(screen)) {
      if (pendingAgendaResumeRefresh) {
        refreshAgendaListenersOnResume(false);
      } else {
        attachAgendaListeners();
      }
    }
    if (screen === 'history' && typeof ensureHistoryBackfill === 'function') {
      ensureHistoryBackfill();
    }
    if (typeof requestScreenChunk === 'function') {
      void requestScreenChunk(screen);
    }
    render();
    mainContent.scrollTop = 0;
    // Short viewports (<=480px height / 400% zoom) scroll on the document instead of #main-content.
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
    if (typeof mainContent.focus === 'function') {
      try { mainContent.focus({ preventScroll: true }); } catch { mainContent.focus(); }
    }
  },
  setScheduleFilter: (filter)=>{ state.scheduleFilter=filter; render(); },
  confirmBooking: async (classId)=>{
    try{
      await createBookingCallable({ classId });
      showModal({ success:true, title:'¡Reserva Exitosa!' });
    }catch(err){ alert(`No se pudo reservar\n\n${err.message}`); }
  },
  cancelBooking: async (classId)=>{
    if (!classId) return;

    const isValidDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());
    const resolveStartDate = (bookingData, classData) => {
      if (bookingData?.startAt) {
        const fromBooking = asDate(bookingData.startAt);
        if (isValidDate(fromBooking)) return fromBooking;
      }
      if (classData?.startAt) {
        const fromClass = asDate(classData.startAt);
        if (isValidDate(fromClass)) return fromClass;
      }
      const dateStr = bookingData?.classDate || classData?.classDate;
      const timeStr = bookingData?.time || classData?.time;
      if (dateStr && timeStr) {
        const parsed = new Date(`${dateStr}T${timeStr}:00Z`);
        if (isValidDate(parsed)) return parsed;
      }
      return null;
    };

    const localBooking = state.myBookings.find(b=>b.classId===classId);
    const localClass = state.classes.find(cls=>cls.id===classId);
    const estimatedStart = resolveStartDate(localBooking, localClass);
    const startValid = isValidDate(estimatedStart);
    const looksLate = startValid ? (estimatedStart.getTime() - Date.now()) <= TWO_HOURS_MS : true;

    // Use the profile already in state for the warning. The callable applies the actual strike.
    const { strikeCount: currentLateCount } = getStrikeInfo();
    const upcomingStrike = Math.min(currentLateCount + 1, 3);
    const confirmMessage = looksLate
      ? `Cancelar a menos de 2 horas suma un strike (${upcomingStrike}/3). Si llegas a 3 tu cuenta será bloqueada temporalmente. ¿Deseas continuar?`
      : 'Si cancelas deberás esperar 15 minutos para volver a reservar. ¿Deseas continuar?';
    if (!confirm(confirmMessage)) return;

    try{
      const response = await cancelBookingCallable({ classId });
      const data = response?.data || {};
      const becameBlacklisted = data.becameBlacklisted === true;
      const recordedLateStrike = data.recordedLateStrike === true;
      const resultingLateCount = Number.isFinite(Number(data.resultingLateCount))
        ? Number(data.resultingLateCount)
        : currentLateCount;

      showModal({ success:false, title:'Cancelación Exitosa' });

      if (becameBlacklisted) {
        showToast('Llegaste a 3 strikes por cancelaciones tardías. Tu cuenta fue bloqueada temporalmente.', 'error');
      } else if (recordedLateStrike) {
        showToast(`Cancelación tardía registrada. Strikes: ${resultingLateCount}/3`, 'error');
      }
      state.cancellationStrikes = Number.isFinite(resultingLateCount) && resultingLateCount > 0 ? resultingLateCount : 0;
      scheduleRender();
    }catch(err){
      const errMessage = err?.details?.message || err?.message || 'Error desconocido.';
      alert(`No se pudo cancelar\n\n${errMessage}`);
    }
  },
  joinWaitlist: async (classId)=>{
    try{
      await joinWaitlistCallable({ classId });
      showToast('Unido a la lista de espera', 'success');
    }catch(err){ alert(`No se pudo unir a la lista de espera\n\n${err.message}`); }
  },
  leaveWaitlist: async (classId)=>{
    try{
      await leaveWaitlistCallable({ classId });
      showToast('Saliste de la lista de espera');
    }catch(err){ alert(`No se pudo salir de la lista de espera\n\n${err.message}`); }
  }
};
