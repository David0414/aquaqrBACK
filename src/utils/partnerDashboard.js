// src/utils/partnerDashboard.js
// Panel del socio: indicadores del mes, comparación con el mes anterior al mismo día y series para las gráficas.
// Días y horas en Ciudad de México (UTC-6 todo el año).
const { prisma } = require('../db');
const { GARRAFON_LITERS, RULE_TYPES, mxDay, isMonth, monthBounds, normalizeRule, tierPercent, salesFromDispenses } = require('./settlements');

const MX_OFFSET_HOURS = -6;

function shiftMonth(month, delta) {
  const [year, m] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, m - 1 + delta, 1));
  return date.toISOString().slice(0, 7);
}

function mxHour(date) {
  return (new Date(date).getUTCHours() + 24 + MX_OFFSET_HOURS) % 24;
}

function daysIn(month) {
  return Number(monthBounds(month).last.slice(8));
}

// Parte del socio de un conjunto de despachos según su regla (sin IVA). null si no hay regla.
function earnings(dispenses, rule, { percentOverride } = {}) {
  if (!rule) return null;
  const r = normalizeRule(rule);
  const sales = salesFromDispenses(dispenses, r.excludePromotionFunded);
  const garrafones = Math.floor(sales.countedLiters / GARRAFON_LITERS + 1e-9);
  if (r.type === RULE_TYPES.EVA_FEE) {
    const retained = Math.min(sales.salesCents, Math.round(sales.countedLiters / GARRAFON_LITERS * (r.feePerGarrafonCents || 0)));
    return { shareCents: sales.salesCents - retained, ivaCents: 0, percent: null, garrafones, salesCents: sales.salesCents };
  }
  const percent = percentOverride ?? tierPercent(r, garrafones);
  const shareCents = Math.round(sales.salesCents * percent / 100);
  return { shareCents, ivaCents: Math.round(shareCents * r.ivaPercent / 100), percent, garrafones, salesCents: sales.salesCents };
}

function metrics(dispenses, rule, priorBuyers) {
  const liters = dispenses.reduce((sum, item) => sum + (Number(item.liters) || 0), 0);
  const users = new Set(dispenses.map((item) => item.userId));
  const recurring = [...users].filter((id) => priorBuyers.has(id)).length;
  return {
    garrafones: Math.round(liters / GARRAFON_LITERS * 10) / 10,
    liters: Math.round(liters * 100) / 100,
    salesCents: dispenses.reduce((sum, item) => sum + (Number(item.totalCents) || 0), 0),
    purchases: dispenses.length,
    customers: users.size, recurring, newCustomers: users.size - recurring,
    earnings: earnings(dispenses, rule),
  };
}

function change(current, previous) {
  if (previous == null || current == null) return null;
  if (!previous) return current ? null : 0;
  return Math.round((current - previous) / previous * 1000) / 10;
}

// firstPurchase: Map userId -> Date de su primera compra en la máquina (cualquier fecha).
function buildDashboard({ dispenses, rule, month, today = mxDay(), firstPurchase = new Map() }) {
  const { first, last } = monthBounds(month);
  const prevMonth = shiftMonth(month, -1);
  const currentMonth = today.slice(0, 7);
  const inProgress = month === currentMonth;
  const dayOfMonth = inProgress ? Number(today.slice(8)) : daysIn(month);
  const withDay = dispenses.map((item) => ({ ...item, day: mxDay(new Date(item.createdAt)) }));
  const ofMonth = withDay.filter((item) => item.day >= first && item.day <= last);
  const prevBounds = monthBounds(prevMonth);
  const prevCutoff = `${prevMonth}-${String(Math.min(dayOfMonth, daysIn(prevMonth))).padStart(2, '0')}`;
  const ofPrev = withDay.filter((item) => item.day >= prevBounds.first && item.day <= (inProgress ? prevCutoff : prevBounds.last));
  const boughtBefore = (start) => new Set([...firstPurchase.entries()].filter(([, date]) => mxDay(new Date(date)) < start).map(([id]) => id));
  const current = metrics(ofMonth, rule, boughtBefore(first));
  const previous = metrics(ofPrev, rule, boughtBefore(prevBounds.first));

  const daily = Array.from({ length: daysIn(month) }, (_, index) => {
    const day = `${month}-${String(index + 1).padStart(2, '0')}`;
    const rows = ofMonth.filter((item) => item.day === day);
    return { day, garrafones: Math.round(rows.reduce((sum, item) => sum + item.liters, 0) / GARRAFON_LITERS * 10) / 10,
      salesCents: rows.reduce((sum, item) => sum + item.totalCents, 0), purchases: rows.length, future: inProgress && day > today };
  });
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, garrafones: 0, purchases: 0 }));
  for (const item of ofMonth) { const slot = hours[mxHour(item.createdAt)]; slot.purchases += 1; slot.garrafones += item.liters / GARRAFON_LITERS; }
  hours.forEach((slot) => { slot.garrafones = Math.round(slot.garrafones * 10) / 10; });
  const sizes = [5, 10, 20].map((liters) => ({ liters, purchases: ofMonth.filter((item) => Math.round(item.liters) === liters).length }));
  const otherSizes = ofMonth.length - sizes.reduce((sum, item) => sum + item.purchases, 0);
  if (otherSizes > 0) sizes.push({ liters: null, purchases: otherSizes });

  const weeks = [];
  for (let start = 1; start <= daysIn(month); start += 7) {
    const end = Math.min(start + 6, daysIn(month));
    const from = `${month}-${String(start).padStart(2, '0')}`, to = `${month}-${String(end).padStart(2, '0')}`;
    const users = new Set(ofMonth.filter((item) => item.day >= from && item.day <= to).map((item) => item.userId));
    const fresh = [...users].filter((id) => { const firstDay = firstPurchase.has(id) ? mxDay(new Date(firstPurchase.get(id))) : from; return firstDay >= from && firstDay <= to; }).length;
    weeks.push({ label: `${start}–${end}`, newCustomers: fresh, recurring: users.size - fresh, future: inProgress && from > today });
  }

  const history = Array.from({ length: 12 }, (_, index) => {
    const m = shiftMonth(month, index - 11);
    const b = monthBounds(m);
    const rows = withDay.filter((item) => item.day >= b.first && item.day <= b.last);
    const earn = earnings(rows, rule);
    return { month: m, garrafones: Math.round(rows.reduce((sum, item) => sum + item.liters, 0) / GARRAFON_LITERS * 10) / 10,
      salesCents: rows.reduce((sum, item) => sum + item.totalCents, 0), shareCents: earn ? earn.shareCents : null };
  });

  const r = rule ? normalizeRule(rule) : null;
  const counted = current.earnings ? current.earnings.garrafones : Math.floor(current.garrafones);
  const projected = inProgress && dayOfMonth > 0 ? Math.round(counted / dayOfMonth * daysIn(month)) : counted;
  let progress = null;
  if (r?.type === RULE_TYPES.TIERED_MONTHLY) {
    const next = r.tiers.find((tier) => tier.upTo != null && counted <= tier.upTo && tierPercent(r, tier.upTo + 1) > tierPercent(r, counted));
    progress = { garrafones: counted, projected, percent: tierPercent(r, counted), projectedPercent: tierPercent(r, projected),
      tiers: r.tiers.map((tier) => ({ upTo: tier.upTo, pct: Math.max(r.percent, tier.pct) })),
      next: next ? { at: next.upTo + 1, percent: tierPercent(r, next.upTo + 1), missing: next.upTo + 1 - counted } : null };
  } else if (r) {
    progress = { garrafones: counted, projected, percent: r.type === RULE_TYPES.EVA_FEE ? null : r.percent, projectedPercent: null, tiers: [], next: null };
  }

  return {
    month, today, inProgress, dayOfMonth, daysInMonth: daysIn(month), previousMonth: prevMonth,
    rule: r, current, previous,
    changes: {
      earnings: change(current.earnings?.shareCents, previous.earnings?.shareCents),
      garrafones: change(current.garrafones, previous.garrafones),
      salesCents: change(current.salesCents, previous.salesCents),
      customers: change(current.customers, previous.customers),
    },
    daily, hours, sizes, weeks, history, progress,
  };
}

async function loadDashboard(machineId, monthInput, client = prisma) {
  const today = mxDay();
  const month = isMonth(monthInput) ? monthInput : today.slice(0, 7);
  const from = new Date(`${shiftMonth(month, -11)}-01T00:00:00-06:00`);
  const to = new Date(new Date(`${monthBounds(month).last}T00:00:00-06:00`).getTime() + 24 * 60 * 60 * 1000);
  const [allDispenses, rule] = await Promise.all([
    client.dispense.findMany({ where: { machineId, status: 'COMPLETED', createdAt: { gte: from, lt: to } },
      select: { id: true, userId: true, liters: true, totalCents: true, promoFundedCents: true, createdAt: true }, orderBy: { createdAt: 'asc' } }),
    client.partnerSettlementRule.findUnique({ where: { machineId } }).catch(() => null),
  ]);
  // Los despachos de cortesía no son venta ni clientes del mes.
  const courtesyIds = await require('./courtesies').courtesyDispenseIds(allDispenses.map((item) => item.id), client);
  const dispenses = allDispenses.filter((item) => !courtesyIds.has(item.id));
  const userIds = [...new Set(dispenses.map((item) => item.userId))];
  const firsts = userIds.length ? await client.dispense.groupBy({ by: ['userId'], where: { machineId, status: 'COMPLETED', userId: { in: userIds } },
    _min: { createdAt: true } }) : [];
  const firstPurchase = new Map(firsts.map((item) => [item.userId, item._min.createdAt]));
  return buildDashboard({ dispenses, rule, month, today, firstPurchase });
}

module.exports = { buildDashboard, loadDashboard, earnings, shiftMonth, mxHour };
