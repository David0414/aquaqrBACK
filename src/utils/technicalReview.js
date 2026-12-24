// src/utils/technicalReview.js
// Revisión técnica: lecturas por vaso de muestra y revisión de la máquina, con foto donde sirve de evidencia.
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_PHOTO_CHARS = 1_600_000; // ~1.2 MB por foto (data URL)
const MAX_PHOTOS_PER_FIELD = 2;
const MAX_EXTRA_PHOTOS = 3;

// La revisión sigue el orden de trabajo en sitio: tres vasos de muestra
// (entrada, después del suavizador y salida) medidos prueba por prueba,
// y después lo que se revisa en la máquina.
// photo: 'required' (siempre), 'optional', o una función que decide según lo capturado.
// range: valores fuera de rango se guardan y se marcan, pero no bloquean el registro.
// Entrada: NOM-127-SSA1-2021. Salida: cloro libre NOM-201-SSA1-2015 (máx. 0.1); pH y TDS NOM-127.
// Suavizador: control interno.
const changed = (value) => value === 'Se cambió' || value === 'Se rellenó' || value === true;
const TECH_FIELDS = [
  // Muestras: TDS (medidor de pluma, la foto muestra el número)
  { key: 'tdsIn', group: 'samples', test: 'TDS', point: 'Entrada', label: 'TDS de entrada (ppm)', type: 'number', max: 5000, photo: 'required', range: { max: 1000, unit: 'ppm' } },
  { key: 'tdsSoft', group: 'samples', test: 'TDS', point: 'Después del suavizador', label: 'TDS después del suavizador (ppm)', type: 'number', max: 5000, photo: 'required' },
  { key: 'tdsOut', group: 'samples', test: 'TDS', point: 'Salida', label: 'TDS del producto (ppm)', type: 'number', max: 5000, photo: 'required', range: { max: 1000, unit: 'ppm' } },
  // Dureza (kit de gotas: solo el número)
  { key: 'hardnessIn', group: 'samples', test: 'Dureza', point: 'Entrada', label: 'Dureza de entrada (mg/L)', type: 'number', max: 5000, photo: 'none', range: { max: 500, unit: 'mg/L' } },
  { key: 'hardnessOut', group: 'samples', test: 'Dureza', point: 'Después del suavizador', label: 'Dureza después del suavizador (mg/L)', type: 'number', max: 5000, photo: 'none', range: { max: 50, unit: 'mg/L' } },
  // Cloro (kit de color: foto del vaso)
  { key: 'chlorineIn', group: 'samples', test: 'Cloro', point: 'Entrada', label: 'Cloro de entrada (mg/L)', type: 'number', max: 50, photo: 'required', range: { min: 0.2, max: 1.5, unit: 'mg/L' } },
  { key: 'chlorineAddedMl', group: 'samples', test: 'Cloro', point: 'Cloro agregado al tanque', label: 'Cloro agregado al tanque (ml)', type: 'number', max: 1000, photo: 'optional', when: (r) => r.chlorineIn === 0 },
  { key: 'chlorineSoft', group: 'samples', test: 'Cloro', point: 'Después del suavizador', label: 'Cloro después del suavizador (mg/L)', type: 'number', max: 50, photo: 'required', range: { max: 0.1, unit: 'mg/L' } },
  { key: 'freeChlorine', group: 'samples', test: 'Cloro', point: 'Salida', label: 'Cloro libre del producto (mg/L)', type: 'number', max: 50, photo: 'required', range: { max: 0.1, unit: 'mg/L' } },
  // pH (la ósmosis baja el pH: se mide en entrada y salida)
  { key: 'phIn', group: 'samples', test: 'pH', point: 'Entrada', label: 'pH de entrada', type: 'number', max: 14, photo: 'required', range: { min: 6.5, max: 8.5, unit: 'pH' } },
  { key: 'ph', group: 'samples', test: 'pH', point: 'Salida', label: 'pH del producto', type: 'number', max: 14, photo: 'required', range: { min: 6.5, max: 8.5, unit: 'pH' } },
  // En la máquina: foto solo si se cambió, se rellenó o hay un problema
  { key: 'sedimentFilter', group: 'machine', label: 'Filtro de sedimentos', type: 'select', options: ['Limpio', 'Sucio', 'Se cambió'], photo: (r) => (r.sedimentFilter === 'Se cambió' ? 'required' : 'optional') },
  { key: 'carbonFilter', group: 'machine', label: 'Filtro mixto (carbón)', type: 'select', options: ['Bien', 'Sucio', 'Se cambió'], photo: (r) => (r.carbonFilter === 'Se cambió' ? 'required' : 'optional') },
  { key: 'softenerSalt', group: 'machine', label: 'Sal del suavizador', type: 'select', options: ['Bien', 'Se rellenó'], photo: 'required', hint: 'Foto del tanque de salmuera' },
  { key: 'membraneReplaced', group: 'machine', label: '¿Se cambió la membrana?', type: 'bool', photo: (r) => (r.membraneReplaced ? 'required' : 'optional') },
  { key: 'uvOn', group: 'machine', label: '¿La lámpara UV enciende?', type: 'bool', photo: 'required' },
  { key: 'quartzCleaned', group: 'machine', label: '¿Se limpió el tubo de cuarzo?', type: 'bool', photo: 'optional' },
  { key: 'uvReplaced', group: 'machine', label: '¿Se cambió la lámpara UV?', type: 'bool', photo: (r) => (r.uvReplaced ? 'required' : 'optional') },
  { key: 'leaks', group: 'machine', label: '¿Hay fugas?', type: 'bool', photo: (r) => (r.leaks ? 'required' : 'optional') },
  { key: 'volume5Ok', group: 'machine', label: '¿Salen 5 L reales?', type: 'bool', photo: 'optional' },
  { key: 'volume10Ok', group: 'machine', label: '¿Salen 10 L reales?', type: 'bool', photo: 'optional' },
  { key: 'volume20Ok', group: 'machine', label: '¿Salen 20 L reales?', type: 'bool', photo: 'optional' },
  { key: 'partnerSanitizationOk', group: 'machine', label: '¿La sanitización semanal se ve bien?', type: 'bool', photo: (r) => (r.partnerSanitizationOk === false ? 'required' : 'optional') },
  { key: 'valveClocks', group: 'machine', label: 'Relojes de las válvulas', type: 'photo', photo: 'optional' },
];

// Nombres de conceptos de revisiones anteriores, para mostrar registros viejos.
const LEGACY_LABELS = {
  rawChlorinePresent: '¿El agua cruda trae cloro?', chlorineAfterCarbon: '¿Hay cloro después del carbón?',
  backwashDone: 'Retrolavado del filtro realizado', softenerRegenerated: 'Regeneración del suavizador realizada',
  deepSanitized: '¿Sanitizado profundo hecho?', pumpPressurePsi: 'Presión de la bomba (psi)',
  fillSeconds: 'Segundos para llenar 20 L', volumeOk: '¿Salieron 20 L reales?',
};
const FIELD_LABELS = { ...LEGACY_LABELS, ...Object.fromEntries(TECH_FIELDS.map((field) => [field.key, field.label])) };

function photoRule(field, data) {
  return typeof field.photo === 'function' ? field.photo(data) : field.photo || 'optional';
}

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
  for (const field of TECH_FIELDS) if (field.type !== 'photo') data[field.key] = readValue(field, raw[field.key]);

  const applies = TECH_FIELDS.filter((field) => !field.when || field.when(data));
  const missing = applies.find((field) => field.type !== 'photo' && data[field.key] === null);
  if (missing) throw fail(`Falta capturar: ${missing.label}`);

  const sent = body?.photos && typeof body.photos === 'object' && !Array.isArray(body.photos) ? body.photos : {};
  const sentByField = sent.byField && typeof sent.byField === 'object' ? sent.byField : {};
  const byField = {};
  for (const field of applies) {
    const list = Array.isArray(sentByField[field.key]) ? sentByField[field.key] : [];
    const rule = photoRule(field, data);
    if (rule === 'none' && list.length) throw fail(`Este concepto no lleva foto: ${field.label}`);
    if (!list.length && rule !== 'required') continue;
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
  data.formVersion = 2;
  return { data, photos: { byField, extra } };
}

// Lista plana de fotos para registros viejos (arreglo) o nuevos (por concepto).
function flattenPhotos(photos) {
  if (Array.isArray(photos)) return photos.map((src) => ({ fieldKey: null, label: null, src }));
  if (!photos || typeof photos !== 'object') return [];
  const labels = FIELD_LABELS;
  const list = [];
  for (const [key, items] of Object.entries(photos.byField || {})) {
    for (const src of items || []) list.push({ fieldKey: key, label: labels[key] || key, src });
  }
  for (const src of photos.extra || []) list.push({ fieldKey: null, label: 'Foto extra', src });
  return list;
}

module.exports = { TECH_FIELDS, FIELD_LABELS, photoRule, buildTechnicalReview, flattenPhotos, outOfRange, MAX_PHOTOS_PER_FIELD };
