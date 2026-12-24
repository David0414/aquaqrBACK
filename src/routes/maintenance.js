// src/routes/maintenance.js
const { flattenPhotos } = require('../utils/technicalReview');
const express = require('express');
const { prisma } = require('../db');
const { ensureUser } = require('../utils/ensureAccount');
const { requireAuth } = require('../utils/auth');
const {
  getManagementPrincipal, canRecordFullMaintenance, requireManagement, requireAdministrator, requireManagedMachine, machineScope, normalizeMachineId,
} = require('../utils/managementAccess');
const {
  KINDS, buildSanitization, buildTechnical, buildLab, getConfig, machineStatus, canSanitize, fail,
} = require('../utils/maintenance');

const { requireAuthOrMonitorAdmin } = require('../utils/monitorAdmin');
const { SECTIONS, parseSections, resolveRange, canDownloadLogbook, buildEvent } = require('../utils/logbook');
const { renderLogbookPdf } = require('../utils/logbookPdf');

const router = express.Router();
// Se carga al usarse para no crear una dependencia circular entre rutas.
const findPartnerAccount = (input) => require('./management').findPartnerAccount(input);

function send(res, error, label) {
  const status = error.statusCode || 500;
  if (status === 500) console.error(`[maintenance] ${label}`, error);
  return res.status(status).json({ error: status === 500 ? 'No se pudo completar la operación de mantenimiento' : error.message });
}

async function ensureConfig(machineId) {
  return prisma.machineMaintenance.upsert({ where: { machineId }, update: {}, create: { machineId } });
}

async function findMachine(id) {
  const machineId = normalizeMachineId(id);
  const machine = machineId ? await prisma.machine.findUnique({ where: { id: machineId } }) : null;
  if (!machine) throw fail('Máquina no encontrada', 404);
  return machine;
}

async function userSummaries(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};
  const users = await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, email: true } });
  return Object.fromEntries(users.map((user) => [user.id, user]));
}

/* ---------------- Cliente ---------------- */

// Sello "Agua verificada" de una máquina (sin fechas ni detalles).
router.get('/machines/:id/public', requireAuth, async (req, res) => {
  try {
    const machine = await findMachine(req.params.id);
    const status = await machineStatus(machine);
    res.set('Cache-Control', 'no-store');
    return res.json({ machineId: machine.id, verified: status.verified });
  } catch (error) { return send(res, error, 'public status'); }
});

// Último análisis de laboratorio (solo si la máquina está verificada).
router.get('/machines/:id/lab-report', requireAuth, async (req, res) => {
  try {
    const machine = await findMachine(req.params.id);
    const status = await machineStatus(machine);
    if (!status.verified) throw fail('Esta máquina no tiene un análisis vigente', 404);
    const lab = await prisma.maintenanceRecord.findFirst({
      where: { machineId: machine.id, kind: KINDS.LAB },
      orderBy: { performedAt: 'desc' },
      select: { performedAt: true, labResult: true, labReport: true, data: true },
    });
    res.set('Cache-Control', 'no-store');
    return res.json({ machineId: machine.id, performedAt: lab.performedAt, result: lab.labResult,
      laboratory: lab.data?.laboratory || null, parameters: lab.data?.parameters || null, report: lab.labReport || null });
  } catch (error) { return send(res, error, 'lab report'); }
});

/* ---------------- Encargado / socio (app de cliente) ---------------- */

// Máquinas que este usuario debe sanitizar.
router.get('/my-tasks', requireAuth, async (req, res) => {
  try {
    const principal = await getManagementPrincipal(req.auth);
    const assigned = await prisma.machineMaintenance.findMany({ where: { sanitizerUserId: req.auth.userId }, select: { machineId: true } });
    const ownedWithoutSanitizer = principal.role === 'PARTNER'
      ? await prisma.machine.findMany({ where: { partnerId: req.auth.userId, isActive: true }, select: { id: true } }) : [];
    const ownedIds = [];
    for (const machine of ownedWithoutSanitizer) {
      const config = await prisma.machineMaintenance.findUnique({ where: { machineId: machine.id }, select: { sanitizerUserId: true } });
      if (!config?.sanitizerUserId) ownedIds.push(machine.id);
    }
    const ids = [...new Set([...assigned.map((item) => item.machineId), ...ownedIds])];
    const machines = ids.length ? await prisma.machine.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, location: true } }) : [];
    const tasks = [];
    for (const machine of machines) {
      const status = await machineStatus(machine);
      tasks.push({ machineId: machine.id, name: machine.name, location: machine.location, sanitization: status.sanitization });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ tasks });
  } catch (error) { return send(res, error, 'my tasks'); }
});

// Registrar sanitización semanal (encargado, socio o administrador).
router.post('/machines/:id/sanitization', requireAuth, async (req, res) => {
  try {
    const machine = await findMachine(req.params.id);
    const principal = await getManagementPrincipal(req.auth);
    const config = await getConfig(machine.id);
    if (!canSanitize({ principal, machine, config })) throw fail('No tienes asignada la sanitización de esta máquina', 403);
    const record = buildSanitization(req.body);
    await ensureConfig(machine.id);
    const saved = await prisma.maintenanceRecord.create({
      data: { machineId: machine.id, kind: KINDS.SANITIZATION, performedById: req.auth.userId, ...record },
      select: { id: true, performedAt: true },
    });
    await prisma.machineMaintenance.update({ where: { machineId: machine.id }, data: { alertCycleKey: null, alertLevelSent: 0 } });
    return res.status(201).json({ ok: true, record: saved });
  } catch (error) { return send(res, error, 'sanitization'); }
});

/* ---------------- Panel (socio / administrador) ---------------- */

router.get('/overview', requireManagement, async (req, res) => {
  try {
    const machines = await prisma.machine.findMany({ where: machineScope(req.management), orderBy: { id: 'asc' },
      select: { id: true, name: true, location: true, partnerId: true, isActive: true } });
    const items = [];
    for (const machine of machines) {
      await ensureConfig(machine.id);
      items.push({ ...(await machineStatus(machine)), name: machine.name, location: machine.location, partnerId: machine.partnerId, isActive: machine.isActive });
    }
    const users = await userSummaries(items.flatMap((item) => [item.sanitizerUserId, item.partnerId]));
    res.set('Cache-Control', 'no-store');
    return res.json({ items: items.map((item) => ({ ...item,
      sanitizer: item.sanitizerUserId ? users[item.sanitizerUserId] || null : null,
      partner: item.partnerId ? users[item.partnerId] || null : null,
      lastTechnicalReadings: undefined })) });
  } catch (error) { return send(res, error, 'overview'); }
});

router.get('/machines/:id', requireManagedMachine(), async (req, res) => {
  try {
    await ensureConfig(req.managedMachine.id);
    const status = await machineStatus(req.managedMachine);
    const records = await prisma.maintenanceRecord.findMany({
      where: { machineId: req.managedMachine.id }, orderBy: { performedAt: 'desc' }, take: 40,
      select: { id: true, kind: true, performedAt: true, performedById: true, data: true, labResult: true, notes: true },
    });
    const users = await userSummaries([status.sanitizerUserId, req.managedMachine.partnerId, ...records.map((item) => item.performedById)]);
    res.set('Cache-Control', 'no-store');
    return res.json({
      status, role: req.management.role, partnerType: req.management.partnerType,
      canRecordFull: canRecordFullMaintenance(req.management),
      sanitizer: status.sanitizerUserId ? users[status.sanitizerUserId] || null : null,
      partner: req.managedMachine.partnerId ? users[req.managedMachine.partnerId] || null : null,
      records: records.map((item) => ({ ...item, performedBy: users[item.performedById] || null })),
    });
  } catch (error) { return send(res, error, 'machine detail'); }
});

// Fotos o reporte de un registro (solo panel).
router.get('/machines/:id/records/:recordId/media', requireManagedMachine(), async (req, res) => {
  try {
    const record = await prisma.maintenanceRecord.findFirst({ where: { id: String(req.params.recordId), machineId: req.managedMachine.id },
      select: { photos: true, labReport: true } });
    if (!record) throw fail('Registro no encontrado', 404);
    res.set('Cache-Control', 'no-store');
    return res.json({ photos: flattenPhotos(record.photos).map((item) => item.src), items: flattenPhotos(record.photos), report: record.labReport || null });
  } catch (error) { return send(res, error, 'media'); }
});

// Asignar encargado de sanitización por correo (socio de la máquina o administrador).
router.put('/machines/:id/sanitizer', requireManagedMachine(), async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    let sanitizerUserId = null;
    if (email) {
      // La cuenta se busca en Clerk (correo verificado): en la base el correo puede estar vacío.
      let account;
      try { account = await findPartnerAccount({ email }); }
      catch { throw fail('Ese correo no está registrado en la app. Pídele que se registre primero.', 404); }
      const name = [account.firstName, account.lastName].filter(Boolean).join(' ') || account.username || null;
      await ensureUser(prisma, account.id);
      await prisma.user.update({ where: { id: account.id }, data: { email, ...(name ? { name } : {}) } });
      sanitizerUserId = account.id;
    }
    await prisma.machineMaintenance.upsert({ where: { machineId: req.managedMachine.id },
      update: { sanitizerUserId }, create: { machineId: req.managedMachine.id, sanitizerUserId } });
    return res.json({ ok: true, sanitizerUserId });
  } catch (error) { return send(res, error, 'sanitizer'); }
});

// Revisión técnica (administrador o socio dueño, en sus máquinas).
router.post('/machines/:id/technical', requireManagedMachine(), async (req, res) => {
  try {
    if (!canRecordFullMaintenance(req.management)) throw fail('Solo el administrador o el socio dueño registran revisiones técnicas', 403);
    const record = buildTechnical(req.body);
    await ensureConfig(req.managedMachine.id);
    const saved = await prisma.maintenanceRecord.create({
      data: { machineId: req.managedMachine.id, kind: KINDS.TECHNICAL, performedById: req.auth.userId, ...record },
      select: { id: true, performedAt: true, data: true },
    });
    if (record.data.uvReplaced) {
      await prisma.machineMaintenance.update({ where: { machineId: req.managedMachine.id }, data: { uvInstalledAt: new Date() } });
    }
    return res.status(201).json({ ok: true, record: saved });
  } catch (error) { return send(res, error, 'technical'); }
});

// Análisis de laboratorio (administrador o socio dueño, en sus máquinas).
router.post('/machines/:id/lab', requireManagedMachine(), async (req, res) => {
  try {
    if (!canRecordFullMaintenance(req.management)) throw fail('Solo el administrador o el socio dueño registran análisis de laboratorio', 403);
    const record = buildLab(req.body);
    await ensureConfig(req.managedMachine.id);
    const saved = await prisma.maintenanceRecord.create({
      data: { machineId: req.managedMachine.id, kind: KINDS.LAB, performedById: req.auth.userId, ...record },
      select: { id: true, performedAt: true, labResult: true },
    });
    return res.status(201).json({ ok: true, record: saved });
  } catch (error) { return send(res, error, 'lab'); }
});

// Evento suelto de mantenimiento: cambio de filtro, membrana, lámpara UV, retrolavado, regeneración (administrador o socio dueño).
router.post('/machines/:id/events', requireManagedMachine(), async (req, res) => {
  try {
    if (!canRecordFullMaintenance(req.management)) throw fail('Solo el administrador o el socio dueño registran mantenimientos', 403);
    const record = buildEvent(req.body);
    await ensureConfig(req.managedMachine.id);
    const saved = await prisma.maintenanceRecord.create({
      data: { machineId: req.managedMachine.id, kind: KINDS.EVENT, performedById: req.auth.userId, ...record },
      select: { id: true, performedAt: true, data: true },
    });
    if (record.data.eventType === 'UV_LAMP') {
      await prisma.machineMaintenance.update({ where: { machineId: req.managedMachine.id }, data: { uvInstalledAt: record.performedAt } });
    }
    return res.status(201).json({ ok: true, record: saved });
  } catch (error) { return send(res, error, 'event'); }
});

// Bitácoras en PDF (COFEPRIS): administrador, socio de la máquina o encargado designado.
router.get('/machines/:id/logbook.pdf', requireAuthOrMonitorAdmin, async (req, res) => {
  try {
    const machine = await findMachine(req.params.id);
    const principal = await getManagementPrincipal(req.auth);
    const config = await getConfig(machine.id);
    if (!canDownloadLogbook({ principal, machine, config })) throw fail('No tienes acceso a las bitácoras de esta máquina', 403);
    const sectionKeys = parseSections(req.query.sections);
    const range = resolveRange({ preset: req.query.preset, from: req.query.from, to: req.query.to });
    const kinds = sectionKeys.flatMap((key) => SECTIONS[key].kinds);
    const records = await prisma.maintenanceRecord.findMany({
      where: { machineId: machine.id, kind: { in: kinds }, performedAt: { gte: range.from, lte: range.to } },
      orderBy: { performedAt: 'asc' },
      select: { id: true, kind: true, performedAt: true, performedById: true, data: true, labResult: true, notes: true },
    });
    const users = await userSummaries([machine.partnerId, ...records.map((item) => item.performedById)]);
    const partner = machine.partnerId ? users[machine.partnerId] : null;
    const withUsers = records.map((item) => ({ ...item, performedBy: users[item.performedById] || null }));
    const sections = sectionKeys.map((key) => ({ key, records: withUsers.filter((item) => SECTIONS[key].kinds.includes(item.kind)) }));
    const pdf = await renderLogbookPdf({
      header: {
        businessName: machine.name, address: machine.address || machine.location, serialNumber: machine.serialNumber,
        machineId: machine.id, responsible: partner ? (partner.name ? `${partner.name} (${partner.email})` : partner.email) : 'Administración Agua/24',
        rangeLabel: range.label, from: range.from, to: range.to, generatedAt: new Date(),
      },
      sections,
      loadPhotos: async (record) => (await prisma.maintenanceRecord.findUnique({ where: { id: record.id }, select: { photos: true } }))?.photos || null,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="Bitacora-${machine.id}-${stamp}.pdf"`);
    return res.send(pdf);
  } catch (error) { return send(res, error, 'logbook'); }
});

// Fecha de instalación de la lámpara UV (administrador).
router.put('/machines/:id/uv', requireAdministrator, async (req, res) => {
  try {
    const machine = await findMachine(req.params.id);
    const date = req.body?.installedAt ? new Date(req.body.installedAt) : null;
    if (date && Number.isNaN(date.getTime())) throw fail('Fecha inválida');
    await prisma.machineMaintenance.upsert({ where: { machineId: machine.id }, update: { uvInstalledAt: date }, create: { machineId: machine.id, uvInstalledAt: date } });
    return res.json({ ok: true });
  } catch (error) { return send(res, error, 'uv'); }
});

module.exports = router;
