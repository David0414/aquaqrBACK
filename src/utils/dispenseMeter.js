// Medición de lo realmente despachado a partir del contador de pulsos del flujómetro
// (bytes 10-11 de la trama E2…E3, 16 bits). No sabemos si la tarjeta EVA reinicia el
// contador al iniciar cada llenado o si es acumulado, así que se siguen todas las
// tramas del despacho y se suman los incrementos:
//   - si el contador sube, se suma la diferencia;
//   - si baja cerca del tope de 16 bits, se toma como desbordamiento (65535 → 0);
//   - si baja en otro caso, se toma como reinicio a 0 y se suma la lectura nueva.

const MAX_COUNTER = 65536;
const OVERFLOW_ZONE = 0.9 * MAX_COUNTER; // última lectura por arriba de esto ⇒ desbordamiento
const START_MAX_AGE_MS = 30 * 1000;
const CURRENT_MAX_AGE_MS = 20 * 1000;
const MIN_PARTIAL_LITERS = 0.05;
const TRACKER_TTL_MS = 30 * 60 * 1000;

const trackers = new Map(); // txId -> tracker
const latestByHardware = new Map(); // hardwareId -> { pulses, at }

function normHw(value) {
  const clean = String(value || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  return clean ? clean.padStart(2, '0').slice(-2) : null;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

// Incremento de pulsos entre dos lecturas consecutivas.
function pulseDelta(last, pulses) {
  if (!Number.isFinite(last)) return 0;
  if (pulses >= last) return pulses - last;
  if (last >= OVERFLOW_ZONE) return pulses + MAX_COUNTER - last; // desbordamiento de 16 bits
  return pulses; // reinicio del contador
}

// Lectura de inicio: devuelve el estado inicial del seguimiento.
function startTracker({ startReading, requestedLiters, pulsesPerLiter, nowMs = Date.now() }) {
  const fresh = startReading && Number.isFinite(startReading.pulses)
    && nowMs - Number(startReading.at || 0) <= START_MAX_AGE_MS;
  return {
    requestedLiters: Number(requestedLiters),
    pulsesPerLiter: Number(pulsesPerLiter),
    startPulses: fresh ? startReading.pulses : null,
    last: fresh ? startReading.pulses : null,
    lastAt: fresh ? Number(startReading.at) : 0,
    counted: 0,
    resets: 0,
    noStart: !fresh,
    createdAt: nowMs,
  };
}

// Aplica una trama nueva al seguimiento (función pura: regresa el seguimiento nuevo).
function observeTracker(tracker, pulses, atMs) {
  if (!tracker || !Number.isFinite(pulses)) return tracker;
  const next = { ...tracker };
  if (next.last === null) {
    // Sin lectura inicial: solo podemos asumir que el contador arrancó en 0 si la primera
    // lectura es compatible con el litraje pedido (contador que se reinicia por llenado).
    const maxPulses = next.requestedLiters * next.pulsesPerLiter * 1.1;
    if (pulses <= maxPulses) next.counted = pulses;
    else next.unreliable = true;
  } else {
    if (pulses < next.last && next.last < OVERFLOW_ZONE) next.resets += 1;
    next.counted += pulseDelta(next.last, pulses);
  }
  next.last = pulses;
  next.lastAt = atMs;
  return next;
}

// Resultado de la medición al cancelar.
function measureTracker(tracker, nowMs = Date.now()) {
  if (!tracker) return { measured: false, reason: 'sin-seguimiento' };
  if (!(tracker.pulsesPerLiter > 0) || !(tracker.requestedLiters > 0)) return { measured: false, reason: 'sin-calibracion' };
  if (tracker.unreliable) return { measured: false, reason: 'sin-lectura-inicial' };
  if (!tracker.lastAt || nowMs - tracker.lastAt > CURRENT_MAX_AGE_MS) return { measured: false, reason: 'telemetria-vieja' };
  if (tracker.last === null) return { measured: false, reason: 'sin-telemetria' };
  const pulses = Math.max(0, Math.round(tracker.counted));
  const dispensedLiters = round2(Math.min(tracker.requestedLiters, pulses / tracker.pulsesPerLiter));
  return {
    measured: true,
    pulses,
    dispensedLiters,
    requestedLiters: tracker.requestedLiters,
    pulsesPerLiter: tracker.pulsesPerLiter,
    resets: tracker.resets,
    source: tracker.noStart ? 'telemetria-sin-inicio' : 'telemetria',
  };
}

// Montos escalados a lo despachado. Redondeo consistente: los centavos de membresía y
// promoción nunca superan el total nuevo.
function scaleDispense(record, dispensedLiters) {
  const requested = Number(record.liters);
  const fraction = requested > 0 ? Math.min(1, Math.max(0, dispensedLiters / requested)) : 0;
  const totalCents = Math.round(Number(record.totalCents || 0) * fraction);
  const membershipCoveredCents = Math.min(totalCents, Math.round(Number(record.membershipCoveredCents || 0) * fraction));
  const membershipCoveredLiters = round2(Math.min(dispensedLiters, Number(record.membershipCoveredLiters || 0) * fraction));
  const promoFundedCents = Math.min(totalCents - membershipCoveredCents, Math.round(Number(record.promoFundedCents || 0) * fraction));
  return { fraction, liters: dispensedLiters, totalCents, membershipCoveredCents, membershipCoveredLiters, promoFundedCents };
}

/* ---------------- estado en memoria (servidor) ---------------- */

function prune(nowMs = Date.now()) {
  for (const [txId, tracker] of trackers) {
    if (nowMs - tracker.createdAt > TRACKER_TTL_MS) trackers.delete(txId);
  }
}

function recordFrame(hardwareId, pulses, atMs = Date.now()) {
  const hw = normHw(hardwareId);
  if (!hw || !Number.isFinite(pulses)) return;
  latestByHardware.set(hw, { pulses, at: atMs });
  latestByHardware.set('*', { pulses, at: atMs, hardwareId: hw });
  for (const [txId, tracker] of trackers) {
    // Sin hardwareId (modo de una sola máquina) se sigue cualquier trama.
    if ((tracker.hardwareId === hw || tracker.hardwareId === null) && atMs > tracker.lastAt) {
      trackers.set(txId, { ...observeTracker(tracker, pulses, atMs), hardwareId: tracker.hardwareId });
    }
  }
}

function latestReading(hardwareId) {
  const hw = normHw(hardwareId);
  return latestByHardware.get(hw || '*') || null;
}

function beginDispense(txId, { hardwareId, requestedLiters, pulsesPerLiter, startReading, nowMs = Date.now() }) {
  if (!txId) return;
  prune(nowMs);
  const hw = normHw(hardwareId);
  const reading = startReading !== undefined ? startReading : latestReading(hw);
  trackers.set(txId, { ...startTracker({ startReading: reading, requestedLiters, pulsesPerLiter, nowMs }), hardwareId: hw });
}

function measureDispense(txId, nowMs = Date.now()) {
  return measureTracker(trackers.get(txId), nowMs);
}

function endDispense(txId) {
  trackers.delete(txId);
}

module.exports = {
  MIN_PARTIAL_LITERS,
  CURRENT_MAX_AGE_MS,
  START_MAX_AGE_MS,
  pulseDelta,
  startTracker,
  observeTracker,
  measureTracker,
  scaleDispense,
  recordFrame,
  latestReading,
  beginDispense,
  measureDispense,
  endDispense,
};
