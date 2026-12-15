// src/utils/technicalReview.js
// Revisión técnica: cada concepto lleva su propia foto de evidencia, como en el portal anterior.
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_PHOTO_CHARS = 1_600_000; // ~1.2 MB por foto (data URL)
const MAX_PHOTOS_PER_FIELD = 2;
const MAX_EXTRA_PHOTOS = 3;

// range: valores fuera de rango se guardan y se marcan, pero no bloquean el registro.
const TECH_FIELDS = [
  { key: 'rawChlorinePresent', label: '¿El agua cruda trae cloro?', type: 'bool' },
  { key: 'chlorineAddedMl', label: 'Cloro agregado al tanque (ml)', type: 'number', max: 1000, when: (r) => r.rawChlorinePresent === false },
  { key: 'tdsIn', label: 'TDS de entrada (ppm)', type: 'number', max: 5000 },
  { key: 'hardnessIn', label: 'Dureza de entrada', type: 'number', max: 5000 },
  { key: 'sedimentFilter', label: 'Filtro de sedimentos', type: 'select', options: ['Limpio', 'Sucio', 'Se cambió'] },
  { key: 'carbonFilter', label: 'Filtro mixto (carbón)', type: 'select', options: ['Bien', 'Sucio', 'Se cambió'] },
  { key: 'chlorineAfterCarbon', label: '¿Hay cloro después del carbón?', type: 'bool' },
  { key: 'softenerSalt', label: 'Sal del suavizador', type: 'select', options: ['Bien', 'Se rellenó'] },
  { key: 'backwashDone', label: 'Retrolavado del filtro realizado', type: 'bool', photoOptional: true },
  { key: 'softenerRegenerated', label: 'Regeneración del suavizador realizada', type: 'bool', photoOptional: true },
  { key: 'hardnessOut', label: 'Dureza a la salida del suavizador', type: 'number', max: 5000, range: { max: 200, unit: 'mg/L' } },
  { key: 'tdsOut', label: 'TDS del producto (ppm)', type: 'number', max: 5000, range: { min: 50, max: 300, unit: 'ppm' } },
  { key: 'ph', label: 'pH del producto', type: 'number', max: 14, range: { min: 6.5, max: 8.5, unit: 'pH' } },
  { key: 'freeChlorine', label: 'Cloro libre en producto (mg/L)', type: 'number', max: 50, range: { min: 0.2, max: 1.5, unit: 'mg/L' } },
  { key: 'membraneReplaced', label: '¿Se cambió la membrana?', type: 'bool', photoOptional: true },
  { key: 'pumpPressurePsi', label: 'Presión de la bomba (psi)', type: 'number', max: 500 },
  { key: 'fillSeconds', label: 'Segundos para llenar 20 L', type: 'number', max: 3600 },
  { key: 'volumeOk', label: '¿Salieron 20 L reales?', type: 'bool' },
  { key: 'uvOn', label: '¿La lámpara UV enciende?', type: 'bool' },
  { key: 'quartzCleaned', label: '¿Se limpió el tubo de cuarzo?', type: 'bool' },
  { key: 'uvReplaced', label: '¿Se cambió la lámpara hoy?', type: 'bool' },
  { key: 'leaks', label: '¿Hay fugas?', type: 'bool' },
  { key: 'deepSanitized', label: '¿Sanitizado profundo hecho?', type: 'bool' },
  { key: 'partnerSanitizationOk', label: '¿La sanitización semanal se ve bien?', type: 'bool' },
];

function validDataUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_PHOTO_CHARS) return false;
  const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]+$/i.exec(value);
  return Boolean(match && IMAGE_TYPES.includes(match[1].toLowerCase()));
}

function readValue(field, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (field.type === 'bool') {
    if (raw === true || raw === 'true' || raw === 'si') return true;
    if (raw === false || raw === 'false' || raw === 'no') return false;
    throw fail(`Revisa: ${field.label}`);
  }
  if (field.type === 'select') {
    const text = String(raw).trim();
    if (!field.options.includes(text)) throw fail(`Revisa: ${field.label}`);
    return text;
  }
  const number = Number(raw);
  if (!Number.isFinite(number) || number < 0 || number > field.max) throw fail(`Revisa el número de: ${field.label}`);
  return Math.round(number * 100) / 100;
}

function outOfRange(field, value) {
  if (!field.range || value === null) return false;
  return (field.range.min !== undefined && value < field.range.min) || (field.range.max !== undefined && value > field.range.max);
}

// Fotos: { byField: { tdsIn: [dataUrl], ... }, extra: [dataUrl] }.
function buildTechnicalReview(body) {
  const raw = body?.readings || {};
  const data = {};
  for (const field of TECH_FIELDS) data[field.key] = readValue(field, raw[field.key]);

  const applies = TECH_FIELDS.filter((field) => !field.when || field.when(data));
  const missing = applies.find((field) => data[field.key] === null);
  if (missing) throw fail(`Falta capturar: ${missing.label}`);

  const sent = body?.photos && typeof body.photos === 'object' && !Array.isArray(body.photos) ? body.photos : {};
  const sentByField = sent.byField && typeof sent.byField === 'object' ? sent.byField : {};
  const byField = {};
  for (const field of applies) {
    const list = Array.isArray(sentByField[field.key]) ? sentByField[field.key] : [];
    if (!list.length && field.photoOptional) continue;
    if (!list.length) throw fail(`Falta foto en: ${field.label}`);
    if (list.length > MAX_PHOTOS_PER_FIELD) throw fail(`Máximo ${MAX_PHOTOS_PER_FIELD} fotos en: ${field.label}`);
    if (!list.every(validDataUrl)) throw fail(`La foto de "${field.label}" no es válida o es muy pesada`);
    byField[field.key] = list;
  }
  const extra = Array.isArray(sent.extra) ? sent.extra : [];
  if (extra.length > MAX_EXTRA_PHOTOS) throw fail(`Máximo ${MAX_EXTRA_PHOTOS} fotos extra`);
  if (!extra.every(validDataUrl)) throw fail('Alguna foto extra no es válida o es muy pesada');

  const { tdsIn, tdsOut } = data;
  data.rejectionPercent = tdsIn > 0 && tdsOut !== null ? Math.round((1 - tdsOut / tdsIn) * 1000) / 10 : null;
  data.outOfRange = TECH_FIELDS.filter((field) => outOfRange(field, data[field.key])).map((field) => field.key);
  data.photoFormat = 'BY_FIELD';
  return { data, photos: { byField, extra } };
}

// Lista plana de fotos para registros viejos (arreglo) o nuevos (por concepto).
function flattenPhotos(photos) {
  if (Array.isArray(photos)) return photos.map((src) => ({ fieldKey: null, label: null, src }));
  if (!photos || typeof photos !== 'object') return [];
  const labels = Object.fromEntries(TECH_FIELDS.map((field) => [field.key, field.label]));
  const list = [];
  for (const [key, items] of Object.entries(photos.byField || {})) {
    for (const src of items || []) list.push({ fieldKey: key, label: labels[key] || key, src });
  }
  for (const src of photos.extra || []) list.push({ fieldKey: null, label: 'Foto extra', src });
  return list;
}

module.exports = { TECH_FIELDS, buildTechnicalReview, flattenPhotos, outOfRange, MAX_PHOTOS_PER_FIELD };
