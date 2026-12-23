// src/routes/complaints.js
// Quejas: el cliente (requireAuth) levanta y conversa; el panel (administrador/socio) atiende.
const express = require('express');
const { requireAuth } = require('../utils/auth');
const { requireManagement, sendAccessError } = require('../utils/managementAccess');
const Q = require('../utils/complaints');

const router = express.Router();

function send(res, error, label) {
  if (error.statusCode && error.statusCode < 500) return sendAccessError(res, error);
  console.error(`[complaints] ${label}`, error);
  return res.status(500).json({ error: 'No se pudo completar la queja' });
}

// ---- Panel (antes de /:id para que no choque) ----
router.get('/manage/count', requireManagement, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); return res.json({ open: await Q.openCount(req.management) }); } catch (error) { return send(res, error, 'count'); }
});
router.get('/manage', requireManagement, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); return res.json({ items: await Q.listForManager(req.management, { status: req.query.status }), role: req.management.role }); } catch (error) { return send(res, error, 'manage list'); }
});
router.get('/manage/:id', requireManagement, async (req, res) => {
  try { return res.json({ complaint: await Q.getForManager(req.management, req.params.id) }); } catch (error) { return send(res, error, 'manage get'); }
});
router.post('/manage/:id/messages', requireManagement, async (req, res) => {
  try { return res.json({ message: await Q.managerReply(req.management, req.params.id, req.body?.body) }); } catch (error) { return send(res, error, 'manage reply'); }
});
router.patch('/manage/:id', requireManagement, async (req, res) => {
  try { return res.json({ complaint: await Q.updateForManager(req.management, req.params.id, req.body || {}) }); } catch (error) { return send(res, error, 'manage update'); }
});

// ---- Cliente ----
router.post('/', requireAuth, async (req, res) => {
  try { return res.json({ complaint: await Q.createComplaint(req.auth.userId, req.body || {}) }); } catch (error) { return send(res, error, 'create'); }
});
router.get('/mine', requireAuth, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); return res.json({ items: await Q.listMine(req.auth.userId) }); } catch (error) { return send(res, error, 'mine'); }
});
router.post('/:id/messages', requireAuth, async (req, res) => {
  try { return res.json({ message: await Q.customerReply(req.auth.userId, req.params.id, req.body?.body) }); } catch (error) { return send(res, error, 'reply'); }
});

module.exports = router;
