// scripts/member/auth.js
// Sign-in gate and the login/registration screen.
// Creates the profile on first sign-in and switches between auth and app views.
// RELEVANT FILES: scripts/member/main.js, scripts/member/listeners.js, scripts/member/push.js

// Listens for sign-in/sign-out. Started by main.js after Firestore persistence is on.
function startAuthGate(){
  auth.onAuthStateChanged(async user => {
    loadingSpinner.classList.remove('hidden');
    if (user) {
      state.currentUser = user;
      authContainer.style.display = 'none';
      appContainer.style.display = 'flex';
      document.querySelector?.('.skip-link')?.setAttribute('href', '#main-content');

      // Bootstrap profile in the background so startup does not block on users/{uid}.get().
      const profileReady = (async () => {
        const userRef = db.collection('users').doc(user.uid);
        const docSnap = await userRef.get();
        if (state.currentUser?.uid !== user.uid) return null;
        const existingData = docSnap.exists ? (docSnap.data() || {}) : {};
        const changedSlices = applyUserData(existingData);
        if (Array.isArray(changedSlices)) changedSlices.forEach(scheduleRenderFor);
        else if (changedSlices) scheduleRender();

        if (!docSnap.exists){
          try{
            await userRef.set({
              email: user.email,
              displayName: user.displayName || '',
              photoURL: user.photoURL || '',
              subscriptionType: 'monthly',
              createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
          }catch(e){
            console.error('Error creando perfil:', e);
            alert('Hubo un problema al configurar tu perfil. Intenta de nuevo.');
            auth.signOut();
            return null;
          }
        }
        return existingData;
      })();
      state.profileReady = profileReady;

      // Chain push setup after profile bootstrap so new accounts never write fcmTokens before doc creation.
      void profileReady.then(existingData => {
        if (!existingData || state.currentUser?.uid !== user.uid) return;
        const loadPush = typeof ensureFreshFcmToken === 'function'
          ? Promise.resolve()
          : (typeof ensurePushChunk === 'function' ? ensurePushChunk() : Promise.resolve());
        return loadPush.then(() => {
          if (state.currentUser?.uid !== user.uid || typeof ensureFreshFcmToken !== 'function') return;
          return ensureFreshFcmToken(user.uid, existingData?.fcmTokens).then(() => {
            if (state.currentUser?.uid === user.uid && state.currentScreen === 'profile') scheduleRender();
          });
        });
      }).catch(e => console.warn('FCM token refresh failed:', e?.message||e));
      // También al volver a la pestaña (una vez)
      document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState === 'visible' && auth.currentUser) {
          try {
            const existingData = await profileReady;
            if (!existingData || state.currentUser?.uid !== user.uid) return;
            if (typeof ensureFreshFcmToken !== 'function' && typeof ensurePushChunk === 'function') {
              await ensurePushChunk();
            }
            if (state.currentUser?.uid === user.uid && typeof ensureFreshFcmToken === 'function') {
              await ensureFreshFcmToken(auth.currentUser.uid);
            }
          } catch {}
        }
      }, { once:true });
      if (!resumeRefreshHandlersAttached) {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') refreshAgendaListenersOnResume();
        });
        window.addEventListener('pageshow', () => refreshAgendaListenersOnResume());
        window.addEventListener('focus', () => refreshAgendaListenersOnResume());
        resumeRefreshHandlersAttached = true;
      }

      if (AGENDA_SCREENS.includes(state.currentScreen)) {
        lastAgendaResumeRefreshAt = Date.now();
        attachAgendaListeners();
      }
      scheduleRender();
    } else {
      state.currentUser = null;
      state.profileReady = null;
      detachListeners();
      appContainer.style.display = 'none';
      authContainer.style.display = 'flex';
      document.querySelector?.('.skip-link')?.setAttribute('href', '#auth-container');
      renderAuthScreen();
    }
    loadingSpinner.classList.add('hidden');
    // Start the five-second announcement only after the signed-in app is visible.
    if (user) {
      if (window.madnessFeedback) {
        window.madnessFeedback.setReady(true);
      } else if (typeof ensureFeedbackChunk === 'function') {
        const signedInUid = user.uid;
        void ensureFeedbackChunk()
          .then(() => {
            if (state.currentUser?.uid === signedInUid) window.madnessFeedback?.setReady(true);
          })
          .catch(e => console.warn('Feedback reel chunk failed:', e?.message || e));
      }
    } else {
      window.madnessFeedback?.setReady(false);
    }
    window.madnessBanner?.setReady(Boolean(user));
  });
}

// ---- Auth gate

// ---- UI (auth / render / acciones) — *tu lógica original con mínimos cambios* ----
// Bot protection is enforced server-side by Firebase Identity Platform (reCAPTCHA Enterprise).
function renderAuthScreen(isLogin=true){
  authContainer.innerHTML = `
    <div class="auth-panel w-full max-w-md mx-auto">
      <img class="auth-mark" src="./images/icon-192x192.png" alt="" width="64" height="64">
      <h1 class="text-4xl font-bold text-white mb-2 heading-display">Madness - Reserva de clases</h1>
      <p class="text-zinc-400 mb-8">${isLogin ? 'Inicia sesión para continuar' : 'Crea una cuenta para empezar'}</p>
      <div class="space-y-4">
        <label class="field-label" for="email-input">Correo electrónico</label>
        <input autocomplete="email" inputmode="email" type="email" id="email-input" placeholder="Correo electrónico" class="w-full bg-zinc-800 text-white p-3 rounded-md border border-zinc-700 focus:ring-2 focus:ring-indigo-500 focus:outline-none">
        <label class="field-label" for="password-input">Contraseña</label>
        <input autocomplete="${isLogin ? 'current-password' : 'new-password'}" type="password" id="password-input" placeholder="Contraseña" class="w-full bg-zinc-800 text-white p-3 rounded-md border border-zinc-700 focus:ring-2 focus:ring-indigo-500 focus:outline-none">
      </div>
      <button id="auth-button" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-3 rounded-md mt-6">${isLogin ? 'Iniciar Sesión' : 'Registrarse'}</button>
      <p id="auth-error" role="alert" aria-atomic="true" class="text-rose-400 text-sm text-center mt-4 hidden"></p>
      <p class="text-center text-zinc-400 mt-6">
        ${isLogin ? '¿No tienes cuenta?' : '¿Ya tienes cuenta?'}
        <button type="button" id="auth-toggle" class="font-semibold text-indigo-400 hover:underline bg-transparent border-0 p-0 cursor-pointer">${isLogin ? 'Regístrate' : 'Inicia Sesión'}</button>
      </p>
    </div>`;

  const authButton = document.getElementById('auth-button');
  authButton.onclick = () => app.handleAuth(isLogin);
  document.getElementById('auth-toggle').onclick = (e)=>{ e.preventDefault(); renderAuthScreen(!isLogin); };
  if (typeof ensureAuthRecaptchaReady === 'function') {
    void ensureAuthRecaptchaReady();
  }
  lucide.createIcons({ root: authContainer });
}
