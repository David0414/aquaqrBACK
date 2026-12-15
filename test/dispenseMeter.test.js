const test = require('node:test');
const assert = require('node:assert/strict');
const {
  pulseDelta, startTracker, observeTracker, measureTracker, scaleDispense,
  beginDispense, recordFrame, measureDispense, endDispense, latestReading,
} = require('../src/utils/dispenseMeter');

const T0 = 1_000_000;
const PPL = 430; // pulsos por litro

function run(startPulses, frames, { liters = 20, ppl = PPL, startAt = T0, now } = {}) {
  let tracker = startTracker({
    startReading: startPulses === null ? null : { pulses: startPulses, at: startAt },
    requestedLiters: liters, pulsesPerLiter: ppl, nowMs: T0,
  });
  let at = T0;
  for (const pulses of frames) { at += 1000; tracker = observeTracker(tracker, pulses, at); }
  return measureTracker(tracker, now ?? at + 500);
}

test('pulseDelta: sube, reinicio y desbordamiento de 16 bits', () => {
  assert.equal(pulseDelta(100, 350), 250);
  assert.equal(pulseDelta(5000, 120), 120); // reinicio a 0
  assert.equal(pulseDelta(65500, 30), 66); // desbordamiento
  assert.equal(pulseDelta(null, 30), 0);
});

test('contador acumulado: cuenta la diferencia desde el inicio', () => {
  const m = run(12000, [12500, 13000, 16300]); // 4300 pulsos = 10 L
  assert.equal(m.measured, true);
  assert.equal(m.pulses, 4300);
  assert.equal(m.dispensedLiters, 10);
});

test('contador que se reinicia al iniciar el llenado', () => {
  const m = run(8600, [0, 1000, 2150]); // reinicio y luego 2150 pulsos = 5 L
  assert.equal(m.measured, true);
  assert.equal(m.pulses, 2150);
  assert.equal(m.dispensedLiters, 5);
  assert.equal(m.resets, 1);
});

test('contador que se reinicia sin trama intermedia en 0', () => {
  const m = run(8600, [1075]); // baja de 8600 a 1075 ⇒ reinicio, 1075 pulsos = 2.5 L
  assert.equal(m.dispensedLiters, 2.5);
});

test('desbordamiento de 16 bits se suma bien', () => {
  const m = run(65000, [65400, 300]); // 400 + 436 = 836 pulsos
  assert.equal(m.pulses, 836);
  assert.equal(m.dispensedLiters, 1.94);
});

test('nunca cobra más de lo pedido', () => {
  const m = run(0, [5000, 9500], { liters: 20 }); // 9500/430 = 22.09 L
  assert.equal(m.dispensedLiters, 20);
});

test('0 litros cuando no salió agua', () => {
  const m = run(4000, [4000, 4000]);
  assert.equal(m.measured, true);
  assert.equal(m.dispensedLiters, 0);
});

test('telemetría vieja: no se puede medir', () => {
  const m = run(1000, [1200], { now: T0 + 1000 + 25_000 });
  assert.equal(m.measured, false);
  assert.equal(m.reason, 'telemetria-vieja');
});

test('sin ninguna trama después de iniciar: no se puede medir', () => {
  const m = run(null, [], { now: T0 + 1000 });
  assert.equal(m.measured, false);
});

test('lectura inicial vieja: solo se acepta si la primera trama cabe en lo pedido', () => {
  const ok = run(5000, [430, 860], { startAt: T0 - 60_000 });
  assert.equal(ok.measured, true);
  assert.equal(ok.dispensedLiters, 2);
  assert.equal(ok.source, 'telemetria-sin-inicio');
  const bad = run(5000, [40000, 40400], { startAt: T0 - 60_000 });
  assert.equal(bad.measured, false);
  assert.equal(bad.reason, 'sin-lectura-inicial');
});

test('scaleDispense escala montos con redondeo consistente', () => {
  const s = scaleDispense({ liters: 20, totalCents: 1800, membershipCoveredCents: 900, membershipCoveredLiters: 10, promoFundedCents: 300 }, 10.5);
  assert.equal(s.fraction, 0.525);
  assert.equal(s.totalCents, 945);
  assert.equal(s.membershipCoveredCents, 473);
  assert.equal(s.membershipCoveredLiters, 5.25);
  assert.equal(s.promoFundedCents, 158);
  assert.ok(s.membershipCoveredCents + s.promoFundedCents <= s.totalCents);
});

test('estado en memoria: sigue tramas por máquina y mide por despacho', () => {
  const now = Date.now();
  recordFrame('0A', 7000, now - 2000);
  assert.equal(latestReading('0A').pulses, 7000);
  beginDispense('tx-1', { hardwareId: '0A', requestedLiters: 20, pulsesPerLiter: 430, nowMs: now - 1500 });
  recordFrame('0B', 99999 % 65536, now - 1000); // otra máquina: no afecta
  recordFrame('0A', 11300, now - 500);
  const m = measureDispense('tx-1', now);
  assert.equal(m.measured, true);
  assert.equal(m.dispensedLiters, 10);
  endDispense('tx-1');
  assert.equal(measureDispense('tx-1', now).measured, false);
});
