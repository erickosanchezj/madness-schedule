// scripts/admin/holiday-schedule.js
// Connects the holiday schedule form to the admin-only Cloud Function.
// Lets staff set a repeating holiday timetable without creating classes one by one.
// RELEVANT FILES: scripts/admin/views/week.js, scripts/admin/init.js, functions/src/holidaySchedule.js

Object.assign(AdminPanel, {
  setupHolidaySchedule(){
    const form = document.getElementById('holiday-form');
    const rows = document.getElementById('holiday-classes');
    document.getElementById('holiday-add-class').onclick = () => {
      const row = document.createElement('div');
      row.className = 'p-4 bg-zinc-900 rounded-lg space-y-3';
      row.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label class="text-sm">Día <select name="weekday" class="w-full bg-zinc-700 p-2 rounded mt-1"><option value="1">Lunes</option><option value="2">Martes</option><option value="3">Miércoles</option><option value="4">Jueves</option><option value="5">Viernes</option><option value="6">Sábado</option><option value="0">Domingo</option></select></label>
          <label class="text-sm">Hora <input name="time" type="time" required class="w-full bg-zinc-700 p-2 rounded mt-1"></label>
          <label class="text-sm">Clase <input name="name" required maxlength="100" class="w-full bg-zinc-700 p-2 rounded mt-1"></label>
          <label class="text-sm">Instructor <input name="instructor" maxlength="100" class="w-full bg-zinc-700 p-2 rounded mt-1"></label>
          <label class="text-sm">Capacidad <input name="capacity" type="number" value="15" min="1" max="30" required class="w-full bg-zinc-700 p-2 rounded mt-1"></label>
          <label class="text-sm">Duración (minutos) <input name="duration" type="number" value="60" min="30" max="960" required class="w-full bg-zinc-700 p-2 rounded mt-1"></label>
        </div>
        <button type="button" class="text-rose-400">Quitar clase</button>`;
      row.querySelector('button').onclick = () => row.remove();
      rows.appendChild(row);
    };
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const start = document.getElementById('holiday-start').value;
      const end = document.getElementById('holiday-end').value;
      const removeExisting = document.getElementById('holiday-delete-existing').checked;
      const classes = [...rows.children].map(row => ({
        weekday: Number(row.querySelector('[name="weekday"]').value),
        time: row.querySelector('[name="time"]').value,
        name: row.querySelector('[name="name"]').value.trim(),
        instructor: row.querySelector('[name="instructor"]').value.trim(),
        capacity: Number(row.querySelector('[name="capacity"]').value),
        duration: Number(row.querySelector('[name="duration"]').value)
      }));
      const message = document.getElementById('holiday-message').value.trim();
      const action = removeExisting
        ? 'Se eliminarán las clases existentes del periodo, sus reservas y listas de espera. No se enviarán avisos individuales.'
        : 'Se conservarán las clases existentes; los horarios ocupados no se duplicarán.';
      const setup = classes.length ? `${classes.length} clases semanales configuradas.` : 'No hay clases nuevas: todos los días del periodo quedarán sin horario habitual.';
      if (!window.confirm(`${action}\n${setup}\n\n¿Guardar el horario del ${start} al ${end}?`)) return;
      const button = document.getElementById('holiday-submit');
      const status = document.getElementById('holiday-status');
      button.disabled = true;
      status.textContent = 'Guardando horario…';
      try {
        const result = await this.functions.httpsCallable('saveHolidaySchedule')({ start, end, classes, message, removeExisting });
        const { created, removed, cancelled } = result.data;
        status.textContent = `Listo: ${created} clases creadas, ${removed} eliminadas y ${cancelled} reservas canceladas.`;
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
