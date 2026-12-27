// scripts/admin/holiday-schedule.js
// Connects the holiday schedule form to the admin-only Cloud Function.
// Lets staff show a holiday message for a date range and optionally remove classes.
// RELEVANT FILES: scripts/admin/views/week.js, scripts/admin/init.js, functions/src/holidaySchedule.js

Object.assign(AdminPanel, {
  setupHolidaySchedule(){
    const form = document.getElementById('holiday-form');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const start = document.getElementById('holiday-start').value;
      const end = document.getElementById('holiday-end').value;
      const removeExisting = document.getElementById('holiday-delete-existing').checked;
      const message = document.getElementById('holiday-message').value.trim();
      if (!message) {
        document.getElementById('holiday-status').textContent = 'Escribe un mensaje para el horario.';
        return;
      }
      const action = removeExisting
        ? 'Se eliminarán las clases existentes del periodo, sus reservas y listas de espera. No se enviarán avisos individuales.'
        : 'Se conservarán las clases existentes.';
      const confirmed = await this.confirmDialog({
        title: 'Guardar aviso de días festivos',
        message: `${action} No se generarán clases del horario habitual del ${start} al ${end}.`,
        confirmLabel: 'Guardar aviso', danger: removeExisting
      });
      if (!confirmed) return;
      const button = document.getElementById('holiday-submit');
      const status = document.getElementById('holiday-status');
      button.disabled = true;
      status.textContent = 'Guardando horario…';
      try {
        const result = await this.functions.httpsCallable('saveHolidaySchedule')({ start, end, classes: [], message, removeExisting });
        const { removed, cancelled } = result.data;
        status.textContent = `Aviso guardado. ${removed} clases eliminadas y ${cancelled} reservas canceladas.`;
        // A refresh failure must not suggest the already committed save failed.
        try { await this.loadWeeklyScheduleTemplate(); }
        catch (error) { console.error('No se pudo actualizar la plantilla:', error); }
      } catch (error) {
        status.textContent = `No se guardó el horario: ${error.message}`;
      } finally {
        button.disabled = false;
      }
    });
  }
});
