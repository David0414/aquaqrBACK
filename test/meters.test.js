const test = require('node:test');
const assert = require('node:assert/strict');
require.cache[require.resolve('../src/db')] = { id: 'db', loaded: true, exports: { prisma: {} } };
const M = require('../src/utils/meters');

const RULE = { kwhRateCents: 290, waterRateCents: 2850, waterUnit: 'M3', initialKwh: 300, initialWater: 12.5 };

test('consumo = nueva - anterior; monto = consumo × tarifa', () => {
  assert.deepEqual(M.readingCalc(300, 350, 290), { previousReading: 300, reading: 350, consumption: 50, rateCents: 290, amountCents: 14500 });
  const water = M.readingCalc(12.5, 18.25, 2850);
  assert.equal(water.consumption, 5.75);
  assert.equal(water.amountCents, 16388);
});

test('valida lectura menor, faltante, tarifa e inicial', () => {
  assert.throws(() => M.readingCalc(350, 340, 290), /no puede ser menor/);
  assert.throws(() => M.readingCalc(300, '', 290), /Escribe la lectura/);
  assert.throws(() => M.readingCalc(null, 320, 290), /lectura inicial/);
  assert.throws(() => M.readingCalc(300, 320, null), /Falta configurar tarifa/);
  assert.throws(() => M.readingCalc(300, 320, null), /tarifa/);
  assert.equal(M.readingCalc(300, 300, 290).amountCents, 0);
});

test('unidades, tarifas e iniciales por medidor', () => {
  assert.equal(M.meterUnit('POWER', RULE), 'kWh');
  assert.equal(M.meterUnit('WATER', RULE), 'm³');
  assert.equal(M.meterUnit('WATER', { waterUnit: 'L' }), 'L');
  assert.equal(M.meterRate('WATER', RULE), 2850);
  assert.equal(M.initialReading('POWER', RULE), 300);
  assert.equal(M.initialReading('WATER', {}), null);
});

test('reembolso del mes: suma por medidor y conserva partidas manuales de otros conceptos', () => {
  const readings = [
    { id: 'a', meter: 'POWER', consumption: 30, unit: 'kWh', amountCents: 8700 },
    { id: 'b', meter: 'POWER', consumption: 20, unit: 'kWh', amountCents: 5800 },
    { id: 'c', meter: 'WATER', consumption: 5.75, unit: 'm³', amountCents: 16388 },
  ];
  const items = M.reimbursementItems(readings, [{ concept: 'Luz', quantity: 1, amountCents: 100 }, { concept: 'Otro', amountCents: 5000 }]);
  assert.deepEqual(items.map((item) => [item.concept, item.quantity, item.amountCents]), [['Agua', 5.75, 16388], ['Luz', 50, 14500], ['Otro', null, 5000]]);
  assert.deepEqual(items[1].readingIds, ['a', 'b']);
  assert.equal(items[1].source, 'METER');
});

test('sin lecturas conserva lo capturado a mano (compatibilidad)', () => {
  const items = M.reimbursementItems([], [{ concept: 'Agua', quantity: 6200, unit: 'L', amountCents: 21500 }]);
  assert.deepEqual(items.map((item) => [item.concept, item.amountCents]), [['Agua', 21500]]);
});

test('la lectura inicial no suma al reembolso', () => {
  const items = M.reimbursementItems([
    { id: 'i', meter: 'POWER', consumption: 0, unit: 'kWh', amountCents: 0, isInitial: true },
    { id: 'a', meter: 'POWER', consumption: 50, unit: 'kWh', amountCents: 14500 },
  ]);
  assert.deepEqual(items.map((item) => [item.concept, item.quantity, item.readingIds]), [['Luz', 50, ['a']]]);
});
