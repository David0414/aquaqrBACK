const test = require('node:test');
const assert = require('node:assert/strict');
const { TECH_FIELDS, buildTechnicalReview, flattenPhotos } = require('../src/utils/technicalReview');

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

function fullReadings(overrides = {}) {
  const values = {
    rawChlorinePresent: true, tdsIn: 420, hardnessIn: 250, sedimentFilter: 'Limpio', carbonFilter: 'Bien',
    chlorineAfterCarbon: false, softenerSalt: 'Bien', hardnessOut: 40, tdsOut: 120, ph: 7.2, freeChlorine: 0.5,
    pumpPressurePsi: 90, fillSeconds: 95, volumeOk: true, uvOn: true, quartzCleaned: true, uvReplaced: false,
    leaks: false, deepSanitized: true, partnerSanitizationOk: true,
  };
  return { ...values, ...overrides };
}

function photosFor(readings, skip = []) {
  const byField = {};
  for (const field of TECH_FIELDS) {
    if (skip.includes(field.key)) continue;
    if (field.when && !field.when(readings)) continue;
    byField[field.key] = [PHOTO];
  }
  return { byField, extra: [] };
}

test('acepta una revisión completa con foto en cada concepto', () => {
  const readings = fullReadings();
  const { data, photos } = buildTechnicalReview({ readings, photos: photosFor(readings) });
  assert.equal(data.rejectionPercent, 71.4);
  assert.deepEqual(data.outOfRange, []);
  assert.equal(Object.keys(photos.byField).length, TECH_FIELDS.length - 1); // sin cloro agregado
});

test('falla si falta la foto de un concepto', () => {
  const readings = fullReadings();
  assert.throws(() => buildTechnicalReview({ readings, photos: photosFor(readings, ['ph']) }), /Falta foto en: pH del producto/);
});

test('falla si falta capturar un concepto', () => {
  const readings = fullReadings({ ph: '' });
  assert.throws(() => buildTechnicalReview({ readings, photos: photosFor(readings) }), /Falta capturar: pH del producto/);
});

test('el cloro agregado solo se pide si el agua cruda no trae cloro', () => {
  const readings = fullReadings({ rawChlorinePresent: false, chlorineAddedMl: 6 });
  assert.throws(() => buildTechnicalReview({ readings, photos: photosFor(readings, ['chlorineAddedMl']) }), /Falta foto en: Cloro agregado/);
  const ok = buildTechnicalReview({ readings, photos: photosFor(readings) });
  assert.equal(ok.data.chlorineAddedMl, 6);
});

test('marca fuera de rango sin bloquear', () => {
  const readings = fullReadings({ ph: 9.1, freeChlorine: 0.1, tdsOut: 320, hardnessOut: 230 });
  const { data } = buildTechnicalReview({ readings, photos: photosFor(readings) });
  assert.deepEqual(data.outOfRange.sort(), ['freeChlorine', 'hardnessOut', 'ph', 'tdsOut']);
});

test('aplana fotos viejas y nuevas', () => {
  assert.deepEqual(flattenPhotos([PHOTO]), [{ fieldKey: null, label: null, src: PHOTO }]);
  const list = flattenPhotos({ byField: { ph: [PHOTO] }, extra: [PHOTO] });
  assert.equal(list[0].label, 'pH del producto');
  assert.equal(list[1].label, 'Foto extra');
});
