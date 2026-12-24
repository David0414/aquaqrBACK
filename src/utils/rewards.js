const { prisma } = require('../db');

const CURRENCY = (process.env.CURRENCY || 'mxn').toUpperCase();
const GARRAFON_LITERS = Number.parseInt(process.env.GARRAFON_LITERS || '20', 10) || 20;
const PRICE_PER_GARRAFON_CENTS = Number.parseInt(process.env.PRICE_PER_GARRAFON_CENTS || '3500', 10) || 3500;
const DEFAULT_POINTS_PER_LITER = 10 / GARRAFON_LITERS;
const PROMOTION_SELECTION_DAYS = Number.parseInt(process.env.PROMOTION_SELECTION_DAYS || '30', 10) || 30;

const PROMOTION_KEYS = Object.freeze({
  WELCOME: 'welcome_first_garrafon',
  TOPUP: 'topup_bonus',
  CASHBACK: 'monthly_cashback',
  POINTS: 'monthly_consumption_points',
  MEMBERSHIP_1: 'premium_membership_1',
  MEMBERSHIP_2: 'premium_membership_2',
  MEMBERSHIP_3: 'premium_membership_3',
});

const MONTHLY_SELECTABLE_PROMOTION_KEYS = Object.freeze([
  PROMOTION_KEYS.CASHBACK,
  PROMOTION_KEYS.TOPUP,
]);

const DEFAULT_PROMOTIONS = Object.freeze([
  {
    key: PROMOTION_KEYS.WELCOME,
    title: 'Recompensa registro primera vez',
    summary: 'Primer garrafon gratis',
    description: 'Cuando una persona se registra por primera vez, recibe su primer garrafon gratis. Sirve para que pruebe el servicio sin pagar la primera vez.',
    kind: 'welcome',
    sortOrder: 1,
    isActive: true,
    config: {
      welcomeBonusCents: PRICE_PER_GARRAFON_CENTS,
    },
  },
  {
    key: PROMOTION_KEYS.TOPUP,
    title: 'Recompensa por deposito (Top-Up)',
    summary: 'Recibe saldo extra al recargar',
    description: 'Elige bono por depósito: desde $100 recibes 2.5%, desde $200 recibes 3.5% y con $500 recibes 4.5%. La membresía de agua reemplaza este bono.',
    kind: 'topup',
    sortOrder: 4,
    isActive: true,
    config: {
      tiers: [
        { amountCents: 10000, bonusCents: 250, bonusPercent: 2.5, label: 'Desde $100: 2.5% de bono' },
        { amountCents: 20000, bonusCents: 700, bonusPercent: 3.5, label: 'Desde $200: 3.5% de bono' },
        { amountCents: 50000, bonusCents: 2250, bonusPercent: 4.5, label: '$500: 4.5% de bono' },
      ],
    },
  },
  {
    key: PROMOTION_KEYS.CASHBACK,
    title: 'Cashback mensual',
    summary: '$0.50 por cada garrafon comprado',
    description: 'Si eliges esta promocion, al final del mes recibes $0.50 de saldo por cada garrafon comprado durante el mes.',
    kind: 'cashback',
    sortOrder: 3,
    isActive: true,
    config: {
      litersPerGarrafon: GARRAFON_LITERS,
      tiers: [
        { maxGarrafones: null, cashbackPerGarrafonCents: 50, label: '$0.50 por cada garrafon comprado' },
      ],
    },
  },
  {
    key: PROMOTION_KEYS.POINTS,
    title: 'EVA Coins por consumo mensual',
    summary: 'Cada 20 litros suman 10 puntos',
    description: 'EVA Coins siempre se acumula: cada 20 litros suman 10 puntos. Al cierre del mes, desde 200 puntos recibes $10, desde 500 recibes $20 y desde 1,000 recibes $30 de saldo extra.',
    kind: 'points',
    sortOrder: 2,
    isActive: true,
    config: {
      pointsPerLiter: DEFAULT_POINTS_PER_LITER,
      resetAtPoints: 0,
      tiers: [
        { minPoints: 0, bonusCents: 0, label: '0-199 puntos -> Sin beneficio' },
        { minPoints: 200, bonusCents: 1000, label: '200 puntos -> $10 saldo extra' },
        { minPoints: 500, bonusCents: 2000, label: '500 puntos -> $20 saldo extra' },
        { minPoints: 1000, bonusCents: 3000, label: '1,000 puntos -> $30 saldo extra' },
      ],
    },
  },
  {
    key: PROMOTION_KEYS.MEMBERSHIP_1,
    title: 'Paquete de 5 garrafones',
    summary: '5 garrafones con descuento, hasta agotarlos',
    description: 'Un pago incluye 5 garrafones. Precio ajustado a la máquina; puedes usarlos hasta agotarlos.',
    kind: 'membership',
    sortOrder: 5,
    isActive: true,
    config: {
      garrafones: 5,
      discountPerGarrafonCents: 20,
      monthlyPriceCents: 9500,
      costPerGarrafonCents: 1900,
    },
  },
  {
    key: PROMOTION_KEYS.MEMBERSHIP_2,
    title: 'Paquete de 8 garrafones',
    summary: '8 garrafones con descuento, hasta agotarlos',
    description: 'Un pago incluye 8 garrafones. Precio ajustado a la máquina; puedes usarlos hasta agotarlos.',
    kind: 'membership',
    sortOrder: 6,
    isActive: true,
    config: {
      garrafones: 8,
      discountPerGarrafonCents: 30,
      monthlyPriceCents: 14800,
      costPerGarrafonCents: 1850,
    },
  },
  {
    key: PROMOTION_KEYS.MEMBERSHIP_3,
    title: 'Paquete de 11 garrafones',
    summary: '11 garrafones con descuento, hasta agotarlos',
    description: 'Un pago incluye 11 garrafones. Precio ajustado a la máquina; puedes usarlos hasta agotarlos.',
    kind: 'membership',
    sortOrder: 7,
    isActive: true,
    config: {
      garrafones: 11,
      discountPerGarrafonCents: 40,
      monthlyPriceCents: 19800,
      costPerGarrafonCents: 1800,
    },
  },
]);

function startOfMonth(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
}

function addMonths(date, delta) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + delta, 1, 0, 0, 0, 0));
}

function monthKey(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

const catalogInitializations = new WeakMap();

async function ensurePromotionCatalog(client = prisma) {
  if (catalogInitializations.has(client)) return catalogInitializations.get(client);
  const initialization = initializePromotionCatalog(client);
  catalogInitializations.set(client, initialization);
  try { await initialization; }
  catch (error) { catalogInitializations.delete(client); throw error; }
}

async function initializePromotionCatalog(client) {
  const activeKeys = DEFAULT_PROMOTIONS.map((promotion) => promotion.key);

  await Promise.all(DEFAULT_PROMOTIONS.map((promotion) => client.appPromotion.upsert({
    where: { key: promotion.key },
    update: {},
    create: promotion,
  })));

  await client.appPromotion.updateMany({
    where: {
      key: { notIn: activeKeys },
    },
    data: { isActive: false },
  });
}

async function getPromotionCatalog(client = prisma) {
  await ensurePromotionCatalog(client);
  const rows = await client.appPromotion.findMany({
    orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
  });
  return rows.map((row) => {
    const fallback = DEFAULT_PROMOTIONS.find((item) => item.key === row.key);
    return {
      ...row,
      config: row.config || fallback?.config || {},
    };
  });
}

function getPromotionByKey(promotions, key) {
  return promotions.find((promotion) => promotion.key === key) || null;
}

function isMonthlySelectablePromotion(promotion) {
  return MONTHLY_SELECTABLE_PROMOTION_KEYS.includes(promotion?.key);
}

function getMonthlySelectablePromotions(promotions) {
  return (promotions || []).filter((promotion) => promotion.isActive && isMonthlySelectablePromotion(promotion));
}

function isMissingSelectionTableError(error) {
  return error?.code === 'P2021' || /UserPromotionSelection/i.test(String(error?.message || ''));
}

async function resolvePromotions(client = prisma, promotions = null) {
  if (Array.isArray(promotions) && promotions.length > 0) {
    return promotions;
  }
  return getPromotionCatalog(client);
}

function getTopUpBonusCents(amountCents, promotion) {
  if (!promotion?.isActive) return 0;
  const tiers = Array.isArray(promotion.config?.tiers) ? promotion.config.tiers : [];
  const tier = tiers
    .filter((item) => Number(item.amountCents) <= amountCents)
    .sort((a, b) => Number(b.amountCents) - Number(a.amountCents))[0];
  return Math.max(0, tier?.bonusPercent !== undefined ? Math.round(amountCents * Number(tier.bonusPercent) / 100) : Number(tier?.bonusCents) || 0);
}

function getMembershipBonusCents(amountCents, promotion, pricePerGarrafonCents = PRICE_PER_GARRAFON_CENTS) {
  if (!promotion?.isActive || promotion?.kind !== 'membership') return 0;

  const monthlyPriceCents = Number(promotion.config?.monthlyPriceCents || 0);
  const garrafones = Number(promotion.config?.garrafones || 0);
  const publicPriceCents = Math.max(0, Number(pricePerGarrafonCents || PRICE_PER_GARRAFON_CENTS));
  if (!monthlyPriceCents || !garrafones || Number(amountCents) !== monthlyPriceCents) {
    return 0;
  }

  const planValueCents = Math.round(garrafones * publicPriceCents);
  return Math.max(0, planValueCents - monthlyPriceCents);
}

function getRechargeBonusOffer(amountCents, selectedPromotionKeys = [], promotions = [], options = {}) {
  const selected = new Set(selectedPromotionKeys || []);

  const topupPromotion = getPromotionByKey(promotions, PROMOTION_KEYS.TOPUP);
  const topupBonusCents = selected.has(PROMOTION_KEYS.TOPUP)
    ? getTopUpBonusCents(amountCents, topupPromotion)
    : 0;

  if (topupBonusCents > 0) {
    return {
      promotionKey: PROMOTION_KEYS.TOPUP,
      bonusCents: topupBonusCents,
      description: 'Recompensa por deposito',
      metadata: {
        rule: 'topup',
      },
    };
  }

  return {
    promotionKey: null,
    bonusCents: 0,
    description: null,
    metadata: {},
  };
}

function inferRechargeBonusOffer(amountCents, bonusCents, promotions = [], options = {}) {
  const bonus = Number(bonusCents || 0);
  if (bonus <= 0) {
    return {
      promotionKey: null,
      bonusCents: 0,
      description: null,
      metadata: {},
    };
  }

  return {
    promotionKey: PROMOTION_KEYS.TOPUP,
    bonusCents: bonus,
    description: 'Recompensa por deposito',
    metadata: {
      rule: 'topup',
    },
  };
}

async function getUserPromotionSelections(client, userId, selectionMonthKey, options = {}) {
  const now = options.now || null;
  const activeOnly = Boolean(options.activeOnly);
  const where = {
    userId,
    ...(selectionMonthKey ? { monthKey: selectionMonthKey } : {}),
  };

  if (activeOnly && now) {
    where.OR = [
      { expiresAt: null },
      { expiresAt: { gt: now } },
    ];
  }

  try {
    return await client.userPromotionSelection.findMany({
      where,
      orderBy: { createdAt: 'asc' },
    });
  } catch (error) {
    if (isMissingSelectionTableError(error)) {
      return [];
    }
    throw error;
  }
}

async function getUserSelectedPromotionKeys(client, userId, selectionMonthKey, options = {}) {
  const rows = await getUserPromotionSelections(client, userId, selectionMonthKey, options);
  return rows.map((row) => row.promotionKey);
}

async function saveUserPromotionSelections(client, userId, promotionKeys, now = new Date(), promotions = null) {
  const resolvedPromotions = await resolvePromotions(client, promotions);
  const selectionMonthKey = monthKey(startOfMonth(now));
  const selectablePromotions = getMonthlySelectablePromotions(resolvedPromotions);
  const selectableKeys = new Set(selectablePromotions.map((promotion) => promotion.key));
  const maxCount = Math.min(1, selectablePromotions.length);
  const uniqueKeys = [...new Set((promotionKeys || []).filter(Boolean))];
  const selectedPromotions = uniqueKeys.map((key) => getPromotionByKey(resolvedPromotions, key)).filter(Boolean);
  const selectedMemberships = selectedPromotions.filter((promotion) => promotion.kind === 'membership');

  if (uniqueKeys.length < 1 || uniqueKeys.length > maxCount) {
    throw new Error(maxCount > 0
      ? 'Elige una promocion'
      : 'No hay promociones para elegir');
  }

  const invalidKey = uniqueKeys.find((key) => !selectableKeys.has(key));
  if (invalidKey) {
    throw new Error('Una de las promociones elegidas no esta disponible este mes');
  }

  if (selectedMemberships.length > 1) {
    throw new Error('Solo puedes elegir una membresia a la vez');
  }

  const expiresAt = selectedMemberships.length ? null : addDays(now, PROMOTION_SELECTION_DAYS);

  try {
    await client.$transaction(async (tx) => {
      const paidMembership = await tx.userMembership.findFirst({ where: { userId, status: 'ACTIVE', litersRemaining: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } });
      if (paidMembership && uniqueKeys.includes(PROMOTION_KEYS.TOPUP)) {
        throw new Error('Tu membresía reemplaza el bono por depósito. Conservas cashback y EVA Coins.');
      }
      await tx.userPromotionSelection.deleteMany({
        where: {
          userId,
          OR: [
            { monthKey: selectionMonthKey },
            { expiresAt: null },
            { expiresAt: { gt: now } },
          ],
        },
      });

      if (uniqueKeys.length > 0) {
        await tx.userPromotionSelection.createMany({
          data: uniqueKeys.map((promotionKey) => ({
            userId,
            monthKey: selectionMonthKey,
            promotionKey,
            expiresAt,
          })),
        });
      }
    }, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (isMissingSelectionTableError(error)) {
      throw new Error('La base de datos aun no tiene habilitada la seleccion mensual de promociones');
    }
    throw error;
  }

  return {
    month: selectionMonthKey,
    promotionKeys: uniqueKeys,
    requiredCount: maxCount,
    expiresAt,
    durationDays: selectedMemberships.length ? null : PROMOTION_SELECTION_DAYS,
  };
}

async function getUserPromotionSelectionState(client, userId, now = new Date(), promotions = null) {
  const resolvedPromotions = await resolvePromotions(client, promotions);
  const selectionMonthKey = monthKey(startOfMonth(now));
  const selectablePromotions = getMonthlySelectablePromotions(resolvedPromotions);
  const requiredCount = Math.min(1, selectablePromotions.length);
  const selectableKeys = new Set(selectablePromotions.map((promotion) => promotion.key));
  const activeSelections = await getUserPromotionSelections(client, userId, null, { now, activeOnly: true });
  const selections = activeSelections.filter((row) => row.monthKey === selectionMonthKey
    || getPromotionByKey(resolvedPromotions, row.promotionKey)?.kind === 'membership');
  const selectedPromotionKeys = selections
    .map((row) => row.promotionKey)
    .filter((key) => selectableKeys.has(key) || getPromotionByKey(resolvedPromotions, key)?.kind === 'membership');
  const expiresAt = selections
    .map((row) => row.expiresAt)
    .filter(Boolean)
    .sort((a, b) => new Date(a) - new Date(b))[0] || null;
  const membershipKeys = selectedPromotionKeys.filter((key) => getPromotionByKey(resolvedPromotions, key)?.kind === 'membership');
  const paidMemberships = await client.userMembership.findMany({ where: { userId, status: 'ACTIVE', litersRemaining: { gt: 0 },
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } });
  const hasMembership = paidMemberships.length > 0;
  const finalSelectedKeys = selectedPromotionKeys.filter((key) => !membershipKeys.includes(key) && (!hasMembership || key !== PROMOTION_KEYS.TOPUP));
  if (hasMembership && getPromotionByKey(resolvedPromotions, PROMOTION_KEYS.CASHBACK)?.isActive && !finalSelectedKeys.includes(PROMOTION_KEYS.CASHBACK)) finalSelectedKeys.push(PROMOTION_KEYS.CASHBACK);
  const activePromotionKeys = finalSelectedKeys;

  return {
    month: selectionMonthKey,
    requiredCount: hasMembership ? 0 : requiredCount,
    selectedPromotionKeys: finalSelectedKeys,
    activePromotionKeys,
    complete: hasMembership || requiredCount === 0 ? true : activePromotionKeys.length > 0 && activePromotionKeys.length <= requiredCount,
    selectablePromotions: hasMembership ? [] : selectablePromotions,
    hasMembership,
    activeMembershipKeys: paidMemberships.map((membership) => membership.promotionKey),
    cashbackIncluded: hasMembership,
    expiresAt,
    durationDays: membershipKeys.length ? null : PROMOTION_SELECTION_DAYS,
  };
}

function getCashbackTier(garrafones, promotion) {
  const tiers = Array.isArray(promotion?.config?.tiers) ? promotion.config.tiers : [];
  return tiers.find((item) => item.maxGarrafones == null || garrafones <= Number(item.maxGarrafones)) || null;
}

function getPointsTier(points, promotion) {
  const tiers = Array.isArray(promotion?.config?.tiers) ? promotion.config.tiers : [];
  const resetAtPoints = Number(promotion?.config?.resetAtPoints || 0);
  const effectivePoints = resetAtPoints > 0 && points > resetAtPoints
    ? points % resetAtPoints
    : points;
  const comparablePoints = points > 0 && resetAtPoints > 0 && effectivePoints === 0
    ? resetAtPoints
    : effectivePoints;

  return tiers
    .filter((item) => comparablePoints >= Number(item.minPoints || 0))
    .sort((a, b) => Number(b.minPoints || 0) - Number(a.minPoints || 0))[0] || null;
}

async function applyRewardCreditTx(tx, reward) {
  const amountCents = Math.max(0, Number(reward.amountCents) || 0);
  if (amountCents <= 0) {
    return { applied: false, amountCents: 0 };
  }

  if (reward.externalId) {
    const existing = await tx.rewardCredit.findUnique({
      where: { externalId: reward.externalId },
      select: { id: true, amountCents: true },
    });
    if (existing) {
      return { applied: false, amountCents: existing.amountCents, existing: true };
    }
  }

  const wallet = await tx.wallet.update({
    where: { userId: reward.userId },
    data: { bonusBalanceCents: { increment: amountCents } },
    select: {
      balanceCents: true,
      bonusBalanceCents: true,
    },
  });

  const rewardCredit = await tx.rewardCredit.create({
    data: {
      userId: reward.userId,
      promotionKey: reward.promotionKey,
      externalId: reward.externalId || null,
      amountCents,
      currency: reward.currency || CURRENCY,
      description: reward.description || null,
      metadata: reward.metadata || undefined,
    },
  });

  return {
    applied: true,
    amountCents,
    wallet,
    rewardCredit,
  };
}

// Regalo de bienvenida = un garrafón (20 L) al precio de la máquina del cliente.
// Sin máquina conocida, se usa el garrafón más caro de las máquinas activas, para que nunca quede corto.
async function welcomeGarrafonCents(client, machineId) {
  const id = String(machineId || '').trim().toUpperCase();
  if (id) {
    const machine = await client.machine.findUnique({ where: { id }, select: { pricePerGarrafonCents: true } }).catch(() => null);
    if (Number(machine?.pricePerGarrafonCents) > 0) return Math.round(Number(machine.pricePerGarrafonCents));
  }
  const top = await client.machine.findFirst({ where: { isActive: true, pricePerGarrafonCents: { gt: 0 } },
    orderBy: { pricePerGarrafonCents: 'desc' }, select: { pricePerGarrafonCents: true } }).catch(() => null);
  return Number(top?.pricePerGarrafonCents) > 0 ? Math.round(Number(top.pricePerGarrafonCents)) : PRICE_PER_GARRAFON_CENTS;
}

async function ensureWelcomeReward(client, userId, promotions = null, machineId = null) {
  const resolvedPromotions = await resolvePromotions(client, promotions);
  const welcomePromotion = getPromotionByKey(resolvedPromotions, PROMOTION_KEYS.WELCOME);
  if (!welcomePromotion?.isActive) return null;

  const wallet = await client.wallet.findUnique({ where: { userId } });
  if (!wallet) return null;
  const already = await client.rewardCredit.findFirst({ where: { externalId: `reward:welcome:${userId}` }, select: { id: true } }).catch(() => null);
  if (already) return null;
  const amountCents = await welcomeGarrafonCents(client, machineId);

  try {
    return await client.$transaction(async (tx) => {
      return applyRewardCreditTx(tx, {
        userId,
        promotionKey: welcomePromotion.key,
        externalId: `reward:welcome:${userId}`,
        amountCents,
        description: 'Bonificacion de bienvenida: primer garrafon gratis',
        metadata: {
          rule: 'welcome',
        },
      });
    });
  } catch (error) {
    // Si dos peticiones llegaron juntas, la otra ya dio el regalo: no es error.
    if (error?.code === 'P2002') return null;
    throw error;
  }
}

async function getMonthlyCompletedDispenseStats(client, userId, fromDate, toDate) {
  const aggregate = await client.dispense.aggregate({
    where: {
      userId,
      status: 'COMPLETED',
      createdAt: {
        gte: fromDate,
        lt: toDate,
      },
    },
    _sum: {
      liters: true,
      totalCents: true,
    },
    _count: {
      id: true,
    },
  });

  const liters = Number(aggregate._sum.liters || 0);
  const totalCents = Number(aggregate._sum.totalCents || 0);
  const transactions = Number(aggregate._count.id || 0);
  const litersPerGarrafon = GARRAFON_LITERS;
  const garrafones = litersPerGarrafon > 0 ? liters / litersPerGarrafon : 0;

  return {
    liters,
    totalCents,
    transactions,
    garrafones,
  };
}

async function cashbackEligibleGarrafones(client, userId, fromDate, toDate, selected, stats) {
  if (selected) return stats.garrafones;
  const memberships = await client.userMembership.findMany({ where: { userId, pricePaidCents: { gt: 0 },
    startsAt: { lt: toDate }, status: { in: ['ACTIVE', 'EXHAUSTED'] } },
    select: { startsAt: true, updatedAt: true, status: true, expiresAt: true } });
  const intervals = memberships.map((membership) => {
    let end = toDate;
    if (membership.status === 'EXHAUSTED' && membership.updatedAt) end = new Date(Math.min(end, membership.updatedAt));
    if (membership.expiresAt) end = new Date(Math.min(end, membership.expiresAt));
    return { createdAt: { gte: membership.startsAt, lte: end } };
  });
  const water = await client.dispense.aggregate({ where: { userId, status: 'COMPLETED',
    createdAt: { gte: fromDate, lt: toDate }, OR: [{ membershipCoveredCents: { gt: 0 } }, ...intervals] }, _sum: { liters: true } });
  return Number(water._sum.liters || 0) / GARRAFON_LITERS;
}

async function settleMonthlyRewards(client, userId, now = new Date(), promotions = null) {
  const resolvedPromotions = await resolvePromotions(client, promotions);
  const previousMonth = addMonths(startOfMonth(now), -1);
  const fromDate = previousMonth;
  const toDate = addMonths(fromDate, 1);
  const key = monthKey(fromDate);
  const selectedPromotionKeys = new Set(await getUserSelectedPromotionKeys(client, userId, key));
  const stats = await getMonthlyCompletedDispenseStats(client, userId, fromDate, toDate);
  const results = [];

  if (stats.liters <= 0) {
    return {
      settledMonth: key,
      stats,
      results,
    };
  }

  const cashbackPromotion = getPromotionByKey(resolvedPromotions, PROMOTION_KEYS.CASHBACK);
  if (cashbackPromotion?.isActive) {
    const cashbackGarrafones = await cashbackEligibleGarrafones(client, userId, fromDate, toDate, selectedPromotionKeys.has(PROMOTION_KEYS.CASHBACK), stats);
    const cashbackTier = getCashbackTier(stats.garrafones, cashbackPromotion);
    const cashbackPerGarrafonCents = Number(cashbackTier?.cashbackPerGarrafonCents) || 0;
    const cashbackCents = Math.round(cashbackGarrafones * cashbackPerGarrafonCents);

    const outcome = await client.$transaction(async (tx) => applyRewardCreditTx(tx, {
      userId,
      promotionKey: cashbackPromotion.key,
      externalId: `reward:cashback:${userId}:${key}`,
      amountCents: cashbackCents,
      description: `Cashback mensual ${key}`,
      metadata: {
        month: key,
        liters: cashbackGarrafones * GARRAFON_LITERS,
        garrafones: Number(cashbackGarrafones.toFixed(3)),
        cashbackPerGarrafonCents,
      },
    }));
    results.push({
      promotionKey: cashbackPromotion.key,
      amountCents: cashbackCents,
      applied: outcome.applied,
    });
  }

  const pointsPromotion = getPromotionByKey(resolvedPromotions, PROMOTION_KEYS.POINTS);
  if (pointsPromotion?.isActive) {
    const pointsPerLiter = Math.max(0, Number(pointsPromotion.config?.pointsPerLiter) || DEFAULT_POINTS_PER_LITER);
    const points = Math.round(stats.liters * pointsPerLiter);
    const pointsTier = getPointsTier(points, pointsPromotion);
    const bonusCents = Math.round(Number(pointsTier?.bonusCents) || 0);

    const outcome = await client.$transaction(async (tx) => applyRewardCreditTx(tx, {
      userId,
      promotionKey: pointsPromotion.key,
      externalId: `reward:points:${userId}:${key}`,
      amountCents: bonusCents,
      description: `Saldo extra por consumo mensual ${key}`,
      metadata: {
        month: key,
        points,
        bonusCents,
        liters: stats.liters,
        totalSpentCents: stats.totalCents,
      },
    }));
    results.push({
      promotionKey: pointsPromotion.key,
      amountCents: bonusCents,
      points,
      applied: outcome.applied,
    });
  }

  return {
    settledMonth: key,
    stats,
    results,
  };
}

async function getCurrentMonthRewardPreview(client, userId, now = new Date(), promotions = null) {
  const resolvedPromotions = await resolvePromotions(client, promotions);
  const fromDate = startOfMonth(now);
  const toDate = addMonths(fromDate, 1);
  const currentMonthKey = monthKey(fromDate);
  const selectedPromotionKeys = new Set(await getUserSelectedPromotionKeys(client, userId, currentMonthKey));
  const stats = await getMonthlyCompletedDispenseStats(client, userId, fromDate, toDate);
  const cashbackPromotion = getPromotionByKey(resolvedPromotions, PROMOTION_KEYS.CASHBACK);
  const pointsPromotion = getPromotionByKey(resolvedPromotions, PROMOTION_KEYS.POINTS);

  const cashbackGarrafones = cashbackPromotion?.isActive ? await cashbackEligibleGarrafones(client, userId, fromDate, toDate,
    selectedPromotionKeys.has(PROMOTION_KEYS.CASHBACK), stats) : 0;
  const cashbackTier = cashbackPromotion?.isActive && cashbackGarrafones > 0
    ? getCashbackTier(stats.garrafones, cashbackPromotion)
    : null;
  const cashbackPerGarrafonCents = Number(cashbackTier?.cashbackPerGarrafonCents) || 0;
  const estimatedCashbackCents = Math.round(cashbackGarrafones * cashbackPerGarrafonCents);

  const pointsPerLiter = Math.max(0, Number(pointsPromotion?.config?.pointsPerLiter) || DEFAULT_POINTS_PER_LITER);
  const points = Math.round(stats.liters * pointsPerLiter);
  const pointsTier = pointsPromotion?.isActive
    ? getPointsTier(points, pointsPromotion)
    : null;
  const estimatedPointsBonusCents = Math.round(Number(pointsTier?.bonusCents) || 0);

  return {
    month: monthKey(fromDate),
    liters: stats.liters,
    garrafones: Number(stats.garrafones.toFixed(3)),
    totalSpentCents: stats.totalCents,
    transactions: stats.transactions,
    pointsPerLiter,
    points,
    cashbackPerGarrafonCents,
    estimatedCashbackCents,
    estimatedPointsBonusCents,
    pointsBonusCents: estimatedPointsBonusCents,
    cashbackLabel: cashbackTier?.label || 'Sin cashback',
    pointsLabel: pointsTier?.label || 'Sin beneficio',
  };
}

async function getUserRewardTotals(client, userId) {
  const aggregate = await client.rewardCredit.aggregate({
    where: { userId },
    _sum: { amountCents: true },
    _count: { id: true },
  });

  return {
    totalBonusEarnedCents: Number(aggregate._sum.amountCents || 0),
    bonusRewardsCount: Number(aggregate._count.id || 0),
  };
}

async function getRewardCredits(client, userId, limit = 12) {
  return client.rewardCredit.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

module.exports = {
  CURRENCY,
  GARRAFON_LITERS,
  PRICE_PER_GARRAFON_CENTS,
  DEFAULT_POINTS_PER_LITER,
  PROMOTION_SELECTION_DAYS,
  PROMOTION_KEYS,
  DEFAULT_PROMOTIONS,
  MONTHLY_SELECTABLE_PROMOTION_KEYS,
  ensurePromotionCatalog,
  getPromotionCatalog,
  getPromotionByKey,
  isMonthlySelectablePromotion,
  getMonthlySelectablePromotions,
  getTopUpBonusCents,
  getMembershipBonusCents,
  getRechargeBonusOffer,
  inferRechargeBonusOffer,
  getCashbackTier,
  getPointsTier,
  applyRewardCreditTx,
  ensureWelcomeReward,
  welcomeGarrafonCents,
  settleMonthlyRewards,
  getCurrentMonthRewardPreview,
  getUserRewardTotals,
  getRewardCredits,
  getUserPromotionSelections,
  getUserSelectedPromotionKeys,
  saveUserPromotionSelections,
  getUserPromotionSelectionState,
  monthKey,
  startOfMonth,
};
