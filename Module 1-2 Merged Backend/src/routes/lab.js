// backend/src/routes/lab.js
// ---------------------------------------------------------------------------
// Lab engineer portal ('lab:dashboard'):
//   GET  /lab/dashboard          the lab's node: status, data, rounds, activity
//   POST /lab/node-key           create the key the lab's node uses (replaces the old one)
//   POST /lab/node-key/revoke    stop the current key working
//
// A lab engineer (role lab_tech) sees ONLY the lab their account is linked to
// (users.lab_id); the lab is never taken from the request. An admin has no lab
// of their own, so they pick one with ?lab=<uuid> (default: the first by name).
//
// The `lab` block is real (labs table). The rest is LIVE once the lab's node has
// checked in with its key (routes/node.js), otherwise sample data from
// services/labTelemetry.js; `source` says which. ?simulate=online|degraded|
// offline forces a node state for demos and is honoured only for sample data.
// `connection` says whether a key exists and when the node last used it.
// ---------------------------------------------------------------------------
const express = require('express');
const { z } = require('zod');
const { requireAuth } = require('../middleware/requireAuth');
const { requirePermission } = require('../middleware/rbac');
const { asyncHandler, HttpError } = require('../middleware/errors');
const { auditAction } = require('../middleware/audit');
const Labs = require('../models/labs');
const LabNodes = require('../models/labNodes');
const NodeFederation = require('../services/nodeFederation');
const { sampleLabTelemetry, liveLabTelemetry, STATES } = require('../services/labTelemetry');

const router = express.Router();

const query = z.object({
  lab: z.string().uuid().optional(),
  simulate: z.enum(STATES).optional(),
});

// The lab this request is about: the engineer's own lab, or the admin's ?lab= choice.
async function resolveLab(req, requested) {
  if (req.user.role_name === 'admin') {
    const lab = requested ? await Labs.findById(requested) : (await Labs.listAll())[0];
    if (!lab) throw new HttpError(404, 'Lab not found');
    return lab;
  }
  // A lab engineer is bound to their own lab; ?lab= cannot widen that.
  if (!req.user.lab_id) {
    throw new HttpError(404, 'Your account is not linked to a lab yet. Ask an administrator to link it.');
  }
  if (requested && requested !== req.user.lab_id) throw new HttpError(403, 'You can only view your own lab');
  const lab = await Labs.findById(req.user.lab_id);
  if (!lab) throw new HttpError(404, 'Lab not found');
  return lab;
}

const labOnly = z.object({ lab: z.string().uuid().optional() });

router.get('/dashboard', requireAuth, requirePermission('lab:dashboard'),
  asyncHandler(async (req, res) => {
    const q = query.parse(req.query);
    const lab = await resolveLab(req, q.lab);
    const inputs = await LabNodes.dashboardInputs(lab.id);
    const telemetry = inputs.status
      ? liveLabTelemetry({ ...inputs, federation: await NodeFederation.labFederation(lab.id) })
      : sampleLabTelemetry(lab, { simulate: q.simulate });
    res.json({
      lab: {
        id: lab.id, name: lab.name, lims_type: lab.lims_type, district: lab.district, province: lab.province,
        latitude: lab.latitude, longitude: lab.longitude, fl_client_id: lab.fl_client_id, enrolled_at: lab.created_at,
      },
      connection: {
        key: inputs.key ? { prefix: inputs.key.key_prefix, created_at: inputs.key.created_at, last_seen_at: inputs.key.last_seen_at } : null,
        reporting: !!inputs.status,
      },
      ...telemetry,
    });
  }));

// Create the node key. The full key is in this response only; afterwards just its prefix is shown.
router.post('/node-key', requireAuth,
  auditAction('NODE_KEY_ISSUE', (req, res) => ({ type: 'lab', id: res.locals.labId })),
  requirePermission('lab:dashboard'),
  asyncHandler(async (req, res) => {
    const lab = await resolveLab(req, labOnly.parse(req.query).lab);
    res.locals.labId = lab.id;
    const k = await LabNodes.issueKey(lab.id, req.user.id);
    res.status(201).json({ key: k.key, prefix: k.key_prefix, created_at: k.created_at, lab: { id: lab.id, name: lab.name } });
  }));

router.post('/node-key/revoke', requireAuth,
  auditAction('NODE_KEY_REVOKE', (req, res) => ({ type: 'lab', id: res.locals.labId })),
  requirePermission('lab:dashboard'),
  asyncHandler(async (req, res) => {
    const lab = await resolveLab(req, labOnly.parse(req.query).lab);
    res.locals.labId = lab.id;
    const revoked = await LabNodes.revokeKey(lab.id, req.user.id);
    if (!revoked) throw new HttpError(404, 'This lab has no active node key');
    res.json({ revoked: true });
  }));

module.exports = router;
