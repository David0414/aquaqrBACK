const test = require('node:test');
const assert = require('node:assert/strict');
// Quejas sin base de datos: cliente falso en memoria.
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const Q = require('../src/utils/complaints');

const ADMIN = { userId: 'admin-1', role: 'ADMIN', active: true, name: 'Toño' };
const LUIS = { userId: 'luis-1', role: 'PARTNER', active: true, name: 'Luis' };
const OTHER = { userId: 'otro-1', role: 'PARTNER', active: true };
const MACHINES = [{ id: 'AQ-001', partnerId: 'luis-1' }, { id: '002', partnerId: 'otro-1' }];

function match(row, where = {}) {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if (value.in) return value.in.includes(row[key]);
      if (value.gte) return row[key] >= value.gte;
      return true;
    }
    return row[key] === value;
  });
}

function fakeClient() {
  const complaints = [];
  const messages = [];
  const client = {
    complaints, messages,
    machine: {
      findUnique: async ({ where }) => MACHINES.find((m) => m.id === where.id) || null,
      findMany: async ({ where }) => MACHINES.filter((m) => !where.partnerId || m.partnerId === where.partnerId),
    },
    user: {
      findUnique: async ({ where }) => ({ id: where.id, name: 'Cliente', email: 'c@x.mx', phone: where.id === 'cliente-1' ? '4421234567' : null }),
      findMany: async ({ where }) => where.id.in.map((id) => ({ id, name: 'Cliente', email: 'c@x.mx' })),
    },
    dispense: {
      findFirst: async ({ where }) => (where.userId === 'cliente-1' && where.machineId === 'AQ-001' ? { id: 'disp-1' } : null),
      findUnique: async () => ({ id: 'disp-1', liters: 4, totalCents: 600 }),
    },
    complaint: {
      create: async ({ data }) => { const row = { id: `q${complaints.length + 1}`, createdAt: new Date(), ...data }; complaints.push(row); return row; },
      findMany: async ({ where }) => complaints.filter((row) => match(row, where)),
      findFirst: async ({ where }) => complaints.find((row) => match(row, where)) || null,
      count: async ({ where }) => complaints.filter((row) => match(row, where)).length,
      update: async ({ where, data }) => { const row = complaints.find((r) => r.id === where.id); Object.assign(row, data); return row; },
    },
    complaintMessage: {
      create: async ({ data }) => { const row = { id: `m${messages.length + 1}`, createdAt: new Date(), ...data }; messages.push(row); return row; },
      findMany: async ({ where }) => messages.filter((m) => where.complaintId.in.includes(m.complaintId)),
    },
    courtesy: { findUnique: async ({ where }) => (where.id === 'cort-1' ? { id: 'cort-1', customerUserId: 'cliente-1' } : { id: where.id, customerUserId: 'otro' }) },
  };
  return client;
}

test('el cliente levanta queja: liga su último despacho y toma su celular', async () => {
  const client = fakeClient();
  const q = await Q.createComplaint('cliente-1', { machineId: 'aq-001', reason: 'less_water', whatsappConsent: true }, client);
  assert.equal(q.machineId, 'AQ-001');
  assert.equal(q.dispenseId, 'disp-1');
  assert.equal(q.contactPhone, '4421234567');
  assert.equal(q.whatsappConsent, true);
  assert.equal(q.status, 'RECEIVED');
});

test('sin celular no hay consentimiento de WhatsApp; motivo y teléfono se validan', async () => {
  const client = fakeClient();
  const q = await Q.createComplaint('cliente-2', { machineId: '002', reason: 'NO_WATER', whatsappConsent: true }, client);
  assert.equal(q.contactPhone, null);
  assert.equal(q.whatsappConsent, false);
  await assert.rejects(Q.createComplaint('cliente-2', { machineId: '002', reason: 'X' }, client), /motivo/);
  await assert.rejects(Q.createComplaint('cliente-2', { machineId: '002', reason: 'NO_WATER', contactPhone: '123' }, client), /10 dígitos/);
  await assert.rejects(Q.createComplaint('cliente-2', { machineId: '002', reason: 'OTHER' }, client), /qué pasó/);
});

test('el cliente solo ve y responde sus propias quejas', async () => {
  const client = fakeClient();
  const q1 = await Q.createComplaint('cliente-1', { machineId: 'AQ-001', reason: 'NO_WATER' }, client);
  await Q.createComplaint('cliente-2', { machineId: '002', reason: 'NO_WATER' }, client);
  const mine = await Q.listMine('cliente-1', client);
  assert.equal(mine.length, 1);
  await assert.rejects(Q.customerReply('cliente-2', q1.id, 'hola', client), /no encontrada/);
  await Q.customerReply('cliente-1', q1.id, 'sigo sin agua', client);
  assert.equal(client.messages.length, 1);
});

test('el socio solo ve quejas de sus máquinas; el administrador ve todas', async () => {
  const client = fakeClient();
  const q1 = await Q.createComplaint('cliente-1', { machineId: 'AQ-001', reason: 'NO_WATER' }, client);
  const q2 = await Q.createComplaint('cliente-2', { machineId: '002', reason: 'NO_WATER' }, client);
  assert.deepEqual((await Q.listForManager(LUIS, {}, client)).map((q) => q.id), [q1.id]);
  assert.equal((await Q.listForManager(ADMIN, {}, client)).length, 2);
  await assert.rejects(Q.getForManager(LUIS, q2.id, client), /no encontrada/);
  await assert.rejects(Q.managerReply(OTHER, q1.id, 'hola', client), /no encontrada/);
  assert.equal(await Q.openCount(LUIS, client), 1);
});

test('responder pasa a En revisión; resolver guarda quién y valida la cortesía', async () => {
  const client = fakeClient();
  const q = await Q.createComplaint('cliente-1', { machineId: 'AQ-001', reason: 'NO_WATER' }, client);
  await Q.managerReply(LUIS, q.id, 'Te abonamos el garrafón', client);
  assert.equal(client.complaints[0].status, 'IN_REVIEW');
  assert.equal(client.messages[0].authorRole, 'PARTNER');
  await assert.rejects(Q.updateForManager(LUIS, q.id, { courtesyId: 'cort-x' }, client), /no corresponde/);
  const done = await Q.updateForManager(LUIS, q.id, { status: 'RESOLVED', courtesyId: 'cort-1', resolution: 'Abono' }, client);
  assert.equal(done.status, 'RESOLVED');
  assert.equal(done.resolvedByName, 'Luis');
  assert.equal(done.courtesyId, 'cort-1');
  assert.equal(await Q.openCount(ADMIN, client), 0);
});
