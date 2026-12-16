const test = require('node:test');
const assert = require('node:assert/strict');
// Candados de cambio de rol sin base de datos: se le pasa un cliente falso.
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const R = require('../src/utils/userRoles');

function fakeClient(users) {
  const log = [];
  const rows = users.map((u) => ({ managementAccessActive: true, createdAt: new Date(0), ownedMachines: [], ...u }));
  const client = {
    log, rows,
    user: {
      findUnique: async ({ where }) => rows.find((u) => u.id === where.id) || null,
      create: async ({ data }) => { const row = { ownedMachines: [], createdAt: new Date(0), ...data }; rows.push(row); return row; },
      count: async ({ where }) => rows.filter((u) => u.role === where.role).length,
      update: async ({ where, data }) => { const row = rows.find((u) => u.id === where.id); Object.assign(row, data); return row; },
    },
    roleChangeLog: { create: async ({ data }) => { log.push(data); return data; } },
  };
  client.$transaction = async (fn) => fn(client);
  return client;
}

const TONO = { userId: 'tono', role: 'ADMIN', name: 'Toño' };

test('cliente a socio y a administrador, con bitácora', async () => {
  const db = fakeClient([{ id: 'tono', role: 'ADMIN', email: 't@x.mx' }, { id: 'luis', role: 'CUSTOMER', email: 'l@x.mx', managementAccessActive: false }]);
  const r1 = await R.changeUserRole({ principal: TONO, targetId: 'luis', role: 'PARTNER' }, db);
  assert.equal(r1.user.role, 'PARTNER');
  assert.equal(r1.user.managementAccessActive, true);
  await R.changeUserRole({ principal: TONO, targetId: 'luis', role: 'ADMIN' }, db);
  assert.deepEqual(db.log.map((l) => [l.fromRole, l.toRole, l.changedByName]), [['CUSTOMER', 'PARTNER', 'Toño'], ['PARTNER', 'ADMIN', 'Toño']]);
});

test('no puedes quitarte tu propio rol de administrador', async () => {
  const db = fakeClient([{ id: 'tono', role: 'ADMIN' }, { id: 'david', role: 'ADMIN' }]);
  await assert.rejects(R.changeUserRole({ principal: TONO, targetId: 'tono', role: 'CUSTOMER' }, db), /propio rol/);
  assert.equal(db.log.length, 0);
});

test('debe quedar al menos un administrador', async () => {
  const db = fakeClient([{ id: 'solo', role: 'ADMIN' }]);
  await assert.rejects(R.changeUserRole({ principal: { userId: 'panel', monitorAdmin: true }, targetId: 'solo', role: 'PARTNER' }, db), /al menos un administrador/);
});

test('el panel con usuario y contraseña sí puede cambiar a otro administrador si quedan más', async () => {
  const db = fakeClient([{ id: 'a', role: 'ADMIN' }, { id: 'b', role: 'ADMIN' }]);
  const r = await R.changeUserRole({ principal: { userId: 'a', monitorAdmin: true }, targetId: 'a', role: 'CUSTOMER' }, db);
  assert.equal(r.user.role, 'CUSTOMER');
  assert.equal(r.user.managementAccessActive, false);
  assert.equal(db.log[0].changedByName, 'Panel de administrador');
});

test('socio con máquinas no pasa a cliente', async () => {
  const db = fakeClient([{ id: 'tono', role: 'ADMIN' }, { id: 'luis', role: 'PARTNER', ownedMachines: [{ id: 'AQ-001' }] }]);
  await assert.rejects(R.changeUserRole({ principal: TONO, targetId: 'luis', role: 'CUSTOMER' }, db), /Primero quita sus máquinas: AQ-001/);
});

test('rol inválido, mismo rol y usuario inexistente', async () => {
  const db = fakeClient([{ id: 'tono', role: 'ADMIN' }, { id: 'x', role: 'CUSTOMER' }]);
  await assert.rejects(R.changeUserRole({ principal: TONO, targetId: 'x', role: 'ROOT' }, db), /Elige/);
  await assert.rejects(R.changeUserRole({ principal: TONO, targetId: 'x', role: 'CUSTOMER' }, db), /ya es Cliente/);
  await assert.rejects(R.changeUserRole({ principal: TONO, targetId: 'nadie', role: 'PARTNER' }, db), /no encontrado/);
});

test('cuenta de Clerk sin fila se crea y cambia de rol', async () => {
  const db = fakeClient([{ id: 'tono', role: 'ADMIN' }]);
  const r = await R.changeUserRole({ principal: TONO, targetId: 'user_abc', role: 'PARTNER', account: { id: 'user_abc', email: 'n@x.mx', name: 'Nuevo' } }, db);
  assert.equal(r.fromRole, 'CUSTOMER');
  assert.equal(r.user.role, 'PARTNER');
  assert.equal(db.rows.find((u) => u.id === 'user_abc').clerkId, 'user_abc');
});
