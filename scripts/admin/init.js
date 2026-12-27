// scripts/admin/init.js
// Admin start-up: control wiring, admin-claim auth gate, template load, login and logout.
// Connects the static markup to AdminPanel once the page loads.
// RELEVANT FILES: scripts/admin/core.js, scripts/admin/main.js, scripts/admin/listeners.js

Object.assign(AdminPanel, {

  // --- INIT / AUTH ---
  async init(){
    const firebaseConfig = {
      apiKey: "AIzaSyBvvPDDlWsRqV4LdmNeZBuLfBn8k3_mI2A",
      authDomain: "madnessscheds.firebaseapp.com",
      projectId: "madnessscheds",
      storageBucket: "madnessscheds.firebasestorage.app",
      messagingSenderId: "788538690861",
      appId: "1:788538690861:web:ce19ead5929a8867c197a4"
    };
    firebase.initializeApp(firebaseConfig);
    this.db = firebase.firestore();
    try {
      await firebase.firestore().enablePersistence({ synchronizeTabs: true });
    } catch (e) {
      console.warn('Persistence not enabled:', e && e.code);
    }
    this.auth = firebase.auth();
    this.functions = firebase.app().functions('us-central1');

    // Top buttons
    document.getElementById('login-btn').onclick = () => this.login();
    document.getElementById('logout-btn').onclick = () => this.logout();
    document.getElementById('gen-classes-btn').onclick = () => this.generateDailyClasses();
    document.getElementById('create-class-btn').onclick = () => this.showCreateClassModal();
    this.setupHolidaySchedule?.();
    document.getElementById('att-refresh').onclick = () => this.fetchAttendanceData(true);
    const resetStrikesBtn = document.getElementById('reset-strikes-btn');
    if (resetStrikesBtn) resetStrikesBtn.onclick = () => this.resetAllStrikesForEveryone();
    const manualBookingsBtn = document.getElementById('generate-manual-bookings-btn');
    if (manualBookingsBtn) manualBookingsBtn.onclick = () => this.generateManualBookings();

    const range = this.getDefaultAttendanceRange();
    const sEl = document.getElementById('att-start-date');
    const eEl = document.getElementById('att-end-date');
    const exportBtn = document.getElementById('att-export');
    const periodEl = document.getElementById('att-period');
    const classFilter = document.getElementById('class-filter');
    const instructorFilter = document.getElementById('instructor-filter');
    const dailyForm = document.getElementById('daily-message-form');
    const dailyResetBtn = document.getElementById('daily-message-reset');
    const dailyList = document.getElementById('daily-messages-list');
    const metricCheckboxes = [
      { id:'metric-attended', key:'attended' },
      { id:'metric-absent', key:'absent' },
      { id:'metric-booked', key:'booked' },
      { id:'metric-utilization', key:'utilization' },
      { id:'metric-revenue', key:'revenue' }
    ];
    if (sEl && eEl){
      sEl.value = range.start;
      eEl.value = range.end;
      sEl.addEventListener('change',()=>this.fetchAttendanceData());
      eEl.addEventListener('change',()=>this.fetchAttendanceData());
    }
    if (periodEl){
      periodEl.addEventListener('change',()=>{
        this.state.selectedPeriod = periodEl.value;
        this.renderAttendanceDashboardFromCache();
        if (this.state.attendanceData) this.updateCapacityGauge();
      });
    }
    if (classFilter){
      classFilter.addEventListener('change',()=>{
        this.state.selectedClassType = classFilter.value;
        this.renderAttendanceDashboardFromCache();
        if (this.state.attendanceData) this.updateCapacityGauge();
      });
    }
    if (instructorFilter){
      instructorFilter.addEventListener('change',()=>{
        this.state.selectedInstructor = instructorFilter.value;
        this.renderAttendanceDashboardFromCache();
        if (this.state.attendanceData) this.updateCapacityGauge();
      });
    }
    metricCheckboxes.forEach(meta=>{
      const el = document.getElementById(meta.id);
      if (!el) return;
      el.addEventListener('change',()=>{
        if (el.checked){ this.state.selectedMetrics.add(meta.key); }
        else this.state.selectedMetrics.delete(meta.key);
        this.renderAttendanceDashboardFromCache();
      });
    });
    if (exportBtn){
      exportBtn.onclick = () => this.exportCapacityReport();
    }
    this.setupTicketPrice();

    if (dailyForm){
      dailyForm.addEventListener('submit', (e)=>this.submitDailyMessage(e));
    }
    if (dailyResetBtn){
      dailyResetBtn.addEventListener('click', ()=>this.resetDailyMessageForm());
    }
    if (dailyList){
      dailyList.addEventListener('click', (e)=>this.handleDailyMessageListClick(e));
    }

    this.setupDailyMessageForm();
    this.resetDailyMessageForm();
    document.getElementById('feedback-reel-enabled').addEventListener('change', () => this.saveFeedbackReel());
    this.setupReelEditor();
    this.setupBannerEditor();

    const subscriptionFilter = document.getElementById('subscription-filter');
    const userSearchInput = document.getElementById('user-search');
    const refreshUsersBtn = document.getElementById('refresh-users-btn');
    if (subscriptionFilter){
      subscriptionFilter.addEventListener('change', ()=> this.listenSubscriptionUsers());
    }
    if (userSearchInput){
      // Search filters in memory; only the filter dropdown reopens the Firestore listener.
      userSearchInput.addEventListener('input', ()=> this.applySubscriptionSearch());
    }
    if (refreshUsersBtn){
      refreshUsersBtn.onclick = () => this.listenSubscriptionUsers();
    }

    this.auth.onAuthStateChanged(async (user) => {
      if (user) {
        const token = await user.getIdTokenResult();
        if (token.claims && token.claims.admin) {
          document.getElementById('login-screen').classList.add('hidden');
          document.getElementById('admin-panel').classList.remove('hidden');
          this.listenFeedbackReel();
          this.listenReels();
          this.listenBanner();
          this.listenTicketPrice();
          try {
            await this.loadWeeklyScheduleTemplate();
            this.listenWeeklyClasses();
            // Only start report reads on login if the Reportes tab is already visible (e.g. #reportes).
            if (this.isAttendancePanelVisible?.()) this.startAttendancePolling();
            this.listenRecentNotifications();
            this.listenDailyMessages();
            this.listenSubscriptionUsers();
          } catch(e){
            this.showToast({ title:'Error al iniciar', message:e.message, variant:'error' });
          }
        } else {
          this.logout();
          this.showToast({ title:'Acceso denegado', message:'Tu cuenta no tiene rol de admin', variant:'error' });
        }
      } else {
        document.getElementById('login-screen').classList.remove('hidden');
        document.getElementById('admin-panel').classList.add('hidden');
        void this.ensureRecaptchaInitialized();
        this.stopFeedbackReel();
        this.stopReels();
        this.stopBanner();
        this.stopTicketPrice();
        this.teardownBookingsListeners();
        if (this.state.unsubClasses) this.state.unsubClasses();
        this.state.weeklyClassesReady = false;
        this.stopAttendancePolling();
        this.stopTodayAttendance();
        if (this.state.unsubRecentNotifs) this.state.unsubRecentNotifs();
        if (this.state.unsubDailyMessages) this.state.unsubDailyMessages();
        this.state.unsubDailyMessages = null;
        if (this.state.unsubSubscriptionUsers){ this.state.unsubSubscriptionUsers(); this.state.unsubSubscriptionUsers = null; }
        this.state.subscriptionAllUsers = [];
        this.state.subscriptionUsers = [];
        this.renderSubscriptionUsers();
        this.state.recentNotifications = [];
        this.renderRecentNotifications();
        this.state.dailyMessages = [];
        this.renderDailyMessages();
        this.resetDailyMessageForm();
        this.stopCurrentTimeTicker();
      }
    });

    lucide.createIcons();
  },

  async loadWeeklyScheduleTemplate(){
    const snap = await this.db.collection('schedule_template').get();
    if (snap.empty) throw new Error('No existe la plantilla de horario.');
    this.state.weeklySchedule = {};
    snap.forEach(doc => { this.state.weeklySchedule[doc.id] = doc.data().classes || []; });
  },

  // ---- AUTH ----
  // Loads Firebase's supported initializeRecaptchaConfig(auth) API so Audit and Enforce modes send assessments.
  ensureRecaptchaInitialized(loadModularAuth) {
    if (!this.auth) return Promise.resolve();
    if (this._recaptchaInitPromise) return this._recaptchaInitPromise;
    const loadSdk = typeof loadModularAuth === 'function'
      ? loadModularAuth
      : (url) => import(url);
    this._recaptchaInitPromise = Promise.resolve()
      .then(() => loadSdk('https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js'))
      .then((mod) => (typeof mod?.initializeRecaptchaConfig === 'function'
        ? mod.initializeRecaptchaConfig(this.auth)
        : undefined))
      .catch((err) => {
        this._recaptchaInitPromise = null;
        console.warn('reCAPTCHA Enterprise init skipped:', err?.code || err?.message || err);
      });
    return this._recaptchaInitPromise;
  },
  isRetryableRecaptchaError(code) {
    return (
      code === 'auth/internal-error' ||
      code === 'auth/captcha-check-failed' ||
      code === 'auth/missing-recaptcha-token' ||
      code === 'auth/invalid-recaptcha-token' ||
      code === 'auth/invalid-recaptcha-action' ||
      code === 'auth/invalid-recaptcha-client-type' ||
      code === 'auth/invalid-recaptcha-version' ||
      code === 'auth/recaptcha-not-enabled'
    );
  },
  formatAuthError(err) {
    const code = err && err.code;
    if (code === 'auth/internal-error') {
      return 'No se pudo cargar la verificación de seguridad (reCAPTCHA). Revisa tu conexión o desactiva bloqueadores de anuncios e intenta de nuevo.';
    }
    if (this.isRetryableRecaptchaError(code)) {
      return 'No se pudo completar la verificación de seguridad. Desactiva bloqueadores de anuncios o recarga la página e intenta de nuevo.';
    }
    if (code === 'auth/too-many-requests') {
      return 'Demasiados intentos. Espera unos minutos antes de volver a intentarlo.';
    }
    if (code === 'auth/network-request-failed') {
      return 'Error de conexión. Revisa tu internet e intenta de nuevo.';
    }
    return 'Error: ' + ((err && err.message) || 'No se pudo iniciar sesión.');
  },
  async login() {
    const email = document.getElementById('email-input').value.trim();
    const pass  = document.getElementById('password-input').value;
    const errEl = document.getElementById('error-message');
    errEl.classList.add('hidden');

    if (!email || !pass) {
      errEl.textContent = 'Ingresa correo y contraseña.';
      errEl.classList.remove('hidden');
      return;
    }

    // Ensure reCAPTCHA Enterprise config is initialized before signing in (required for Audit mode assessments).
    await this.ensureRecaptchaInitialized();

    // Bot protection is enforced server-side by Firebase Identity Platform (reCAPTCHA Enterprise).
    try {
      await this.auth.signInWithEmailAndPassword(email, pass);
    } catch (err) {
      if (this.isRetryableRecaptchaError(err && err.code)) {
        this._recaptchaInitPromise = null;
      }
      errEl.textContent = this.formatAuthError(err);
      errEl.classList.remove('hidden');
    }
  },
  logout(){
    this.stopCurrentTimeTicker();
    this.auth.signOut();
    this.showToast({ title:'Sesión cerrada' });
  },
});
