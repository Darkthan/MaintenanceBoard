const express = require('express');
const request = require('./helpers/in-process-request');

jest.mock('../src/lib/prisma', () => ({
  vulnerabilitySnapshot: { upsert: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() },
  vulnerabilityFollowup: { findMany: jest.fn(), upsert: jest.fn() }
}));
jest.mock('../src/middleware/auth', () => ({
  requireAuth(req, res, next) {
    const role = req.get('X-Test-Role');
    if (!role) return res.sendStatus(401);
    req.user = { role };
    next();
  }
}));

const prisma = require('../src/lib/prisma');
const app = express();
app.use(express.json(), require('../src/routes/vulnerabilities'));

const token = 'wazuh-test-token'.repeat(3);
const patch = { id: 'KB1234567', target: 'Windows test', url: 'https://support.microsoft.com/help/1234567' };
const findings = [
  { cve: 'CVE-2025-1234', agentId: '001', host: 'AD', software: 'Windows', cvss: 8, criticalAsset: true, kev: true, patch },
  { cve: 'CVE-2025-1235', agentId: '002', host: 'PC', software: 'Windows', cvss: 5, patch }
];
let record;
let followups;

beforeEach(() => {
  record = null;
  followups = [];
  jest.resetAllMocks();
  process.env.WAZUH_COLLECTOR_TOKEN = token;
  prisma.vulnerabilitySnapshot.upsert.mockImplementation(async ({ create }) => { record ??= create; });
  prisma.vulnerabilitySnapshot.updateMany.mockImplementation(async ({ where, data }) => {
    if (record.capturedAt < where.capturedAt.lt) Object.assign(record, data);
  });
  prisma.vulnerabilitySnapshot.findUnique.mockImplementation(async () => record);
  prisma.vulnerabilityFollowup.findMany.mockImplementation(async () => followups);
  prisma.vulnerabilityFollowup.upsert.mockImplementation(async ({ create }) => { followups = [create]; });
});
afterEach(() => { delete process.env.WAZUH_COLLECTOR_TOKEN; });

test('requires a collector token for ingestion and a technician session for inventory', async () => {
  expect((await request(app).post('/collect').send({})).status).toBe(401);
  expect((await request(app).post('/query').set('Authorization', 'Bearer ' + token)).status).toBe(401);
  expect((await request(app).post('/query').set('X-Test-Role', 'USER')).status).toBe(403);
  expect((await request(app).post('/query').set('X-Test-Role', 'TECH')).headers['cache-control']).toBe('no-store');
});

test('ingests a replay idempotently and rejects an older or malformed snapshot', async () => {
  const snapshot = { version: 1, capturedAt: new Date().toISOString(), findings };
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await request(app).post('/collect').set('Authorization', 'Bearer ' + token).send(snapshot)).status).toBe(204);
  }
  const manualImport = data => request(app).post('/import').set('X-Test-Role', 'TECH').send(data);
  expect((await manualImport({ ...snapshot, findings: [{ ...findings[0], cvss: 11 }] })).status).toBe(400);
  expect((await manualImport({ ...snapshot, findings: [{ ...findings[0], advisory: 'javascript:alert(1)' }] })).status).toBe(400);
  expect((await manualImport({ ...snapshot, capturedAt: new Date(0).toISOString(), findings: [] })).status).toBe(409);
  expect(JSON.parse(record.payload)).toHaveLength(2);
});

test('groups a shared patch, keeps the maximum priority and persists an expiring exception', async () => {
  const session = call => call.set('X-Test-Role', 'TECH');
  await session(request(app).post('/import')).send({ version: 1, capturedAt: new Date().toISOString(), findings });
  const { actions } = (await session(request(app).post('/query'))).body;
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({ patch, priority: 'urgente', status: 'todo' });
  const url = '/actions/' + actions[0].key;
  expect((await session(request(app).put(url)).send({ status: 'exception' })).status).toBe(400);
  const until = new Date(Date.now() + 3600000).toISOString();
  expect((await session(request(app).put(url)).send({ status: 'exception', until })).status).toBe(204);
  expect((await session(request(app).post('/query'))).body.actions[0]).toMatchObject({ status: 'exception', until });
  followups[0].until = new Date(0);
  expect((await session(request(app).post('/query'))).body.actions[0].status).toBe('todo');
});
