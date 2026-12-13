// src/utils/maintenanceAlerts.js
// Revisa periódicamente las sanitizaciones y avisa por correo de forma escalonada:
//   DUE (toca hoy)       -> encargado (o socio si no hay encargado)
//   LATE (1-2 días tarde) -> encargado + socio
//   CRITICAL (3+ días)    -> encargado + socio + administradores
const { prisma } = require('../db');
const { sendEmail } = require('./email');
const { LEVELS, machineStatus, sanitizationLevel } = require('./maintenance');

const CHECK_EVERY_MS = 3 * 60 * 60 * 1000;

function message(level, machine, daysLate) {
  const name = machine.name || machine.id;
  if (level === LEVELS.DUE) return { subject: `Hoy toca sanitizar la máquina ${name}`, text: `Hoy toca la sanitización semanal de la máquina ${name}. Regístrala en la app de Agua/24 con una o dos fotos.` };
  if (level === LEVELS.LATE) return { subject: `Sanitización atrasada: ${name}`, text: `La sanitización semanal de la máquina ${name} lleva ${daysLate} día(s) de atraso. Regístrala en la app de Agua/24 lo antes posible.` };
  return { subject: `Alerta: ${name} lleva ${daysLate} días sin sanitizar`, text: `La máquina ${name} lleva ${daysLate} días de atraso en su sanitización semanal. Mientras no se registre, la máquina deja de mostrar el sello "Agua verificada" a los clientes.` };
}

async function recipientsFor(level, machine, config) {
  const ids = new Set();
  const primary = config.sanitizerUserId || machine.partnerId;
  if (primary) ids.add(primary);
  if (level >= LEVELS.LATE && machine.partnerId) ids.add(machine.partnerId);
  if (level >= LEVELS.CRITICAL) {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN', managementAccessActive: true }, select: { id: true } });
    admins.forEach((admin) => ids.add(admin.id));
  }
  if (!ids.size) return [];
  const users = await prisma.user.findMany({ where: { id: { in: [...ids] } }, select: { email: true } });
  return [...new Set(users.map((user) => user.email).filter(Boolean))];
}

async function checkMaintenanceAlerts(now = new Date()) {
  const configs = await prisma.machineMaintenance.findMany();
  for (const config of configs) {
    try {
      const machine = await prisma.machine.findUnique({ where: { id: config.machineId }, select: { id: true, name: true, partnerId: true, isActive: true } });
      if (!machine?.isActive) continue;
      const status = await machineStatus(machine, prisma, now);
      const level = sanitizationLevel(status.sanitization.daysLate);
      if (level === LEVELS.OK) continue;
      const cycleKey = status.sanitization.dueAt ? status.sanitization.dueAt.toISOString().slice(0, 10) : null;
      const alreadySent = config.alertCycleKey === cycleKey ? config.alertLevelSent : 0;
      if (level <= alreadySent) continue;
      const to = await recipientsFor(level, machine, config);
      const { subject, text } = message(level, machine, status.sanitization.daysLate);
      for (const email of to) {
        await sendEmail({ to: email, subject, text, html: `<p>${text}</p>` }).catch((error) => console.error('[maintenance-alerts] email', error));
      }
      await prisma.machineMaintenance.update({ where: { machineId: config.machineId }, data: { alertCycleKey: cycleKey, alertLevelSent: level } });
    } catch (error) {
      console.error('[maintenance-alerts] machine', config.machineId, error);
    }
  }
}

function startMaintenanceAlerts() {
  const run = () => checkMaintenanceAlerts().catch((error) => {
    // Si las tablas aún no existen, no detener el servidor.
    if (error?.code === 'P2021') return;
    console.error('[maintenance-alerts]', error);
  });
  setTimeout(run, 60 * 1000);
  return setInterval(run, CHECK_EVERY_MS);
}

module.exports = { checkMaintenanceAlerts, startMaintenanceAlerts };
