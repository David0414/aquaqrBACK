// src/utils/complaints.js
// Quejas de clientes: el cliente levanta la queja; el administrador (todas) y el socio (sus máquinas) la atienden.
const { prisma } = require('../db');
const { machineScope } = require('./managementAccess');

const REASONS = ['NO_WATER', 'LESS_WATER', 'OVERCHARGED', 'MACHINE_NOT_RESPONDING', 'OTHER'];
const STATUSES = ['RECEIVED', 'IN_REVIEW', 'RESOLVED'];
const REASON_LABELS = {
  NO_WATER: 'No salió agua', LESS_WATER: 'Salió menos agua', OVERCHARGED: 'Me cobró de más',
  MACHINE_NOT_RESPONDING: 'La máquina no responde', OTHER: 'Otro',
};
const PHOTO_MAX_CHARS = 11 * 1024 * 1024;
const DESCRIPTION_MAX = 500;
const MESSAGE_MAX = 1000;
const LINK_DISPENSE_HOURS = 48;

function fail(message, statusCode = 400) { return Object.assign(new Error(message), { statusCode }); }
const cleanText = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const normalizeMachineId = (value) => String(value || '').trim().toUpperCase().replace(/[^0-9A-Z_-]/g, '');

function cleanPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return null;
  const ten = digits.length === 12 && digits.startsWith('52') ? digits.slice(2) : digits;
  if (ten.length !== 10) throw fail('El celular debe tener 10 dígitos');
  return ten;
}

function cleanPhoto(photo) {
  if (!photo) return null;
  const dataUrl = String(photo?.dataUrl || photo || '');
  if (!dataUrl) return null;
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(dataUrl)) throw fail('La foto debe ser JPG, PNG o WEBP');
  if (dataUrl.length > PHOTO_MAX_CHARS) throw fail('La foto pesa demasiado');
  return dataUrl;
}

function validReason(value) {
  const reason = String(value || '').toUpperCase();
  if (!REASONS.includes(reason)) throw fail('Elige el motivo de la queja');
  return reason;
}

function validStatus(value) {
  const status = String(value || '').toUpperCase();
  if (!STATUSES.includes(status)) throw fail('Estado no válido');
  return status;
}

function managerRole(principal) { return principal.role === 'ADMIN' ? 'ADMIN' : 'PARTNER'; }

// Máquinas que ve quien atiende: administrador todas; socio solo las suyas.
async function managedMachineIds(principal, client = prisma) {
  const scope = machineScope(principal);
  if (principal.role === 'ADMIN') return null;
  const rows = await client.machine.findMany({ where: scope, select: { id: true } });
  return rows.map((row) => row.id);
}

async function createComplaint(userId, body = {}, client = prisma) {
  if (!userId) throw fail('Inicia sesión para levantar una queja', 401);
  const machineId = normalizeMachineId(body.machineId);
  if (!machineId) throw fail('Elige la máquina');
  const machine = await client.machine.findUnique({ where: { id: machineId }, select: { id: true } });
  if (!machine) throw fail('Máquina no encontrada', 404);
  const reason = validReason(body.reason);
  const description = cleanText(body.description, DESCRIPTION_MAX) || null;
  if (reason === 'OTHER' && !description) throw fail('Cuéntanos qué pasó');
  const photo = cleanPhoto(body.photo);
  const user = await client.user.findUnique({ where: { id: userId }, select: { phone: true } }).catch(() => null);
  const contactPhone = cleanPhone(body.contactPhone) || (user?.phone ? cleanPhone(user.phone) : null);
  const whatsappConsent = body.whatsappConsent === true && Boolean(contactPhone);
  const since = new Date(Date.now() - LINK_DISPENSE_HOURS * 3600 * 1000);
  const lastDispense = await client.dispense.findFirst({
    where: { userId, machineId, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, select: { id: true },
  }).catch(() => null);
  return client.complaint.create({ data: {
    userId, machineId, dispenseId: lastDispense?.id || null, reason, description, photo,
    contactPhone, whatsappConsent, status: 'RECEIVED',
  } });
}

async function withMessages(rows, client = prisma, { includePhoto = false } = {}) {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const messages = await client.complaintMessage.findMany({ where: { complaintId: { in: ids } }, orderBy: { createdAt: 'asc' } });
  return rows.map((row) => ({
    ...row, photo: includePhoto ? row.photo : undefined, hasPhoto: Boolean(row.photo),
    reasonLabel: REASON_LABELS[row.reason] || row.reason,
    messages: messages.filter((message) => message.complaintId === row.id),
  }));
}

async function listMine(userId, client = prisma) {
  const rows = await client.complaint.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
  return withMessages(rows, client);
}

async function customerReply(userId, complaintId, body, client = prisma) {
  const complaint = await client.complaint.findFirst({ where: { id: String(complaintId || ''), userId } });
  if (!complaint) throw fail('Queja no encontrada', 404);
  const text = cleanText(body, MESSAGE_MAX);
  if (!text) throw fail('Escribe tu mensaje');
  const message = await client.complaintMessage.create({ data: { complaintId: complaint.id, authorId: userId, authorRole: 'CUSTOMER', body: text } });
  if (complaint.status === 'RESOLVED') await client.complaint.update({ where: { id: complaint.id }, data: { status: 'IN_REVIEW' } });
  return message;
}

async function scopedWhere(principal, extra = {}, client = prisma) {
  const ids = await managedMachineIds(principal, client);
  return ids === null ? { ...extra } : { ...extra, machineId: { in: ids } };
}

async function listForManager(principal, { status } = {}, client = prisma) {
  const where = await scopedWhere(principal, status && STATUSES.includes(String(status).toUpperCase()) ? { status: String(status).toUpperCase() } : {}, client);
  const rows = await client.complaint.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 });
  const items = await withMessages(rows, client);
  const userIds = [...new Set(items.map((row) => row.userId))];
  const users = userIds.length ? await client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [];
  return items.map((row) => ({ ...row, customer: users.find((user) => user.id === row.userId) || { id: row.userId } }));
}

async function openCount(principal, client = prisma) {
  const where = await scopedWhere(principal, { status: { in: ['RECEIVED', 'IN_REVIEW'] } }, client);
  return client.complaint.count({ where });
}

async function getForManager(principal, complaintId, client = prisma) {
  const where = await scopedWhere(principal, { id: String(complaintId || '') }, client);
  const row = await client.complaint.findFirst({ where });
  if (!row) throw fail('Queja no encontrada', 404);
  const [item] = await withMessages([row], client, { includePhoto: true });
  const customer = await client.user.findUnique({ where: { id: row.userId }, select: { id: true, name: true, email: true } }).catch(() => null);
  const dispense = row.dispenseId ? await client.dispense.findUnique({ where: { id: row.dispenseId },
    select: { id: true, liters: true, totalCents: true, membershipCoveredCents: true, status: true, createdAt: true } }).catch(() => null) : null;
  return { ...item, customer: customer || { id: row.userId }, dispense };
}

async function managerReply(principal, complaintId, body, client = prisma) {
  const complaint = await getForManager(principal, complaintId, client);
  const text = cleanText(body, MESSAGE_MAX);
  if (!text) throw fail('Escribe tu respuesta');
  const message = await client.complaintMessage.create({ data: {
    complaintId: complaint.id, authorId: principal.userId || null, authorRole: managerRole(principal), body: text,
  } });
  if (complaint.status === 'RECEIVED') await client.complaint.update({ where: { id: complaint.id }, data: { status: 'IN_REVIEW' } });
  return message;
}

async function updateForManager(principal, complaintId, body = {}, client = prisma) {
  const complaint = await getForManager(principal, complaintId, client);
  const data = {};
  if (body.status !== undefined) data.status = validStatus(body.status);
  if (body.resolution !== undefined) data.resolution = cleanText(body.resolution, MESSAGE_MAX) || null;
  if (body.courtesyId !== undefined) {
    const courtesyId = String(body.courtesyId || '').trim() || null;
    if (courtesyId) {
      const courtesy = await client.courtesy.findUnique({ where: { id: courtesyId }, select: { id: true, customerUserId: true } });
      if (!courtesy || courtesy.customerUserId !== complaint.userId) throw fail('La cortesía no corresponde a este cliente');
    }
    data.courtesyId = courtesyId;
  }
  if (data.status === 'RESOLVED') {
    data.resolvedById = principal.userId || null;
    data.resolvedByName = cleanText(principal.name || principal.email || (principal.role === 'ADMIN' ? 'Administrador' : 'Socio'), 120);
  } else if (data.status) { data.resolvedById = null; data.resolvedByName = null; }
  if (!Object.keys(data).length) throw fail('Nada que actualizar');
  return client.complaint.update({ where: { id: complaint.id }, data });
}

module.exports = {
  REASONS, STATUSES, REASON_LABELS, fail, cleanPhone, cleanPhoto, validReason, validStatus,
  createComplaint, listMine, customerReply, listForManager, openCount, getForManager, managerReply, updateForManager,
};
