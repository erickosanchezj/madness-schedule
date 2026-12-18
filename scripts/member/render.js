// scripts/member/render.js
// Draws the current screen into #main-content and wires per-screen controls.
// Single entry point for re-rendering after any state change.
// RELEVANT FILES: scripts/member/state.js, scripts/member/screens/agenda.js, scripts/member/modal.js

function getLazyScreenLoadingHTML(screen){
  if (typeof skeletonLoaders === 'undefined') return '';
  if (screen === 'history') return `<div class="history-screen screen-layout p-6 space-y-6">${skeletonLoaders.bookingCard()}</div>`;
  return `<div class="screen-layout p-6 space-y-6">${skeletonLoaders.classCard()}</div>`;
}

// Render principal
function render(){
  const screen = state.currentScreen;
  const showBrandDock = ['agenda', 'history', 'profile'].includes(screen);
  document.getElementById('agenda-background').hidden = !showBrandDock;
  let content = '';
  if (screen === 'agenda') {
    content = getAgendaScreenHTML();
  } else if (screen === 'history') {
    if (typeof getHistoryScreenHTML === 'function') content = getHistoryScreenHTML();
    else { content = getLazyScreenLoadingHTML(screen); if (typeof requestScreenChunk === 'function') void requestScreenChunk('history'); }
  } else if (screen === 'profile') {
    if (typeof getProfileScreenHTML === 'function') content = getProfileScreenHTML();
    else { content = getLazyScreenLoadingHTML(screen); if (typeof requestScreenChunk === 'function') void requestScreenChunk('profile'); }
  } else if (screen === 'classDetails') {
    if (typeof getClassDetailsScreenHTML === 'function') content = getClassDetailsScreenHTML(state.selectedClassId);
    else { content = getLazyScreenLoadingHTML(screen); if (typeof requestScreenChunk === 'function') void requestScreenChunk('classDetails'); }
  }
  // Keep the shared status node alive when replacing a screen's markup.
  if (mainContent.contains(toastEl)) document.body.append(toastEl);
  mainContent.classList.toggle('has-class-details', screen === 'classDetails');
  const replaceMarkup = () => {
    mainContent.innerHTML = `<div class="max-w-md mx-auto">${content}</div>`;
    mainContent.querySelector('.class-detail-feedback')?.append(toastEl);
    lucide.createIcons({ root: mainContent });
    syncBookingActionButtons();
  };
  if (typeof window !== 'undefined' && window.madnessA11y?.withPreservedFocus) {
    window.madnessA11y.withPreservedFocus(mainContent, replaceMarkup, { fallback: mainContent });
  } else {
    replaceMarkup();
  }
  updateNavButtons();

  const btn = document.getElementById('enablePush');
  if (btn){
    btn.onclick = async () => {
      try{
        const user = firebase.auth().currentUser;
        if (!user) return showToast('Inicia sesión primero', 'error');
        btn.disabled = true;
        if (typeof ensurePushPermissionAndToken !== 'function' && typeof ensurePushChunk === 'function') {
          await ensurePushChunk();
        }
        if (typeof isPushSupported !== 'function' || !isPushSupported()) {
          return showToast('Este navegador no soporta notificaciones push.', 'error');
        }
        await ensurePushPermissionAndToken(user);
        showToast('Notificaciones activadas ✅', 'success');
        scheduleRender();
      }catch(e){
        console.error('Enable push failed:', e);
        showToast(e.message || 'No se pudo activar notificaciones', 'error');
      }finally{
        btn.disabled = false;
      }
    };
  }

  const tpToggle = document.getElementById('totalpass-toggle');
  if (tpToggle){
    tpToggle.onchange = async e => {
      const checked = e.target.checked;
      const uid = state.currentUser?.uid;
      try{
        // Wait for first-time user doc creation so merge write runs as an allowed update.
        if (state.profileReady && uid) {
          const profile = await state.profileReady;
          if (!profile || state.currentUser?.uid !== uid) throw new Error('Perfil no disponible');
        }
        await db.collection('users').doc(uid).set({ totalPass: checked }, { merge: true });
        state.isTotalPass = checked;
        showToast('Preferencia guardada', 'success');
      }catch(err){
        showToast('No se pudo guardar', 'error');
        e.target.checked = !checked;
      }
    };
  }
}
