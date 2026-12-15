const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSections, resolveRange, canDownloadLogbook, buildEvent, describeRecord, evidencePhotos } = require('../src/utils/logbook');

const machine = { id: 'AQ-001', partnerId: 'socio-1' };

test('permisos: admin, socio dueño y encargado designado', () => {
  const config = { sanitizerUserId: 'encargado-1' };
  assert.equal(canDownloadLogbook({ principal: { userId: 'x', role: 'ADMIN', active: true }, machine, config }), true);
  assert.equal(canDownloadLogbook({ principal: { userId: 'socio-1', role: 'PARTNER', active: true }, machine, config }), true);
  assert.equal(canDownloadLogbook({ principal: { userId: 'encargado-1', role: 'CUSTOMER', active: true }, machine, config }), true);
});

test('permisos: otro socio, cliente cualquiera o admin inactivo no pueden', () => {
  const config = { sanitizerUserId: 'encargado-1' };
  assert.equal(canDownloadLogbook({ principal: { userId: 'socio-2', role: 'PARTNER', active: true }, machine, config }), false);
  assert.equal(canDownloadLogbook({ principal: { userId: 'cliente', role: 'CUSTOMER', active: true }, machine, config }), false);
  assert.equal(canDownloadLogbook({ principal: { userId: 'x', role: 'ADMIN', active: false }, machine, config }), false);
  assert.equal(canDownloadLogbook({ principal: { userId: 'socio-1', role: 'PARTNER', active: false }, machine, config }), false);
  // Un socio que ya no es PARTNER (le quitaron el rol) tampoco.
  assert.equal(canDownloadLogbook({ principal: { userId: 'socio-1', role: 'CUSTOMER', active: true }, machine, config: {} }), false);
});

test('periodos: último mes, 12 meses y fechas elegidas en hora de México', () => {
  const now = new Date('2026-12-23T18:00:00Z');
  const month = resolveRange({ preset: 'month' }, now);
  assert.equal(month.from.toISOString(), '2026-11-23T18:00:00.000Z');
  const year = resolveRange({ preset: 'year' }, now);
  assert.equal(year.from.toISOString(), '2025-12-23T18:00:00.000Z');
  const custom = resolveRange({ preset: 'custom', from: '2026-12-01', to: '2026-12-15' }, now);
  assert.equal(custom.from.toISOString(), '2026-12-01T06:00:00.000Z');
  assert.equal(custom.to.toISOString(), '2026-12-16T05:59:59.999Z');
  const march31 = resolveRange({ preset: 'month' }, new Date('2026-03-31T12:00:00Z'));
  assert.equal(march31.from.toISOString(), '2026-02-28T12:00:00.000Z');
});

test('periodos inválidos', () => {
  const now = new Date('2026-12-23T18:00:00Z');
  assert.throws(() => resolveRange({ preset: 'custom', from: '2026-12-10', to: '2026-12-01' }, now), /anterior/);
  assert.throws(() => resolveRange({ preset: 'custom', from: '2023-01-01', to: '2026-12-01' }, now), /2 años/);
  assert.throws(() => resolveRange({ preset: 'custom', from: 'ayer' }, now), /fechas/);
  assert.throws(() => resolveRange({ preset: 'semana' }, now), /Periodo/);
});

test('secciones: todas por defecto y orden fijo', () => {
  assert.deepEqual(parseSections(), ['maintenance', 'sanitization', 'lab']);
  assert.deepEqual(parseSections('lab,maintenance'), ['maintenance', 'lab']);
  assert.throws(() => parseSections('otra'), /al menos una/);
});

test('evento de mantenimiento', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const event = buildEvent({ eventType: 'membrane', performedAt: '2026-12-18', notes: 'Membrana nueva 75 GPD' }, now);
  assert.equal(event.data.eventLabel, 'Cambio de membrana');
  assert.equal(event.performedAt.toISOString(), '2026-12-18T06:00:00.000Z');
  assert.throws(() => buildEvent({ eventType: 'OTHER' }, now), /Describe/);
  assert.throws(() => buildEvent({ eventType: 'X' }, now), /tipo/);
  assert.throws(() => buildEvent({ eventType: 'BACKWASH', photos: ['no-es-foto'] }, now), /foto/);
});

test('descripción de registros para el PDF', () => {
  const tech = describeRecord({ kind: 'TECHNICAL', data: { sedimentFilter: 'Se cambió', carbonFilter: 'Bien', backwashDone: true, uvOn: true, leaks: false, tdsIn: 420, tdsOut: 60, rejectionPercent: 85.7, ph: 7.1 } });
  assert.match(tech.lines[0], /Cambio de filtro de sedimentos; Retrolavado del filtro/);
  assert.deepEqual(tech.photoKeys, ['sedimentFilter', 'backwashDone']);
  const lab = describeRecord({ kind: 'LAB', labResult: 'NO_APTO', data: { laboratory: 'INESA', actionTaken: 'Sanitizado y nuevo muestreo' } });
  assert.ok(lab.lines.includes('Acción tomada: Sanitizado y nuevo muestreo'));
  const san = describeRecord({ kind: 'SANITIZATION', data: { checklist: { boquilla: true, ventana: true, cubiculo: true } } });
  assert.match(san.lines[0], /Boquilla, Ventana y puerta, Cabina/);
});

test('fotos de evidencia: revisión técnica solo de las acciones y extras', () => {
  const record = { kind: 'TECHNICAL', photos: { byField: { tdsIn: ['a'], sedimentFilter: ['b'] }, extra: ['c'] } };
  const photos = evidencePhotos(record, ['sedimentFilter']);
  assert.deepEqual(photos.map((item) => item.src), ['b', 'c']);
  assert.deepEqual(evidencePhotos({ kind: 'SANITIZATION', photos: ['x', 'y'] }, null).map((item) => item.src), ['x', 'y']);
});
