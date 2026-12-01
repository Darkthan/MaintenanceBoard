const prisma = require('../lib/prisma');
const config = require('../config');
const { createSmtpTransporter } = require('../utils/mail');
const { isValidEmail } = require('../utils/loanReservationEmail');
const { buildInterventionAccessClauses } = require('../utils/interventionAccess');
const { parseCron, parisTime, parisMidnight, TIME_ZONE } = require('../utils/digestCron');

const SECTION_NAMES = {
  tasks: 'Tâches planifiées',
  tickets: 'Tickets en attente',
  reservations: 'Réservations'
};
const LIMIT = 100;
const shortDate = new Intl.DateTimeFormat('fr-FR', { timeZone: TIME_ZONE, dateStyle: 'short' });
const dateTime = new Intl.DateTimeFormat('fr-FR', { timeZone: TIME_ZONE, dateStyle: 'short', timeStyle: 'short' });

function digestRecipient(user) {
  return [user.contactEmail, user.email].map(email => email?.trim()).find(isValidEmail) || null;
}

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value).replace(/[&<>"']/g, character => entities[character]);
}

function renderDigestHtml(name, dateLabel, blocks, appUrl) {
  const sections = blocks.map(({ title, rows }) => `
    <tr><td style="padding:0 24px 20px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #dbe5f1;border-radius:12px">
        <tr><td style="background:#eff6ff;padding:12px 16px">
          <h2 style="margin:0;color:#1e3a8a;font-size:16px">${escapeHtml(title)}</h2>
        </td></tr>
        ${rows.map(row => `<tr><td style="padding:10px 16px;border-top:1px solid #e2e8f0;font-size:14px;line-height:1.5;overflow-wrap:anywhere">${escapeHtml(row)}</td></tr>`).join('')}
      </table>
    </td></tr>`).join('');

  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;background:#f1f5f9;color:#1e293b;font-family:Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #dbe5f1;border-radius:16px;text-align:left">
  <tr><td style="padding:24px;background:#172554;color:#ffffff;border-radius:15px 15px 0 0">
    <p style="margin:0 0 10px;color:#bfdbfe;font-size:13px;font-weight:bold">MaintenanceBoard</p>
    <h1 style="margin:0;font-size:24px;line-height:1.25;overflow-wrap:anywhere">${escapeHtml(name)}</h1>
    <p style="margin:8px 0 0;color:#dbeafe;font-size:14px">${escapeHtml(dateLabel)}</p>
  </td></tr>
  <tr><td height="20"></td></tr>
  ${sections}
  <tr><td style="padding:0 24px 24px">
    <a href="${escapeHtml(appUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;border-radius:8px;padding:12px 16px;text-decoration:none;font-size:14px;font-weight:bold">Ouvrir MaintenanceBoard</a>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
}

async function buildDigest(schedule, localTime) {
  const start = parisMidnight(localTime, 0);
  const end = parisMidnight(localTime, schedule.days);
  const inPeriod = { gte: start, lt: end };
  const dateLabel = schedule.days === 1 ? shortDate.format(start)
    : shortDate.formatRange(start, parisMidnight(localTime, schedule.days - 1));
  const sections = schedule.sections.split(',');
  const queries = {
    tasks: async () => (await prisma.todo.findMany({
      where: { OR: [
        { startAt: { lt: end }, dueAt: { gte: start } },
        { startAt: inPeriod, dueAt: null },
        { startAt: null, dueAt: inPeriod }
      ] },
      select: { title: true, done: true },
      orderBy: [{ startAt: 'asc' }, { dueAt: 'asc' }, { id: 'asc' }],
      take: LIMIT + 1
    })).map(task => task.title + (task.done ? ' (terminée)' : '')),
    tickets: async () => (await prisma.intervention.findMany({
      where: {
        source: 'PUBLIC', status: 'OPEN', archivedAt: null, mergedIntoId: null,
        AND: buildInterventionAccessClauses(schedule.user)
      },
      select: { title: true, room: { select: { name: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: LIMIT + 1
    })).map(ticket => ticket.title + (ticket.room ? ' — ' + ticket.room.name : '')),
    reservations: async () => (await prisma.loanReservation.findMany({
      where: {
        status: { in: ['APPROVED', 'PENDING'] }, startAt: { lt: end }, endAt: { gt: start },
        ...(schedule.user.role === 'TECH' ? { resourceId: { not: 'free-loan' } } : {})
      },
      select: {
        requesterName: true, status: true, startAt: true, endAt: true,
        requestedUnits: true, resource: { select: { name: true } }
      },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      take: LIMIT + 1
    })).map(loan => [
      loan.resource.name + ' × ' + loan.requestedUnits,
      loan.requesterName, dateTime.formatRange(loan.startAt, loan.endAt),
      loan.status === 'APPROVED' ? 'confirmée' : 'à valider'
    ].join(' — '))
  };

  const blocks = await Promise.all(sections.map(async key => {
    const rows = await queries[key]();
    return { title: SECTION_NAMES[key], rows: rows.slice(0, LIMIT), truncated: rows.length > LIMIT };
  }));
  const overflow = 'Autres éléments disponibles dans MaintenanceBoard.';
  const empty = 'Aucun élément.';
  const textBlocks = blocks.map(({ title, rows, truncated }) => [
    title, ...(rows.length ? rows.map(row => '• ' + row) : [empty]), ...(truncated ? [overflow] : [])
  ].join('\n'));
  const htmlBlocks = blocks.map(({ title, rows, truncated }) => ({
    title, rows: rows.length ? [...rows, ...(truncated ? [overflow] : [])] : [empty]
  }));
  return {
    subject: '[MaintenanceBoard] ' + schedule.name.replace(/[\r\n]+/g, ' ') + ' — ' + dateLabel,
    text: [schedule.name + ' — ' + dateLabel, ...textBlocks, config.appUrl].join('\n\n'),
    html: renderDigestHtml(schedule.name, dateLabel, htmlBlocks, config.appUrl)
  };
}

async function runDigests(now = new Date()) {
  const slot = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const localTime = parisTime(slot);
  const schedules = await prisma.digestSchedule.findMany({
    where: { enabled: true, user: { isActive: true, role: { in: ['ADMIN', 'TECH'] } } },
    include: { user: { select: { id: true, role: true, email: true, contactEmail: true } } }
  });
  const due = schedules.filter(schedule => parseCron(schedule.cron)(localTime));
  const results = await Promise.allSettled(due.map(async schedule => {
    const claim = await prisma.digestSchedule.updateMany({
      where: {
        id: schedule.id, enabled: true, updatedAt: schedule.updatedAt,
        user: { isActive: true, role: { in: ['ADMIN', 'TECH'] } },
        OR: [{ lastRunAt: null }, { lastRunAt: { lt: slot } }]
      },
      data: { lastRunAt: slot, lastResult: 'sending' }
    });
    if (!claim.count) return;

    let lastResult = 'sent';
    const to = digestRecipient(schedule.user);
    const { transporter, from } = createSmtpTransporter();
    if (!to || !transporter) {
      lastResult = to ? 'smtp_missing' : 'recipient_missing';
    } else {
      try {
        const message = await buildDigest(schedule, localTime);
        await transporter.sendMail({ from, to: { name: '', address: to }, ...message });
      } catch (error) {
        lastResult = 'failed';
        console.error('Échec du résumé planifié', schedule.id, error.code || error.name);
      } finally {
        transporter.close();
      }
    }
    await prisma.digestSchedule.updateMany({
      where: { id: schedule.id, lastRunAt: slot }, data: { lastResult }
    });
  }));
  for (const result of results) {
    if (result.status === 'rejected') console.error('Erreur de planification des résumés', result.reason);
  }
}

function startDigestScheduler() {
  const pending = new Set();
  let lastMinute;
  function tick() {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60000);
    if (minute === lastMinute) return;
    lastMinute = minute;
    const current = runDigests(now)
      .catch(error => console.error('Erreur de planification des résumés', error))
      .finally(() => pending.delete(current));
    pending.add(current);
  }
  tick();
  const timer = setInterval(tick, 5000);
  timer.unref();
  return () => {
    clearInterval(timer);
    return Promise.all(pending);
  };
}

module.exports = { SECTION_NAMES, digestRecipient, buildDigest, runDigests, startDigestScheduler };
