// src/utils/ensureAccount.js
// Da de alta el usuario y su monedero la primera vez que entra a la app.
// Usa "insertar si no existe" (ON CONFLICT DO NOTHING), así que no falla
// aunque el celular haga varias peticiones al mismo tiempo en el primer ingreso.

async function ensureUser(client, userId) {
  await client.user.createMany({ data: [{ id: userId }], skipDuplicates: true });
}

async function ensureUserAndWallet(client, userId) {
  await ensureUser(client, userId);
  await client.wallet.createMany({
    data: [{ userId, balanceCents: 0, bonusBalanceCents: 0 }],
    skipDuplicates: true,
  });
}

function isUniqueConflict(error) {
  return error?.code === 'P2002';
}

module.exports = { ensureUser, ensureUserAndWallet, isUniqueConflict };
