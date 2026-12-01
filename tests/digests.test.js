const express = require('express');
const request = require('./helpers/in-process-request');

jest.mock('../src/lib/prisma', () => ({
  digestSchedule: { findMany: jest.fn(), updateMany: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
  todo: { findMany: jest.fn() },
  intervention: { findMany: jest.fn() },
  loanReservation: { findMany: jest.fn() }
}));
jest.mock('../src/middleware/auth', () => ({
  requireAuth(req, res, next) {
    req.user = { id: 'owner', role: 'TECH', email: 'owner@example.com' };
    next();
  }
}));
jest.mock('../src/utils/mail', () => ({ createSmtpTransporter: jest.fn() }));

const prisma = require('../src/lib/prisma');
const { createSmtpTransporter } = require('../src/utils/mail');
const { parseCron, parisTime, parisMidnight } = require('../src/utils/digestCron');
const { runDigests } = require('../src/services/digestService');

const app = express();
app.use(express.json(), require('../src/routes/digests'));
const payload = { name: 'Point du lundi', cron: '0 8 * * 1', days: 7, sections: ['tickets'], enabled: true };
const monday = new Date('2026-11-30T07:00:00Z');

beforeEach(() => jest.resetAllMocks());

test('uses Paris time, including the summer offset and day boundary', () => {
  const matches = parseCron('0 8 * * 1-5');
  expect(matches(parisTime(monday))).toBe(true);
  expect(matches(parisTime(new Date('2026-07-06T06:00:00Z')))).toBe(true);
  expect(matches(parisTime(new Date('2026-07-05T06:00:00Z')))).toBe(false);
  const transition = parisTime(new Date('2026-03-29T08:00:00Z'));
  expect(parisMidnight(transition, 0).toISOString()).toBe('2026-03-28T23:00:00.000Z');
  expect(parisMidnight(transition, 1).toISOString()).toBe('2026-03-29T22:00:00.000Z');
});

test('supports cron ranges, steps, lists and Sunday alias', () => {
  const matches = parseCron('0,30 6-10/2 * * 7');
  expect(matches(parisTime(new Date('2026-07-05T06:30:00Z')))).toBe(true);
  expect(matches(parisTime(new Date('2026-07-05T07:30:00Z')))).toBe(false);
  expect(() => parseCron('60 8 * * *')).toThrow();
  expect(() => parseCron('*/0 8 * * *')).toThrow();
});

test('validates schedules and always uses the authenticated owner', async () => {
  const invalid = await request(app).post('/').send({ ...payload, cron: 'invalid' });
  expect(invalid.status).toBe(400);
  expect(prisma.digestSchedule.create).not.toHaveBeenCalled();
  prisma.digestSchedule.create.mockResolvedValue({ id: 'schedule' });
  expect((await request(app).post('/').send({ ...payload, userId: 'other' })).status).toBe(201);
  expect(prisma.digestSchedule.create).toHaveBeenCalledWith({
    data: { ...payload, userId: 'owner', sections: 'tickets' }
  });
  prisma.digestSchedule.updateMany.mockResolvedValue({ count: 0 });
  prisma.digestSchedule.deleteMany.mockResolvedValue({ count: 0 });
  expect((await request(app).patch('/foreign').send(payload)).status).toBe(404);
  expect(prisma.digestSchedule.updateMany.mock.calls[0][0].where).toEqual({ id: 'foreign', userId: 'owner' });
  expect((await request(app).delete('/foreign')).status).toBe(404);
  expect(prisma.digestSchedule.deleteMany).toHaveBeenCalledWith({ where: { id: 'foreign', userId: 'owner' } });
});

test('sends selected content once for a claimed minute and preserves ticket permissions', async () => {
  const user = { id: 'owner', role: 'TECH', email: 'owner@example.com', contactEmail: 'contact@example.com' };
  prisma.digestSchedule.findMany.mockResolvedValue([{ ...payload, id: 'schedule', sections: 'tickets', user }]);
  prisma.digestSchedule.updateMany
    .mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  prisma.intervention.findMany.mockResolvedValue([{ title: 'Vidéo <script>', room: { name: '105' } }]);
  const sendMail = jest.fn().mockResolvedValue({});
  createSmtpTransporter.mockReturnValue({ from: 'app@example.com', transporter: { sendMail, close: jest.fn() } });

  await runDigests(monday);
  await runDigests(monday);

  expect(sendMail).toHaveBeenCalledTimes(1);
  expect(sendMail.mock.calls[0][0]).toMatchObject({
    to: { address: 'contact@example.com' }, text: expect.stringContaining('Vidéo <script> — 105'),
    html: expect.stringContaining('Vidéo &lt;script&gt; — 105')
  });
  const { html } = sendMail.mock.calls[0][0];
  expect(html).toContain('Ouvrir MaintenanceBoard');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('Tâches planifiées');
  expect(prisma.todo.findMany).not.toHaveBeenCalled();
  expect(prisma.loanReservation.findMany).not.toHaveBeenCalled();
  expect(prisma.intervention.findMany.mock.calls[0][0].where).toMatchObject({
    source: 'PUBLIC', status: 'OPEN', AND: [{ OR: [{ techId: 'owner' }, { kind: 'CHECKUP' }] }]
  });
  expect(prisma.digestSchedule.updateMany.mock.calls[1][0].data).toEqual({ lastResult: 'sent' });
});
