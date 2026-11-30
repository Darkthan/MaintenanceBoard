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
    const lines = rows.slice(0, LIMIT).map(row => '• ' + row);
    if (rows.length > LIMIT) lines.push('Autres éléments disponibles dans MaintenanceBoard.');
    return [SECTION_NAMES[key], ...(lines.length ? lines : ['Aucun élément.'])].join('\n');
  }));
  return {
    subject: '[MaintenanceBoard] ' + schedule.name.replace(/[\r\n]+/g, ' ') + ' — ' + dateLabel,
    text: [schedule.name + ' — ' + dateLabel, ...blocks, config.appUrl].join('\n\n')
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
