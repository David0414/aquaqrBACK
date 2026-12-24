const test = require('node:test');
const assert = require('node:assert/strict');
const { TECH_FIELDS, buildTechnicalReview, flattenPhotos, photoRule } = require('../src/utils/technicalReview');

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

function fullReadings(overrides = {}) {
  return {
    tdsIn: 420, tdsSoft: 430, tdsOut: 120, hardnessIn: 250, hardnessOut: 40,
    chlorineIn: 0.8, chlorineSoft: 0, freeChlorine: 0, phIn: 7.6, ph: 7.2,
    sedimentFilter: 'Limpio', carbonFilter: 'Bien', softenerSalt: 'Bien', membraneReplaced: false,
    uvOn: true, quartzCleaned: true, uvReplaced: false, leaks: false,
    volume5Ok: true, volume10Ok: true, volume20Ok: true, partnerSanitizationOk: true,
    ...overrides,
  };
}

function requiredPhotos(readings, skip = []) {
  const byField = {};
  for (const field of TECH_FIELDS) {
    if (skip.includes(field.key) || (field.when && !field.when(readings))) continue;
    if (photoRule(field, readings) === 'required') byField[field.key] = [PHOTO];
  }
  return { byField, extra: [] };
}

test('una revisión normal pide solo 10 fotos', () => {
  const readings = fullReadings();
  const photos = requiredPhotos(readings);
  assert.deepEqual(Object.keys(photos.byField).sort(), ['chlorineIn', 'chlorineSoft', 'freeChlorine', 'ph', 'tdsIn', 'tdsOut', 'tdsSoft', 'uvOn', 'softenerSalt', 'phIn'].sort());
  const { data } = buildTechnicalReview({ readings, photos });
  assert.equal(data.rejectionPercent, 71.4);
  assert.deepEqual(data.outOfRange, []);
  assert.equal(data.formVersion, 2);
});

test('falla si falta la foto de un medidor', () => {
  const readings = fullReadings();
  assert.throws(() => buildTechnicalReview({ readings, photos: requiredPhotos(readings, ['ph']) }), /Falta foto en: pH del producto/);
});

test('la dureza va sin foto', () => {
  const readings = fullReadings();
  const photos = requiredPhotos(readings); photos.byField.hardnessIn = [PHOTO];
  assert.throws(() => buildTechnicalReview({ readings, photos }), /no lleva foto: Dureza de entrada/);
});

test('falla si falta capturar una lectura', () => {
  const readings = fullReadings({ tdsSoft: '' });
  assert.throws(() => buildTechnicalReview({ readings, photos: requiredPhotos(readings) }), /Falta capturar: TDS después del suavizador/);
});

test('si la entrada no trae cloro, pide cuánto se agregó', () => {
  const readings = fullReadings({ chlorineIn: 0 });
  assert.throws(() => buildTechnicalReview({ readings, photos: requiredPhotos(readings) }), /Falta capturar: Cloro agregado/);
  const ok = buildTechnicalReview({ readings: { ...readings, chlorineAddedMl: 6 }, photos: requiredPhotos(readings) });
  assert.equal(ok.data.chlorineAddedMl, 6);
});

test('cambios en la máquina sí exigen foto', () => {
  const readings = fullReadings({ sedimentFilter: 'Se cambió', leaks: true });
  assert.throws(() => buildTechnicalReview({ readings, photos: requiredPhotos(readings, ['leaks']) }), /Falta foto en: ¿Hay fugas\?/);
  const { photos } = buildTechnicalReview({ readings, photos: requiredPhotos(readings) });
  assert.ok(photos.byField.sedimentFilter && photos.byField.leaks);
});

test('marca fuera de rango sin bloquear, incluido el cloro después del suavizador', () => {
  const readings = fullReadings({ ph: 9.1, freeChlorine: 0.3, tdsOut: 1200, hardnessOut: 80, chlorineSoft: 0.5, hardnessIn: 600, chlorineIn: 2 });
  const { data } = buildTechnicalReview({ readings, photos: requiredPhotos(readings) });
  assert.deepEqual(data.outOfRange.sort(), ['chlorineIn', 'chlorineSoft', 'freeChlorine', 'hardnessIn', 'hardnessOut', 'ph', 'tdsOut']);
});

test('aplana fotos y nombra conceptos viejos', () => {
  assert.deepEqual(flattenPhotos([PHOTO]), [{ fieldKey: null, label: null, src: PHOTO }]);
  const list = flattenPhotos({ byField: { ph: [PHOTO], backwashDone: [PHOTO] }, extra: [PHOTO] });
  assert.equal(list[0].label, 'pH del producto');
  assert.equal(list[1].label, 'Retrolavado del filtro realizado');
  assert.equal(list[2].label, 'Foto extra');
});

test('confirma 5, 10 y 20 litros; ya no pide presión ni segundos', () => {
  const readings = fullReadings({ volume10Ok: undefined });
  assert.throws(() => buildTechnicalReview({ readings, photos: requiredPhotos(readings) }), /Falta capturar: ¿Salen 10 L reales\?/);
  assert.ok(!TECH_FIELDS.some((f) => f.key === 'pumpPressurePsi' || f.key === 'fillSeconds'));
});
