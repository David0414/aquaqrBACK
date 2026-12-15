// src/utils/maintenance.js
// Mantenimiento de máquinas: sanitización semanal (socio o encargado),
// revisión técnica (cada 15 días) y análisis de laboratorio (mensual).
const { prisma } = require('../db');
const { buildTechnicalReview } = require('./technicalReview');

const DAY_MS = 86400000;
const KINDS = { SANITIZATION: 'SANITIZATION', TECHNICAL: 'TECHNICAL', LAB: 'LAB', EVENT: 'EVENT' };
const LAB_RESULTS = ['APTO', 'NO_APTO'];
// Días de atraso a partir de los cuales escala la alerta de sanitización.
const LEVELS = { OK: 0, DUE: 1, LATE: 2, CRITICAL: 3 };
const LATE_AFTER_DAYS = 1;
const CRITICAL_AFTER_DAYS = 3;
// El sello "Agua verificada" exige un análisis APTO no mayor a este número de días.
const LAB_VALID_DAYS = 45;

const DEFAULTS = { sanitizationIntervalDays: 7, technicalIntervalDays: 15, labIntervalDays: 30 };

const SANITIZATION_ITEMS = ['boquilla', 'ventana', 'cubiculo', 'exterior'];
const MAX_PHOTO_CHARS = 1_600_000; // ~1.2 MB por foto (data URL)
const MAX_REPORT_CHARS = 6_000_000; // ~4.5 MB por reporte (data URL)

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function startOfDay(date) {
  const value = new Date(date);
  value.setHours(0, 0, 0, 0);
  return value;
}

function daysBetween(from, to) {
  return Math.floor((startOfDay(to) - startOfDay(from)) / DAY_MS);
}

// Calcula el estado de una tarea periódica. `anchor` se usa cuando nunca se ha hecho.
function periodicStatus(lastAt, intervalDays, anchor, now = new Date()) {
  const base = lastAt || anchor || null;
  if (!base) return { lastAt: null, dueAt: null, daysLate: null };
  const dueAt = new Date(startOfDay(base).getTime() + intervalDays * DAY_MS);
  return { lastAt: lastAt || null, dueAt, daysLate: daysBetween(dueAt, now) };
}

function sanitizationLevel(daysLate) {
  if (daysLate === null || daysLate === undefined || daysLate < 0) return LEVELS.OK;
  if (daysLate >= CRITICAL_AFTER_DAYS) return LEVELS.CRITICAL;
  if (daysLate >= LATE_AFTER_DAYS) return LEVELS.LATE;
  return LEVELS.DUE;
}

function levelName(level) {
  return Object.keys(LEVELS).find((key) => LEVELS[key] === level) || 'OK';
}

function isVerified({ lastLab, sanitization }, now = new Date()) {
  if (!lastLab || lastLab.labResult !== 'APTO') return false;
  if (daysBetween(lastLab.performedAt, now) > LAB_VALID_DAYS) return false;
  if (!sanitization?.lastAt) return false;
  return sanitizationLevel(sanitization.daysLate) < LEVELS.CRITICAL;
}

function validDataUrl(value, kinds, max) {
  if (typeof value !== 'string' || value.length > max) return false;
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]+$/i.exec(value);
  return Boolean(match && kinds.includes(match[1].toLowerCase()));
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function cleanText(value, max = 1000) {
  if (value === undefined || value === null) return null;
  return String(value).trim().slice(0, max) || null;
}

function parsePhotos(photos, { min, max }) {
  const list = Array.isArray(photos) ? photos : [];
  if (list.length < min) throw fail(min === 1 ? 'Agrega al menos una foto' : `Agrega al menos ${min} fotos`);
  if (list.length > max) throw fail(`Máximo ${max} fotos`);
  if (!list.every((photo) => validDataUrl(photo, IMAGE_TYPES, MAX_PHOTO_CHARS))) throw fail('Alguna foto no es válida o es muy pesada');
  return list;
}

function buildSanitization(body) {
  const checklist = body?.checklist || {};
  const done = Object.fromEntries(SANITIZATION_ITEMS.map((item) => [item, checklist[item] === true]));
  if (!SANITIZATION_ITEMS.every((item) => done[item])) throw fail('Marca todas las zonas sanitizadas');
  return { data: { checklist: done }, photos: parsePhotos(body?.photos, { min: 1, max: 2 }), notes: cleanText(body?.notes, 500) };
}

function buildTechnical(body) {
  const { data, photos } = buildTechnicalReview(body);
  return { data, photos, notes: cleanText(body?.notes, 1000) };
}

function buildLab(body) {
  const result = String(body?.result || '').toUpperCase();
  if (!LAB_RESULTS.includes(result)) throw fail('Indica si el resultado fue apto o no apto');
  const performedAt = body?.performedAt ? new Date(body.performedAt) : new Date();
  if (Number.isNaN(performedAt.getTime()) || performedAt > new Date(Date.now() + DAY_MS)) throw fail('Fecha del análisis inválida');
  const report = body?.report || null;
  if (report && !validDataUrl(report, [...IMAGE_TYPES, 'application/pdf'], MAX_REPORT_CHARS)) throw fail('El reporte debe ser PDF o imagen de hasta 4 MB');
  return {
    performedAt,
    labResult: result,
    labReport: report,
    data: { laboratory: cleanText(body?.laboratory, 120), parameters: cleanText(body?.parameters, 300), actionTaken: cleanText(body?.actionTaken, 500) },
    notes: cleanText(body?.notes, 500),
  };
}

async function getConfig(machineId, client = prisma) {
  const config = await client.machineMaintenance.findUnique({ where: { machineId } });
  return { ...DEFAULTS, ...(config || {}), machineId };
}

async function lastRecord(machineId, kind, client = prisma, extra = {}) {
  return client.maintenanceRecord.findFirst({
    where: { machineId, kind, ...extra },
    orderBy: { performedAt: 'desc' },
    select: { id: true, performedAt: true, labResult: true, performedById: true, data: true },
  });
}

async function machineStatus(machine, client = prisma, now = new Date()) {
  const config = await getConfig(machine.id, client);
  const [lastSan, lastTech, lastLab] = await Promise.all([
    lastRecord(machine.id, KINDS.SANITIZATION, client),
    lastRecord(machine.id, KINDS.TECHNICAL, client),
    lastRecord(machine.id, KINDS.LAB, client),
  ]);
  // Una máquina sin registros empieza a contar desde que se configuró su mantenimiento.
  const anchor = config.createdAt || null;
  const sanitization = periodicStatus(lastSan?.performedAt, config.sanitizationIntervalDays, anchor, now);
  const level = sanitizationLevel(sanitization.daysLate);
  return {
    machineId: machine.id,
    sanitizerUserId: config.sanitizerUserId || null,
    sanitization: { ...sanitization, level: levelName(level) },
    technical: periodicStatus(lastTech?.performedAt, config.technicalIntervalDays, anchor, now),
    lab: { ...periodicStatus(lastLab?.performedAt, config.labIntervalDays, anchor, now), result: lastLab?.labResult || null },
    uvInstalledAt: config.uvInstalledAt || null,
    lastTechnicalReadings: lastTech?.data || null,
    verified: isVerified({ lastLab, sanitization }, now),
  };
}

// ¿Quién puede registrar la sanitización de una máquina?
function canSanitize({ principal, machine, config }) {
  if (principal?.role === 'ADMIN' && principal.active) return true;
  if (config?.sanitizerUserId && config.sanitizerUserId === principal?.userId) return true;
  return Boolean(machine.partnerId && machine.partnerId === principal?.userId && principal.active !== false);
}

module.exports = {
  KINDS, LEVELS, LAB_VALID_DAYS, SANITIZATION_ITEMS, DEFAULTS,
  periodicStatus, sanitizationLevel, levelName, isVerified, daysBetween,
  buildSanitization, buildTechnical, buildLab, getConfig, machineStatus, canSanitize, fail,
};
