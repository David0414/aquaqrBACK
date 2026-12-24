// src/routes/wallet.js
const express = require('express');
const router = express.Router();
const { prisma } = require('../db');
const { ensureUserAndWallet } = require('../utils/ensureAccount');

const { requireAuth } = require('../utils/auth'); // tu middleware que llena req.auth
const { ensureWelcomeReward, settleMonthlyRewards } = require('../utils/rewards');

// GET /api/me/wallet → devuelve saldo y crea user/wallet si no existen
router.get('/me/wallet', requireAuth, async (req, res) => {
  try {
    const { userId, email, name } = req.auth; // lo pone requireAuth

    // Asegura usuario y monedero (seguro aunque lleguen varias peticiones juntas)
    await ensureUserAndWallet(prisma, userId);
    const wallet = await prisma.wallet.findUnique({ where: { userId } });

    await ensureWelcomeReward(prisma, userId, null, req.query.machineId);
    await settleMonthlyRewards(prisma, userId);

    const freshWallet = await prisma.wallet.findUnique({ where: { userId } });
    const realBalanceCents = Number(freshWallet?.balanceCents || 0);
    const bonusBalanceCents = Number(freshWallet?.bonusBalanceCents || 0);

    return res.json({
      balanceCents: realBalanceCents + bonusBalanceCents,
      realBalanceCents,
      bonusBalanceCents,
    });
  } catch (e) {
    console.error('GET /me/wallet error', e);
    return res.status(500).json({ error: 'DB error', detail: e.message });
  }
});

module.exports = router;



