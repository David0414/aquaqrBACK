const test = require('node:test');
const assert = require('node:assert/strict');
// Permisos de mantenimiento por tipo de socio, sin base de datos.
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const A = require('../src/utils/managementAccess');

const machines = [{ id: 'AQ-001', partnerId: 'owner1' }, { id: 'AQ-002', partnerId: 'other' }];
const client = (users) => ({
  user: { findUnique: async ({ where }) => users.find((u) => u.id === where.id) || null },
  machine: { findFirst: async ({ where }) => machines.find((m) => m.id === where.id && (!where.partnerId || m.partnerId === where.partnerId)) || null },
});
const users = [
  { id: 'host1', role: 'PARTNER', managementAccessActive: true, partnerType: 'HOST' },
  { id: 'owner1', role: 'PARTNER', managementAccessActive: true, partnerType: 'OWNER' },
  { id: 'admin1', role: 'ADMIN', managementAccessActive: true, partnerType: 'HOST' },
  { id: 'old', role: 'PARTNER', managementAccessActive: true },
];

test('anfitrión no registra mantenimiento completo', async () => {
  const p = await A.getManagementPrincipal({ userId: 'host1' }, client(users));
  assert.equal(p.partnerType, 'HOST');
  assert.equal(A.canRecordFullMaintenance(p), false);
});

test('socio sin tipo guardado cuenta como anfitrión', async () => {
  const p = await A.getManagementPrincipal({ userId: 'old' }, client(users));
  assert.equal(p.partnerType, 'HOST');
  assert.equal(A.canRecordFullMaintenance(p), false);
});

test('dueño registra en su propia máquina', async () => {
  const c = client(users);
  const p = await A.getManagementPrincipal({ userId: 'owner1' }, c);
  assert.equal(A.canRecordFullMaintenance(p), true);
  const m = await A.getManagedMachine(p, 'AQ-001', undefined, c);
  assert.equal(m.id, 'AQ-001');
});

test('dueño no alcanza la máquina de otro socio', async () => {
  const c = client(users);
  const p = await A.getManagementPrincipal({ userId: 'owner1' }, c);
  await assert.rejects(() => A.getManagedMachine(p, 'AQ-002', undefined, c));
});

test('administrador siempre puede', async () => {
  const p = await A.getManagementPrincipal({ userId: 'admin1' }, client(users));
  assert.equal(A.canRecordFullMaintenance(p), true);
  assert.equal(A.canRecordFullMaintenance({ role: 'ADMIN', active: true }), true);
});

test('dueño con acceso suspendido no puede', () => {
  assert.equal(A.canRecordFullMaintenance({ role: 'PARTNER', partnerType: 'OWNER', active: false }), false);
});
