// src/routes/courtesies.js
// Cortesías: despacho sin cobro y abono de saldo. Administrador (todas las máquinas) y socio (sus máquinas).
const express = require('express');
const { requireManagement, sendAccessError } = require('../utils/managementAccess');
const C = require('../utils/courtesies');

const router = express.Router();
const isMonth = (value) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ''));

function send(res, error, label) {
  if (error.statusCode && error.statusCode < 500) return sendAccessError(res, error);
  console.error(`[courtesies] ${label}`, error);
  return res.status(500).json({ error: 'No se pudo completar la cortesía' });
}

router.get('/', requireManagement, async (req, res) => {
  try {
    const items = await C.listCourtesies(req.management, {
      month: isMonth(req.query.month) ? req.query.month : undefined,
      machineId: req.query.machineId || undefined,
    });
    res.set('Cache-Control', 'no-store');
    const general = C.creditOptionsFor(await C.creditBaseMachine(req.management));
    return res.json({ items, presetsCents: general.presetsCents, presetLabels: general.presetLabels, maxCreditCents: general.maxCents, liters: C.DISPENSE_LITERS,
      role: req.management.role, costBearer: C.costBearerFor(req.management.role) });
  } catch (error) { return send(res, error, 'list'); }
});

// Crea la cortesía de despacho; el front lleva a quien la autoriza al flujo normal de la máquina.
router.post('/dispense', requireManagement, async (req, res) => {
  try {
    if (req.auth?.monitorAdmin) throw C.fail('Entra con tu cuenta de la app para despachar en la máquina', 403);
    const courtesy = await C.createDispenseCourtesy(req.management, req.body || {});
    return res.json({ courtesy });
  } catch (error) { return send(res, error, 'dispense'); }
});

router.post('/:id/cancel', requireManagement, async (req, res) => {
  try { return res.json(await C.cancelDispenseCourtesy(req.management, req.params.id)); } catch (error) { return send(res, error, 'cancel'); }
});

router.get('/customers', requireManagement, async (req, res) => {
  try { return res.json({ items: await C.findCustomer(req.query.q) }); } catch (error) { return send(res, error, 'customers'); }
});

router.post('/credit', requireManagement, async (req, res) => {
  try {
    const courtesy = await C.createCreditCourtesy(req.management, req.body || {});
    return res.json({ courtesy });
  } catch (error) { return send(res, error, 'credit'); }
});

module.exports = router;
