const { prisma } = require('../db');

// Cambio de rol de usuarios (Cliente / Socio / Administrador) con candados y bitácora.
const ROLES = ['CUSTOMER', 'PARTNER', 'ADMIN'];
const ROLE_LABELS = { CUSTOMER: 'Cliente', PARTNER: 'Socio', ADMIN: 'Administrador' };
const userSelect = { id: true, email: true, name: true, role: true, managementAccessActive: true, partnerType: true, createdAt: true,
  ownedMachines: { select: { id: true }, orderBy: { id: 'asc' } } };

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function publicUser(user) {
  if (!user) return null;
  const { ownedMachines, ...rest } = user;
  return { ...rest, machines: (ownedMachines || []).map((m) => m.id) };
}

async function searchUsers(query, client = prisma) {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 3) throw fail('Escribe al menos 3 letras del correo');
  const users = await client.user.findMany({ where: { email: { contains: q, mode: 'insensitive' } },
    select: userSelect, orderBy: [{ role: 'desc' }, { email: 'asc' }], take: 20 });
  return users.map(publicUser);
}

function principalName(principal) {
  return principal?.name || principal?.email || (principal?.monitorAdmin ? 'Panel de administrador' : principal?.userId) || null;
}

/**
 * principal: { userId, name?, email?, monitorAdmin? }
 * account (opcional): cuenta de Clerk ya verificada para crear la fila si el usuario no existe.
 */
async function changeUserRole({ principal, targetId, role, account }, client = prisma) {
  if (!ROLES.includes(role)) throw fail('Elige Cliente, Socio o Administrador');
  if (!targetId) throw fail('Usuario no indicado');
  return client.$transaction(async (tx) => {
    let target = await tx.user.findUnique({ where: { id: targetId }, select: userSelect });
    if (!target && account) {
      target = await tx.user.create({ data: { id: account.id, clerkId: account.id, email: account.email || null,
        name: account.name || null, role: 'CUSTOMER', managementAccessActive: false }, select: userSelect });
    }
    if (!target) throw fail('Usuario no encontrado', 404);
    const fromRole = target.role || 'CUSTOMER';
    if (fromRole === role) throw fail(`Esta cuenta ya es ${ROLE_LABELS[role]}`);
    if (!principal?.monitorAdmin && target.id === principal?.userId && role !== 'ADMIN') {
      throw fail('No puedes quitarte tu propio rol de administrador');
    }
    if (fromRole === 'ADMIN' && role !== 'ADMIN') {
      const admins = await tx.user.count({ where: { role: 'ADMIN' } });
      if (admins <= 1) throw fail('Debe quedar al menos un administrador');
    }
    if (fromRole === 'PARTNER' && role === 'CUSTOMER' && target.ownedMachines?.length) {
      throw fail(`Primero quita sus máquinas: ${target.ownedMachines.map((m) => m.id).join(', ')}`);
    }
    const updated = await tx.user.update({ where: { id: target.id },
      data: { role, managementAccessActive: role !== 'CUSTOMER' }, select: userSelect });
    await tx.roleChangeLog.create({ data: { userId: target.id, email: target.email || null, fromRole, toRole: role,
      changedById: principal?.userId || null, changedByName: principalName(principal) } });
    return { user: publicUser(updated), fromRole, toRole: role };
  });
}

async function roleLog(client = prisma) {
  return client.roleChangeLog.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
}

module.exports = { ROLES, ROLE_LABELS, searchUsers, changeUserRole, roleLog, publicUser };
