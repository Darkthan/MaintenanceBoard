(() => {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const field = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm';
  const button = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:opacity-40';
  const badges = ['bg-slate-100 text-slate-700', 'bg-blue-100 text-blue-800', 'bg-amber-100 text-amber-900', 'bg-red-100 text-red-800'];
  const statuses = { todo: 'À traiter', planned: 'Planifié', exception: 'Exception temporaire' };
  const pageSize = 25;
  const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
  let actions = [];
  let page = 1;
  const $ = id => document.getElementById(id);

  function option(value, label, selected = false) {
    return `<option value="${escape(value)}"${selected ? ' selected' : ''}>${escape(label)}</option>`;
  }

  function findingRow(item) {
    const cve = item.advisory
      ? `<a class="text-blue-700 underline" href="${escape(item.advisory)}" target="_blank" rel="noopener noreferrer">${escape(item.cve)}</a>`
      : escape(item.cve);
    return `<tr class="border-t border-slate-100">
      <td class="p-2">${cve}${item.kev ? ' · KEV' : ''}</td>
      <td class="p-2">${escape(item.host)}<br><span class="text-slate-500">${escape([item.site, item.vlan, item.os].filter(Boolean).join(' · '))}</span></td>
      <td class="p-2">${escape(item.software)} ${escape(item.version)}</td>
      <td class="p-2 whitespace-nowrap">${item.cvss ?? '—'}</td>
      <td class="p-2 whitespace-nowrap">${item.epss === undefined ? '—' : (item.epss * 100).toLocaleString('fr-FR', { maximumFractionDigits: 2 }) + ' %'}</td>
    </tr>`;
  }

  function card(action, findings) {
    const first = findings[0];
    const title = action.patch?.id || `${first.cve} · ${first.software}`;
    const cves = new Set(findings.map(item => item.cve)).size;
    const hosts = new Set(findings.map(item => item.agentId)).size;
    const status = statuses[action.status];
    return `<details class="rounded-xl border border-slate-200 bg-white">
      <summary class="cursor-pointer rounded-xl px-4 py-3">
        <strong class="mr-2 text-slate-900">${escape(title)}</strong>
        <span class="mr-2 rounded-full px-2 py-1 text-xs font-semibold capitalize ${badges[action.rank]}">${escape(action.priority)}</span>
        <span class="text-sm text-slate-600">${hosts} équipement(s) · ${cves} CVE · ${status}</span>
        <div class="mt-1 text-sm text-slate-600">${escape(action.patch?.target || 'Correctif à vérifier')} · ${escape(action.reason)}</div>
      </summary>
      <div class="border-t p-4">
        ${action.patch ? `<a href="${escape(action.patch.url)}" target="_blank" rel="noopener noreferrer" class="text-blue-700 underline">Consulter le correctif</a>` : ''}
        <form data-action="${action.key}" class="my-3 flex flex-wrap items-end gap-2">
          <label class="text-sm">Suivi<select name="status" class="${field}">${Object.entries(statuses).map(([key, text]) => option(key, text, key === action.status)).join('')}</select></label>
          <label class="text-sm">Fin d’exception<input name="until" type="datetime-local" class="${field}" ${action.status !== 'exception' ? 'disabled' : ''}></label>
          <button type="submit" class="${button}">Enregistrer</button>
          ${action.until ? `<span class="text-sm">Jusqu’au ${escape(dateFormat.format(new Date(action.until)))}</span>` : ''}
        </form>
        <div class="overflow-x-auto"><table class="w-full text-left text-sm">
          <thead class="bg-slate-50"><tr><th class="p-2">CVE</th><th class="p-2">Équipement</th><th class="p-2">Logiciel</th><th class="p-2">CVSS</th><th class="p-2">EPSS</th></tr></thead>
          <tbody>${findings.map(findingRow).join('')}</tbody>
        </table></div>
      </div>
    </details>`;
  }

  function render() {
    const query = $('vuln-search').value.trim().toLowerCase();
    const priority = $('vuln-priority').value;
    const correction = $('vuln-fix').value;
    const filtered = [];
    for (const action of actions) {
      if (priority && action.priority !== priority) continue;
      if (correction && Boolean(action.patch) !== (correction === 'available')) continue;
      if ($('vuln-status').value && $('vuln-status').value !== action.status) continue;
      const findings = action.findings.filter(item => {
        for (const key of ['site', 'vlan', 'os']) {
          const value = $(`vuln-${key}`).value;
          if (value && value !== item[key]) return false;
        }
        return !query || [item.cve, item.host, item.software, action.patch?.id].some(value => value?.toLowerCase().includes(query));
      });
      if (findings.length) filtered.push({ action, findings });
    }
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    page = Math.min(page, pages);
    $('vuln-count').textContent = `${filtered.length} action(s) · Page ${page}/${pages}`;
    $('vuln-previous').disabled = page === 1;
    $('vuln-next').disabled = page === pages;
    $('vuln-results').innerHTML = filtered.slice((page - 1) * pageSize, page * pageSize)
      .map(({ action, findings }) => card(action, findings)).join('') || '<p class="text-slate-600">Aucun résultat pour ces filtres.</p>';
  }

  async function load() {
    const result = await api.post('/vulnerabilities/query');
    actions = result.actions;
    const captured = result.capturedAt && new Date(result.capturedAt);
    const stale = captured && Date.now() - captured.getTime() > 36 * 3600000;
    $('vuln-date').textContent = captured
      ? `Relevé du ${dateFormat.format(captured)}${stale ? ' · Données anciennes' : ''}`
      : 'Aucun relevé Wazuh importé.';
    for (const key of ['site', 'vlan', 'os']) {
      const select = $(`vuln-${key}`);
      const selected = select.value;
      const values = new Set(actions.flatMap(action => action.findings.map(item => item[key])).filter(Boolean));
      select.replaceChildren(select.options[0], ...[...values].sort().map(value => new Option(value, value)));
      if (values.has(selected)) select.value = selected;
    }
    render();
  }

  async function init() {
    const user = await requireLogin();
    const canAccess = ['ADMIN', 'TECH'].includes(user.role);
    $('app').innerHTML = getLayoutTemplate('Vulnérabilités', 'vulnerabilities') + (canAccess ? `
      <div class="mx-auto max-w-7xl space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div><h2 class="text-xl font-semibold text-slate-900">Correctifs à appliquer</h2><p id="vuln-date" class="text-sm text-slate-600"></p></div>
          <label class="${button} cursor-pointer focus-within:ring-2 focus-within:ring-blue-500">Importer un relevé<input id="vuln-file" class="sr-only" type="file" accept=".json,application/json"></label>
        </div>
        <div id="vuln-filters" class="grid gap-2 rounded-xl border bg-white p-3 sm:grid-cols-2 lg:grid-cols-4">
          <input id="vuln-search" class="${field}" type="search" aria-label="Rechercher" placeholder="CVE, KB, logiciel ou équipement">
          <select id="vuln-priority" class="${field}" aria-label="Priorité"><option value="">Toutes les priorités</option>
            ${['urgente', 'haute', 'normale', 'basse'].map(value => option(value, value.charAt(0).toUpperCase() + value.slice(1))).join('')}</select>
          <select id="vuln-fix" class="${field}" aria-label="Correctif"><option value="">Tous les correctifs</option><option value="available">Correctif disponible</option><option value="review">À vérifier</option></select>
          <select id="vuln-status" class="${field}" aria-label="Suivi"><option value="">Tous les suivis</option>${Object.entries(statuses).map(([key, value]) => option(key, value)).join('')}</select>
          <select id="vuln-site" class="${field}" aria-label="Site"><option value="">Tous les sites</option></select>
          <select id="vuln-vlan" class="${field}" aria-label="VLAN"><option value="">Tous les VLAN</option></select>
          <select id="vuln-os" class="${field}" aria-label="Système"><option value="">Tous les systèmes</option></select>
        </div>
        <p id="vuln-message" role="status" class="text-sm text-slate-700"></p>
        <div class="flex flex-wrap items-center justify-between gap-2"><p id="vuln-count" class="text-sm text-slate-600"></p>
          <div class="flex gap-2"><button id="vuln-previous" class="${button}">Précédent</button><button id="vuln-next" class="${button}">Suivant</button></div>
        </div>
        <div id="vuln-results" class="space-y-2"></div>
      </div>` : '<p>Accès réservé aux administrateurs et aux techniciens.</p>') + '</div></div></div>';
    renderNav('vulnerabilities');
    initUserNav(user);
    if (!canAccess) return;
    const message = text => { $('vuln-message').textContent = text; };
    $('vuln-filters').addEventListener('input', () => { page = 1; render(); });
    $('vuln-previous').onclick = () => { page--; render(); };
    $('vuln-next').onclick = () => { page++; render(); };
    $('vuln-file').onchange = async event => {
      const input = event.target;
      const file = input.files[0];
      if (!file) return;
      input.disabled = true;
      try {
        if (file.size > 10 * 1024 * 1024) throw new Error('Relevé trop volumineux (10 Mio maximum).');
        await api.post('/vulnerabilities/import', JSON.parse(await file.text()));
        await load();
        message('Relevé importé.');
      } catch (error) { message(error.message); }
      finally { input.value = ''; input.disabled = false; }
    };
    $('vuln-results').addEventListener('change', event => {
      if (event.target.name === 'status') event.target.form.elements.until.disabled = event.target.value !== 'exception';
    });
    $('vuln-results').addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.target;
      const status = form.elements.status.value;
      const until = form.elements.until.value;
      const expires = new Date(until);
      if (status === 'exception' && (!until || !(expires > new Date()))) {
        return message('Choisissez une date de fin à venir.');
      }
      const submit = form.querySelector('button');
      submit.disabled = true;
      try {
        await apiFetch('/vulnerabilities/actions/' + form.dataset.action, {
          method: 'PUT', body: JSON.stringify({ status, until: status === 'exception' ? expires.toISOString() : undefined })
        });
        await load();
        message('Suivi enregistré.');
      } catch (error) { message(error.message); }
      finally { submit.disabled = false; }
    });
    await load().catch(error => message(error.message));
  }

  init();
})();
