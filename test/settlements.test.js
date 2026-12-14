const test = require('node:test');
const assert = require('node:assert/strict');
// La lógica de cortes no necesita base de datos: se le pasa un cliente falso.
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const S = require('../src/utils/settlements');

const LUIS = { type: 'TIERED_MONTHLY', percent: 20, ivaPercent: 16, tiers: [{ upTo: 300, pct: 20 }, { upTo: 400, pct: 22 }, { pct: 25 }],
  payDays: 2, monthlyDiffDays: 5, excludePromotionFunded: true, startDay: '2026-12-16', machineId: 'AQ-001' };

test('corte diario: 20% + IVA', () => {
  const amounts = S.computeAmounts(LUIS, 21600, 240);
  assert.deepEqual([amounts.shareCents, amounts.ivaCents, amounts.payableCents], [4320, 691, 5011]);
});

test('escala por garrafones del mes (20% mínimo garantizado)', () => {
  assert.equal(S.tierPercent(LUIS, 120), 20);
  assert.equal(S.tierPercent(LUIS, 300), 20);
  assert.equal(S.tierPercent(LUIS, 301), 22);
  assert.equal(S.tierPercent(LUIS, 400), 22);
  assert.equal(S.tierPercent(LUIS, 401), 25);
  assert.equal(S.tierPercent({ ...LUIS, tiers: [{ upTo: 300, pct: 15 }, { pct: 18 }] }, 100), 20);
});

test('excluye lo pagado con saldo de promoción (y sus garrafones)', () => {
  const sales = S.salesFromDispenses([
    { totalCents: 1800, liters: 20, promoFundedCents: 1800 }, // garrafón de bienvenida
    { totalCents: 1800, liters: 20, promoFundedCents: 900 },
    { totalCents: 1800, liters: 20, promoFundedCents: 0 },
  ], true);
  assert.deepEqual([sales.grossSalesCents, sales.promoExcludedCents, sales.salesCents, sales.countedLiters], [5400, 2700, 2700, 30]);
  const all = S.salesFromDispenses([{ totalCents: 1800, liters: 20, promoFundedCents: 1800 }], false);
  assert.equal(all.salesCents, 1800);
});

test('diferencia mensual por escala contra los cortes diarios', () => {
  // 350 garrafones a $18 = $6,300 en el mes, en 10 cortes diarios iguales al 20%.
  const daily = Array.from({ length: 10 }, () => ({ salesCents: 63000, countedLiters: 700, liters: 700, dispenses: 35,
    grossSalesCents: 63000, promoExcludedCents: 0, ...S.computeAmounts(LUIS, 63000, 700) }));
  const month = S.machineMonth(daily, LUIS);
  assert.equal(month.garrafones, 350);
  assert.equal(month.percent, 22);
  assert.equal(month.shareCents, 138600);          // 22% de $6,300
  assert.equal(month.dailyShareCents, 126000);     // 20% ya pagado en diarios
  assert.equal(month.diffShareCents, 12600);
  assert.equal(month.diffIvaCents, 2016);
  assert.equal(month.diffCents, 14616);
  const low = S.machineMonth(daily.slice(0, 2), LUIS);
  assert.equal(low.percent, 20);
  assert.equal(low.diffCents, 0);
});

test('resumen: diarios + diferencia + reembolso y lo transferido', () => {
  const rows = [
    { kind: 'DAILY', machineId: 'AQ-001', salesCents: 21600, countedLiters: 240, liters: 240, dispenses: 12, ...S.computeAmounts(LUIS, 21600, 240), status: 'PAID' },
    { kind: 'DAILY', machineId: 'AQ-001', salesCents: 16200, countedLiters: 180, liters: 180, dispenses: 9, ...S.computeAmounts(LUIS, 16200, 180), status: 'PENDING' },
    { kind: 'REIMBURSEMENT', machineId: 'AQ-001', payableCents: 35000, status: 'PENDING' },
  ];
  const { totals } = S.buildSummary(rows, { 'AQ-001': S.normalizeRule(LUIS) }, [{ concept: 'Agua', amountCents: 20000 }, { concept: 'Luz', amountCents: 15000 }]);
  assert.equal(totals.garrafones, 21);
  assert.equal(totals.percent, 20);
  assert.equal(totals.payableCents, 8769);
  assert.equal(totals.diffCents, 0);
  assert.equal(totals.reimbursementCents, 35000);
  assert.equal(totals.dueCents, 43769);
  assert.equal(totals.paidCents, 5011);
  assert.equal(totals.pendingCents, 38758);
});

test('días de Ciudad de México y fechas límite', () => {
  assert.equal(S.mxDay(new Date('2026-12-14T05:30:00Z')), '2026-12-13');
  assert.equal(S.addDays('2026-12-30', 2), '2027-01-01');
  assert.equal(S.dayRange('2026-12-21').start.toISOString(), '2026-12-21T06:00:00.000Z');
  assert.equal(S.previousMonth('2027-01-01'), '2026-12');
});

test('genera solo los cortes diarios faltantes de días cerrados con ventas', async () => {
  const created = [];
  const client = {
    partnerSettlementRule: { findMany: async () => [LUIS] },
    machine: { findUnique: async () => ({ id: 'AQ-001', partnerId: 'u1' }) },
    partnerSettlement: { findMany: async () => [{ day: '2026-12-17' }], createMany: async ({ data }) => created.push(...data) },
    dispense: { findMany: async ({ where }) => (where.createdAt.gte.toISOString().startsWith('2026-12-18') ? []
      : [{ totalCents: 1800, liters: 20, promoFundedCents: 0 }, { totalCents: 1800, liters: 20, promoFundedCents: 1800 }, { totalCents: 1800, liters: 20, promoFundedCents: 0 }]) },
  };
  const result = await S.generateSettlements(new Date('2026-12-20T18:00:00Z'), client);
  assert.deepEqual(created.map((item) => item.day), ['2026-12-16', '2026-12-19']);
  assert.equal(created[0].dueDay, '2026-12-18');
  assert.equal(created[0].salesCents, 3600);
  assert.equal(created[0].payableCents, 835);
  assert.equal(created[0].kind, 'DAILY');
  assert.equal(result.lastClosed, '2026-12-19');
});

test('crea la diferencia mensual una sola vez, con vencimiento a 5 días', async () => {
  const daily = Array.from({ length: 10 }, (_, index) => ({ kind: 'DAILY', partnerId: 'u1', day: `2026-12-${String(index + 16).padStart(2, '0')}`,
    salesCents: 63000, countedLiters: 700, liters: 700, dispenses: 35, grossSalesCents: 63000, promoExcludedCents: 0, ...S.computeAmounts(LUIS, 63000, 700) }));
  const created = [];
  const client = {
    partnerSettlementRule: { findMany: async () => [LUIS] },
    partnerSettlement: { findMany: async () => daily, findFirst: async () => (created.length ? created[0] : null),
      createMany: async ({ data }) => created.push(...data) },
  };
  await S.generateMonthlyDiffs(new Date('2027-01-01T18:00:00Z'), client);
  await S.generateMonthlyDiffs(new Date('2027-01-01T21:00:00Z'), client);
  assert.equal(created.length, 1);
  assert.equal(created[0].kind, 'MONTHLY_DIFF');
  assert.equal(created[0].day, '2026-12-31');
  assert.equal(created[0].dueDay, '2027-01-05');
  assert.equal(created[0].payableCents, 14616);
});
