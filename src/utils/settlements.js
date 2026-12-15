// src/utils/settlements.js
// Cortes del socio: cálculo diario por máquina, diferencia mensual por escala y resumen del mes.
// Los días son días calendario de Ciudad de México (UTC-6 todo el año desde 2022).
//
// Contrato de comodato (cláusula CUARTA), regla TIERED_MONTHLY:
//   - Corte diario al `percent`% (20%) + IVA, a pagar a más tardar `payDays` días después.
//   - Al cierre del mes se cuentan los garrafones (litros/20) y se aplica el % del rango alcanzado
//     sobre TODAS las ventas del mes; se paga la diferencia contra los cortes diarios
//     a más tardar `monthlyDiffDays` días naturales después del cierre.
//   - excludePromotionFunded: no cuentan los garrafones regalados (bienvenida/beneficios EVA)
//     ni la parte pagada con saldo de promoción (Dispense.promoFundedCents).
//   - Cortesías (src/utils/courtesies.js): los despachos de cortesía no son venta. Las que da el socio se le
//     descuentan en el resumen del mes (litros × courtesyCostPerLiterCents + abonos de saldo).
const { prisma } = require('../db');

const TZ_OFFSET = '-06:00';
const GARRAFON_LITERS = 20;
const RULE_TYPES = { TIERED_MONTHLY: 'TIERED_MONTHLY', PERCENT_PLUS_IVA: 'PERCENT_PLUS_IVA', EVA_FEE: 'EVA_FEE' };
const KINDS = { DAILY: 'DAILY', MONTHLY_DIFF: 'MONTHLY_DIFF', REIMBURSEMENT: 'REIMBURSEMENT' };
const STATUS = { PENDING: 'PENDING', PAID: 'PAID' };
const DEFAULT_TIERS = [{ upTo: 300, pct: 20 }, { upTo: 400, pct: 22 }, { pct: 25 }];
const MAX_LOOKBACK_DAYS = 62;

function fail(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// YYYY-MM-DD en Ciudad de México.
function mxDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(date);
}

function isDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
}

function isMonth(value) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ''));
}

function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function dayRange(day) {
  const start = new Date(`${day}T00:00:00${TZ_OFFSET}`);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

function previousMonth(day) {
  const [year, month] = day.split('-').map(Number);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
}

function monthBounds(month) {
  const [year, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return { first: `${month}-01`, last: `${month}-${String(last).padStart(2, '0')}` };
}

function normalizeTiers(tiers) {
  const list = Array.isArray(tiers) && tiers.length ? tiers : DEFAULT_TIERS;
  return list.map((tier) => ({ upTo: tier.upTo == null ? null : Number(tier.upTo), pct: Number(tier.pct) }))
    .filter((tier) => Number.isFinite(tier.pct))
    .sort((a, b) => (a.upTo == null ? 1 : b.upTo == null ? -1 : a.upTo - b.upTo));
}

function normalizeRule(rule) {
  const type = Object.values(RULE_TYPES).includes(rule?.type) ? rule.type : RULE_TYPES.TIERED_MONTHLY;
  const num = (value, fallback) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : fallback);
  return {
    type,
    percent: num(rule?.percent, 20),
    ivaPercent: num(rule?.ivaPercent, 16),
    tiers: type === RULE_TYPES.TIERED_MONTHLY ? normalizeTiers(rule?.tiers) : null,
    payDays: Math.max(0, Math.round(num(rule?.payDays, 2))),
    monthlyDiffDays: Math.max(0, Math.round(num(rule?.monthlyDiffDays, 5))),
    excludePromotionFunded: rule?.excludePromotionFunded !== false,
    feePerGarrafonCents: rule?.feePerGarrafonCents == null ? null : Math.round(Number(rule.feePerGarrafonCents)),
    monthlyRentCents: rule?.monthlyRentCents == null ? null : Math.round(Number(rule.monthlyRentCents)),
    courtesyCostPerLiterCents: rule?.courtesyCostPerLiterCents == null || rule.courtesyCostPerLiterCents === ''
      ? null : Math.max(0, Math.round(Number(rule.courtesyCostPerLiterCents))),
  };
}

// % del rango alcanzado con los garrafones del mes. El % de la regla (20) es el mínimo garantizado.
function tierPercent(ruleInput, garrafones) {
  const rule = normalizeRule(ruleInput);
  if (rule.type !== RULE_TYPES.TIERED_MONTHLY) return rule.percent;
  const tier = rule.tiers.find((item) => item.upTo == null || garrafones <= item.upTo) || rule.tiers[rule.tiers.length - 1];
  return Math.max(rule.percent, tier ? tier.pct : rule.percent);
}

// Montos de un día. salesCents = base de cálculo del día.
//   TIERED_MONTHLY / PERCENT_PLUS_IVA: shareCents = percent% de la venta; ivaCents = IVA sobre esa parte.
//   EVA_FEE: shareCents = venta - cuota por garrafón (la renta mensual se descuenta en el resumen del mes).
function computeAmounts(ruleInput, salesCents, liters, percentOverride) {
  const rule = normalizeRule(ruleInput);
  const sales = Math.max(0, Math.round(Number(salesCents) || 0));
  if (rule.type === RULE_TYPES.EVA_FEE) {
    const garrafones = Math.max(0, Number(liters) || 0) / GARRAFON_LITERS;
    const retainedCents = Math.min(sales, Math.round(garrafones * (rule.feePerGarrafonCents || 0)));
    const shareCents = sales - retainedCents;
    return { shareCents, ivaCents: 0, payableCents: shareCents, retainedCents };
  }
  const pct = percentOverride ?? rule.percent;
  const shareCents = Math.round(sales * pct / 100);
  const ivaCents = Math.round(shareCents * rule.ivaPercent / 100);
  return { shareCents, ivaCents, payableCents: shareCents + ivaCents, retainedCents: sales - shareCents };
}

// Ventas de un día: bruto, parte pagada con promoción y base de cálculo.
// Los garrafones contados descuentan los litros equivalentes a lo pagado con promoción.
function salesFromDispenses(dispenses, excludePromotionFunded = true) {
  const out = { dispenses: 0, liters: 0, countedLiters: 0, grossSalesCents: 0, promoExcludedCents: 0, salesCents: 0 };
  for (const item of dispenses) {
    const total = Math.max(0, Number(item.totalCents) || 0);
    const liters = Math.max(0, Number(item.liters) || 0);
    const promo = excludePromotionFunded ? Math.min(total, Math.max(0, Number(item.promoFundedCents) || 0)) : 0;
    out.dispenses += 1;
    out.liters += liters;
    out.grossSalesCents += total;
    out.promoExcludedCents += promo;
    out.salesCents += total - promo;
    out.countedLiters += total > 0 ? liters * (total - promo) / total : 0;
  }
  out.liters = Math.round(out.liters * 100) / 100;
  out.countedLiters = Math.round(out.countedLiters * 100) / 100;
  return out;
}

async function salesForDay(machineId, day, excludePromotionFunded = true, client = prisma) {
  const { start, end } = dayRange(day);
  const dispenses = await client.dispense.findMany({
    where: { machineId, status: 'COMPLETED', createdAt: { gte: start, lt: end } },
    select: { id: true, totalCents: true, liters: true, promoFundedCents: true },
  });
  // Los despachos de cortesía no son venta.
  const courtesyIds = await require('./courtesies').courtesyDispenseIds(dispenses.map((item) => item.id), client);
  return salesFromDispenses(dispenses.filter((item) => !courtesyIds.has(item.id)), excludePromotionFunded);
}

// Crea los cortes diarios que falten de días ya cerrados (idempotente). Solo guarda días con ventas.
async function generateSettlements(now = new Date(), client = prisma) {
  const lastClosed = addDays(mxDay(now), -1);
  const rules = await client.partnerSettlementRule.findMany({ where: { active: true } });
  let created = 0;
  for (const rule of rules) {
    const machine = await client.machine.findUnique({ where: { id: rule.machineId }, select: { id: true, partnerId: true } });
    if (!machine?.partnerId || !isDay(rule.startDay)) continue;
    const snapshot = normalizeRule(rule);
    const floor = addDays(lastClosed, -MAX_LOOKBACK_DAYS);
    let day = rule.startDay > floor ? rule.startDay : floor;
    const existing = new Set((await client.partnerSettlement.findMany({
      where: { machineId: machine.id, kind: KINDS.DAILY, day: { gte: day, lte: lastClosed } }, select: { day: true },
    })).map((item) => item.day));
    for (; day <= lastClosed; day = addDays(day, 1)) {
      if (existing.has(day)) continue;
      const sales = await salesForDay(machine.id, day, snapshot.excludePromotionFunded, client);
      if (!sales.dispenses || sales.grossSalesCents <= 0) continue;
      const amounts = computeAmounts(snapshot, sales.salesCents, sales.countedLiters);
      await client.partnerSettlement.createMany({
        data: [{
          kind: KINDS.DAILY, machineId: machine.id, partnerId: machine.partnerId, day, month: day.slice(0, 7), ...sales,
          shareCents: amounts.shareCents, ivaCents: amounts.ivaCents, payableCents: amounts.payableCents,
          rule: snapshot, dueDay: addDays(day, snapshot.payDays),
        }],
        skipDuplicates: true,
      });
      created += 1;
    }
  }
  return { created, lastClosed };
}

// Cálculo del mes de una máquina a partir de sus cortes diarios.
function machineMonth(daily, ruleInput) {
  const rule = normalizeRule(ruleInput);
  const sum = (key) => daily.reduce((total, item) => total + (Number(item[key]) || 0), 0);
  const salesCents = sum('salesCents'), countedLiters = Math.round(sum('countedLiters') * 100) / 100;
  const garrafones = Math.floor(countedLiters / GARRAFON_LITERS + 1e-9);
  const dailyPayableCents = sum('payableCents');
  const base = {
    days: daily.length, dispenses: sum('dispenses'), liters: Math.round(sum('liters') * 100) / 100, countedLiters, garrafones,
    grossSalesCents: sum('grossSalesCents'), promoExcludedCents: sum('promoExcludedCents'), salesCents,
    dailyShareCents: sum('shareCents'), dailyIvaCents: sum('ivaCents'), dailyPayableCents,
  };
  if (rule.type !== RULE_TYPES.TIERED_MONTHLY) {
    return { ...base, percent: rule.percent, shareCents: base.dailyShareCents, ivaCents: base.dailyIvaCents,
      payableCents: dailyPayableCents, diffShareCents: 0, diffIvaCents: 0, diffCents: 0,
      rentCents: rule.type === RULE_TYPES.EVA_FEE ? rule.monthlyRentCents || 0 : 0 };
  }
  const percent = tierPercent(rule, garrafones);
  if (percent === rule.percent) {
    return { ...base, percent, shareCents: base.dailyShareCents, ivaCents: base.dailyIvaCents,
      payableCents: dailyPayableCents, diffShareCents: 0, diffIvaCents: 0, diffCents: 0, rentCents: 0 };
  }
  const month = computeAmounts(rule, salesCents, countedLiters, percent);
  const diffShareCents = Math.max(0, month.shareCents - base.dailyShareCents);
  const diffIvaCents = Math.max(0, month.ivaCents - base.dailyIvaCents);
  return { ...base, percent, shareCents: month.shareCents, ivaCents: month.ivaCents, payableCents: month.payableCents,
    diffShareCents, diffIvaCents, diffCents: diffShareCents + diffIvaCents, rentCents: 0 };
}

// Al cerrar el mes crea el corte "diferencia por escala" de cada máquina que subió de rango (idempotente).
async function generateMonthlyDiffs(now = new Date(), client = prisma) {
  const month = previousMonth(mxDay(now));
  const { first, last } = monthBounds(month);
  const rules = await client.partnerSettlementRule.findMany({ where: { type: RULE_TYPES.TIERED_MONTHLY } });
  let created = 0;
  for (const rule of rules) {
    const daily = await client.partnerSettlement.findMany({
      where: { machineId: rule.machineId, kind: KINDS.DAILY, day: { gte: first, lte: last } },
    });
    if (!daily.length) continue;
    const exists = await client.partnerSettlement.findFirst({ where: { machineId: rule.machineId, kind: KINDS.MONTHLY_DIFF, day: last } });
    if (exists) continue;
    const snapshot = normalizeRule(rule);
    const calc = machineMonth(daily, snapshot);
    if (calc.diffCents <= 0) continue;
    const partnerId = daily[daily.length - 1].partnerId || daily[0].partnerId;
    await client.partnerSettlement.createMany({
      data: [{
        kind: KINDS.MONTHLY_DIFF, machineId: rule.machineId, partnerId, day: last, month,
        dispenses: calc.dispenses, liters: calc.liters, countedLiters: calc.countedLiters,
        grossSalesCents: calc.grossSalesCents, promoExcludedCents: calc.promoExcludedCents, salesCents: calc.salesCents,
        shareCents: calc.diffShareCents, ivaCents: calc.diffIvaCents, payableCents: calc.diffCents,
        rule: snapshot, detail: { garrafones: calc.garrafones, percent: calc.percent, monthShareCents: calc.shareCents,
          monthIvaCents: calc.ivaCents, dailyPayableCents: calc.dailyPayableCents },
        dueDay: addDays(last, snapshot.monthlyDiffDays),
      }],
      skipDuplicates: true,
    });
    created += 1;
  }
  return { created, month };
}

function reimbursementTotal(reimbursements) {
  return (Array.isArray(reimbursements) ? reimbursements : []).reduce((sum, item) => sum + Math.max(0, Math.round(Number(item?.amountCents) || 0)), 0);
}

// Resumen del mes de un socio: por máquina (con escala) + totales + reembolsos - cortesías del socio + lo transferido.
function buildSummary(settlements, rules = {}, reimbursements = [], courtesies = null) {
  const byMachine = {};
  for (const item of settlements) (byMachine[item.machineId] || (byMachine[item.machineId] = [])).push(item);
  const machines = Object.entries(byMachine).map(([machineId, rows]) => {
    const daily = rows.filter((row) => (row.kind || KINDS.DAILY) === KINDS.DAILY);
    return { machineId, rule: rules[machineId] || null, ...machineMonth(daily, rules[machineId] || {}) };
  });
  const totals = { dispenses: 0, liters: 0, countedLiters: 0, garrafones: 0, grossSalesCents: 0, promoExcludedCents: 0, salesCents: 0,
    shareCents: 0, ivaCents: 0, payableCents: 0, dailyPayableCents: 0, diffCents: 0, rentCents: 0 };
  for (const line of machines) for (const key of Object.keys(totals)) totals[key] += Number(line[key]) || 0;
  totals.liters = Math.round(totals.liters * 100) / 100;
  totals.countedLiters = Math.round(totals.countedLiters * 100) / 100;
  totals.percent = machines.length === 1 ? machines[0].percent : null;
  totals.reimbursementCents = reimbursementTotal(reimbursements);
  totals.courtesyCents = Math.max(0, Math.round(Number(courtesies?.deductionCents) || 0));
  totals.dueCents = totals.payableCents - totals.rentCents + totals.reimbursementCents - totals.courtesyCents;
  totals.paidCents = settlements.filter((item) => item.status === STATUS.PAID).reduce((sum, item) => sum + item.payableCents, 0);
  totals.pendingCents = totals.dueCents - totals.paidCents;
  return { machines, totals, courtesies: courtesies || null };
}

async function monthlySummary(partnerId, month, client = prisma) {
  const { first, last } = monthBounds(month);
  const settlements = await client.partnerSettlement.findMany({
    where: { partnerId, day: { gte: first, lte: last } }, orderBy: [{ day: 'asc' }, { kind: 'asc' }, { machineId: 'asc' }],
    select: { id: true, kind: true, machineId: true, day: true, dispenses: true, liters: true, countedLiters: true,
      grossSalesCents: true, promoExcludedCents: true, salesCents: true, shareCents: true, ivaCents: true, payableCents: true,
      detail: true, status: true, paidAt: true, reference: true, dueDay: true },
  });
  const machineIds = [...new Set(settlements.map((item) => item.machineId))];
  const [machines, rules, partner, stored] = await Promise.all([
    client.machine.findMany({ where: { id: { in: machineIds } }, select: { id: true, name: true, location: true, address: true } }),
    client.partnerSettlementRule.findMany({ where: { machineId: { in: machineIds } } }),
    client.user.findUnique({ where: { id: partnerId }, select: { id: true, name: true, email: true } }),
    client.partnerMonthlySummary.findUnique({ where: { partnerId_month: { partnerId, month } } }).catch(() => null),
  ]);
  const ruleMap = Object.fromEntries(rules.map((rule) => [rule.machineId, normalizeRule(rule)]));
  // Lecturas de medidor del mes (sin foto) de las máquinas del socio, para el reembolso de agua y luz.
  const partnerMachines = await client.machine.findMany({ where: { partnerId }, select: { id: true, name: true } }).catch(() => []);
  const meterReadings = client.meterReading ? await client.meterReading.findMany({
    where: { machineId: { in: [...new Set([...machineIds, ...partnerMachines.map((item) => item.id)])] }, month },
    orderBy: [{ meter: 'asc' }, { readAt: 'asc' }],
    select: { id: true, machineId: true, meter: true, reading: true, previousReading: true, consumption: true, unit: true,
      rateCents: true, amountCents: true, month: true, isInitial: true, readAt: true },
  }).catch(() => []) : [];
  const reimbursements = Array.isArray(stored?.reimbursements) ? stored.reimbursements : [];
  // Cortesías del mes en las máquinas del socio (las que dio el socio se le descuentan).
  const C = require('./courtesies');
  const courtesyMachineIds = [...new Set([...machineIds, ...partnerMachines.map((item) => item.id)])];
  const courtesyItems = await C.monthCourtesies(courtesyMachineIds, month, client);
  const courtesyRules = courtesyItems.length ? Object.fromEntries((await client.partnerSettlementRule.findMany({
    where: { machineId: { in: courtesyMachineIds } } }).catch(() => [])).map((rule) => [rule.machineId, normalizeRule(rule)])) : {};
  const courtesies = { ...C.courtesyTotals(courtesyItems, courtesyRules), items: courtesyItems.map((item) => ({
    id: item.id, type: item.type, machineId: item.machineId, createdAt: item.createdAt, costBearer: item.costBearer,
    grantedByRole: item.grantedByRole, grantedByName: item.grantedByName, reason: item.reason, customerName: item.customerName,
    liters: item.liters, litersDispensed: item.litersDispensed, amountCents: item.amountCents,
    costPerLiterCents: courtesyRules[item.machineId]?.courtesyCostPerLiterCents ?? null,
  })) };
  const result = buildSummary(settlements, ruleMap, reimbursements, courtesies);
  const machineMap = Object.fromEntries(machines.map((machine) => [machine.id, machine]));
  result.machines = result.machines.map((line) => ({ ...line, machine: machineMap[line.machineId] || { id: line.machineId } }));
  return { partner, month, settlements, reimbursements, meterReadings, partnerMachines, emailedAt: stored?.emailedAt || null, ...result };
}

// Guarda el reembolso de agua y luz del mes y crea/actualiza su corte pendiente (vence con la diferencia mensual).
function normalizeReimbursements(items) {
  return (Array.isArray(items) ? items : []).slice(0, 6).map((item) => ({
    concept: String(item?.concept || '').trim().slice(0, 40) || 'Concepto',
    quantity: item?.quantity === '' || item?.quantity == null ? null : Number(item.quantity),
    unit: String(item?.unit || '').trim().slice(0, 10) || null,
    amountCents: Math.max(0, Math.round(Number(item?.amountCents) || 0)),
    ...(item?.source === 'METER' ? { source: 'METER', readingIds: (Array.isArray(item.readingIds) ? item.readingIds : []).map(String).slice(0, 40) } : {}),
  })).filter((item) => item.amountCents > 0 || item.quantity);
}

async function saveReimbursements(partnerId, month, machineId, items, client = prisma) {
  const reimbursements = normalizeReimbursements(items);
  const { last } = monthBounds(month);
  await client.partnerMonthlySummary.upsert({
    where: { partnerId_month: { partnerId, month } },
    update: { reimbursements }, create: { partnerId, month, reimbursements },
  });
  const amount = reimbursementTotal(reimbursements);
  const existing = await client.partnerSettlement.findFirst({ where: { machineId, kind: KINDS.REIMBURSEMENT, day: last } });
  if (existing?.status === STATUS.PAID) throw fail('El reembolso de este mes ya está pagado; deshaz el pago para cambiarlo', 409);
  const rule = await client.partnerSettlementRule.findUnique({ where: { machineId } }).catch(() => null);
  const dueDay = addDays(last, normalizeRule(rule || {}).monthlyDiffDays);
  if (existing && amount <= 0) await client.partnerSettlement.delete({ where: { id: existing.id } });
  else if (existing) await client.partnerSettlement.update({ where: { id: existing.id }, data: { payableCents: amount, shareCents: amount, detail: { reimbursements }, dueDay } });
  else if (amount > 0) {
    await client.partnerSettlement.create({ data: {
      kind: KINDS.REIMBURSEMENT, machineId, partnerId, day: last, month, payableCents: amount, shareCents: amount,
      detail: { reimbursements }, dueDay,
    } });
  }
  return reimbursements;
}

function money(cents) {
  return `$${(Number(cents || 0) / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function monthLabel(month) {
  const [year, m] = month.split('-').map(Number);
  return `${MONTHS[m - 1]} ${year}`;
}

module.exports = {
  RULE_TYPES, KINDS, STATUS, GARRAFON_LITERS, DEFAULT_TIERS,
  fail, mxDay, isDay, isMonth, addDays, dayRange, previousMonth, monthBounds, normalizeRule, normalizeTiers, tierPercent,
  computeAmounts, salesFromDispenses, salesForDay, generateSettlements, machineMonth, generateMonthlyDiffs,
  buildSummary, monthlySummary, normalizeReimbursements, saveReimbursements, reimbursementTotal, money, monthLabel,
};
