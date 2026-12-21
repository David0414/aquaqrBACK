// src/utils/courtesies.js
// Cortesías para clientes molestos, autorizadas por el administrador (cualquier máquina) o por el socio (sus máquinas).
//   DISPENSE: despacho sin cobro. Se crea una cortesía pendiente y quien la autoriza hace el flujo normal de llenado
//             en la máquina; el despacho se mide con el contador de pulsos y queda con total $0.
//   CREDIT:   abono al saldo de promoción del cliente (bonusBalanceCents). Lo que el cliente gaste con ese saldo
//             queda como pagado con promoción y no genera comisión.
// Quién paga: si la da el socio → PARTNER (se le descuenta en su corte del mes); si la da el administrador → AGUA24.
// Los despachos de cortesía no son venta: no cuentan en cortes, garrafones ni panel del socio.
const { prisma } = require('../db');
const { getManagedMachine, machineScope, normalizeMachineId } = require('./managementAccess');

const TYPES = { DISPENSE: 'DISPENSE', CREDIT: 'CREDIT' };
const STATUS = { PENDING: 'PENDING', USED: 'USED', CANCELLED: 'CANCELLED', APPLIED: 'APPLIED' };
const BEARERS = { PARTNER: 'PARTNER', AGUA24: 'AGUA24' };
const DISPENSE_LITERS = [5, 10, 20];
// Abonos: los montos salen de los precios de la máquina (5, 10, 20 L y 2 garrafones); el tope es 2 garrafones.
const DEFAULT_GARRAFON_CENTS = Number(process.env.PRICE_PER_GARRAFON_CENTS) > 0 ? Math.round(Number(process.env.PRICE_PER_GARRAFON_CENTS)) : 3500;
const MAX_GARRAFONES_CREDIT = 2;
function machinePrices(machine) {
  const garrafon = Number(machine?.pricePerGarrafonCents) > 0 ? Math.round(Number(machine.pricePerGarrafonCents)) : DEFAULT_GARRAFON_CENTS;
  const size = (value, liters) => (Number.isInteger(value) && value > 0 ? value : Math.round(garrafon * liters / 20));
  return { 5: size(machine?.price5LCents, 5), 10: size(machine?.price10LCents, 10), 20: garrafon };
}
function creditOptionsFor(machine) {
  const prices = machinePrices(machine);
  const maxCents = prices[20] * MAX_GARRAFONES_CREDIT;
  return { presetsCents: [prices[5], prices[10], prices[20], maxCents],
    presetLabels: ['5 L', '10 L', '20 L', '2 garrafones'], maxCents };
}
// Sin máquina elegida (solo administrador): se toma el garrafón más caro de sus máquinas.
async function creditBaseMachine(principal, client = prisma) {
  const machines = await client.machine.findMany({ where: machineScope(principal), select: { pricePerGarrafonCents: true, price5LCents: true, price10LCents: true } });
  return machines.sort((a, b) => (Number(b.pricePerGarrafonCents) || 0) - (Number(a.pricePerGarrafonCents) || 0))[0] || null;
}
const REASON_MIN = 10;
// Únicos administradores que pueden abonarse saldo a sí mismos (Antonio Mendoza). Se puede ampliar con SELF_CREDIT_USER_IDS.
const SELF_CREDIT_USER_IDS = (process.env.SELF_CREDIT_USER_IDS || 'user_33igMpreHrCJGkrbRGoGaGnXFeV').split(',').map((id) => id.trim()).filter(Boolean);
const DISPENSE_TTL_MS = 30 * 60 * 1000;
const TZ_OFFSET = '-06:00';

function fail(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function costBearerFor(role) {
  return role === 'ADMIN' ? BEARERS.AGUA24 : BEARERS.PARTNER;
}

function cleanText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

function validReason(value) {
  const reason = cleanText(value, 300);
  if (!reason || reason.length < REASON_MIN) throw fail(`Escribe el motivo de la cortesía (mínimo ${REASON_MIN} letras)`);
  return reason;
}

function cleanPhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits ? digits.slice(-10) : null;
}

function validLiters(value) {
  const liters = Number(value);
  if (!DISPENSE_LITERS.includes(liters)) throw fail('Elige 5, 10 o 20 litros');
  return liters;
}

function validCreditCents(value, maxCents) {
  const cents = Math.round(Number(value));
  if (!Number.isFinite(cents) || cents < 100) throw fail('Indica el monto del abono');
  if (cents > maxCents) throw fail(`El abono máximo por cortesía es de $${(maxCents / 100).toFixed(2)} (2 garrafones)`);
  return cents;
}

function monthRange(month) {
  const [year, m] = String(month).split('-').map(Number);
  const start = new Date(`${month}-01T00:00:00${TZ_OFFSET}`);
  const next = m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`;
  return { start, end: new Date(`${next}-01T00:00:00${TZ_OFFSET}`) };
}

// Litros que realmente salieron en una cortesía de despacho (0 si aún no se hace o se canceló sin despachar).
function effectiveLiters(courtesy, dispense) {
  if (courtesy.type !== TYPES.DISPENSE) return 0;
  if (!dispense || dispense.status !== 'COMPLETED') return 0;
  return Math.max(0, Number(dispense.liters) || 0);
}

// Resumen del mes: lo que se le descuenta al socio y lo que absorbe Agua/24.
// rules: { [machineId]: { courtesyCostPerLiterCents } }. Si una máquina no tiene costo por litro, sus litros
// se muestran pero no se descuentan (pendingRate = true).
function courtesyTotals(items, rules = {}) {
  const blank = () => ({ dispenses: 0, liters: 0, litersCents: 0, credits: 0, creditCents: 0, totalCents: 0, pendingRate: false });
  const out = { partner: blank(), agua24: blank() };
  for (const item of items) {
    const bucket = item.costBearer === BEARERS.PARTNER ? out.partner : out.agua24;
    if (item.type === TYPES.CREDIT) {
      if (item.status !== STATUS.APPLIED) continue;
      bucket.credits += 1;
      bucket.creditCents += Math.max(0, Number(item.amountCents) || 0);
      continue;
    }
    const liters = Number(item.litersDispensed) || 0;
    if (liters <= 0) continue;
    bucket.dispenses += 1;
    bucket.liters += liters;
    if (item.costBearer !== BEARERS.PARTNER) continue;
    const rate = rules[item.machineId]?.courtesyCostPerLiterCents;
    if (rate == null) bucket.pendingRate = true;
    else bucket.litersCents += Math.round(liters * Number(rate));
  }
  for (const bucket of [out.partner, out.agua24]) {
    bucket.liters = Math.round(bucket.liters * 100) / 100;
    bucket.totalCents = bucket.litersCents + bucket.creditCents;
  }
  out.agua24.litersCents = 0;
  out.agua24.totalCents = out.agua24.creditCents;
  out.deductionCents = out.partner.totalCents;
  return out;
}

async function withDispenses(items, client = prisma) {
  const ids = items.map((item) => item.dispenseId).filter(Boolean);
  const dispenses = ids.length ? await client.dispense.findMany({ where: { id: { in: ids } }, select: { id: true, liters: true, status: true } }) : [];
  const map = new Map(dispenses.map((item) => [item.id, item]));
  const now = Date.now();
  return items.map((item) => {
    const dispense = item.dispenseId ? map.get(item.dispenseId) : null;
    const expired = item.type === TYPES.DISPENSE && item.status === STATUS.PENDING && item.expiresAt && new Date(item.expiresAt).getTime() < now;
    return { ...item, status: expired ? 'EXPIRED' : item.status, dispenseStatus: dispense?.status || null,
      litersDispensed: effectiveLiters(item, dispense) };
  });
}

function grantedBy(principal) {
  return { grantedById: principal.userId, grantedByRole: principal.role === 'ADMIN' ? 'ADMIN' : 'PARTNER',
    grantedByName: cleanText(principal.name || principal.email, 120), costBearer: costBearerFor(principal.role) };
}

// Crea la cortesía de despacho. Quien la autoriza la usa en la máquina con el flujo normal (30 min para usarla).
async function createDispenseCourtesy(principal, body = {}, client = prisma) {
  const machine = await getManagedMachine(principal, body.machineId, undefined, client);
  if (!machine.hardwareId) throw fail('Configura el hardware de esta máquina antes de despachar');
  const liters = validLiters(body.liters);
  const reason = validReason(body.reason);
  // Solo una cortesía de despacho pendiente por persona: la anterior sin usar se cancela.
  await client.courtesy.updateMany({ where: { grantedById: principal.userId, type: TYPES.DISPENSE, status: STATUS.PENDING },
    data: { status: STATUS.CANCELLED } });
  return client.courtesy.create({ data: {
    type: TYPES.DISPENSE, status: STATUS.PENDING, machineId: machine.id, partnerId: machine.partnerId || null, ...grantedBy(principal),
    liters, reason, customerName: cleanText(body.customerName, 80), customerPhone: cleanPhone(body.customerPhone),
    expiresAt: new Date(Date.now() + DISPENSE_TTL_MS),
  } });
}

async function cancelDispenseCourtesy(principal, id, client = prisma) {
  const updated = await client.courtesy.updateMany({ where: { id: String(id || ''), grantedById: principal.userId,
    type: TYPES.DISPENSE, status: STATUS.PENDING }, data: { status: STATUS.CANCELLED } });
  if (updated.count !== 1) throw fail('Cortesía no encontrada o ya usada', 404);
  return { ok: true };
}

// Valida la cortesía al iniciar el llenado (POST /api/dispense con courtesyId).
async function pendingDispenseCourtesy(courtesyId, userId, machineId, client = prisma) {
  const courtesy = await client.courtesy.findUnique({ where: { id: String(courtesyId || '') } });
  if (!courtesy || courtesy.type !== TYPES.DISPENSE || courtesy.grantedById !== userId) throw fail('Cortesía no encontrada', 404);
  if (courtesy.status !== STATUS.PENDING) throw fail('Esta cortesía ya se usó o fue cancelada', 409);
  if (courtesy.expiresAt && courtesy.expiresAt.getTime() < Date.now()) throw fail('La cortesía venció; créala de nuevo', 409);
  if (machineId && courtesy.machineId !== normalizeMachineId(machineId)) throw fail('La cortesía es para otra máquina', 409);
  return courtesy;
}

async function markDispenseCourtesyUsed(courtesyId, dispenseId, client = prisma) {
  const updated = await client.courtesy.updateMany({ where: { id: courtesyId, status: STATUS.PENDING },
    data: { status: STATUS.USED, dispenseId, usedAt: new Date() } });
  return updated.count === 1;
}

// Busca al cliente por correo o teléfono. Devuelve lo mínimo para confirmar que es la persona correcta.
async function findCustomer(query, client = prisma) {
  const text = String(query || '').trim();
  if (text.length < 5) throw fail('Escribe el correo o el teléfono del cliente');
  const phone = cleanPhone(text);
  const where = text.includes('@') ? { email: { equals: text, mode: 'insensitive' } }
    : phone && phone.length >= 10 ? { phone: { endsWith: phone } } : null;
  if (!where) throw fail('Escribe el correo completo o el teléfono a 10 dígitos');
  const users = await client.user.findMany({ where, select: { id: true, name: true, email: true, phone: true }, take: 3 });
  return users.map((user) => ({ id: user.id, name: user.name || null, email: user.email || null,
    phone: user.phone ? `•••${String(user.phone).replace(/\D/g, '').slice(-4)}` : null }));
}

// Abono de saldo: suma al saldo de promoción del cliente y deja movimiento "Cortesía: <motivo>". Todo en una transacción.
async function createCreditCourtesy(principal, body = {}, client = prisma) {
  const reason = validReason(body.reason);
  let machine = null;
  if (body.machineId) machine = await getManagedMachine(principal, body.machineId, undefined, client);
  else if (principal.role !== 'ADMIN') throw fail('Elige la máquina donde está el cliente');
  const { maxCents } = creditOptionsFor(machine || await creditBaseMachine(principal, client));
  const amountCents = validCreditCents(body.amountCents, maxCents);
  const customer = await client.user.findUnique({ where: { id: String(body.customerUserId || '') }, select: { id: true, name: true, email: true, phone: true } });
  if (!customer) throw fail('Cliente no encontrado', 404);
  if (customer.id === principal.userId && !(principal.role === 'ADMIN' && SELF_CREDIT_USER_IDS.includes(principal.userId))) {
    throw fail('No puedes abonarte saldo a ti mismo');
  }
  return client.$transaction(async (tx) => {
    const courtesy = await tx.courtesy.create({ data: {
      type: TYPES.CREDIT, status: STATUS.APPLIED, machineId: machine?.id || null, partnerId: machine?.partnerId || null, ...grantedBy(principal),
      amountCents, reason, customerUserId: customer.id, customerEmail: customer.email || null,
      customerName: cleanText(body.customerName, 80) || customer.name || null, customerPhone: cleanPhone(customer.phone), usedAt: new Date(),
    } });
    await tx.wallet.upsert({ where: { userId: customer.id }, update: { bonusBalanceCents: { increment: amountCents } },
      create: { userId: customer.id, balanceCents: 0, bonusBalanceCents: amountCents } });
    const externalId = `COURTESY:${courtesy.id}`;
    await tx.ledgerEntry.create({ data: { userId: customer.id, type: 'CREDIT', amountCents, currency: (process.env.CURRENCY || 'mxn').toUpperCase(),
      description: `Cortesía: ${reason}`.slice(0, 190), source: 'courtesy', externalId, status: 'POSTED' } });
    return courtesy;
  });
}

// Historial. Admin: todo. Socio: lo de sus máquinas y lo que él autorizó.
async function listCourtesies(principal, { month, machineId } = {}, client = prisma) {
  const scope = machineScope(principal);
  const where = {};
  if (month) { const { start, end } = monthRange(month); where.createdAt = { gte: start, lt: end }; }
  if (machineId) where.machineId = normalizeMachineId(machineId);
  if (principal.role !== 'ADMIN') {
    const own = await client.machine.findMany({ where: scope, select: { id: true } });
    where.OR = [{ machineId: { in: own.map((item) => item.id) } }, { grantedById: principal.userId }];
  }
  const items = await client.courtesy.findMany({ where, orderBy: { createdAt: 'desc' }, take: 300 });
  return withDispenses(items, client);
}

// Cortesías del mes de las máquinas de un socio (para su corte).
async function monthCourtesies(machineIds, month, client = prisma) {
  if (!client.courtesy || !machineIds.length) return [];
  const { start, end } = monthRange(month);
  const items = await client.courtesy.findMany({ where: { machineId: { in: machineIds }, createdAt: { gte: start, lt: end },
    status: { in: [STATUS.USED, STATUS.APPLIED] } }, orderBy: { createdAt: 'asc' } }).catch(() => []);
  return withDispenses(items, client);
}

// Ids de despachos que fueron cortesía (para dejarlos fuera de ventas).
async function courtesyDispenseIds(dispenseIds, client = prisma) {
  if (!client.courtesy || !dispenseIds.length) return new Set();
  const rows = await client.courtesy.findMany({ where: { dispenseId: { in: dispenseIds } }, select: { dispenseId: true } }).catch(() => []);
  return new Set(rows.map((row) => row.dispenseId));
}

module.exports = {
  TYPES, STATUS, BEARERS, DISPENSE_LITERS, MAX_GARRAFONES_CREDIT, REASON_MIN, DISPENSE_TTL_MS,
  fail, costBearerFor, validReason, validLiters, validCreditCents, machinePrices, creditOptionsFor, creditBaseMachine, cleanPhone, monthRange, effectiveLiters, courtesyTotals,
  withDispenses, createDispenseCourtesy, cancelDispenseCourtesy, pendingDispenseCourtesy, markDispenseCourtesyUsed,
  findCustomer, createCreditCourtesy, listCourtesies, monthCourtesies, courtesyDispenseIds,
};
