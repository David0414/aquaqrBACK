// src/utils/settlementJobs.js
// Cada pocas horas: crea los cortes diarios faltantes y, desde el día 1, envía el resumen del mes anterior.
const { prisma } = require('../db');
const { sendEmail } = require('./email');
const { generateSettlements, generateMonthlyDiffs, monthlySummary, monthBounds, previousMonth, mxDay, money, monthLabel } = require('./settlements');

const RUN_EVERY_MS = 3 * 60 * 60 * 1000;
const APP_URL = (process.env.APP_PUBLIC_URL || process.env.FRONTEND_URL || 'https://aquaqr-front.vercel.app').replace(/\/$/, '');

function summaryEmail(summary) {
  const { totals, partner, month } = summary;
  const name = partner?.name || partner?.email || 'socio';
  const link = `${APP_URL}/water-monitor?view=settlements&month=${month}`;
  const rows = [
    ['Venta total del mes (base de cálculo)', money(totals.salesCents)],
    ['Garrafones del mes', String(totals.garrafones)],
    ['Porcentaje aplicado', totals.percent != null ? `${totals.percent}%` : 'Ver detalle por máquina'],
    ['Subtotal (participación)', money(totals.shareCents)],
    ['IVA', money(totals.ivaCents)],
    ['Total a facturar', money(totals.payableCents)],
    ['Pagado en cortes diarios', money(totals.dailyPayableCents)],
    ['Diferencia por escala', money(totals.diffCents)],
    totals.reimbursementCents ? ['Reembolso de agua y luz', money(totals.reimbursementCents)] : null,
    totals.rentCents ? ['Renta del mes', `-${money(totals.rentCents)}`] : null,
    summary.courtesies?.partner?.dispenses || summary.courtesies?.partner?.credits
      ? ['Cortesías del socio', `-${money(totals.courtesyCents)}${summary.courtesies.partner.pendingRate ? ' (costo por litro pendiente)' : ''}`] : null,
    ['Transferido hasta hoy', money(totals.paidCents)],
    ['Pendiente por transferir', money(totals.pendingCents)],
  ].filter(Boolean);
  const text = [`Hola ${name}, este es el resumen de ${monthLabel(month)}.`, ...rows.map(([label, value]) => `${label}: ${value}`),
    `Descarga el resumen en PDF: ${link}`].join('\n');
  const html = `<p>Hola ${name}, este es el resumen de <b>${monthLabel(month)}</b>.</p>
<table cellpadding="6" style="border-collapse:collapse">${rows.map(([label, value]) => `<tr><td>${label}</td><td style="text-align:right"><b>${value}</b></td></tr>`).join('')}</table>
<p><a href="${link}">Ver y descargar el resumen en PDF</a></p>`;
  return { subject: `Resumen de ${monthLabel(month)} · Agua/24`, text, html };
}

async function sendMonthlySummaries(now = new Date(), { partnerId: onlyPartner } = {}) {
  const month = previousMonth(mxDay(now));
  const { first, last } = monthBounds(month);
  const groups = await prisma.partnerSettlement.groupBy({ by: ['partnerId'], where: { kind: 'DAILY', day: { gte: first, lte: last }, partnerId: onlyPartner || { not: null } } });
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', managementAccessActive: true }, select: { email: true } });
  for (const { partnerId } of groups) {
    const already = await prisma.partnerMonthlySummary.findUnique({ where: { partnerId_month: { partnerId, month } } });
    if (already?.emailedAt) continue;
    const summary = await monthlySummary(partnerId, month);
    const to = [...new Set([summary.partner?.email, ...admins.map((admin) => admin.email)].filter(Boolean))];
    const mail = summaryEmail(summary);
    for (const email of to) {
      await sendEmail({ to: email, ...mail }).catch((error) => console.error('[settlements] email', error));
    }
    await prisma.partnerMonthlySummary.upsert({
      where: { partnerId_month: { partnerId, month } },
      update: { totals: summary.totals, emailedAt: new Date() },
      create: { partnerId, month, totals: summary.totals, emailedAt: new Date() },
    });
  }
}

async function runSettlementJobs(now = new Date()) {
  await generateSettlements(now);
  await generateMonthlyDiffs(now);
  await sendMonthlySummaries(now);
}

function startSettlementJobs() {
  const run = () => runSettlementJobs().catch((error) => {
    // Si las tablas aún no existen, no detener el servidor.
    if (error?.code === 'P2021') return;
    console.error('[settlements]', error);
  });
  setTimeout(run, 90 * 1000);
  return setInterval(run, RUN_EVERY_MS);
}

module.exports = { runSettlementJobs, sendMonthlySummaries, startSettlementJobs, summaryEmail };
