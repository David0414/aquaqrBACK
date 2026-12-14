// src/utils/meters.js
// Reembolso de agua y luz por lecturas de medidor (contrato de comodato: AGUA/24 cubre agua y luz del equipo).
// Cada lectura toma la anterior del mismo medidor (o la inicial de la regla), calcula consumo × tarifa
// y el total del mes se vuelve el corte REIMBURSEMENT de la máquina.
const { prisma } = require('../db');
const { fail, isMonth, saveReimbursements, normalizeReimbursements } = require('./settlements');

const METERS = { POWER: 'POWER', WATER: 'WATER' };
const WATER_UNITS = { M3: 'm³', L: 'L' };
const CONCEPTS = { POWER: 'Luz', WATER: 'Agua' };
const PHOTO_MAX_CHARS = 11 * 1024 * 1024;

function meterUnit(meter, rule) {
  return meter === METERS.POWER ? 'kWh' : WATER_UNITS[rule?.waterUnit] || WATER_UNITS.M3;
}

function meterRate(meter, rule) {
  const rate = meter === METERS.POWER ? rule?.kwhRateCents : rule?.waterRateCents;
  return rate == null ? null : Math.max(0, Math.round(Number(rate)));
}

function initialReading(meter, rule) {
  const value = meter === METERS.POWER ? rule?.initialKwh : rule?.initialWater;
  return value == null || value === '' ? null : Number(value);
}

// Consumo y monto de una lectura nueva contra la anterior.
function readingCalc(previousReading, reading, rateCents) {
  const toNumber = (value) => (value === null || value === undefined || String(value).trim() === '' ? NaN : Number(value));
  const prev = toNumber(previousReading), next = toNumber(reading), rate = Math.round(toNumber(rateCents));
  if (!Number.isFinite(next) || next < 0) throw fail('Escribe la lectura del medidor');
  if (!Number.isFinite(prev)) throw fail('Registra primero la lectura inicial del medidor (con foto)');
  if (!Number.isFinite(rate) || rate < 0) throw fail('Falta configurar tarifa de este medidor en la regla de la máquina; no se generó corte');
  if (next < prev) throw fail(`La lectura nueva (${next}) no puede ser menor que la anterior (${prev})`);
  const consumption = Math.round((next - prev) * 1000) / 1000;
  return { previousReading: prev, reading: next, consumption, rateCents: rate, amountCents: Math.round(consumption * rate) };
}

// Partidas del reembolso del mes: una por medidor con lecturas; conserva las partidas manuales de otros conceptos.
function reimbursementItems(readings, stored = []) {
  const items = [];
  for (const meter of [METERS.WATER, METERS.POWER]) {
    const rows = readings.filter((item) => item.meter === meter && !item.isInitial);
    if (!rows.length) continue;
    const quantity = Math.round(rows.reduce((sum, item) => sum + Number(item.consumption || 0), 0) * 1000) / 1000;
    items.push({ concept: CONCEPTS[meter], quantity, unit: rows[0].unit, amountCents: rows.reduce((sum, item) => sum + Number(item.amountCents || 0), 0),
      source: 'METER', readingIds: rows.map((item) => item.id) });
  }
  const metered = new Set(items.map((item) => item.concept));
  const manual = normalizeReimbursements((Array.isArray(stored) ? stored : []).filter((item) => item?.source !== 'METER' && !metered.has(item?.concept)));
  return [...items, ...manual];
}

function validPhoto(photo) {
  const dataUrl = String(photo?.dataUrl || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(dataUrl)) throw fail('Sube la foto del medidor');
  if (dataUrl.length > PHOTO_MAX_CHARS) throw fail('La foto pesa demasiado');
  return { dataUrl, name: String(photo?.name || 'medidor').slice(0, 120), uploadedAt: new Date().toISOString() };
}

const READING_FIELDS = { id: true, machineId: true, meter: true, reading: true, previousReading: true, consumption: true, unit: true,
  rateCents: true, amountCents: true, month: true, isInitial: true, readAt: true, createdAt: true };

async function lastReading(machineId, meter, client = prisma) {
  return client.meterReading.findFirst({ where: { machineId, meter }, orderBy: [{ readAt: 'desc' }, { createdAt: 'desc' }], select: READING_FIELDS });
}

async function previewReading(machineId, meter, reading, client = prisma) {
  if (!Object.values(METERS).includes(meter)) throw fail('Elige el medidor de luz o de agua');
  const rule = await client.partnerSettlementRule.findUnique({ where: { machineId } });
  if (!rule) throw fail('Esta máquina no tiene regla de reparto; configúrala primero');
  const last = await lastReading(machineId, meter, client);
  const previous = last ? last.reading : initialReading(meter, rule);
  return { meter, unit: meterUnit(meter, rule), concept: CONCEPTS[meter], previousFrom: last ? 'LAST' : 'INITIAL',
    ...readingCalc(previous, reading, meterRate(meter, rule)) };
}

// Recalcula el reembolso del mes de la máquina a partir de sus lecturas y actualiza su corte.
async function syncMonthReimbursement(machineId, month, client = prisma) {
  const machine = await client.machine.findUnique({ where: { id: machineId }, select: { id: true, partnerId: true } });
  if (!machine?.partnerId) throw fail('La máquina no tiene socio asignado');
  const readings = await client.meterReading.findMany({ where: { machineId, month }, orderBy: { readAt: 'asc' }, select: READING_FIELDS });
  const stored = await client.partnerMonthlySummary.findUnique({ where: { partnerId_month: { partnerId: machine.partnerId, month } } }).catch(() => null);
  const items = reimbursementItems(readings, stored?.reimbursements);
  await saveReimbursements(machine.partnerId, month, machineId, items, client);
  return items;
}

async function recordReading({ machineId, meter, reading, photo, month, userId }, client = prisma) {
  if (!isMonth(month)) throw fail('Indica el mes del reembolso');
  const image = validPhoto(photo);
  const calc = await previewReading(machineId, meter, reading, client);
  const saved = await client.meterReading.create({ data: {
    machineId, meter, reading: calc.reading, previousReading: calc.previousReading, consumption: calc.consumption,
    unit: calc.unit, rateCents: calc.rateCents, amountCents: calc.amountCents, month, photo: image, createdById: userId || null,
  }, select: READING_FIELDS });
  try { await syncMonthReimbursement(machineId, month, client); }
  catch (error) { await client.meterReading.delete({ where: { id: saved.id } }).catch(() => {}); throw error; }
  return saved;
}

// Lectura inicial (instalación) con foto. Se puede reemplazar mientras no haya lecturas posteriores de ese medidor.
async function recordInitialReading({ machineId, meter, reading, photo, month, userId }, client = prisma) {
  if (!Object.values(METERS).includes(meter)) throw fail('Elige el medidor de luz o de agua');
  if (!isMonth(month)) throw fail('Indica el mes');
  const value = reading === null || reading === undefined || String(reading).trim() === '' ? NaN : Number(reading);
  if (!Number.isFinite(value) || value < 0) throw fail('Escribe la lectura inicial del medidor');
  const image = validPhoto(photo);
  const rule = await client.partnerSettlementRule.findUnique({ where: { machineId } });
  if (!rule) throw fail('Esta máquina no tiene regla de reparto; configúrala primero');
  const later = await client.meterReading.findFirst({ where: { machineId, meter, isInitial: false }, select: { id: true } });
  if (later) throw fail('Este medidor ya tiene lecturas registradas; la lectura inicial ya no se puede cambiar', 409);
  await client.meterReading.deleteMany({ where: { machineId, meter, isInitial: true } });
  return client.meterReading.create({ data: {
    machineId, meter, reading: value, previousReading: value, consumption: 0, unit: meterUnit(meter, rule), rateCents: meterRate(meter, rule) || 0,
    amountCents: 0, month, photo: image, isInitial: true, createdById: userId || null,
  }, select: READING_FIELDS });
}

// Solo se puede borrar la última lectura de cada medidor (para corregir un error de captura).
async function deleteReading(id, client = prisma) {
  const item = await client.meterReading.findUnique({ where: { id: String(id || '') } });
  if (!item) throw fail('Lectura no encontrada', 404);
  const last = await lastReading(item.machineId, item.meter, client);
  if (last?.id !== item.id) throw fail('Solo se puede borrar la última lectura de cada medidor', 409);
  await client.meterReading.delete({ where: { id: item.id } });
  if (item.isInitial) { const { photo: _p, ...rest } = item; return rest; }
  try { await syncMonthReimbursement(item.machineId, item.month, client); }
  catch (error) {
    await client.meterReading.create({ data: item }).catch(() => {});
    throw error;
  }
  const { photo: _photo, ...rest } = item;
  return rest;
}

module.exports = { METERS, WATER_UNITS, CONCEPTS, READING_FIELDS, meterUnit, meterRate, initialReading, readingCalc, reimbursementItems,
  lastReading, previewReading, recordReading, recordInitialReading, deleteReading, syncMonthReimbursement };
