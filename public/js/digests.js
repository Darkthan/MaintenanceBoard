(() => {
  const endpoint = '/settings/digests';
  const form = document.getElementById('digest-form');
  const title = document.getElementById('digest-form-title');
  const reset = document.getElementById('digest-reset');
  const list = document.getElementById('digest-list');
  const feedback = document.getElementById('digest-feedback');
  const recipient = document.getElementById('digest-recipient');
  const fields = form.elements;
  let editing;

  const dateFormat = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short'
  });
  const results = {
    sent: 'envoyé', failed: 'échec de l’envoi', smtp_missing: 'SMTP non configuré',
    recipient_missing: 'adresse indisponible', sending: 'envoi lancé'
  };

  function clearForm() {
    editing = undefined;
    form.reset();
    title.textContent = 'Nouveau résumé';
    reset.hidden = true;
  }

  function edit(schedule) {
    editing = schedule.id;
    fields.name.value = schedule.name;
    fields.cron.value = schedule.cron;
    fields.days.value = schedule.days;
    fields.enabled.checked = schedule.enabled;
    fields.sections.forEach(box => { box.checked = schedule.sections.split(',').includes(box.value); });
    title.textContent = 'Modifier le résumé';
    reset.hidden = false;
    fields.name.focus();
  }

  async function load() {
    try {
      const data = await api.get(endpoint);
      recipient.textContent = data.recipient
        ? 'Destinataire de vos résumés : ' + data.recipient
        : 'Ajoutez une adresse e-mail dans les paramètres de votre compte.';
      list.replaceChildren();
      if (!data.schedules.length) list.textContent = 'Aucun résumé programmé.';
      for (const schedule of data.schedules) {
        const card = document.createElement('article');
        card.className = 'rounded-xl border border-slate-200 bg-white p-4 space-y-2';
        const heading = document.createElement('h3');
        heading.className = 'font-semibold text-slate-800 break-words';
        heading.textContent = schedule.name + (schedule.enabled ? '' : ' (en pause)');
        const details = document.createElement('p');
        details.className = 'text-sm text-slate-600 break-words';
        const selected = Array.from(fields.sections)
          .filter(box => schedule.sections.split(',').includes(box.value))
          .map(box => box.labels[0].textContent.trim());
        details.textContent = [
          schedule.cron, schedule.days === 1 ? 'Jour de l’envoi' : '7 jours', selected.join(', ')
        ].join(' · ');
        const status = document.createElement('p');
        status.className = 'text-sm text-slate-600';
        status.textContent = schedule.lastRunAt
          ? dateFormat.format(new Date(schedule.lastRunAt)) + ' · ' + results[schedule.lastResult]
          : 'Aucun envoi lancé';
        const actions = document.createElement('div');
        actions.className = 'flex gap-4 text-sm';
        const editButton = document.createElement('button');
        editButton.className = 'text-blue-700';
        editButton.textContent = 'Modifier';
        editButton.onclick = () => edit(schedule);
        const deleteButton = document.createElement('button');
        deleteButton.className = 'text-red-700';
        deleteButton.textContent = 'Supprimer';
        deleteButton.onclick = async () => {
          if (!window.confirm('Supprimer ce résumé programmé ?')) return;
          deleteButton.disabled = true;
          try {
            await api.delete(endpoint + '/' + encodeURIComponent(schedule.id));
            if (editing === schedule.id) clearForm();
            feedback.textContent = 'Résumé supprimé.';
            await load();
          } catch (error) {
            feedback.textContent = error.message;
          } finally {
            deleteButton.disabled = false;
          }
        };
        actions.append(editButton, deleteButton);
        card.append(heading, details, status, actions);
        list.append(card);
      }
    } catch (error) {
      feedback.textContent = error.message;
    }
  }

  reset.addEventListener('click', clearForm);
  form.querySelectorAll('[data-digest-cron]').forEach(button => button.addEventListener('click', () => {
    fields.cron.value = button.dataset.digestCron;
    fields.days.value = button.dataset.digestDays;
  }));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const payload = {
      name: fields.name.value.trim(),
      cron: fields.cron.value.trim(),
      days: Number(fields.days.value),
      sections: new FormData(form).getAll('sections'),
      enabled: fields.enabled.checked
    };
    if (!payload.sections.length) {
      feedback.textContent = 'Sélectionnez au moins une rubrique.';
      return;
    }
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      if (editing) await api.patch(endpoint + '/' + encodeURIComponent(editing), payload);
      else await api.post(endpoint, payload);
      clearForm();
      feedback.textContent = 'Résumé enregistré.';
      await load();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });

  window.loadDigests = load;
})();
