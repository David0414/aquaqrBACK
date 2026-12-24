// src/utils/logbook.js
// Bitácoras para COFEPRIS en PDF: mantenimiento, limpieza/sanitización y análisis de agua.
const { FIELD_LABELS, flattenPhotos } = require('./technicalReview');

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const DAY_MS = 86400000;
const MX_OFFSET = '-06:00'; // Querétaro / CDMX, sin horario de verano.
const MAX_RANGE_DAYS = 731;

const SECTIONS = {
  maintenance: { key: 'maintenance', title: 'Bitácora de mantenimiento', kinds: ['TECHNICAL', 'EVENT'] },
  sanitization: { key: 'sanitization', title: 'Bitácora de limpieza y sanitización', kinds: ['SANITIZATION'] },
  lab: { key: 'lab', title: 'Bitácora de análisis de agua', kinds: ['LAB'] },
};
const SECTION_ORDER = ['maintenance', 'sanitization', 'lab'];

const EVENT_TYPES = {
  SEDIMENT_FILTER: 'Cambio de filtro de sedimentos',
  CARBON_FILTER: 'Cambio de filtro de carbón',
  MEMBRANE: 'Cambio de membrana',
  UV_LAMP: 'Cambio de lámpara UV',
  BACKWASH: 'Retrolavado',
  SOFTENER_REGEN: 'Regeneración del suavizador',
  OTHER: 'Otro',
};

const SANITIZATION_LABELS = { boquilla: 'Boquilla', ventana: 'Ventana y puerta', cubiculo: 'Cabina / cubículo de acero', exterior: 'Exterior' };

function parseSections(value) {
  const list = String(value || 'maintenance,sanitization,lab').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  const valid = SECTION_ORDER.filter((key) => list.includes(key));
  if (!valid.length) throw fail('Elige al menos una bitácora');
  return valid;
}

function mexicoDate(text, endOfDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text || ''))) return null;
  const date = new Date(`${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}${MX_OFFSET}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function minusMonths(date, months) {
  const value = new Date(date);
  const day = value.getUTCDate();
  value.setUTCDate(1);
  value.setUTCMonth(value.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
  value.setUTCDate(Math.min(day, lastDay));
  return value;
}

// preset: month (último mes), year (últimos 12 meses) o custom con from/to (AAAA-MM-DD, hora de México).
function resolveRange({ preset, from, to } = {}, now = new Date()) {
  const kind = String(preset || 'month').toLowerCase();
  if (kind === 'month') return { preset: 'month', label: 'Último mes', from: minusMonths(now, 1), to: now };
  if (kind === 'year') return { preset: 'year', label: 'Últimos 12 meses', from: minusMonths(now, 12), to: now };
  if (kind !== 'custom') throw fail('Periodo inválido');
  const start = mexicoDate(from, false), end = mexicoDate(to, true);
  if (!start || !end) throw fail('Elige las fechas del periodo');
  if (start > end) throw fail('La fecha inicial debe ser anterior a la final');
  if (start > now) throw fail('La fecha inicial no puede ser futura');
  if ((end - start) / DAY_MS > MAX_RANGE_DAYS) throw fail('El periodo máximo es de 2 años');
  return { preset: 'custom', label: 'Periodo elegido', from: start, to: end > now ? now : end };
}

// Admin: todas. Socio: sus máquinas. Encargado designado: la máquina asignada.
function canDownloadLogbook({ principal, machine, config }) {
  if (!principal || !machine) return false;
  if (principal.role === 'ADMIN' && principal.active) return true;
  if (config?.sanitizerUserId && config.sanitizerUserId === principal.userId) return true;
  return Boolean(machine.partnerId && machine.partnerId === principal.userId && principal.role === 'PARTNER' && principal.active !== false);
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_PHOTO_CHARS = 1_600_000;

function validPhoto(value) {
  if (typeof value !== 'string' || value.length > MAX_PHOTO_CHARS) return false;
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]+$/i.exec(value);
  return Boolean(match && IMAGE_TYPES.includes(match[1].toLowerCase()));
}

// Evento suelto de mantenimiento (cambio de filtro, membrana, lámpara, retrolavado, regeneración...).
function buildEvent(body, now = new Date()) {
  const eventType = String(body?.eventType || '').toUpperCase();
  if (!EVENT_TYPES[eventType]) throw fail('Elige el tipo de mantenimiento');
  const performedAt = body?.performedAt ? (mexicoDate(body.performedAt, false) || new Date(body.performedAt)) : now;
  if (Number.isNaN(performedAt.getTime()) || performedAt > new Date(now.getTime() + DAY_MS)) throw fail('Fecha inválida');
  const notes = body?.notes ? String(body.notes).trim().slice(0, 500) || null : null;
  if (eventType === 'OTHER' && !notes) throw fail('Describe el mantenimiento realizado');
  const photos = Array.isArray(body?.photos) ? body.photos : [];
  if (photos.length > 2) throw fail('Máximo 2 fotos');
  if (!photos.every(validPhoto)) throw fail('Alguna foto no es válida o es muy pesada');
  return { performedAt, data: { eventType, eventLabel: EVENT_TYPES[eventType] }, photos, notes };
}

const yesNo = (value) => (value === true ? 'Sí' : value === false ? 'No' : '—');
const TECH_ACTIONS = [
  { key: 'sedimentFilter', test: (v) => v === 'Se cambió', label: 'Cambio de filtro de sedimentos' },
  { key: 'carbonFilter', test: (v) => v === 'Se cambió', label: 'Cambio de filtro de carbón' },
  { key: 'membraneReplaced', test: (v) => v === true, label: 'Cambio de membrana' },
  { key: 'uvReplaced', test: (v) => v === true, label: 'Cambio de lámpara UV' },
  { key: 'backwashDone', test: (v) => v === true, label: 'Retrolavado del filtro' },
  { key: 'softenerRegenerated', test: (v) => v === true, label: 'Regeneración del suavizador' },
  { key: 'softenerSalt', test: (v) => v === 'Se rellenó', label: 'Relleno de sal del suavizador' },
  { key: 'quartzCleaned', test: (v) => v === true, label: 'Limpieza del tubo de cuarzo UV' },
  { key: 'deepSanitized', test: (v) => v === true, label: 'Sanitizado profundo del equipo' },
];

// Convierte un registro en líneas de texto para el PDF y elige qué fotos van como evidencia.
function describeRecord(record) {
  const data = record.data || {};
  if (record.kind === 'EVENT') {
    return { title: data.eventLabel || EVENT_TYPES[data.eventType] || 'Mantenimiento', lines: record.notes ? [`Notas: ${record.notes}`] : [], photoKeys: null };
  }
  if (record.kind === 'TECHNICAL') {
    const actions = TECH_ACTIONS.filter((item) => item.test(data[item.key])).map((item) => item.label);
    const lines = [`Acciones: ${actions.length ? actions.join('; ') : 'Revisión sin cambios de consumibles'}`];
    const readings = [];
    if (data.tdsIn != null || data.tdsOut != null) readings.push(`TDS entrada ${data.tdsIn ?? '—'}${data.tdsSoft != null ? ` / suavizador ${data.tdsSoft}` : ''} / producto ${data.tdsOut ?? '—'} ppm${data.rejectionPercent != null ? ` (rechazo ${data.rejectionPercent}%)` : ''}`);
    if (data.hardnessIn != null || data.hardnessOut != null) readings.push(`dureza entrada ${data.hardnessIn ?? '—'} / suavizador ${data.hardnessOut ?? '—'} mg/L`);
    if (data.chlorineIn != null || data.chlorineSoft != null) readings.push(`cloro entrada ${data.chlorineIn ?? '—'} / suavizador ${data.chlorineSoft ?? '—'} mg/L${data.chlorineAddedMl != null ? ` (se agregaron ${data.chlorineAddedMl} ml)` : ''}`);
    if (data.freeChlorine != null) readings.push(`cloro libre producto ${data.freeChlorine} mg/L`);
    if (data.ph != null) readings.push(`pH ${data.phIn != null ? `entrada ${data.phIn} / salida ` : ''}${data.ph}`);
    if (readings.length) lines.push(`Lecturas: ${readings.join(' · ')}`);
    lines.push(`Lámpara UV enciende: ${yesNo(data.uvOn)} · Fugas: ${yesNo(data.leaks)}`);
    if (Array.isArray(data.outOfRange) && data.outOfRange.length) {
      lines.push(`Fuera de rango: ${data.outOfRange.map((key) => FIELD_LABELS[key] || key).join(', ')}`);
    }
    if (record.notes) lines.push(`Observaciones: ${record.notes}`);
    const photoKeys = TECH_ACTIONS.filter((item) => item.test(data[item.key])).map((item) => item.key);
    return { title: 'Revisión técnica', lines, photoKeys };
  }
  if (record.kind === 'SANITIZATION') {
    const checklist = data.checklist || {};
    const zones = Object.keys(checklist).filter((key) => checklist[key]).map((key) => SANITIZATION_LABELS[key] || key);
    const lines = [`Zonas sanitizadas: ${zones.length ? zones.join(', ') : '—'}`];
    if (record.notes) lines.push(`Notas: ${record.notes}`);
    return { title: 'Limpieza y sanitización', lines, photoKeys: null };
  }
  if (record.kind === 'LAB') {
    const lines = [
      `Laboratorio: ${data.laboratory || '—'}`,
      `Resultado: ${record.labResult === 'APTO' ? 'APTO (cumple)' : record.labResult === 'NO_APTO' ? 'NO APTO' : '—'}`,
    ];
    if (data.parameters) lines.push(`Parámetros: ${data.parameters}`);
    lines.push(`Acción tomada: ${data.actionTaken || (record.labResult === 'APTO' ? 'Ninguna, resultado conforme' : '—')}`);
    if (record.notes) lines.push(`Notas: ${record.notes}`);
    lines.push('El reporte original del laboratorio está guardado en la app.');
    return { title: 'Análisis de agua', lines, photoKeys: [] };
  }
  return { title: record.kind, lines: [], photoKeys: [] };
}

// Fotos de evidencia de un registro (máximo `limit`). photoKeys null = todas.
function evidencePhotos(record, photoKeys, limit = 4) {
  if (photoKeys && !photoKeys.length && record.kind !== 'TECHNICAL') return [];
  const list = flattenPhotos(record.photos);
  const chosen = photoKeys === null ? list : list.filter((item) => photoKeys.includes(item.fieldKey) || item.fieldKey === null);
  return chosen.slice(0, limit);
}

module.exports = {
  SECTIONS, SECTION_ORDER, EVENT_TYPES, SANITIZATION_LABELS,
  parseSections, resolveRange, canDownloadLogbook, buildEvent, describeRecord, evidencePhotos, mexicoDate,
};
