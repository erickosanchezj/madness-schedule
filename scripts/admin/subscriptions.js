// scripts/admin/subscriptions.js
// Members table: one live Firestore listener per filter, in-memory search and row rendering.
// Staff track monthly payments and TotalPass approvals; row buttons call subscription-actions.js.
// RELEVANT FILES: scripts/admin/subscription-actions.js, scripts/admin/views/reports.js, scripts/admin/users.js

Object.assign(AdminPanel, {

  // Opens one live listener for the selected filter.
  // Typing in the search box does NOT call this; see applySubscriptionSearch().
  listenSubscriptionUsers(){
    const filterEl = document.getElementById('subscription-filter');
    const loadingEl = document.getElementById('subscription-loading');
    const tbody = document.getElementById('subscription-users-list');
    const filter = filterEl?.value || 'all';

    if (loadingEl) loadingEl.classList.remove('hidden');
    if (tbody) tbody.innerHTML = '';

    if (this.state.unsubSubscriptionUsers){
      // Close previous listener so we do not leak real-time subscriptions.
      try { this.state.unsubSubscriptionUsers(); } catch(e) { console.error('No se pudo cerrar snapshot', e); }
    }

    let query = this.db.collection('users');

    if (filter === 'monthly') {
      query = query.where('subscriptionType','==','monthly');
    } else if (filter === 'monthly-unpaid') {
      query = query.where('subscriptionType','==','monthly')
        .where('subscriptionStatus','==','unpaid');
    } else if (filter === 'totalpass-pending') {
      query = query.where('totalPass','==',true).where('totalPassVerified','==',false);
    } else if (filter === 'unpaid') {
      query = query.where('subscriptionStatus','==','unpaid');
    } else if (filter === 'blacklisted') {
      query = query.where('blacklisted','==',true);
    }

    this.state.unsubSubscriptionUsers = query.onSnapshot(snapshot => {
      this.state.subscriptionAllUsers = snapshot.docs.map(doc => ({ id:doc.id, ...doc.data() }));
      this.applySubscriptionSearch();
    }, err => {
      console.error('Error escuchando usuarios', err);
      if (loadingEl) loadingEl.classList.add('hidden');
      this.showToast({ title:'Error', message:err.message, variant:'error' });
    });
  },

  // Filters the users we already have in memory, so typing costs no Firestore reads.
  // normalizeStr drops accents, so "valeria" also finds "Valéria".
  applySubscriptionSearch(){
    const term = this.normalizeStr(document.getElementById('user-search')?.value || '');
    this.state.subscriptionUsers = this.state.subscriptionAllUsers.filter(user => !term
      || this.normalizeStr(user.displayName || '').includes(term)
      || this.normalizeStr(user.email || '').includes(term));
    this.renderSubscriptionUsers();
  },

  // Converts a Firestore Timestamp, Date, or date string into a valid Date or null.
  parseFirestoreDate(raw){
    if (raw?.toDate) return raw.toDate();
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
    if (!raw) return null;
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  },

  // Escapes HTML attribute characters so quotes in names or IDs never break markup.
  escapeAttr(value = ''){
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  },

  renderSubscriptionUsers(){
    const tbody = document.getElementById('subscription-users-list');
    const loading = document.getElementById('subscription-loading');
    if (!tbody) return;

    if (loading) loading.classList.add('hidden');

    const updateBody = () => {
      if (!this.state.subscriptionUsers.length){
        // Search only looks inside the selected filter, so point staff to "Todos" when it is narrowed.
        const filtered = (document.getElementById('subscription-filter')?.value || 'all') !== 'all';
        const hint = filtered ? ' con este filtro. Elige "Todos los usuarios" para buscar a todos.' : '';
        tbody.innerHTML = `<tr role="row"><td role="cell" colspan="6" class="p-4 text-center text-zinc-400">No se encontraron usuarios${hint}</td></tr>`;
        return;
      }

      tbody.innerHTML = this.state.subscriptionUsers.map(user => {
      const subscriptionType = user.subscriptionType || 'dropin';
      const totalPassSelfMarked = user.totalPass === true;
      const totalPassVerified = user.totalPassVerified === true;
      const subscriptionStatus = user.subscriptionStatus || 'unpaid';
      const paidDateObj = this.parseFirestoreDate(user.subscriptionPaidDate);
      const paidDate = paidDateObj ? this.fullDateFmt.format(paidDateObj) : 'Nunca';

      // Compute five-day grace details so admins can see who is still within the window.
      const graceUntil = this.parseFirestoreDate(user.subscriptionGraceUntil);
      const graceLabel = graceUntil ? this.dayShortFmt.format(graceUntil) : '';
      const graceActive = graceUntil ? graceUntil.getTime() > Date.now() : false;
      const safeGraceLabel = graceLabel ? DOMPurify.sanitize(graceLabel) : '';

      const rawName = (user.displayName || '').trim();
      const rawEmail = (user.email || '').trim();
      const safeName = DOMPurify.sanitize(rawName || 'Sin nombre');
      const safeEmail = DOMPurify.sanitize(rawEmail);
      const memberLabel = this.escapeAttr(DOMPurify.sanitize(rawName || rawEmail || 'Sin nombre'));
      const safeUserId = this.escapeAttr(user.id || '');

      let totalPassDisplay = 'No';
      let totalPassClass = 'text-zinc-400';
      if (totalPassVerified) {
        totalPassDisplay = '✓ Verificado';
        totalPassClass = 'text-green-400';
      } else if (totalPassSelfMarked) {
        totalPassDisplay = '⚠ Pendiente';
        totalPassClass = 'text-amber-400';
      }

      let statusDisplay = 'Desconocido';
      let statusClass = 'text-zinc-400';
      if (subscriptionType === 'totalpass') {
        statusDisplay = 'TotalPass';
        statusClass = 'text-purple-400';
      } else if (subscriptionStatus === 'paid') {
        statusDisplay = 'Pagado';
        statusClass = 'text-green-400';
      } else if (graceActive) {
        statusDisplay = safeGraceLabel
          ? `No pagado (gracia hasta ${safeGraceLabel})`
          : 'No pagado (periodo de gracia)';
        statusClass = 'text-amber-400';
      } else if (subscriptionStatus === 'grace_period') {
        statusDisplay = 'Periodo de gracia';
        statusClass = 'text-amber-400';
      } else if (subscriptionStatus === 'unpaid') {
        statusDisplay = 'No pagado';
        statusClass = 'text-rose-400';
      } else {
        // Unrecognized or non-string statuses fall back to a fixed label instead of raw HTML.
        statusDisplay = 'Desconocido';
        statusClass = 'text-zinc-400';
      }
      const safeStatusDisplay = this.escapeAttr(statusDisplay);

      let actions = '';

      const subscriptionTypeOptions = ['monthly','totalpass','dropin'].map(type => {
        const label = type === 'monthly'
          ? 'Mensual'
          : type === 'totalpass'
            ? 'TotalPass'
            : 'Por clase';
        const disabled = type === subscriptionType ? ' disabled' : '';
        return `<option value="${type}"${disabled}>${label}</option>`;
      }).join('');

      if (subscriptionType === 'monthly' && subscriptionStatus !== 'paid') {
        actions += `<button type="button" data-action="mark-paid" data-user-id="${safeUserId}" onclick="AdminPanel.markUserAsPaid(this.dataset.userId)" aria-label="Marcar como pagado a ${memberLabel}" class="bg-green-600 hover:bg-green-700 text-white text-xs py-1 px-3 rounded">Marcar como pagado</button>`;
      }

      if (totalPassSelfMarked && !totalPassVerified) {
        actions += `<button type="button" data-action="verify-totalpass" data-user-id="${safeUserId}" onclick="AdminPanel.verifyTotalPass(this.dataset.userId, true)" aria-label="Verificar TotalPass de ${memberLabel}" class="bg-blue-600 hover:bg-blue-700 text-white text-xs py-1 px-3 rounded">Verificar TotalPass</button>`;
        actions += `<button type="button" data-action="reject-totalpass" data-user-id="${safeUserId}" onclick="AdminPanel.verifyTotalPass(this.dataset.userId, false)" aria-label="Rechazar TotalPass de ${memberLabel}" class="bg-rose-600 hover:bg-rose-700 text-white text-xs py-1 px-3 rounded">Rechazar</button>`;
      }

      actions += `
        <div data-subscription-group class="inline-flex flex-wrap items-center gap-2 max-w-full">
          <label class="sr-only" for="subscription-type-${safeUserId}">Tipo de suscripción para ${memberLabel}</label>
          <select id="subscription-type-${safeUserId}" data-subscription-select="${safeUserId}" onchange="AdminPanel.onSubscriptionTypeChange(this)" class="bg-zinc-700 hover:bg-zinc-600 text-white text-xs py-1 px-2 rounded max-w-full">
            <option value="" selected disabled>Cambiar tipo</option>
            ${subscriptionTypeOptions}
          </select>
          <button type="button" data-subscription-apply="${safeUserId}" onclick="AdminPanel.applySubscriptionType(this.dataset.subscriptionApply, this)" aria-label="Aplicar tipo de suscripción para ${memberLabel}" disabled class="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs py-1 px-3 rounded">Aplicar</button>
        </div>`;

      const typeBadge = subscriptionType === 'monthly'
        ? 'bg-blue-600'
        : subscriptionType === 'totalpass'
          ? 'bg-purple-600'
          : 'bg-zinc-600';

      const typeLabel = subscriptionType === 'monthly'
        ? 'Mensual'
        : subscriptionType === 'totalpass'
          ? 'TotalPass'
          : 'Por clase';

      return `
        <tr role="row">
          <th scope="row" role="rowheader" class="p-3 text-left font-normal">
            <button type="button" data-action="open-member" data-user-id="${safeUserId}" onclick="AdminPanel.openMemberCard(this.dataset.userId)" class="admin-member-link font-medium text-left">${safeName}</button>${user.blacklisted ? ' <span class="admin-blocked-badge">Bloqueado</span>' : ''}
            <div class="text-xs text-zinc-400">${safeEmail}</div>
          </th>
          <td role="cell" class="p-3">
            <span class="px-2 py-1 rounded text-xs ${typeBadge}">${typeLabel}</span>
          </td>
          <td role="cell" class="p-3 ${totalPassClass}">${totalPassDisplay}</td>
          <td role="cell" class="p-3 ${statusClass}">${safeStatusDisplay}</td>
          <td role="cell" class="p-3 text-zinc-400">${paidDate}</td>
          <td role="cell" class="p-3"><div class="flex flex-wrap items-center gap-2">${actions}</div></td>
        </tr>
      `;
      }).join('');
    };

    if (typeof window !== 'undefined' && window.madnessA11y?.withPreservedFocus) {
      window.madnessA11y.withPreservedFocus(tbody, updateBody, {
        fallback: (root, descriptor) => {
          const uid = descriptor?.userId;
          if (uid && typeof root?.querySelector === 'function') {
            const safeUid = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(uid)
              : String(uid).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
            const rowControl = root.querySelector(`[data-subscription-select="${safeUid}"]`)
              || root.querySelector(`[data-user-id="${safeUid}"]:not(:disabled)`);
            if (rowControl) return rowControl;
          }
          return root?.querySelector?.('button:not(:disabled), select:not(:disabled)')
            || document.getElementById('user-search')
            || document.getElementById('subscription-filter');
        }
      });
    } else {
      updateBody();
    }

    lucide.createIcons({ attrs:{ 'aria-hidden':'true' } });
  },
});
