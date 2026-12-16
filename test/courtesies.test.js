const test = require('node:test');
const assert = require('node:assert/strict');
// Lógica de cortesías sin base de datos: se le pasa un cliente falso.
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const C = require('../src/utils/courtesies');
const S = require('../src/utils/settlements');

const ADMIN = { userId: 'admin-1', role: 'ADMIN', active: true, name: 'Toño' };
const LUIS = { userId: 'luis-1', role: 'PARTNER', active: true, name: 'Luis' };
const OTHER = { userId: 'otro-1', role: 'PARTNER', active: true };
const MACHINES = [{ id: 'AQ-001', partnerId: 'luis-1', hardwareId: '01' }, { id: '002', partnerId: 'otro-1', hardwareId: '02' }];

function fakeClient() {
  const created = [];
  const wallets = {};
  const ledger = [];
  const client = {
    created, wallets, ledger,
    machine: { findFirst: async ({ where }) => MACHINES.find((m) => m.id === where.id && (!where.partnerId || m.partnerId === where.partnerId)) || null },
    user: { findUnique: async ({ where }) => (where.id === 'cliente-1' ? { id: 'cliente-1', name: 'Cliente', email: 'c@x.mx', phone: '4421234567' } : null) },
    courtesy: {
      updateMany: async () => ({ count: 0 }),
      create: async ({ data }) => { const row = { id: `c${created.length + 1}`, ...data }; created.push(row); return row; },
    },
    wallet: { upsert: async ({ where, update, create }) => {
      wallets[where.userId] = wallets[where.userId] ? wallets[where.userId] + update.bonusBalanceCents.increment : create.bonusBalanceCents;
    } },
    ledgerEntry: { create: async ({ data }) => { ledger.push(data); return data; } },
  };
  client.$transaction = async (fn) => fn(client);
  return client;
}

test('quién paga: socio → PARTNER, administrador → AGUA24', () => {
  assert.equal(C.costBearerFor('PARTNER'), 'PARTNER');
  assert.equal(C.costBearerFor('ADMIN'), 'AGUA24');
});

test('validaciones: motivo, litros y tope del abono', () => {
  assert.throws(() => C.validReason('corto'), /motivo/);
  assert.equal(C.validReason('  Cliente reclama   despacho incompleto '), 'Cliente reclama despacho incompleto');
  assert.throws(() => C.validLiters(7), /5, 10 o 20/);
  assert.equal(C.validLiters('20'), 20);
  assert.throws(() => C.validCreditCents(3701, 3700), /máximo/);
  assert.equal(C.validCreditCents(3700, 3700), 3700);
  const opts = C.creditOptionsFor({ pricePerGarrafonCents: 1850, price5LCents: 600, price10LCents: 950 });
  assert.deepEqual(opts.presetsCents, [600, 950, 1850, 3700]);
  assert.equal(opts.maxCents, 3700);
});

test('permisos: el socio solo en sus máquinas; el admin en cualquiera', async () => {
  const client = fakeClient();
  const body = { machineId: 'AQ-001', liters: 20, reason: 'Cliente reclama garrafón incompleto' };
  const luis = await C.createDispenseCourtesy(LUIS, body, client);
  assert.equal(luis.costBearer, 'PARTNER');
  assert.equal(luis.grantedByRole, 'PARTNER');
  assert.equal(luis.partnerId, 'luis-1');
  await assert.rejects(() => C.createDispenseCourtesy(OTHER, body, client), /no disponible/);
  const admin = await C.createDispenseCourtesy(ADMIN, { ...body, machineId: '002' }, client);
  assert.equal(admin.costBearer, 'AGUA24');
  await assert.rejects(() => C.createDispenseCourtesy({ ...LUIS, role: 'CUSTOMER' }, body, client), /acceso/);
});

test('abono: va al saldo de promoción con movimiento "Cortesía: <motivo>"', async () => {
  const client = fakeClient();
  await assert.rejects(() => C.createCreditCourtesy(LUIS, { customerUserId: 'cliente-1', amountCents: 3500, reason: 'Se le cayó el garrafón' }, client), /máquina/);
  const credit = await C.createCreditCourtesy(LUIS, { customerUserId: 'cliente-1', amountCents: 3500, machineId: 'AQ-001', reason: 'Se le cayó el garrafón' }, client);
  assert.equal(credit.status, 'APPLIED');
  assert.equal(credit.costBearer, 'PARTNER');
  assert.equal(client.wallets['cliente-1'], 3500);
  assert.equal(client.ledger[0].description, 'Cortesía: Se le cayó el garrafón');
  assert.equal(client.ledger[0].type, 'CREDIT');
  await assert.rejects(() => C.createCreditCourtesy(OTHER, { customerUserId: 'cliente-1', amountCents: 3500, machineId: 'AQ-001', reason: 'Se le cayó el garrafón' }, client), /no disponible/);
});

test('descuento al socio: litros reales × costo por litro + abonos; lo del admin no se descuenta', () => {
  const items = [
    { type: 'DISPENSE', status: 'USED', costBearer: 'PARTNER', machineId: 'AQ-001', litersDispensed: 20 },
    { type: 'DISPENSE', status: 'USED', costBearer: 'PARTNER', machineId: 'AQ-001', litersDispensed: 7.5 }, // canceló a la mitad
    { type: 'DISPENSE', status: 'USED', costBearer: 'PARTNER', machineId: 'AQ-001', litersDispensed: 0 },   // no salió agua
    { type: 'CREDIT', status: 'APPLIED', costBearer: 'PARTNER', machineId: 'AQ-001', amountCents: 3500 },
    { type: 'DISPENSE', status: 'USED', costBearer: 'AGUA24', machineId: 'AQ-001', litersDispensed: 20 },
    { type: 'CREDIT', status: 'APPLIED', costBearer: 'AGUA24', amountCents: 5000 },
  ];
  const totals = C.courtesyTotals(items, { 'AQ-001': { courtesyCostPerLiterCents: 10 } });
  assert.equal(totals.partner.dispenses, 2);
  assert.equal(totals.partner.liters, 27.5);
  assert.equal(totals.partner.litersCents, 275);
  assert.equal(totals.partner.creditCents, 3500);
  assert.equal(totals.deductionCents, 3775);
  assert.equal(totals.agua24.liters, 20);
  assert.equal(totals.agua24.totalCents, 5000);
  const pending = C.courtesyTotals(items, {});
  assert.equal(pending.partner.pendingRate, true);
  assert.equal(pending.partner.litersCents, 0);
  assert.equal(pending.deductionCents, 3500);
});

test('el resumen del mes descuenta las cortesías del socio', () => {
  const rule = S.normalizeRule({ type: 'TIERED_MONTHLY', percent: 20, ivaPercent: 16, courtesyCostPerLiterCents: 10 });
  assert.equal(rule.courtesyCostPerLiterCents, 10);
  const rows = [{ kind: 'DAILY', machineId: 'AQ-001', salesCents: 21600, countedLiters: 240, liters: 240, dispenses: 12,
    ...S.computeAmounts(rule, 21600, 240), status: 'PENDING' }];
  const plain = S.buildSummary(rows, { 'AQ-001': rule }, []);
  const withCourtesy = S.buildSummary(rows, { 'AQ-001': rule }, [], { deductionCents: 3775 });
  assert.equal(plain.totals.courtesyCents, 0);
  assert.equal(withCourtesy.totals.courtesyCents, 3775);
  assert.equal(withCourtesy.totals.dueCents, plain.totals.dueCents - 3775);
});

test('los despachos de cortesía no cuentan como venta del día', async () => {
  const client = {
    dispense: { findMany: async () => [
      { id: 'd1', totalCents: 1800, liters: 20, promoFundedCents: 0 },
      { id: 'd2', totalCents: 0, liters: 20, promoFundedCents: 0 },
    ] },
    courtesy: { findMany: async () => [{ dispenseId: 'd2' }] },
  };
  const sales = await S.salesForDay('AQ-001', '2026-12-20', true, client);
  assert.equal(sales.dispenses, 1);
  assert.equal(sales.liters, 20);
  assert.equal(sales.salesCents, 1800);
});
