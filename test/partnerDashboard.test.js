const test = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const D = require('../src/utils/partnerDashboard');

const LUIS = { type: 'TIERED_MONTHLY', percent: 20, ivaPercent: 16, tiers: [{ upTo: 300, pct: 20 }, { upTo: 400, pct: 22 }, { pct: 25 }], excludePromotionFunded: true };
const at = (day, hour, extra = {}) => ({ userId: 'u1', liters: 20, totalCents: 1800, promoFundedCents: 0,
  createdAt: new Date(`${day}T${String(hour).padStart(2, '0')}:30:00-06:00`), ...extra });

test('mes en curso: indicadores, hora CDMX y comparación al mismo día', () => {
  const dispenses = [
    at('2026-11-05', 10, { userId: 'a' }), at('2026-11-20', 10, { userId: 'b' }),
    at('2026-12-02', 9, { userId: 'a' }), at('2026-12-03', 18, { userId: 'c' }), at('2026-12-03', 18, { userId: 'c', liters: 10, totalCents: 900 }),
    at('2026-12-20', 12, { userId: 'a' }),
  ];
  const firstPurchase = new Map([['a', dispenses[0].createdAt], ['b', dispenses[1].createdAt], ['c', dispenses[3].createdAt]]);
  const d = D.buildDashboard({ dispenses, rule: LUIS, month: '2026-12', today: '2026-12-13', firstPurchase });
  assert.equal(d.inProgress, true);
  assert.equal(d.current.purchases, 4);
  assert.equal(d.current.customers, 2);
  assert.equal(d.current.recurring, 1);
  assert.equal(d.current.newCustomers, 1);
  assert.equal(d.previous.purchases, 1); // noviembre al día 13
  assert.equal(d.hours[18].purchases, 2);
  assert.deepEqual(d.sizes.map((s) => s.purchases), [0, 1, 3]);
  assert.equal(d.daily.length, 31);
  assert.equal(d.history.length, 12);
  assert.equal(d.history[11].month, '2026-12');
  assert.equal(d.weeks.length, 5);
});

test('ganancia con la escala del contrato y avance al siguiente nivel', () => {
  const dispenses = Array.from({ length: 258 }, (_, i) => at(`2026-12-${String(1 + (i % 13)).padStart(2, '0')}`, 11, { userId: `u${i % 40}` }));
  const d = D.buildDashboard({ dispenses, rule: LUIS, month: '2026-12', today: '2026-12-13' });
  assert.equal(d.current.earnings.percent, 20);
  assert.equal(d.current.earnings.shareCents, Math.round(258 * 1800 * 0.2));
  assert.equal(d.progress.next.at, 301);
  assert.equal(d.progress.next.missing, 43);
  assert.equal(d.progress.projected, Math.round(258 / 13 * 31));
  assert.equal(d.progress.projectedPercent, 25);
});

test('sin regla: sin ganancia; promoción excluida de la ganancia', () => {
  const dispenses = [at('2026-12-01', 10, { promoFundedCents: 1800 }), at('2026-12-01', 10)];
  assert.equal(D.buildDashboard({ dispenses, rule: null, month: '2026-12', today: '2026-12-13' }).current.earnings, null);
  const d = D.buildDashboard({ dispenses, rule: LUIS, month: '2026-12', today: '2026-12-13' });
  assert.equal(d.current.earnings.shareCents, 360);
  assert.equal(d.current.salesCents, 3600);
});

test('mes cerrado compara mes completo', () => {
  const d = D.buildDashboard({ dispenses: [at('2026-10-31', 10), at('2026-11-30', 10)], rule: LUIS, month: '2026-11', today: '2026-12-13' });
  assert.equal(d.inProgress, false);
  assert.equal(d.previous.purchases, 1);
  assert.equal(d.changes.salesCents, 0);
});
