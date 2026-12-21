// src/routes/dispense.js
const express = require('express');
const router = express.Router();
const net = require('net');

const { prisma } = require('../db');           // 👈 usa el singleton SIEMPRE
const { requireAuth } = require('../utils/auth');
const { requireAuthOrMonitorAdmin } = require('../utils/monitorAdmin');
const { getManagementPrincipal, getManagedMachine, requireManagedMachine, sendAccessError } = require('../utils/managementAccess');
const { sendUserNotification } = require('../utils/notifications');
const { requireMachineCoins } = require('../utils/machineCoins');
const { membershipCoverage } = require('../utils/memberships');
const { chargeDispenseTx } = require('../utils/dispenseCharge');
const dispenseMeter = require('../utils/dispenseMeter');
const courtesies = require('../utils/courtesies');

/* ----------------------------------------------------------------------------- */
/* Config desde .env                                                             */
/* ----------------------------------------------------------------------------- */
function intFromEnv(name, fallback) {
  const v = process.env[name];
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

const CURRENCY = (process.env.CURRENCY || 'mxn').toUpperCase();

const GARRAFON_LITERS = intFromEnv('GARRAFON_LITERS', 20);                     // 20 L
const PRICE_PER_GARRAFON_CENTS = intFromEnv('PRICE_PER_GARRAFON_CENTS', 3500); // $35.00
const ENV_PPL = intFromEnv('PRICE_PER_LITER_CENTS', NaN);

// Si se define PRICE_PER_LITER_CENTS en .env se respeta, si no, se calcula.
const PRICE_PER_LITER_CENTS = Number.isFinite(ENV_PPL)
  ? ENV_PPL
  : Math.round(PRICE_PER_GARRAFON_CENTS / GARRAFON_LITERS);
const DEFAULT_PULSES_PER_LITER = intFromEnv('FLOWMETER_PULSES_PER_LITER', 360);
let currentPulsesPerLiter = DEFAULT_PULSES_PER_LITER;
const pulsesPerLiterByHardwareId = new Map();
const MACHINE_LOCK_TTL_MS = intFromEnv('MACHINE_LOCK_TTL_MS', 20 * 60 * 1000);
const IDLE_LOCK_RELEASE_MS = intFromEnv('IDLE_LOCK_RELEASE_MS', 8000);
const SINGLE_MACHINE_MODE = String(process.env.SINGLE_MACHINE_MODE || 'false').toLowerCase() === 'true';
const DEFAULT_MACHINE_HARDWARE_ID = normalizeHardwareId(process.env.DEFAULT_MACHINE_HARDWARE_ID || '01');
const QR_INICIO_DEDUP_MS = intFromEnv('QR_INICIO_DEDUP_MS', 9000);

// Opciones de litros: 1/4, 1/2 y completo.
const LITERS_QUARTER = Math.round((GARRAFON_LITERS / 4) * 10) / 10; // ej. 5.0
const LITERS_HALF = Math.round((GARRAFON_LITERS / 2) * 10) / 10;    // ej. 10.0
const LITERS_FULL = GARRAFON_LITERS;                                // ej. 20
const ALLOWED_LITERS = new Set([LITERS_QUARTER, LITERS_HALF, LITERS_FULL]);
const DEMO_ACTION_TO_COMMAND = Object.freeze({
  bomba_on: '24',
  bomba_off: '25',
  valvula_enjuague_on: '20',
  valvula_enjuague_off: '21',
  valvula_llenado_on: '22',
  valvula_llenado_off: '23',
  apagar_valvulas_forzado: 'FF',
  reiniciar_sistema: '5A',
  inputs: '01',
  recargar: '5C',
  recarga_monedas: '5B',
  qr_inicio: '10',
  litros_5: '11',
  litros_10: '14',
  litros_20: '15',
  enjuague_si: '16',
  enjuague_no: '17',
  enjuague: '12',
  inicio_dispensado: '13',
  pausar_llenado: '24',
  reanudar_llenado: '25',
});
const VALID_PROCESS_STAGE_CODES = new Set(['01', '02', '03', '04', '05', '06', '07', '08', '09']);

/* ----------------------------------------------------------------------------- */
/* Utils                                                                         */
/* ----------------------------------------------------------------------------- */
async function ensureUserAndWallet(userId) {
  // Crea User/Wallet si no existen (id = userId de Clerk, está bien que no sea cuid)
  await prisma.user.upsert({
    where: { id: userId },
    update: {},
    create: { id: userId },
  });

  await prisma.wallet.upsert({
    where: { userId },
    update: {},
    create: { userId, balanceCents: 0, bonusBalanceCents: 0 },
  });
}

function totalForLiters(ltrs, pricing = PRICE_PER_LITER_CENTS) {
  // total en centavos, entero. Si la máquina tiene precio propio por tamaño, se usa ese.
  if (pricing && typeof pricing === 'object') {
    const fixed = pricing.pricesByLiters?.[ltrs];
    if (Number.isInteger(fixed) && fixed > 0) return fixed;
    return Math.round(ltrs * pricing.pricePerLiterCents);
  }
  return Math.round(ltrs * pricing);
}

// Parte del total cubierta por membresía (litros cubiertos sobre litros comprados).
function coveredCentsFor(totalCents, ltrs, coveredLiters) {
  if (!coveredLiters) return 0;
  if (coveredLiters >= ltrs) return totalCents;
  return Math.min(totalCents, Math.round(totalCents * coveredLiters / ltrs));
}

function totalAvailableBalanceCents(wallet) {
  return Number(wallet?.balanceCents || 0) + Number(wallet?.bonusBalanceCents || 0);
}

function walletBalanceSnapshot(wallet) {
  return {
    balanceCents: totalAvailableBalanceCents(wallet),
    realBalanceCents: Number(wallet?.balanceCents || 0),
    bonusBalanceCents: Number(wallet?.bonusBalanceCents || 0),
  };
}

function sanitizePricePerGarrafonCents(value, fallback = PRICE_PER_GARRAFON_CENTS) {
  const next = Number(value);
  if (!Number.isFinite(next) || next <= 0) return fallback;
  return Math.round(next);
}

async function debitWalletBalanceTx(tx, userId, totalCents) {
  const wallet = await tx.wallet.findUnique({ where: { userId } });
  if (!wallet) {
    const error = new Error('Wallet no encontrada');
    error.statusCode = 500;
    throw error;
  }

  const availableCents = totalAvailableBalanceCents(wallet);
  if (availableCents < totalCents) {
    const error = new Error('INSUFFICIENT_FUNDS');
    error.statusCode = 400;
    error.code = 'INSUFFICIENT_FUNDS';
    error.neededCents = totalCents - availableCents;
    error.balanceCents = availableCents;
    error.realBalanceCents = Number(wallet.balanceCents || 0);
    error.bonusBalanceCents = Number(wallet.bonusBalanceCents || 0);
    error.totalCents = totalCents;
    throw error;
  }

  const bonusDebitedCents = Math.min(Number(wallet.bonusBalanceCents || 0), totalCents);
  const realDebitedCents = totalCents - bonusDebitedCents;
  const updated = await tx.wallet.updateMany({
    where: { userId, balanceCents: { gte: realDebitedCents }, bonusBalanceCents: { gte: bonusDebitedCents } },
    data: {
      balanceCents: { decrement: realDebitedCents },
      bonusBalanceCents: { decrement: bonusDebitedCents },
    },
  });

  if (updated.count !== 1) throw Object.assign(new Error('Tu saldo cambió. Intenta nuevamente.'), { statusCode: 409 });
  const updatedWallet = await tx.wallet.findUnique({ where: { userId } });

  return {
    updatedWallet,
    realDebitedCents,
    bonusDebitedCents,
    availableBeforeCents: availableCents,
  };
}

async function chargeDispenseIfMissingTx(tx, existing) {
  return chargeDispenseTx(tx, existing, debitWalletBalanceTx);
}

function normalizeMachineId(value) {
  const machineId = String(value || '').trim();
  return machineId || null;
}

function normalizeHardwareId(value) {
  const hardwareId = String(value || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  if (!hardwareId) return null;
  return hardwareId.padStart(2, '0').slice(-2);
}

function effectiveHardwareId(value) {
  return normalizeHardwareId(value) || (SINGLE_MACHINE_MODE ? DEFAULT_MACHINE_HARDWARE_ID : null);
}

function hardwareIdFromMachineId(value) {
  const machineId = String(value || '').trim();
  const compact = machineId.toUpperCase().replace(/[^0-9A-F]/g, '');
  return compact ? normalizeHardwareId(compact) : null;
}

function controlHardwareId(hardwareIdValue, machineIdValue) {
  return normalizeHardwareId(hardwareIdValue)
    || hardwareIdFromMachineId(machineIdValue)
    || (SINGLE_MACHINE_MODE ? DEFAULT_MACHINE_HARDWARE_ID : null);
}

async function getMachinePricing(machineIdValue, hardwareIdValue) {
  const machineId = normalizeMachineId(machineIdValue);
  const hardwareId = normalizeHardwareId(hardwareIdValue);
  let machine = null;

  if (machineId) {
    machine = await prisma.machine.findUnique({ where: { id: machineId } }).catch(() => null);
  }

  if (!machine && hardwareId) {
    machine = await prisma.machine.findFirst({ where: { hardwareId } }).catch(() => null);
  }

  const machineHardwareId = normalizeHardwareId(machine?.hardwareId || hardwareId);
  if (machineHardwareId && Number.isInteger(machine?.calibrationPulsesPerLiter) && machine.calibrationPulsesPerLiter > 0) {
    updatePulsesPerLiterForHardware(machine.calibrationPulsesPerLiter, machineHardwareId);
  }

  const pricePerGarrafonCents = sanitizePricePerGarrafonCents(machine?.pricePerGarrafonCents);
  const pricePerLiterCents = Math.round(pricePerGarrafonCents / GARRAFON_LITERS);
  const sizePrice = (value, liters) => (Number.isInteger(value) && value > 0
    ? value : Math.round(pricePerGarrafonCents * liters / GARRAFON_LITERS));
  const pricesByLiters = {
    [LITERS_QUARTER]: sizePrice(machine?.price5LCents, LITERS_QUARTER),
    [LITERS_HALF]: sizePrice(machine?.price10LCents, LITERS_HALF),
    [LITERS_FULL]: pricePerGarrafonCents,
  };

  return {
    machine,
    pricePerGarrafonCents,
    pricePerLiterCents,
    pricesByLiters,
  };
}

function machineLockExpiresAt() {
  return new Date(Date.now() + MACHINE_LOCK_TTL_MS);
}

function isActiveLock(lock, now = new Date()) {
  return Boolean(lock && lock.expiresAt > now);
}

async function findMachineLockConflict(machineId, hardwareId, userId) {
  const now = new Date();
  const where = [];

  if (machineId) where.push({ machineId });
  if (hardwareId) where.push({ hardwareId });
  if (SINGLE_MACHINE_MODE) {
    where.push({});
  }
  if (where.length === 0) return null;

  const locks = await prisma.machineLock.findMany({
    where: { OR: where },
    orderBy: { updatedAt: 'desc' },
  });

  return locks.find((lock) => isActiveLock(lock, now) && lock.userId !== userId) || null;
}

async function findOwnMachineLock(machineId, hardwareId, userId) {
  const now = new Date();
  const where = [];

  if (machineId) where.push({ machineId });
  if (hardwareId) where.push({ hardwareId });
  if (SINGLE_MACHINE_MODE) {
    where.push({});
  }
  if (where.length === 0) return null;

  const locks = await prisma.machineLock.findMany({
    where: {
      userId,
      OR: where,
    },
    orderBy: { updatedAt: 'desc' },
  });

  return locks.find((lock) => isActiveLock(lock, now)) || null;
}

async function findOwnActiveMachineLocks(userId) {
  const now = new Date();
  return prisma.machineLock.findMany({
    where: {
      userId,
      expiresAt: { gt: now },
    },
    orderBy: { updatedAt: 'desc' },
  });
}

function telemetryStageForHardware(hardwareId) {
  const frame = latestMonitorFrameForHardware(hardwareId);
  return parseMonitorTelemetry(frame?.response)?.currentStageCode || null;
}

function preferredStagesForAction(action) {
  switch (action) {
    case 'litros_5':
    case 'litros_10':
    case 'litros_20':
      return new Set(['01', '02', '03']);
    case 'enjuague':
      return new Set(['02', '03', '04', '05', '06']);
    case 'inicio_dispensado':
      return new Set(['03', '04', '05', '06']);
    default:
      return new Set(['01', '02', '03', '04', '05', '06', '07']);
  }
}

async function resolveOwnLockForCommand(userId, action, requestedMachineId, requestedHardwareId) {
  const locks = await findOwnActiveMachineLocks(userId);
  if (locks.length === 0) return null;

  const requestedHw = normalizeHardwareId(requestedHardwareId);
  const requestedMachine = normalizeMachineId(requestedMachineId);
  const preferredStages = preferredStagesForAction(action);

  const withStage = locks.map((lock) => ({
    lock,
    stageCode: telemetryStageForHardware(lock.hardwareId),
  }));

  const activeByStage = withStage.find((item) => preferredStages.has(item.stageCode));
  if (activeByStage) return activeByStage.lock;

  const exact = withStage.find((item) => (
    (requestedHw && normalizeHardwareId(item.lock.hardwareId) === requestedHw)
    || (requestedMachine && normalizeMachineId(item.lock.machineId) === requestedMachine)
  ));
  if (exact) return exact.lock;

  return locks[0];
}

function throwMachineBusy(lock, userId) {
  const error = new Error(
    lock.userId === userId
      ? 'Esta maquina ya tiene un proceso activo con tu usuario'
      : 'Esta maquina esta en uso por otro usuario'
  );
  error.statusCode = 423;
  error.code = 'MACHINE_BUSY';
  error.machineId = lock.machineId;
  error.expiresAt = lock.expiresAt;
  error.isOwnLock = lock.userId === userId;
  throw error;
}

async function acquireMachineLock(machineIdValue, userId, options = {}) {
  const machineId = normalizeMachineId(machineIdValue);
  const hardwareId = options.hardwareId === undefined
    ? (SINGLE_MACHINE_MODE ? DEFAULT_MACHINE_HARDWARE_ID : undefined)
    : effectiveHardwareId(options.hardwareId);
  if (!machineId && !hardwareId) return null;

  const now = new Date();
  const expiresAt = machineLockExpiresAt();
  const txId = options.txId === undefined ? undefined : options.txId;
  const machineLocation = options.machineLocation === undefined
    ? undefined
    : String(options.machineLocation || '').trim() || null;
  const selectedLiters = options.selectedLiters === undefined
    ? undefined
    : Number(options.selectedLiters);
  const safeSelectedLiters =
    Number.isFinite(selectedLiters) && selectedLiters > 0 ? selectedLiters : null;

  const conflict = await findMachineLockConflict(machineId, hardwareId, userId);
  if (conflict) {
    throwMachineBusy(conflict, userId);
  }
  const ownLock = await findOwnMachineLock(machineId, hardwareId, userId);
  const lockMachineId = machineId || ownLock?.machineId;
  if (!lockMachineId) return null;

  try {
    return await prisma.machineLock.upsert({
      where: { machineId: lockMachineId },
      update: {
        userId,
        expiresAt,
        ...(txId !== undefined ? { txId } : {}),
        ...(hardwareId !== undefined ? { hardwareId } : {}),
        ...(machineLocation !== undefined ? { machineLocation } : {}),
        ...(options.selectedLiters !== undefined ? { selectedLiters: safeSelectedLiters } : {}),
      },
      create: {
        machineId: lockMachineId,
        userId,
        expiresAt,
        ...(txId !== undefined ? { txId } : {}),
        ...(hardwareId !== undefined ? { hardwareId } : {}),
        ...(machineLocation !== undefined ? { machineLocation } : {}),
        ...(options.selectedLiters !== undefined ? { selectedLiters: safeSelectedLiters } : {}),
      },
    });
  } catch (error) {
    if (error?.code === 'P2002') {
      const lock = await findMachineLockConflict(lockMachineId, hardwareId, userId);
      if (lock && lock.expiresAt > now && lock.userId !== userId) {
        throwMachineBusy(lock, userId);
      }
    }
    throw error;
  }
}

async function requireMachineLockOwner(machineIdValue, userId, options = {}) {
  const machineId = normalizeMachineId(machineIdValue);
  const hardwareId = effectiveHardwareId(options.hardwareId);
  if (!machineId && !hardwareId) return null;

  const now = new Date();
  const conflict = await findMachineLockConflict(machineId, hardwareId, userId);
  if (conflict) {
    throwMachineBusy(conflict, userId);
  }

  const lock = await findOwnMachineLock(machineId, hardwareId, userId);
  if (!lock || lock.expiresAt <= now) {
    return acquireMachineLock(machineId, userId, options);
  }
  if (lock.userId !== userId) {
    throwMachineBusy(lock, userId);
  }
  return acquireMachineLock(lock.machineId || machineId, userId, {
    txId: lock.txId,
    hardwareId: hardwareId ?? lock.hardwareId,
    machineLocation: options.machineLocation ?? lock.machineLocation,
    selectedLiters: options.selectedLiters ?? lock.selectedLiters,
  });
}

async function releaseMachineLock(machineIdValue, userId) {
  const machineId = normalizeMachineId(machineIdValue);
  if (!machineId) return;
  await prisma.machineLock.deleteMany({ where: { machineId, userId } });
}

function sendMachineBusy(res, error) {
  return res.status(423).json({
    error: 'MACHINE_BUSY',
    message: error.message || 'Esta maquina esta ocupada',
    machineId: error.machineId,
    expiresAt: error.expiresAt,
    isOwnLock: Boolean(error.isOwnLock),
  });
}

function litersFromAction(action) {
  switch (action) {
    case 'litros_5':
      return 5;
    case 'litros_10':
      return 10;
    case 'litros_20':
      return 20;
    default:
      return undefined;
  }
}

function activePathForStage(stageCode, hasTx) {
  if (hasTx) return '/filling-progress';
  if (stageCode === '03' || stageCode === '04') return '/water/position-down';
  if (stageCode === '05') return '/water/position-up';
  return '/water/choose';
}

async function completeStartedDispense(existing, source = 'api') {
  if (!existing) {
    return { completed: false, reason: 'missing-dispense' };
  }

  if (existing.status === 'COMPLETED') {
    return { completed: false, alreadyCompleted: true };
  }

  if (existing.status !== 'STARTED') {
    return { completed: false, reason: `status-${existing.status}` };
  }

  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.dispense.updateMany({
      where: { id: existing.id, userId: existing.userId, status: 'STARTED' },
      data: { status: 'COMPLETED' },
    });

    if (claimed.count !== 1) {
      const current = await tx.dispense.findUnique({ where: { id: existing.id } });
      return { alreadyCompleted: current?.status === 'COMPLETED' };
    }

    const charge = await chargeDispenseIfMissingTx(tx, existing);
    return {
      alreadyCompleted: false,
      ...charge,
    };
  });

  dispenseMeter.endDispense(existing.id);
  await releaseMachineLock(existing.machineId, existing.userId);

  if (!result.alreadyCompleted) {
    sendUserNotification(existing.userId, {
      type: 'dispense',
      amountCents: result.chargedCents ?? existing.totalCents,
      liters: existing.liters,
    }).catch((errNotif) => {
      console.error(`[Dispense] Error enviando notificacion (${source})`, errNotif);
    });
  }

  return { completed: true, ...result };
}

// Cobra solo lo despachado cuando se cancela a la mitad (medido con el contador de pulsos).
// El despacho queda COMPLETED con los litros y montos reales, para que cortes, panel del socio
// y estadísticas cuenten solo lo que salió. Una sola transacción e idempotente: solo procede si
// el despacho sigue en STARTED.
async function chargePartialDispense(existing, measurement, source) {
  const scaled = dispenseMeter.scaleDispense(existing, measurement.dispensedLiters);
  const requestedLiters = Number(existing.liters);
  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.dispense.updateMany({
      where: { id: existing.id, userId: existing.userId, status: 'STARTED' },
      data: {
        status: 'COMPLETED',
        liters: scaled.liters,
        totalCents: scaled.totalCents,
        membershipCoveredCents: scaled.membershipCoveredCents,
        membershipCoveredLiters: scaled.membershipCoveredLiters,
        promoFundedCents: scaled.promoFundedCents,
      },
    });
    if (claimed.count !== 1) {
      const current = await tx.dispense.findUnique({ where: { id: existing.id } });
      return {
        canceled: false,
        alreadyCanceled: current?.status === 'CANCELED',
        alreadyCompleted: current?.status === 'COMPLETED',
        status: current?.status,
      };
    }

    let refundedCents = 0;
    let chargedCents = 0;
    let wallet = null;
    const postedDebit = await tx.ledgerEntry.findUnique({ where: { externalId: `DISPENSE:${existing.id}` } });
    const traceText = `se despacharon ${scaled.liters} de ${requestedLiters} L (${measurement.pulses} pulsos, ${measurement.source}, ${source})`;

    if (postedDebit?.type === 'DEBIT' && postedDebit.status === 'POSTED') {
      // Cobro hecho al iniciar (flujo anterior): se devuelve la parte no despachada.
      chargedCents = Math.round(postedDebit.amountCents * scaled.fraction);
      const refund = postedDebit.amountCents - chargedCents;
      const partialExternalId = `DISPENSE_PARTIAL:${existing.id}`;
      const existingRefund = await tx.ledgerEntry.findUnique({ where: { externalId: partialExternalId } });
      if (refund > 0 && !existingRefund) {
        wallet = await tx.wallet.update({
          where: { userId: existing.userId },
          data: { balanceCents: { increment: refund } },
        });
        await tx.ledgerEntry.create({
          data: {
            userId: existing.userId,
            type: 'CREDIT',
            amountCents: refund,
            currency: existing.currency,
            description: `Devolución parcial: ${traceText}`,
            source: partialExternalId,
            externalId: partialExternalId,
            status: 'POSTED',
          },
        });
        refundedCents = refund;
      }
    } else {
      // Flujo actual: el saldo se descuenta al terminar, así que se cobra solo lo despachado.
      const updated = await tx.dispense.findUnique({ where: { id: existing.id } });
      const charge = await chargeDispenseTx(tx, updated, debitWalletBalanceTx);
      chargedCents = charge.chargedCents;
      wallet = charge.updatedWallet;
      if (charge.ledgerId) {
        await tx.ledgerEntry.update({
          where: { id: charge.ledgerId },
          data: { description: `Dispensado parcial (cancelado): ${traceText}` },
        });
      }
    }

    if (!wallet) wallet = await tx.wallet.findUnique({ where: { userId: existing.userId } });
    return {
      canceled: true,
      partial: true,
      status: 'COMPLETED',
      txId: existing.id,
      requestedLiters,
      dispensedLiters: scaled.liters,
      originalTotalCents: Number(existing.totalCents || 0),
      totalCents: scaled.totalCents,
      chargedCents,
      refundedCents,
      notChargedCents: Math.max(0, Number(existing.totalCents || 0) - scaled.totalCents),
      membershipCoveredLiters: scaled.membershipCoveredLiters,
      balanceCents: totalAvailableBalanceCents(wallet),
    };
  });

  if (result.canceled) {
    console.log(`[Dispense] Cobro parcial (${source}) ${existing.id}: ${result.dispensedLiters}/${requestedLiters} L, cobrado ${result.chargedCents}, devuelto ${result.refundedCents}, pulsos ${measurement.pulses}`);
    sendUserNotification(existing.userId, {
      type: 'dispense',
      amountCents: result.chargedCents,
      liters: result.dispensedLiters,
    }).catch((errNotif) => console.error('[Dispense] Error enviando notificacion (parcial)', errNotif));
  }
  return result;
}

async function cancelStartedDispense(existing, source = 'api', measurement = null) {
  if (!existing) {
    return { canceled: false, reason: 'missing-dispense' };
  }

  if (existing.status === 'STARTED') {
    const canCharge = measurement?.measured && measurement.dispensedLiters >= dispenseMeter.MIN_PARTIAL_LITERS;
    if (canCharge) {
      try {
        const partial = await chargePartialDispense(existing, measurement, source);
        dispenseMeter.endDispense(existing.id);
        return partial;
      } catch (error) {
        if (error.code !== 'INSUFFICIENT_FUNDS' && error.statusCode !== 409) throw error;
        // Si el saldo ya no alcanza, se cancela como antes (sin cobro) para no dejar el despacho atorado.
        console.error(`[Dispense] Cobro parcial no aplicado (${error.code || error.message}) ${existing.id}; se cancela sin cobro`);
      }
    } else if (measurement && !measurement.measured) {
      console.log(`[Dispense] Cancelación sin medición (${measurement.reason}) ${existing.id}: devolución total`);
    } else if (measurement?.measured) {
      console.log(`[Dispense] Cancelación sin despacho (${measurement.dispensedLiters} L) ${existing.id}: devolución total`);
    }
  }

  if (existing.status === 'CANCELED') {
    const wallet = await prisma.wallet.findUnique({ where: { userId: existing.userId } });
    return {
      canceled: false,
      alreadyCanceled: true,
      status: existing.status,
      balanceCents: totalAvailableBalanceCents(wallet),
    };
  }

  if (existing.status === 'COMPLETED') {
    const wallet = await prisma.wallet.findUnique({ where: { userId: existing.userId } });
    return {
      canceled: false,
      alreadyCompleted: true,
      status: existing.status,
      balanceCents: totalAvailableBalanceCents(wallet),
    };
  }

  if (existing.status !== 'STARTED') {
    return { canceled: false, reason: `status-${existing.status}`, status: existing.status };
  }

  return prisma.$transaction(async (tx) => {
    const claimed = await tx.dispense.updateMany({
      where: { id: existing.id, userId: existing.userId, status: 'STARTED' },
      data: { status: 'CANCELED' },
    });

    if (claimed.count !== 1) {
      const current = await tx.dispense.findUnique({ where: { id: existing.id } });
      return {
        canceled: false,
        alreadyCanceled: current?.status === 'CANCELED',
        alreadyCompleted: current?.status === 'COMPLETED',
        status: current?.status,
      };
    }

    let refundedCents = 0;
    let balanceCents;
    const debitExternalId = `DISPENSE:${existing.id}`;
    const refundExternalId = `DISPENSE_CANCEL:${existing.id}`;
    const postedDebit = await tx.ledgerEntry.findUnique({
      where: { externalId: debitExternalId },
    });

    if (postedDebit?.type === 'DEBIT' && postedDebit.status === 'POSTED') {
      const existingRefund = await tx.ledgerEntry.findUnique({
        where: { externalId: refundExternalId },
      });

      if (!existingRefund) {
        const updatedWallet = await tx.wallet.update({
          where: { userId: existing.userId },
          data: { balanceCents: { increment: postedDebit.amountCents } },
        });
        await tx.ledgerEntry.create({
          data: {
            userId: existing.userId,
            type: 'CREDIT',
            amountCents: postedDebit.amountCents,
            currency: existing.currency,
            description: `Cancelacion de dispensado - ${existing.liters}L`,
            source: `DISPENSE_CANCEL:${existing.id}`,
            externalId: refundExternalId,
            status: 'POSTED',
          },
        });
        refundedCents = postedDebit.amountCents;
        balanceCents = updatedWallet.balanceCents;
      }
    }

    if (balanceCents === undefined) {
      const wallet = await tx.wallet.findUnique({ where: { userId: existing.userId } });
      balanceCents = totalAvailableBalanceCents(wallet);
    }

    dispenseMeter.endDispense(existing.id);
    console.log(`[Dispense] Dispensado cancelado (${source}): ${existing.id}${measurement && !measurement.measured ? ` [sin medición: ${measurement.reason}]` : ''}`);
    return {
      canceled: true,
      status: 'CANCELED',
      txId: existing.id,
      refundedCents,
      balanceCents,
    };
  });
}

function mapDispenseStatus(s) {
  switch (s) {
    case 'STARTED':
      return 'pending';
    case 'FAILED':
      return 'failed';
    case 'CANCELED':
      return 'cancelled';
    case 'COMPLETED':
    default:
      return 'completed';
  }
}

function controlHost() {
  return process.env.WATERSERVER_HOST || '127.0.0.1';
}

function controlPort() {
  const raw = Number.parseInt(process.env.WATERSERVER_CONTROL_PORT || '5003', 10);
  return Number.isFinite(raw) ? raw : 5003;
}

function controlTimeoutMs() {
  const raw = Number.parseInt(process.env.WATERSERVER_CONTROL_TIMEOUT_MS || '10000', 10);
  return Number.isFinite(raw) ? raw : 10000;
}

function waterserverReconnectingError(message, cause) {
  const error = new Error(message || 'La maquina se esta reconectando');
  error.code = 'WATERSERVER_RECONNECTING';
  error.statusCode = 503;
  error.reconnecting = true;
  if (cause) error.cause = cause;
  return error;
}

function isWaterserverReconnectingError(error) {
  return Boolean(
    error?.code === 'WATERSERVER_RECONNECTING'
    || error?.reconnecting
    || /DEVICE_RECONNECTING|ESP32\/PIC\/GSM no conectado|waterserver/i.test(String(error?.message || ''))
  );
}

function sendWaterserverReconnecting(res, error) {
  return res.status(503).json({
    ok: false,
    connected: false,
    reconnecting: true,
    error: 'WATERSERVER_RECONNECTING',
    message: 'La maquina se esta reconectando. Intenta de nuevo en unos segundos.',
    detail: error?.message || 'Waterserver no disponible',
    retryAfterMs: 3000,
  });
}

function sanitizePulsesPerLiter(value, fallback = DEFAULT_PULSES_PER_LITER) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 65535);
}

function updateCurrentPulsesPerLiter(value) {
  currentPulsesPerLiter = sanitizePulsesPerLiter(value, currentPulsesPerLiter);
  return currentPulsesPerLiter;
}

function getPulsesPerLiterForHardware(hardwareId) {
  const normalized = normalizeHardwareId(hardwareId);
  if (!normalized) return currentPulsesPerLiter;
  return pulsesPerLiterByHardwareId.get(normalized) || currentPulsesPerLiter;
}

function updatePulsesPerLiterForHardware(value, hardwareId) {
  const normalized = normalizeHardwareId(hardwareId);
  const nextValue = sanitizePulsesPerLiter(value, normalized ? getPulsesPerLiterForHardware(normalized) : currentPulsesPerLiter);
  if (normalized) {
    pulsesPerLiterByHardwareId.set(normalized, nextValue);
  } else {
    currentPulsesPerLiter = nextValue;
  }
  return nextValue;
}

// La calibración vale lo que está guardado en la máquina (panel › Ajuste de llenado), nunca lo que mande el celular,
// que puede traer un valor viejo guardado y deshacer la calibración.
async function savedPulsesPerLiter(hardwareIdValue, machineIdValue) {
  const hardwareId = normalizeHardwareId(hardwareIdValue);
  let machine = null;
  if (machineIdValue) machine = await prisma.machine.findUnique({ where: { id: String(machineIdValue) }, select: { calibrationPulsesPerLiter: true, hardwareId: true } }).catch(() => null);
  if (!machine && hardwareId) machine = await prisma.machine.findFirst({ where: { hardwareId }, select: { calibrationPulsesPerLiter: true, hardwareId: true } }).catch(() => null);
  const hw = normalizeHardwareId(machine?.hardwareId || hardwareId);
  if (Number.isInteger(machine?.calibrationPulsesPerLiter) && machine.calibrationPulsesPerLiter > 0) {
    return updatePulsesPerLiterForHardware(machine.calibrationPulsesPerLiter, hw);
  }
  return getPulsesPerLiterForHardware(hw);
}

function buildControlCommandLine(command, pulsesPerLiter, hardwareIdValue) {
  const commandText = String(command || '').trim().toUpperCase();
  const hardwareId = effectiveHardwareId(hardwareIdValue);
  const pulses = sanitizePulsesPerLiter(pulsesPerLiter, getPulsesPerLiterForHardware(hardwareId));
  return hardwareId ? `HW ${hardwareId} ${commandText} ${pulses}` : `${commandText} ${pulses}`;
}

function monitorPort() {
  const raw = Number.parseInt(process.env.WATERSERVER_MONITOR_PORT || '5002', 10);
  return Number.isFinite(raw) ? raw : 5002;
}

function monitorTimeoutMs() {
  const raw = Number.parseInt(process.env.WATERSERVER_MONITOR_TIMEOUT_MS || '7000', 10);
  return Number.isFinite(raw) ? raw : 7000;
}

function monitorFrameMaxAgeMs() {
  const raw = Number.parseInt(process.env.WATERSERVER_MONITOR_MAX_AGE_MS || '15000', 10);
  return Number.isFinite(raw) ? raw : 15000;
}

function monitorConnectionSnapshot(hardwareId) {
  const latestFrame = latestMonitorFrameForHardware(hardwareId);
  const latestAt = latestFrame?.receivedAt || 0;
  const latestAgeMs = latestAt ? Date.now() - latestAt : null;
  const hasFreshFrame = latestAgeMs !== null && latestAgeMs <= monitorFrameMaxAgeMs();

  return {
    connected: Boolean(monitorState.socket),
    reconnecting: !monitorState.socket || !hasFreshFrame,
    hardwareId: normalizeHardwareId(hardwareId) || latestFrame?.hardwareId || null,
    latestFrameAt: latestAt ? new Date(latestAt).toISOString() : null,
    latestFrameAgeMs: latestAgeMs,
  };
}

function sendControlCommand(command) {
  const host = controlHost();
  const port = controlPort();
  const timeoutMs = controlTimeoutMs();

  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    const lines = [];
    let buffer = '';
    let settled = false;

    const finish = (err, payload) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(payload);
    };

    socket.setTimeout(timeoutMs);

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() || '';
      for (const part of parts) {
        const line = part.trim();
        if (line.length > 0) lines.push(line);
      }
      if (lines.length >= 2) {
        finish(null, {
          welcome: lines[0] || null,
          response: lines[lines.length - 1] || null,
          lines,
          host,
          port,
        });
      }
    });

    socket.on('timeout', () => {
      finish(waterserverReconnectingError(`Timeout al conectar/controlar waterserver (${timeoutMs}ms)`));
    });

    socket.on('error', (err) => {
      finish(waterserverReconnectingError(err.message, err));
    });

    socket.on('close', () => {
      if (settled) return;
      if (buffer.trim().length > 0) lines.push(buffer.trim());
      if (lines.length === 0) {
        finish(waterserverReconnectingError('Sin respuesta del waterserver'));
        return;
      }
      finish(null, {
        welcome: lines[0] || null,
        response: lines[lines.length - 1] || null,
        lines,
        host,
        port,
      });
    });

    socket.connect(port, host, () => {
      socket.write(`${command}\n`, 'utf8');
    });
  });
}

let controlQueue = Promise.resolve();
const recentQrInicioByHardware = new Map();

function enqueueControlCommand(command) {
  const run = () => sendControlCommand(command);
  const next = controlQueue.then(run, run);
  controlQueue = next.catch(() => {});
  return next;
}

function assertWaterserverAccepted(out) {
  const responseText = String(out?.response || '').trim();
  if (/^ERR\b/i.test(responseText)) {
    if (/DEVICE_RECONNECTING|ESP32\/PIC\/GSM no conectado/i.test(responseText)) {
      throw waterserverReconnectingError(responseText);
    }

    const error = new Error(responseText.replace(/^ERR\s*/i, '') || 'Waterserver rechazo el comando');
    error.statusCode = 502;
    throw error;
  }
}

function qrInicioDedupKey(hardwareId) {
  return effectiveHardwareId(hardwareId) || DEFAULT_MACHINE_HARDWARE_ID || 'single-machine';
}

function shouldSuppressDuplicateQrInicio(hardwareId) {
  const key = qrInicioDedupKey(hardwareId);
  const now = Date.now();
  const previous = recentQrInicioByHardware.get(key) || 0;
  if (now - previous < QR_INICIO_DEDUP_MS) {
    return true;
  }
  recentQrInicioByHardware.set(key, now);
  return false;
}

const monitorState = {
  socket: null,
  buffer: '',
  latestFrame: null,
  latestFrameByHardwareId: new Map(),
  waiters: [],
  reconnectTimer: null,
  connecting: false,
};
const autoCompleteInFlight = new Set();
const cancelInFlight = new Set();
const activeCancelRequestsInFlight = new Map();
const idleTelemetryState = {
  stageCode: null,
  startedAt: 0,
};

function isMonitorFrameLine(line) {
  return /E2[\s:-]?[0-9A-F]{2}/i.test(line) && /E3/i.test(line);
}

function extractMonitorFrameBytes(line) {
  const matches = String(line || '').toUpperCase().match(/[0-9A-F]{2}/g) || [];
  for (let index = 0; index <= matches.length - 15; index += 1) {
    const chunk = matches.slice(index, index + 15);
    if (chunk[0] === 'E2' && chunk[14] === 'E3') return chunk;
  }
  return null;
}

function parseMonitorTelemetry(line) {
  const bytes = extractMonitorFrameBytes(line);
  if (!bytes) return null;
  const pumpByte = normalizeHardwareId(bytes[8]) || '00';
  const stageByte = normalizeHardwareId(bytes[9]) || '00';
  const currentStageCode = stageByte !== '00'
    ? stageByte
    : VALID_PROCESS_STAGE_CODES.has(pumpByte)
      ? pumpByte
      : '00';
  const pumpStateByte = currentStageCode === pumpByte && stageByte === '00'
    ? '00'
    : pumpByte;

  return {
    machineHardwareId: normalizeHardwareId(bytes[1]),
    currentStageCode,
    fillValveOn: normalizeHardwareId(bytes[6]) !== '00',
    rinseValveOn: normalizeHardwareId(bytes[7]) !== '00',
    pumpOn: pumpStateByte !== '00',
    flowmeterPulses: ((Number.parseInt(bytes[10], 16) || 0) << 8) | (Number.parseInt(bytes[11], 16) || 0),
    rawFrame: bytes.join('-'),
  };
}

function resolveMonitorWaiters(frame) {
  const pending = [];
  const hardwareId = normalizeHardwareId(frame?.hardwareId);
  const waiters = monitorState.waiters.splice(0);

  waiters.forEach((waiter) => {
    if (!waiter.hardwareId || waiter.hardwareId === hardwareId) {
      waiter.resolve(frame);
    } else {
      pending.push(waiter);
    }
  });

  monitorState.waiters = pending;
}

function rejectMonitorWaiters(error) {
  const waiters = monitorState.waiters.splice(0);
  waiters.forEach((waiter) => waiter.reject(error));
}

function scheduleMonitorReconnect() {
  if (monitorState.reconnectTimer) return;
  monitorState.reconnectTimer = setTimeout(() => {
    monitorState.reconnectTimer = null;
    ensureMonitorConnection();
  }, 1000);
}

function handleMonitorLine(line) {
  if (!isMonitorFrameLine(line)) return;
  const parsed = parseMonitorTelemetry(line);

  monitorState.latestFrame = {
    response: line,
    lines: [line],
    host: controlHost(),
    port: monitorPort(),
    receivedAt: Date.now(),
    hardwareId: parsed?.machineHardwareId || null,
    telemetry: parsed,
  };

  if (parsed?.machineHardwareId) {
    monitorState.latestFrameByHardwareId.set(parsed.machineHardwareId, monitorState.latestFrame);
  }

  resolveMonitorWaiters(monitorState.latestFrame);
  if (parsed) dispenseMeter.recordFrame(parsed.machineHardwareId, parsed.flowmeterPulses, monitorState.latestFrame.receivedAt);

  maybeCompleteDispenseFromTelemetry(parsed).catch((error) => {
    console.error('[Dispense] Error en cierre automatico por telemetria', error);
  });
  maybeReleaseIdlePreparatoryLocks(parsed).catch((error) => {
    console.error('[Dispense] Error liberando reserva idle', error);
  });
}

function ensureMonitorConnection() {
  if (monitorState.socket || monitorState.connecting) return;

  const host = controlHost();
  const port = monitorPort();
  const socket = new net.Socket();

  monitorState.connecting = true;
  monitorState.buffer = '';
  monitorState.socket = socket;

  socket.setKeepAlive(true, 1000);

  socket.on('connect', () => {
    monitorState.connecting = false;
  });

  socket.on('data', (chunk) => {
    monitorState.buffer += chunk.toString('utf8');
    const parts = monitorState.buffer.split(/\r?\n/);
    monitorState.buffer = parts.pop() || '';

    for (const part of parts) {
      const line = part.trim();
      if (line.length > 0) handleMonitorLine(line);
    }
  });

  socket.on('error', (error) => {
    monitorState.connecting = false;
    rejectMonitorWaiters(error);
    socket.destroy();
  });

  socket.on('close', () => {
    monitorState.connecting = false;
    monitorState.socket = null;
    scheduleMonitorReconnect();
  });

  socket.connect(port, host);
}

function latestMonitorFrameForHardware(hardwareId) {
  const normalized = normalizeHardwareId(hardwareId);
  if (!normalized) return monitorState.latestFrame;
  return monitorState.latestFrameByHardwareId.get(normalized) || null;
}

function readMonitorFrame(hardwareId) {
  const timeoutMs = monitorTimeoutMs();
  const normalizedHardwareId = normalizeHardwareId(hardwareId);
  ensureMonitorConnection();
  const latestFrame = latestMonitorFrameForHardware(normalizedHardwareId);

  if (
    latestFrame
    && Date.now() - latestFrame.receivedAt <= monitorFrameMaxAgeMs()
  ) {
    return Promise.resolve(latestFrame);
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: (frame) => {
        clearTimeout(waiter.timer);
        resolve(frame);
      },
      reject: (error) => {
        clearTimeout(waiter.timer);
        reject(error);
      },
      timer: null,
      hardwareId: normalizedHardwareId,
    };
    waiter.timer = setTimeout(() => {
      monitorState.waiters = monitorState.waiters.filter((item) => item !== waiter);
      reject(new Error(`Timeout al escuchar monitor waterserver (${timeoutMs}ms)`));
    }, timeoutMs);

    monitorState.waiters.push(waiter);
  });
}

async function findLockForTelemetry(machineHardwareId) {
  const now = new Date();
  if (machineHardwareId) {
    const lock = await prisma.machineLock.findFirst({
      where: {
        hardwareId: machineHardwareId,
        txId: { not: null },
        expiresAt: { gt: now },
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (lock) return lock;
  }

  const locks = await prisma.machineLock.findMany({
    where: {
      txId: { not: null },
      expiresAt: { gt: now },
    },
    orderBy: { updatedAt: 'desc' },
    take: 2,
  });

  return locks.length === 1 ? locks[0] : null;
}

async function maybeCompleteDispenseFromTelemetry(parsed) {
  if (!parsed) return;
  if (parsed.currentStageCode !== '07') return;

  const lock = await findLockForTelemetry(parsed.machineHardwareId);
  if (!lock?.txId) return;
  if (cancelInFlight.has(lock.txId)) return;
  if (autoCompleteInFlight.has(lock.txId)) return;

  autoCompleteInFlight.add(lock.txId);
  try {
    const existing = await prisma.dispense.findFirst({
      where: {
        id: lock.txId,
        userId: lock.userId,
        status: 'STARTED',
      },
    });
    if (!existing) {
      await releaseMachineLock(lock.machineId, lock.userId);
      return;
    }

    const result = await completeStartedDispense(existing, 'telemetry');
    if (result.completed || result.alreadyCompleted) {
      console.log(`[Dispense] Cierre automatico por telemetria: ${existing.id}`);
    }
  } finally {
    autoCompleteInFlight.delete(lock.txId);
  }
}

async function maybeReleaseIdlePreparatoryLocks(parsed) {
  if (!parsed) return;

  const isIdle =
    parsed.currentStageCode === '00'
    && !parsed.pumpOn
    && !parsed.fillValveOn
    && !parsed.rinseValveOn;

  if (!isIdle) {
    idleTelemetryState.stageCode = parsed.currentStageCode;
    idleTelemetryState.startedAt = 0;
    return;
  }

  const nowMs = Date.now();
  if (idleTelemetryState.stageCode !== '00' || !idleTelemetryState.startedAt) {
    idleTelemetryState.stageCode = '00';
    idleTelemetryState.startedAt = nowMs;
    return;
  }

  if (nowMs - idleTelemetryState.startedAt < IDLE_LOCK_RELEASE_MS) return;

  const now = new Date();
  const where = {
    txId: null,
    expiresAt: { gt: now },
    ...(SINGLE_MACHINE_MODE
      ? {}
      : parsed.machineHardwareId
        ? { hardwareId: parsed.machineHardwareId }
        : {}),
  };

  const result = await prisma.machineLock.deleteMany({ where });
  if (result.count > 0) {
    console.log(`[Dispense] Reserva preparatoria liberada por maquina idle (${result.count})`);
  }
}

async function sendDemoAction(action, pulsesPerLiter, hardwareId) {
  const command = DEMO_ACTION_TO_COMMAND[action];
  if (!command) {
    const error = new Error('Accion demo invalida');
    error.statusCode = 400;
    error.allowedActions = Object.keys(DEMO_ACTION_TO_COMMAND);
    throw error;
  }

  const safePulsesPerLiter = await savedPulsesPerLiter(hardwareId);
  const commandLine = buildControlCommandLine(command, safePulsesPerLiter, hardwareId);
  const out = await enqueueControlCommand(commandLine);
  assertWaterserverAccepted(out);
  return {
    action,
    command,
    commandLine,
    pulsesPerLiter: safePulsesPerLiter,
    ...out,
  };
}

function activeCancelKey(lock) {
  return [
    lock?.userId || 'unknown-user',
    lock?.txId || 'no-tx',
    lock?.machineId || 'no-machine',
    lock?.hardwareId || 'no-hardware',
  ].join(':');
}

/* ----------------------------------------------------------------------------- */
/* POST /api/dispense                                                            */
/* Body: { liters:number, machineId?:string, location?:string }                  */
/* ----------------------------------------------------------------------------- */
router.post('/', requireAuth, async (req, res) => {
  try {
    const { liters, machineId, location, pulsesPerLiter, hardwareId, courtesyId } = req.body || {};
    const { userId } = req.auth;

    // Despacho de cortesía: lo autoriza un administrador o el socio y sale sin cobro (total $0).
    const courtesy = courtesyId
      ? await courtesies.pendingDispenseCourtesy(courtesyId, userId, normalizeMachineId(machineId))
      : null;
    const ltrs = courtesy ? Number(courtesy.liters) : Number(liters);
    if (!ALLOWED_LITERS.has(ltrs)) {
      return res.status(400).json({
        error: 'Litros inválidos',
        allowed: Array.from(ALLOWED_LITERS),
      });
    }

    const safeMachineId = normalizeMachineId(machineId);
    const commandHardwareId = controlHardwareId(hardwareId, safeMachineId);
    const pricing = await getMachinePricing(safeMachineId, commandHardwareId);
    const listTotalCents = totalForLiters(ltrs, pricing);
    const pricePerLiterCents = Math.round(listTotalCents / ltrs);
    const totalCents = courtesy ? 0 : listTotalCents;

    await ensureUserAndWallet(userId);
    await requireMachineLockOwner(safeMachineId, userId, {
      hardwareId: commandHardwareId,
      machineLocation: location,
      selectedLiters: ltrs,
    });

    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (!wallet) {
      return res.status(500).json({ error: 'Wallet no encontrada' });
    }

    const walletSnapshot = walletBalanceSnapshot(wallet);

    const coverage = courtesy ? { coveredLiters: 0 } : await membershipCoverage(prisma, userId, ltrs, pricing.machine?.id || safeMachineId);
    const membershipCoveredCents = coveredCentsFor(totalCents, ltrs, coverage.coveredLiters);
    const payableCents = Math.max(0, totalCents - membershipCoveredCents);
    if (walletSnapshot.balanceCents < payableCents) {
      return res.status(400).json({
        error: 'INSUFFICIENT_FUNDS',
        neededCents: payableCents - walletSnapshot.balanceCents,
        balanceCents: walletSnapshot.balanceCents,
        realBalanceCents: walletSnapshot.realBalanceCents,
        bonusBalanceCents: walletSnapshot.bonusBalanceCents,
        totalCents,
        payableCents,
        membershipCoveredLiters: coverage.coveredLiters,
        membershipCoveredCents,
      });
    }

    // Inicia el llenado en el equipo, pero no descuenta saldo todavia.
    // El cobro se confirma cuando la telemetria reporta proceso finalizado.
    const safePulsesPerLiter = await savedPulsesPerLiter(hardwareId, machineId);
    // Lectura del contador de pulsos antes de arrancar: sirve para medir lo despachado si se cancela.
    const startReading = dispenseMeter.latestReading(commandHardwareId);
    const commandOut = await enqueueControlCommand(buildControlCommandLine(
      DEMO_ACTION_TO_COMMAND.inicio_dispensado,
      safePulsesPerLiter,
      commandHardwareId
    ));
    assertWaterserverAccepted(commandOut);

    const dispense = await prisma.dispense.create({
      data: {
        userId,
        liters: ltrs,
        pricePerLiterCents,
        totalCents,
        currency: CURRENCY,
        status: 'STARTED',
        machineId: pricing.machine?.id || safeMachineId,
        machineLocation: location || null,
      },
    });

    if (courtesy) await courtesies.markDispenseCourtesyUsed(courtesy.id, dispense.id);

    dispenseMeter.beginDispense(dispense.id, {
      hardwareId: commandHardwareId,
      requestedLiters: ltrs,
      pulsesPerLiter: safePulsesPerLiter,
      startReading,
    });

    await acquireMachineLock(safeMachineId, userId, {
      txId: dispense.id,
      hardwareId: commandHardwareId,
      machineLocation: location,
      selectedLiters: ltrs,
    });

    return res.json({
      ok: true,
      status: 'STARTED',
      txId: dispense.id,
      liters: ltrs,
      pricePerLiterCents,
      pricePerGarrafonCents: pricing.pricePerGarrafonCents,
      amountCents: totalCents,
      totalCents,
      payableCents,
      membershipCoveredLiters: coverage.coveredLiters,
      membershipCoveredCents,
      courtesy: courtesy ? { id: courtesy.id, liters: ltrs } : null,
      currency: CURRENCY,
      pulsesPerLiter: safePulsesPerLiter,
      prevBalanceCents: walletSnapshot.balanceCents,
      newBalanceCents: walletSnapshot.balanceCents,
      realBalanceCents: walletSnapshot.realBalanceCents,
      bonusBalanceCents: walletSnapshot.bonusBalanceCents,
    });
  } catch (e) {
    if (e.code === 'MACHINE_BUSY') {
      return sendMachineBusy(res, e);
    }

    if (isWaterserverReconnectingError(e)) {
      return sendWaterserverReconnecting(res, e);
    }

    if (e.statusCode && e.statusCode < 500) return res.status(e.statusCode).json({ error: e.message });

    console.error('POST /api/dispense error', e);
    return res.status(500).json({ error: 'No se pudo iniciar el dispensado' });
  }
});

/* ----------------------------------------------------------------------------- */
/* POST /api/dispense/complete                                                   */
/* Body: { txId:string }                                                         */
/* ----------------------------------------------------------------------------- */
router.post('/complete', requireAuth, async (req, res) => {
  try {
    const { txId } = req.body || {};
    const { userId } = req.auth;
    const id = String(txId || '').trim();

    if (!id) {
      return res.status(400).json({ error: 'txId requerido' });
    }

    await ensureUserAndWallet(userId);

    const existing = await prisma.dispense.findFirst({
      where: { id, userId },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Dispensado no encontrado' });
    }

    if (existing.status === 'COMPLETED') {
      const result = await prisma.$transaction(async (tx) => chargeDispenseIfMissingTx(tx, existing));
      const wallet = result.updatedWallet || await prisma.wallet.findUnique({ where: { userId } });
      await releaseMachineLock(existing.machineId, userId);
      return res.json({
        ok: true,
        alreadyCompleted: true,
        status: existing.status,
        txId: existing.id,
        liters: existing.liters,
        pricePerLiterCents: existing.pricePerLiterCents,
        amountCents: result.chargedCents ?? Math.max(0, existing.totalCents - Number(existing.membershipCoveredCents || 0)),
        totalCents: existing.totalCents,
        chargedCents: result.chargedCents ?? existing.totalCents,
        membershipCoveredLiters: result.membershipCoveredLiters || 0,
        membershipCoveredCents: result.membershipCoveredCents || 0,
        currency: existing.currency,
        newBalanceCents: result.newBalanceCents ?? totalAvailableBalanceCents(wallet),
        realBalanceCents: result.newRealBalanceCents ?? Number(wallet?.balanceCents || 0),
        bonusBalanceCents: result.newBonusBalanceCents ?? Number(wallet?.bonusBalanceCents || 0),
        ledgerId: result.ledgerId,
      });
    }

    if (existing.status !== 'STARTED') {
      return res.status(409).json({
        error: `No se puede completar un dispensado en estado ${existing.status}`,
        status: existing.status,
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const claimed = await tx.dispense.updateMany({
        where: { id: existing.id, userId, status: 'STARTED' },
        data: { status: 'COMPLETED' },
      });

      if (claimed.count !== 1) {
        const current = await tx.dispense.findUnique({ where: { id: existing.id } });
        if (current?.status !== 'COMPLETED') throw Object.assign(new Error('El dispensado cambió de estado'), { statusCode: 409 });
        return { alreadyCompleted: true, ...await chargeDispenseIfMissingTx(tx, current) };
      }

      const charge = await chargeDispenseIfMissingTx(tx, existing);
      return {
        alreadyCompleted: false,
        ...charge,
      };
    });

    const wallet = result.alreadyCompleted
      ? await prisma.wallet.findUnique({ where: { userId } })
      : null;

    if (!result.alreadyCompleted) {
      sendUserNotification(userId, {
        type: 'dispense',
        amountCents: result.chargedCents ?? existing.totalCents,
        liters: existing.liters,
      }).catch((errNotif) => {
        console.error('[Dispense] Error enviando notificacion', errNotif);
      });
    }

    await releaseMachineLock(existing.machineId, userId);

    return res.json({
      ok: true,
      alreadyCompleted: result.alreadyCompleted,
      status: 'COMPLETED',
      txId: existing.id,
      liters: existing.liters,
      pricePerLiterCents: existing.pricePerLiterCents,
      amountCents: result.chargedCents ?? Math.max(0, existing.totalCents - Number(existing.membershipCoveredCents || 0)),
      totalCents: existing.totalCents,
      chargedCents: result.chargedCents ?? existing.totalCents,
      membershipCoveredLiters: result.membershipCoveredLiters || 0,
      membershipCoveredCents: result.membershipCoveredCents || 0,
      currency: existing.currency,
      newBalanceCents: result.newBalanceCents ?? totalAvailableBalanceCents(wallet),
      realBalanceCents: result.newRealBalanceCents ?? Number(wallet?.balanceCents || 0),
      bonusBalanceCents: result.newBonusBalanceCents ?? Number(wallet?.bonusBalanceCents || 0),
      ledgerId: result.ledgerId,
    });
  } catch (e) {
    if (e.code === 'INSUFFICIENT_FUNDS') {
      return res.status(400).json({
        error: 'INSUFFICIENT_FUNDS',
        neededCents: e.neededCents,
        balanceCents: e.balanceCents,
        realBalanceCents: e.realBalanceCents,
        bonusBalanceCents: e.bonusBalanceCents,
        totalCents: e.totalCents,
      });
    }

    console.error('POST /api/dispense/complete error', e);
    return res.status(e.statusCode || 500).json({
      error: e.message || 'No se pudo completar el dispensado',
    });
  }
});

/* ----------------------------------------------------------------------------- */
/* GET /api/dispense/history?limit=20&cursor=<id>                                */
/* ----------------------------------------------------------------------------- */
router.get('/history', requireAuth, async (req, res) => {
  try {
    const { userId } = req.auth;
    const limit = Math.min(parseInt(req.query.limit || '20', 10), 100);
    const cursor = req.query.cursor || null;

    const rows = await prisma.dispense.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    const items = page.map((d) => ({
      id: d.id,
      type: 'dispensing',
      description: d.description || `Dispensado de agua • ${d.liters}L`,
      amount: Math.max(0, Number(d.totalCents || 0) - Number(d.membershipCoveredCents || 0)) / 100,
      membershipCoveredLiters: Number(d.membershipCoveredLiters || 0),
      currency: (d.currency || 'MXN').toUpperCase(),
      date: d.createdAt,
      status: mapDispenseStatus(d.status),
      liters: d.liters,
      machineId: d.machineId || undefined,
      machineLocation: d.machineLocation || undefined,
    }));

    res.json({
      items,
      hasMore,
      nextCursor: hasMore ? rows[limit].id : null,
    });
  } catch (e) {
    console.error('GET /api/dispense/history error', e);
    res
      .status(500)
      .json({ error: 'No se pudo obtener el historial de dispensados' });
  }
});

/* ----------------------------------------------------------------------------- */
/* GET /api/dispense/config (pública)                                            */
/* ----------------------------------------------------------------------------- */
router.get('/config', async (req, res) => {
  try {
    const optionsLiters = Array.from(ALLOWED_LITERS);
    const hardwareId = controlHardwareId(req.query?.hardwareId, req.query?.machineId);
    const pricing = await getMachinePricing(req.query?.machineId, hardwareId);
    const pulsesPerLiter = getPulsesPerLiterForHardware(hardwareId);
    res.json({
      currency: CURRENCY,
      garrafonLiters: GARRAFON_LITERS,
      pricePerGarrafonCents: pricing.pricePerGarrafonCents,
      pricePerLiterCents: pricing.pricePerLiterCents,
      pricesByLiters: pricing.pricesByLiters,
      defaultPulsesPerLiter: DEFAULT_PULSES_PER_LITER,
      pulsesPerLiter,
      hardwareId,
      machineId: pricing.machine?.id || normalizeMachineId(req.query?.machineId) || null,
      optionsLiters,
      allowedLiters: optionsLiters,
      coinsEnabled: pricing.machine?.coinsEnabled === true,
      calibrationPreviousPulsesPerLiter: pricing.machine?.calibrationPreviousPulsesPerLiter ?? null,
      calibrationUpdatedAt: pricing.machine?.calibrationUpdatedAt ?? null,
    });
  } catch (e) {
    console.error('GET /api/dispense/config error', e);
    res.status(500).json({ error: 'No se pudo cargar la configuracion' });
  }
});

router.post('/config/pulses', requireManagedMachine('body', 'machineId', true), async (req, res) => {
  const hardwareId = normalizeHardwareId(req.managedMachine.hardwareId);
  if (!hardwareId) return res.status(400).json({ error: 'Configura el hardware de la máquina antes de calibrarla' });
  const pulsesPerLiter = Number(req.body?.pulsesPerLiter);
  if (!Number.isInteger(pulsesPerLiter) || pulsesPerLiter < 1 || pulsesPerLiter > 65535) {
    return res.status(400).json({ error: 'Ccal debe ser un número entero entre 1 y 65,535 pulsos por litro' });
  }
  try {
    const before = await prisma.machine.findUnique({ where: { id: req.managedMachine.id }, select: { calibrationPulsesPerLiter: true } });
    const previous = Number.isInteger(before?.calibrationPulsesPerLiter) ? before.calibrationPulsesPerLiter : getPulsesPerLiterForHardware(hardwareId);
    const updatedAt = new Date();
    await prisma.machine.update({
      where: { id: req.managedMachine.id },
      data: { calibrationPulsesPerLiter: pulsesPerLiter, calibrationPreviousPulsesPerLiter: previous, calibrationUpdatedAt: updatedAt },
    });
    updatePulsesPerLiterForHardware(pulsesPerLiter, hardwareId);
    return res.json({ ok: true, pulsesPerLiter, previousPulsesPerLiter: previous, updatedAt, hardwareId, defaultPulsesPerLiter: DEFAULT_PULSES_PER_LITER });
  } catch (error) {
    console.error('POST /api/dispense/config/pulses error', error);
    return res.status(500).json({ error: 'No se pudo guardar Ccal para esta máquina' });
  }
});

/* ----------------------------------------------------------------------------- */
/* GET /api/dispense/active                                                      */
/* ----------------------------------------------------------------------------- */
router.get('/active', requireAuth, async (req, res) => {
  try {
    const { userId } = req.auth;
    const now = new Date();
    const lock = await prisma.machineLock.findFirst({
      where: {
        userId,
        expiresAt: { gt: now },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (!lock) {
      return res.json({ ok: true, active: false });
    }

    const telemetryFrame = latestMonitorFrameForHardware(lock.hardwareId);
    const stageCode = parseMonitorTelemetry(telemetryFrame?.response)?.currentStageCode || null;
    const waterserver = monitorConnectionSnapshot(lock.hardwareId);
    const dispense = lock.txId
      ? await prisma.dispense.findFirst({
          where: { id: lock.txId, userId },
        })
      : null;
    if (dispense?.status === 'COMPLETED' || dispense?.status === 'CANCELED' || dispense?.status === 'FAILED') {
      await releaseMachineLock(lock.machineId, userId);
      return res.json({ ok: true, active: false });
    }

    if (!lock.txId && stageCode === '00') {
      await releaseMachineLock(lock.machineId, userId);
      return res.json({ ok: true, active: false });
    }

    const pricing = dispense
      ? {
          pricePerLiterCents: dispense.pricePerLiterCents,
          pricePerGarrafonCents: Math.round((dispense.pricePerLiterCents || PRICE_PER_LITER_CENTS) * GARRAFON_LITERS),
        }
      : await getMachinePricing(lock.machineId, lock.hardwareId);
    const pricePerLiter = pricing.pricePerLiterCents / 100;
    const selectedLiters = dispense?.liters ?? lock.selectedLiters ?? LITERS_FULL;
    const tx = dispense
      ? {
          at: dispense.createdAt?.getTime?.() || Date.now(),
          completedAt: dispense.updatedAt?.getTime?.() || undefined,
          liters: dispense.liters,
          pricePerLiter,
          amountCents: dispense.totalCents,
          prevBalanceCents: undefined,
          newBalanceCents: undefined,
          machineId: dispense.machineId || lock.machineId,
          location: dispense.machineLocation || lock.machineLocation || undefined,
          startPulseCount: 0,
          pulsesPerLiter: DEFAULT_PULSES_PER_LITER,
          txId: dispense.id,
          status: dispense.status,
        }
      : null;

    return res.json({
      ok: true,
      active: true,
      machineId: lock.machineId,
      machineLocation: lock.machineLocation,
      hardwareId: lock.hardwareId,
      selectedLiters,
      stageCode,
      waterserver,
      reconnecting: waterserver.reconnecting,
      pricePerGarrafonCents: pricing.pricePerGarrafonCents,
      pricePerLiterCents: pricing.pricePerLiterCents,
      tx,
      nextPath: activePathForStage(stageCode, Boolean(tx)),
      expiresAt: lock.expiresAt,
    });
  } catch (e) {
    console.error('GET /api/dispense/active error', e);
    return res.status(500).json({ error: 'No se pudo consultar la sesion activa' });
  }
});

/* ----------------------------------------------------------------------------- */
/* POST /api/dispense/active/cancel                                              */
/* Cancela la sesion activa y reinicia la maquina a espera.                     */
/* ----------------------------------------------------------------------------- */
router.post('/active/cancel', requireAuth, async (req, res) => {
  try {
    const { userId } = req.auth;
    const now = new Date();
    const lock = await prisma.machineLock.findFirst({
      where: {
        userId,
        expiresAt: { gt: now },
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (!lock) {
      return res.json({ ok: true, active: false });
    }

    const requestKey = activeCancelKey(lock);
    if (!activeCancelRequestsInFlight.has(requestKey)) {
      activeCancelRequestsInFlight.set(requestKey, (async () => {
        const safePulsesPerLiter = await savedPulsesPerLiter(lock.hardwareId, lock.machineId);
        if (lock.txId) cancelInFlight.add(lock.txId);
        // Se mide lo despachado ANTES de reiniciar la máquina (el reinicio puede borrar el contador).
        const measurement = lock.txId ? dispenseMeter.measureDispense(lock.txId) : null;

        let cancelResult = null;
        try {
          const resetOut = await enqueueControlCommand(
            buildControlCommandLine(DEMO_ACTION_TO_COMMAND.reiniciar_sistema, safePulsesPerLiter, lock.hardwareId)
          );
          assertWaterserverAccepted(resetOut);

          if (lock.txId) {
            const dispense = await prisma.dispense.findFirst({
              where: { id: lock.txId, userId },
            });
            cancelResult = await cancelStartedDispense(dispense, 'user-cancel', measurement);
          }

          await releaseMachineLock(lock.machineId, userId);
        } finally {
          if (lock.txId) cancelInFlight.delete(lock.txId);
        }

        return {
          active: false,
          machineId: lock.machineId,
          resetSent: true,
          pulsesPerLiter: safePulsesPerLiter,
          txId: lock.txId || undefined,
          status: cancelResult?.status,
          refundedCents: cancelResult?.refundedCents || 0,
          balanceCents: cancelResult?.balanceCents,
          partial: cancelResult?.partial === true,
          ...(cancelResult?.partial ? {
            dispensedLiters: cancelResult.dispensedLiters,
            requestedLiters: cancelResult.requestedLiters,
            chargedCents: cancelResult.chargedCents,
            notChargedCents: cancelResult.notChargedCents,
          } : {}),
          measured: measurement ? measurement.measured === true : false,
        };
      })());
    }

    try {
      const payload = await activeCancelRequestsInFlight.get(requestKey);
      return res.json({
        ok: true,
        ...payload,
      });
    } finally {
      activeCancelRequestsInFlight.delete(requestKey);
    }
  } catch (e) {
    if (isWaterserverReconnectingError(e)) {
      return sendWaterserverReconnecting(res, e);
    }

    console.error('POST /api/dispense/active/cancel error', e);
    return res.status(e.statusCode || 500).json({
      error: e.code || 'ACTIVE_CANCEL_FAILED',
      message: e.message || 'No se pudo cancelar la sesion activa',
    });
  }
});

/* ----------------------------------------------------------------------------- */
/* GET /api/dispense/quote?liters=10  (pública)                                  */
/* ----------------------------------------------------------------------------- */
router.get('/coverage', requireAuth, async (req, res) => {
  try {
    const liters = Number(req.query.liters);
    if (!ALLOWED_LITERS.has(liters)) return res.status(400).json({ error: 'Litros inválidos' });
    const pricing = await getMachinePricing(req.query.machineId, req.query.hardwareId);
    const totalCents = totalForLiters(liters, pricing);
    const coverage = await membershipCoverage(prisma, req.auth.userId, liters, pricing.machine?.id || normalizeMachineId(req.query.machineId));
    const membershipCoveredCents = coveredCentsFor(totalCents, liters, coverage.coveredLiters);
    return res.json({ liters, totalCents, membershipCoveredLiters: coverage.coveredLiters, membershipCoveredCents,
      payableCents: totalCents - membershipCoveredCents, pricePerLiterCents: pricing.pricePerLiterCents });
  } catch (error) { return res.status(error.statusCode || 500).json({ error: error.message || 'No se pudo calcular tu compra' }); }
});

router.get('/quote', async (req, res) => {
  const ltrs = Number(req.query.liters || 0);
  if (!ALLOWED_LITERS.has(ltrs)) {
    return res.status(400).json({
      error: 'Litros inválidos',
      allowed: Array.from(ALLOWED_LITERS),
    });
  }
  const hardwareId = controlHardwareId(req.query?.hardwareId, req.query?.machineId);
  const pricing = await getMachinePricing(req.query?.machineId, hardwareId);
  const totalCents = totalForLiters(ltrs, pricing);
  res.json({
    liters: ltrs,
    totalCents,
    currency: CURRENCY,
    pricePerLiterCents: pricing.pricePerLiterCents,
    pricePerGarrafonCents: pricing.pricePerGarrafonCents,
    machineId: pricing.machine?.id || normalizeMachineId(req.query?.machineId) || null,
  });
});

/* ----------------------------------------------------------------------------- */
/* POST /api/dispense/demo/control                                               */
/* Body: { action: 'bomba_on' | ... }                                            */
/* ----------------------------------------------------------------------------- */
router.post('/demo/control', requireAuthOrMonitorAdmin, async (req, res) => {
  let action = '';
  let machineId = null;
  let requestUserId = null;
  let shouldReleaseQrLockOnReconnect = false;

  try {
    action = String(req.body?.action || '').trim().toLowerCase();
    machineId = normalizeMachineId(req.body?.machineId);
    let hardwareId = controlHardwareId(req.body?.hardwareId, machineId);
    const { userId } = req.auth;
    requestUserId = userId;

    const maintenanceActions = new Set(['bomba_on', 'bomba_off', 'valvula_enjuague_on', 'valvula_enjuague_off',
      'valvula_llenado_on', 'valvula_llenado_off', 'apagar_valvulas_forzado', 'reiniciar_sistema']);
    const managementCommand = maintenanceActions.has(action) || req.body?.management === true || req.auth?.monitorAdmin;
    if (managementCommand) {
      const principal = await getManagementPrincipal(req.auth);
      const managedMachine = await getManagedMachine(principal, machineId, req.body?.hardwareId);
      hardwareId = normalizeHardwareId(managedMachine.hardwareId);
      if (!hardwareId) throw Object.assign(new Error('Configura el hardware de esta máquina'), { statusCode: 400 });
      machineId = managedMachine.id;
    } else {
      await ensureUserAndWallet(userId);
    }
    if (!managementCommand) {
      if (action === 'qr_inicio') {
        await acquireMachineLock(machineId, userId, {
          hardwareId,
          machineLocation: req.body?.machineLocation,
        });
        shouldReleaseQrLockOnReconnect = true;
      } else if (action !== 'inputs' && action !== 'recargar' && action !== 'recarga_monedas') {
        const activeLock = await resolveOwnLockForCommand(userId, action, machineId, hardwareId);
        if (activeLock) {
          machineId = activeLock.machineId || machineId;
          hardwareId = activeLock.hardwareId || hardwareId;
        }

        const lock = await requireMachineLockOwner(machineId, userId, {
          hardwareId,
          machineLocation: req.body?.machineLocation,
          selectedLiters: litersFromAction(action),
        });
        if (lock?.hardwareId) hardwareId = lock.hardwareId;
        if (lock?.machineId) machineId = lock.machineId;
      }
    }

    if (action === 'qr_inicio' && shouldSuppressDuplicateQrInicio(hardwareId)) {
      return res.json({
        ok: true,
        action,
        command: DEMO_ACTION_TO_COMMAND[action],
        commandLine: 'DUPLICATE_QR_INICIO_SUPPRESSED',
        duplicateSuppressed: true,
        response: 'qr_inicio duplicado ignorado para proteger el controlador',
      });
    }

    if (action === 'recarga_monedas') await requireMachineCoins(machineId, hardwareId);
    const out = await sendDemoAction(action, req.body?.pulsesPerLiter, hardwareId);
    return res.json({ ok: true, ...out });
  } catch (e) {
    if (isWaterserverReconnectingError(e)) {
      if (shouldReleaseQrLockOnReconnect && machineId && requestUserId) {
        releaseMachineLock(machineId, requestUserId).catch((releaseError) => {
          console.error('[Dispense] Error liberando reserva tras reconexion waterserver', releaseError);
        });
      }
      return sendWaterserverReconnecting(res, e);
    }

    if (e.code === 'MACHINE_BUSY') {
      return sendMachineBusy(res, e);
    }

    if ([401, 403, 404, 409].includes(e.statusCode)) return sendAccessError(res, e);
    if (e.statusCode === 400) {
      return res.status(400).json({
        error: e.message,
        ...(e.allowedActions ? { allowedActions: e.allowedActions } : {}),
      });
    }
    console.error('POST /api/dispense/demo/control error', e);
    return res.status(502).json({
      error: 'No se pudo contactar waterserver',
      detail: e.message,
    });
  }
});

router.get('/demo/monitor', requireAuthOrMonitorAdmin, async (req, res) => {
  let hardwareId = controlHardwareId(req.query?.hardwareId, req.query?.machineId);

  if (req.query?.management === 'true' || req.auth?.monitorAdmin) {
    try {
      const principal = await getManagementPrincipal(req.auth);
      const machine = await getManagedMachine(principal, req.query?.machineId, req.query?.hardwareId);
      hardwareId = normalizeHardwareId(machine.hardwareId);
      if (!hardwareId) return res.status(400).json({ error: 'Configura el hardware de esta máquina' });
    } catch (error) { return sendAccessError(res, error); }
  } else if (req.auth?.userId) {
    const activeLock = await resolveOwnLockForCommand(
      req.auth.userId,
      'monitor',
      req.query?.machineId,
      hardwareId
    );
    if (activeLock?.hardwareId) {
      hardwareId = activeLock.hardwareId;
    }
  }

  try {
    const out = await readMonitorFrame(hardwareId);
    const waterserver = monitorConnectionSnapshot(hardwareId);
    return res.json({
      ok: true,
      connected: true,
      reconnecting: false,
      waterserver,
      source: 'monitor',
      ...out,
    });
  } catch (e) {
    console.error('GET /api/dispense/demo/monitor error', e);
    const waterserver = monitorConnectionSnapshot(hardwareId);
    return res.json({
      ok: true,
      connected: false,
      reconnecting: true,
      waterserver,
      source: 'monitor',
      response: null,
      lines: [],
      host: controlHost(),
      port: monitorPort(),
      hardwareId,
      error: 'MONITOR_UNAVAILABLE',
      detail: e.message,
    });
  }
});

setImmediate(() => {
  try {
    ensureMonitorConnection();
  } catch (error) {
    console.error('[Dispense] No se pudo iniciar monitor automatico', error);
  }
});

module.exports = router;
