const express = require('express');
const { timingSafeEqual, createHash } = require('node:crypto');
const prisma = require('../lib/prisma');
const { requireAuth } = require('../middleware/auth');
const { requireTechOrAdmin } = require('../middleware/roles');
const { snapshotSchema, followupSchema, groupFindings } = require('../services/vulnerabilityService');

const router = express.Router();
const snapshotId = 'wazuh';

function authorizeCollector(req, res, next) {
  const token = process.env.WAZUH_COLLECTOR_TOKEN;
  const provided = req.get('Authorization') || '';
  const hash = value => createHash('sha256').update(value).digest();
  if (!token || token.length < 32 || !timingSafeEqual(hash(provided), hash(`Bearer ${token}`))) {
    return res.sendStatus(401);
  }
  next();
}

async function saveSnapshot(req, res) {
  const parsed = snapshotSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Relevé Wazuh invalide.' });
  const capturedAt = new Date(parsed.data.capturedAt);
  if (capturedAt.getTime() > Date.now() + 300000) {
    return res.status(400).json({ error: 'La date du relevé est dans le futur.' });
  }
  const payload = JSON.stringify(parsed.data.findings);
  await prisma.vulnerabilitySnapshot.upsert({
    where: { id: snapshotId },
    create: { id: snapshotId, capturedAt, payload },
    update: { id: snapshotId }
  });
  await prisma.vulnerabilitySnapshot.updateMany({
    where: { id: snapshotId, capturedAt: { lt: capturedAt } },
    data: { capturedAt, payload }
  });
  const latest = await prisma.vulnerabilitySnapshot.findUnique({ where: { id: snapshotId } });
  if (+latest.capturedAt !== +capturedAt || latest.payload !== payload) {
    return res.status(409).json({ error: 'Un relevé de même date ou plus récent est déjà enregistré.' });
  }
  res.sendStatus(204);
}

router.post('/collect', authorizeCollector, saveSnapshot);
router.use(requireAuth, requireTechOrAdmin);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.post('/import', saveSnapshot);

// A POST keeps the inventory out of legacy service workers that cache GET responses.
router.post('/query', async (_req, res) => {
  const [snapshot, followups] = await Promise.all([
    prisma.vulnerabilitySnapshot.findUnique({ where: { id: snapshotId } }),
    prisma.vulnerabilityFollowup.findMany()
  ]);
  const actions = snapshot ? groupFindings(JSON.parse(snapshot.payload)) : [];
  const byKey = new Map(followups.map(item => [item.id, item]));
  for (const action of actions) {
    const followup = byKey.get(action.key);
    action.status = followup && (!followup.until || followup.until > new Date()) ? followup.status : 'todo';
    if (action.status === 'exception') action.until = followup.until;
  }
  res.json({ capturedAt: snapshot?.capturedAt ?? null, actions });
});

router.put('/actions/:id', async (req, res) => {
  const parsed = followupSchema.safeParse(req.body);
  if (!parsed.success || !/^[a-f0-9]{64}$/.test(req.params.id)) {
    return res.status(400).json({ error: 'Suivi invalide.' });
  }
  const snapshot = await prisma.vulnerabilitySnapshot.findUnique({ where: { id: snapshotId } });
  if (!snapshot || !groupFindings(JSON.parse(snapshot.payload)).some(action => action.key === req.params.id)) {
    return res.status(404).json({ error: 'Action introuvable dans le dernier relevé.' });
  }
  const { status, until } = parsed.data;
  const data = { status, until: status === 'exception' ? new Date(until) : null };
  await prisma.vulnerabilityFollowup.upsert({
    where: { id: req.params.id }, create: { id: req.params.id, ...data }, update: data
  });
  res.sendStatus(204);
});

module.exports = router;
