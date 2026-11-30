const express = require('express');
const prisma = require('../lib/prisma');
const { requireAuth } = require('../middleware/auth');
const { requireTechOrAdmin } = require('../middleware/roles');
const { parseCron } = require('../utils/digestCron');
const { digestRecipient, SECTION_NAMES } = require('../services/digestService');

const router = express.Router();
router.use(requireAuth, requireTechOrAdmin);

function validateDigest(body) {
  const { name, cron, days, sections, enabled } = body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 100 ||
      typeof cron !== 'string' || cron.length > 100 || ![1, 7].includes(days) ||
      typeof enabled !== 'boolean' || !Array.isArray(sections) || !sections.length ||
      sections.length > Object.keys(SECTION_NAMES).length ||
      sections.some(section => typeof section !== 'string' || !Object.hasOwn(SECTION_NAMES, section))) {
    throw new Error('Vérifiez le nom, la planification, la période et les rubriques.');
  }
  parseCron(cron);
  return { name: name.trim(), cron: cron.trim(), days, sections: [...new Set(sections)].join(','), enabled };
}

function validateRequest(req, res, next) {
  try {
    res.locals.schedule = validateDigest(req.body);
    next();
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
}

router.get('/', async (req, res) => {
  const schedules = await prisma.digestSchedule.findMany({
    where: { userId: req.user.id }, orderBy: { createdAt: 'asc' }
  });
  res.json({ schedules, recipient: digestRecipient(req.user) });
});

router.post('/', validateRequest, async (req, res) => {
  const data = res.locals.schedule;
  const schedule = await prisma.digestSchedule.create({ data: { ...data, userId: req.user.id } });
  res.status(201).json(schedule);
});

router.patch('/:id', validateRequest, async (req, res) => {
  const data = res.locals.schedule;
  const { count } = await prisma.digestSchedule.updateMany({
    where: { id: req.params.id, userId: req.user.id }, data
  });
  if (!count) return res.status(404).json({ error: 'Résumé introuvable' });
  res.sendStatus(204);
});

router.delete('/:id', async (req, res) => {
  const { count } = await prisma.digestSchedule.deleteMany({ where: { id: req.params.id, userId: req.user.id } });
  if (!count) return res.status(404).json({ error: 'Résumé introuvable' });
  res.sendStatus(204);
});

module.exports = router;
