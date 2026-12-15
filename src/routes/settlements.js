// src/routes/settlements.js
// Cortes del socio. Admin: ve todo, configura reglas y marca pagos con comprobante. Socio: ve los suyos.
const express = require('express');
const { prisma } = require('../db');
const { requireManagement, requireAdministrator, normalizeMachineId } = require('../utils/managementAccess');
const {
  RULE_TYPES, STATUS, fail, isDay, isMonth, mxDay, normalizeRule, generateSettlements, generateMonthlyDiffs, monthlySummary,
  saveReimbursements, previousMonth,
} = require('../utils/settlements');
const { sendMonthlySummaries } = require('../utils/settlementJobs');
const meters = require('../utils/meters');

const router = express.Router();
const RECEIPT_MAX_CHARS = 11 * 1024 * 1024;
const LIST_FIELDS = {
  id: true, kind: true, month: true, countedLiters: true, grossSalesCents: true, promoExcludedCents: true, detail: true, machineId: true, partnerId: true, day: true, dispenses: true, liters: true, salesCents: true, shareCents: true,
  ivaCents: true, payableCents: true, rule: true, dueDay: true, status: true, paidAt: true, reference: true, createdAt: true,
};

function send(res, error, label) {
  const status = error.statusCode || 500;
  if (status === 500) console.error(`[settlements] ${label}`, error);
  return res.status(status).json({ error: status === 500 ? 'No se pudo completar la operación de cortes' : error.message });
}

function scopeFor(management) {
  return management.role === 'ADMIN' ? {} : { partnerId: management.userId };
}

async function findSettlement(id, management) {
  const item = await prisma.partnerSettlement.findFirst({ where: { id: String(id || ''), ...scopeFor(management) } });
  if (!item) throw fail('Corte no encontrado', 404);
  return item;
}

function validReceipt(receipt) {
  const dataUrl = String(receipt?.dataUrl || '');
  if (!/^data:(image\/(jpeg|png|webp)|application\/pdf);base64,/.test(dataUrl)) throw fail('Sube el comprobante como foto o PDF');
  if (dataUrl.length > RECEIPT_MAX_CHARS) throw fail('El comprobante pesa demasiado');
  return { dataUrl, name: String(receipt?.name || 'comprobante').slice(0, 120), uploadedAt: new Date().toISOString() };
}

// Lista de cortes (pendientes primero). Filtros: status, month (YYYY-MM), partnerId (solo admin).
router.get('/', requireManagement, async (req, res) => {
  try {
    const where = { ...scopeFor(req.management) };
    if (req.query.status === STATUS.PENDING || req.query.status === STATUS.PAID) where.status = req.query.status;
    if (isMonth(req.query.month)) where.day = { gte: `${req.query.month}-01`, lte: `${req.query.month}-31` };
    if (req.management.role === 'ADMIN' && req.query.partnerId) where.partnerId = String(req.query.partnerId);
    const items = await prisma.partnerSettlement.findMany({ where, select: LIST_FIELDS, orderBy: [{ day: 'desc' }], take: 400 });
    const machineIds = [...new Set(items.map((item) => item.machineId))];
    const partnerIds = [...new Set(items.map((item) => item.partnerId).filter(Boolean))];
    const [machines, partners] = await Promise.all([
      prisma.machine.findMany({ where: { id: { in: machineIds } }, select: { id: true, name: true, location: true } }),
      prisma.user.findMany({ where: { id: { in: partnerIds } }, select: { id: true, name: true, email: true } }),
    ]);
    const machineMap = Object.fromEntries(machines.map((item) => [item.id, item]));
    const partnerMap = Object.fromEntries(partners.map((item) => [item.id, item]));
    const today = mxDay();
    const rows = items.map((item) => ({
      ...item, hasReceipt: item.status === STATUS.PAID, overdue: item.status === STATUS.PENDING && item.dueDay < today,
      machine: machineMap[item.machineId] || { id: item.machineId }, partner: partnerMap[item.partnerId] || null,
    })).sort((a, b) => (a.status === b.status ? 0 : a.status === STATUS.PENDING ? -1 : 1) || (a.status === STATUS.PENDING ? a.day.localeCompare(b.day) : 0));
    const pending = rows.filter((item) => item.status === STATUS.PENDING);
    res.set('Cache-Control', 'no-store');
    return res.json({
      items: rows, today,
      pendingCents: pending.reduce((sum, item) => sum + item.payableCents, 0),
      pendingCount: pending.length, overdueCount: pending.filter((item) => item.overdue).length,
    });
  } catch (error) { return send(res, error, 'list'); }
});

// Comprobante de un corte (admin o el socio dueño).
router.get('/:id/receipt', requireManagement, async (req, res) => {
  try {
    const item = await findSettlement(req.params.id, req.management);
    if (!item.receipt?.dataUrl) throw fail('Este corte no tiene comprobante', 404);
    res.set('Cache-Control', 'no-store');
    return res.json({ receipt: item.receipt });
  } catch (error) { return send(res, error, 'receipt'); }
});

// Marcar como pagado con comprobante del banco (solo admin).
router.post('/:id/pay', requireAdministrator, async (req, res) => {
  try {
    const item = await findSettlement(req.params.id, req.management);
    if (item.status === STATUS.PAID) throw fail('Este corte ya está pagado', 409);
    const receipt = validReceipt(req.body?.receipt);
    const reference = req.body?.reference ? String(req.body.reference).trim().slice(0, 80) : null;
    const paidAt = req.body?.paidAt && !Number.isNaN(new Date(req.body.paidAt).getTime()) ? new Date(req.body.paidAt) : new Date();
    const updated = await prisma.partnerSettlement.update({
      where: { id: item.id }, select: LIST_FIELDS,
      data: { status: STATUS.PAID, paidAt, paidById: req.management.userId, reference, receipt },
    });
    return res.json({ item: { ...updated, hasReceipt: true } });
  } catch (error) { return send(res, error, 'pay'); }
});

// Deshacer un pago marcado por error (solo admin).
router.post('/:id/unpay', requireAdministrator, async (req, res) => {
  try {
    const item = await findSettlement(req.params.id, req.management);
    const updated = await prisma.partnerSettlement.update({
      where: { id: item.id }, select: LIST_FIELDS,
      data: { status: STATUS.PENDING, paidAt: null, paidById: null, reference: null, receipt: null },
    });
    return res.json({ item: { ...updated, hasReceipt: false } });
  } catch (error) { return send(res, error, 'unpay'); }
});

// Resumen mensual. Socio: el suyo. Admin: ?partnerId=.
router.get('/monthly', requireManagement, async (req, res) => {
  try {
    const month = isMonth(req.query.month) ? req.query.month : previousMonth(mxDay());
    const partnerId = req.management.role === 'ADMIN' ? String(req.query.partnerId || '') : req.management.userId;
    if (!partnerId) throw fail('Elige un socio');
    const summary = await monthlySummary(partnerId, month);
    res.set('Cache-Control', 'no-store');
    return res.json(summary);
  } catch (error) { return send(res, error, 'monthly'); }
});

// Reembolso de agua y luz del mes (solo admin): [{ concept, quantity, unit, amountCents }].
router.put('/monthly/reimbursements', requireAdministrator, async (req, res) => {
  try {
    const { partnerId, month, machineId: rawMachine, items } = req.body || {};
    if (!partnerId || !isMonth(month)) throw fail('Indica socio y mes');
    const machineId = normalizeMachineId(rawMachine);
    const machine = machineId ? await prisma.machine.findUnique({ where: { id: machineId }, select: { id: true } }) : null;
    if (!machine) throw fail('Máquina no encontrada', 404);
    const reimbursements = await saveReimbursements(String(partnerId), month, machine.id, items);
    return res.json({ reimbursements });
  } catch (error) { return send(res, error, 'reimbursements'); }
});

// Reenviar por correo el resumen de un mes cerrado (solo admin).
router.post('/monthly/send', requireAdministrator, async (req, res) => {
  try {
    const { partnerId, month } = req.body || {};
    if (!partnerId || !isMonth(month)) throw fail('Indica socio y mes');
    if (month >= mxDay().slice(0, 7)) throw fail('El mes aún no cierra');
    await prisma.partnerMonthlySummary.updateMany({ where: { partnerId: String(partnerId), month }, data: { emailedAt: null } });
    const [year, m] = month.split('-').map(Number);
    const firstOfNext = m === 12 ? `${year + 1}-01-01` : `${year}-${String(m + 1).padStart(2, '0')}-01`;
    await sendMonthlySummaries(new Date(`${firstOfNext}T12:00:00-06:00`), { partnerId: String(partnerId) });
    return res.json({ ok: true });
  } catch (error) { return send(res, error, 'send monthly'); }
});

// Reglas de reparto por máquina (solo admin).
router.get('/rules', requireAdministrator, async (req, res) => {
  try {
    const [machines, rules] = await Promise.all([
      prisma.machine.findMany({ select: { id: true, name: true, partnerId: true, partner: { select: { id: true, name: true, email: true } } }, orderBy: { id: 'asc' } }),
      prisma.partnerSettlementRule.findMany(),
    ]);
    const ruleMap = Object.fromEntries(rules.map((rule) => [rule.machineId, rule]));
    return res.json({ items: machines.map((machine) => ({ machine, rule: ruleMap[machine.id] || null })) });
  } catch (error) { return send(res, error, 'rules'); }
});

router.put('/rules/:machineId', requireAdministrator, async (req, res) => {
  try {
    const machineId = normalizeMachineId(req.params.machineId);
    const machine = machineId ? await prisma.machine.findUnique({ where: { id: machineId }, select: { id: true } }) : null;
    if (!machine) throw fail('Máquina no encontrada', 404);
    const body = req.body || {};
    const rule = normalizeRule(body);
    if (rule.type !== RULE_TYPES.EVA_FEE && !(rule.percent > 0 && rule.percent <= 100)) throw fail('El porcentaje debe estar entre 0 y 100');
    if (!(rule.ivaPercent >= 0 && rule.ivaPercent <= 100)) throw fail('El IVA debe estar entre 0 y 100');
    if (rule.type === RULE_TYPES.TIERED_MONTHLY && (!rule.tiers.length || rule.tiers.some((tier) => !(tier.pct > 0 && tier.pct <= 100)))) throw fail('Revisa los porcentajes de la escala');
    if (rule.type === RULE_TYPES.EVA_FEE && !(rule.feePerGarrafonCents >= 0)) throw fail('Indica la cuota por garrafón');
    const startDay = isDay(body.startDay) ? body.startDay : mxDay();
    const optionalNumber = (value, label) => {
      if (value === undefined) return undefined;
      if (value === null || value === '') return null;
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0) throw fail(`Revisa ${label}`);
      return parsed;
    };
    const centsOf = (value, label) => { const parsed = optionalNumber(value, label); return parsed == null ? parsed : Math.round(parsed); };
    const meterData = {
      kwhRateCents: centsOf(body.kwhRateCents, 'la tarifa de luz'), waterRateCents: centsOf(body.waterRateCents, 'la tarifa de agua'),
      initialKwh: optionalNumber(body.initialKwh, 'la lectura inicial de luz'), initialWater: optionalNumber(body.initialWater, 'la lectura inicial de agua'),
      waterUnit: body.waterUnit === undefined ? undefined : (meters.WATER_UNITS[body.waterUnit] ? body.waterUnit : 'M3'),
    };
    // Costo por litro de las cortesías del socio (pesos en centavos). Vacío = pendiente (no se descuenta).
    meterData.courtesyCostPerLiterCents = centsOf(body.courtesyCostPerLiterCents, 'el costo por litro de cortesía');
    Object.keys(meterData).forEach((key) => meterData[key] === undefined && delete meterData[key]);
    const data = { ...rule, ...meterData, tiers: rule.tiers || undefined, startDay, active: body.active !== false };
    if (meterData.courtesyCostPerLiterCents === undefined) delete data.courtesyCostPerLiterCents;
    const saved = await prisma.partnerSettlementRule.upsert({ where: { machineId }, update: data, create: { machineId, ...data } });
    return res.json({ rule: saved });
  } catch (error) { return send(res, error, 'save rule'); }
});

// ---- Lecturas de medidor (agua y luz) ----
async function machineForMeters(machineIdParam, management) {
  const machineId = normalizeMachineId(machineIdParam);
  const machine = machineId ? await prisma.machine.findUnique({ where: { id: machineId },
    select: { id: true, name: true, partnerId: true, partner: { select: { id: true, name: true, email: true } } } }) : null;
  if (!machine || (management.role !== 'ADMIN' && machine.partnerId !== management.userId)) throw fail('Máquina no encontrada', 404);
  return machine;
}

// Estado de medidores de una máquina: tarifas, última lectura de cada uno y lecturas del mes.
router.get('/meters/:machineId', requireManagement, async (req, res) => {
  try {
    const machine = await machineForMeters(req.params.machineId, req.management);
    const month = isMonth(req.query.month) ? req.query.month : mxDay().slice(0, 7);
    const [rule, lastPower, lastWater, readings] = await Promise.all([
      prisma.partnerSettlementRule.findUnique({ where: { machineId: machine.id } }),
      meters.lastReading(machine.id, meters.METERS.POWER), meters.lastReading(machine.id, meters.METERS.WATER),
      prisma.meterReading.findMany({ where: { machineId: machine.id, month }, orderBy: [{ meter: 'asc' }, { readAt: 'asc' }], select: meters.READING_FIELDS }),
    ]);
    const meterInfo = (meter, last) => ({ meter, concept: meters.CONCEPTS[meter], unit: meters.meterUnit(meter, rule), rateCents: meters.meterRate(meter, rule),
      initialReading: meters.initialReading(meter, rule), lastReading: last || null, lastId: last?.id || null });
    res.set('Cache-Control', 'no-store');
    return res.json({ machine, month, hasRule: Boolean(rule), meters: [meterInfo(meters.METERS.POWER, lastPower), meterInfo(meters.METERS.WATER, lastWater)], readings });
  } catch (error) { return send(res, error, 'meters'); }
});

// Calcula el consumo y el monto antes de guardar (solo admin).
router.post('/meters/:machineId/preview', requireAdministrator, async (req, res) => {
  try {
    const machine = await machineForMeters(req.params.machineId, req.management);
    const calc = await meters.previewReading(machine.id, String(req.body?.meter || ''), req.body?.reading);
    return res.json({ ...calc, partner: machine.partner });
  } catch (error) { return send(res, error, 'meter preview'); }
});

// Registra una lectura con foto y actualiza el reembolso del mes (solo admin).
router.post('/meters/:machineId/readings', requireAdministrator, async (req, res) => {
  try {
    const machine = await machineForMeters(req.params.machineId, req.management);
    const { meter, reading, photo, month } = req.body || {};
    const saved = await meters.recordReading({ machineId: machine.id, meter: String(meter || ''), reading, photo, month, userId: req.management.userId });
    return res.json({ reading: saved });
  } catch (error) { return send(res, error, 'meter reading'); }
});

// Lectura inicial del medidor con foto de evidencia (solo admin).
router.post('/meters/:machineId/initial', requireAdministrator, async (req, res) => {
  try {
    const machine = await machineForMeters(req.params.machineId, req.management);
    const { meter, reading, photo, month } = req.body || {};
    const saved = await meters.recordInitialReading({ machineId: machine.id, meter: String(meter || ''), reading, photo,
      month: isMonth(month) ? month : mxDay().slice(0, 7), userId: req.management.userId });
    return res.json({ reading: saved });
  } catch (error) { return send(res, error, 'meter initial'); }
});

// Foto de una lectura (admin o el socio de la máquina).
router.get('/meters/readings/:id/photo', requireManagement, async (req, res) => {
  try {
    const item = await prisma.meterReading.findUnique({ where: { id: String(req.params.id || '') }, select: { machineId: true, photo: true } });
    if (!item) throw fail('Lectura no encontrada', 404);
    await machineForMeters(item.machineId, req.management);
    if (!item.photo?.dataUrl) throw fail('Esta lectura no tiene foto', 404);
    res.set('Cache-Control', 'no-store');
    return res.json({ photo: item.photo });
  } catch (error) { return send(res, error, 'meter photo'); }
});

// Borra la última lectura de un medidor para corregir un error (solo admin).
router.delete('/meters/readings/:id', requireAdministrator, async (req, res) => {
  try {
    const removed = await meters.deleteReading(req.params.id);
    return res.json({ removed });
  } catch (error) { return send(res, error, 'delete meter reading'); }
});

// Genera ya los cortes faltantes (además del proceso automático).
router.post('/generate', requireAdministrator, async (req, res) => {
  try {
    const daily = await generateSettlements();
    const monthly = await generateMonthlyDiffs();
    return res.json({ daily, monthly });
  } catch (error) { return send(res, error, 'generate'); }
});

module.exports = router;
