// backend/src/routes/modelHealth.js
// ---------------------------------------------------------------------------
// AI Model Health dashboard (same 'nih:dashboard' tier as Surveillance).
// Aggregate-only: the registered model and its measured test metrics, the
// imported federated runs (validation per round), FL lab partitions, live
// intake from this database, training-data counts, encryption truth per run
// and the measured limitations. See models/modelHealth.js for sources.
// ---------------------------------------------------------------------------
const express = require('express');
const { z } = require('zod');
const { requireAuth } = require('../middleware/requireAuth');
const { requirePermission } = require('../middleware/rbac');
const { asyncHandler } = require('../middleware/errors');
const ModelHealth = require('../models/modelHealth');
const MlModels = require('../models/mlModels');
const Inference = require('../services/inferenceClient');
const { query } = require('../db/pool');
const { contract } = require('../contract');
const Federation = require('../services/federationRunner');
const NodeFederation = require('../services/nodeFederation');
const { auditAction } = require('../middleware/audit');
const { HttpError, uuidParam } = require('../middleware/errors');

const router = express.Router();
router.param('runId', uuidParam);
const gate = [requireAuth, requirePermission('nih:dashboard')];
const daysOf = (req) => Math.min(Math.max(Number(req.query.days) || 30, 1), 365); // clamp ?days= to 1..365, default 30

router.get('/summary', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.summary());
}));

router.get('/runs', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.runs());
}));

router.get('/accuracy-history', ...gate, asyncHandler(async (req, res) => {
  const { run } = z.object({ run: z.string().uuid().optional() }).parse(req.query);
  res.json(await ModelHealth.accuracyHistory({ runId: run || null }));
}));

router.get('/nodes', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.nodes());
}));

router.get('/data-intake', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.dataIntake({ days: daysOf(req) }));
}));

// Training rows per FL lab per run (from run settings; no time window applies).
router.get('/node-contribution', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.nodeContribution());
}));

router.get('/training-data', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.trainingData());
}));

router.get('/encryption', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.encryptionStatus());
}));

// Primary / backup model availability: which model is answering right now, the
// version and measured test accuracy of each, and how many predictions in the
// window the backup actually served. Aggregate only; no patient data.
router.get('/serving', ...gate, asyncHandler(async (req, res) => {
  const days = daysOf(req);
  const status = await Inference.health();
  const inProcess = status.primary?.failover || null;
  const registry = async (version) => {
    if (!version) return null;
    const row = await MlModels.findByNameVersion(contract.model_name, version);
    const m = row?.metrics || {};
    return row ? { registered: true, active: row.is_active, testAccuracy: m.split === 'test' ? m.accuracy ?? null : null,
                    macroF1: m.split === 'test' ? m.macro_f1 ?? null : null } : { registered: false };
  };
  const primaryVersion = inProcess?.primary?.version || null;
  const backupVersion = inProcess?.backup?.version || status.backupReplica?.version || null;
  const { rows: [usage] } = await query(
    `SELECT COUNT(*)::int AS total,
            (COUNT(*) FILTER (WHERE served_by = 'backup'))::int AS backup,
            MAX(created_at) FILTER (WHERE served_by = 'backup') AS last_backup_at
       FROM predictions WHERE created_at >= now() - ($1 || ' days')::interval`, [days]);
  res.json({
    checkedAt: new Date().toISOString(),
    serving: status.serving,                       // 'primary' | 'backup' | 'none'
    drillActive: !!inProcess?.drill_active,
    primary: {
      reachable: !!status.primary?.ok,
      available: !!status.primary?.ok && inProcess?.primary?.mode !== 'unavailable',
      version: primaryVersion, mode: inProcess?.primary?.mode || null,
      reason: inProcess?.primary?.reason || (status.primary?.ok ? null : 'inference service unreachable'),
      ...(await registry(primaryVersion)),
    },
    backup: {
      configured: !!status.backupConfigured,
      inProcess: inProcess?.backup ? { available: inProcess.backup.mode !== 'unavailable', reason: inProcess.backup.reason || null } : null,
      replica: status.backupReplica?.configured ? { available: !!status.backupReplica.ok } : null,
      version: backupVersion,
      ...(await registry(backupVersion)),
    },
    breaker: { open: !!status.breaker?.open, failoversSinceStart: status.breaker?.failovers || 0, lastPrimaryFaultAt: status.breaker?.lastFailureAt || null },
    usage: { days, predictions: usage.total, servedByBackup: usage.backup, lastServedByBackupAt: usage.last_backup_at },
  });
}));

// --- Live federated-learning demonstration -----------------------------------
// Health officials and administrators can watch; only administrators
// (model:register) can start or stop a run. A run never changes the serving model.
const asHttp = (fn) => asyncHandler(async (req, res) => {
  try { await fn(req, res); } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
});

router.get('/federation', ...gate, asHttp(async (req, res) => {
  res.json(Federation.overview());
}));

router.get('/federation/runs/:runId/events', ...gate, asHttp(async (req, res) => {
  res.json(Federation.events(req.params.runId, req.query.after));
}));

router.post('/federation/runs', requireAuth,
  auditAction('FEDERATION_DEMO_START', (req, res) => ({ type: 'fl_demo_run', id: res.locals.runId })),
  requirePermission('model:register'),
  asHttp(async (req, res) => {
    const run = Federation.start(req.body, req.user);
    res.locals.runId = run.id;
    res.status(202).json(run);
  }));

router.post('/federation/runs/:runId/stop', requireAuth,
  auditAction('FEDERATION_DEMO_STOP', (req) => ({ type: 'fl_demo_run', id: req.params.runId })),
  requirePermission('model:register'),
  asHttp(async (req, res) => {
    res.json(Federation.stop(req.params.runId));
  }));

// --- Federated training across real lab nodes (services/nodeFederation.js) ----
// Viewing: the dashboard tier. Starting/stopping: administrators (model:register).
router.get('/node-federation', ...gate, asHttp(async (req, res) => {
  res.json(await NodeFederation.overview());
}));

router.get('/node-federation/runs/:runId', ...gate, asHttp(async (req, res) => {
  res.json(await NodeFederation.runDetail(req.params.runId));
}));

router.post('/node-federation/runs', requireAuth,
  auditAction('FEDERATION_NODES_START', (req, res) => ({ type: 'fl_node_run', id: res.locals.runId })),
  requirePermission('model:register'),
  asHttp(async (req, res) => {
    const run = await NodeFederation.start(req.body, req.user);
    res.locals.runId = run.id;
    res.status(201).json(run);
  }));

router.post('/node-federation/runs/:runId/stop', requireAuth,
  auditAction('FEDERATION_NODES_STOP', (req) => ({ type: 'fl_node_run', id: req.params.runId })),
  requirePermission('model:register'),
  asHttp(async (req, res) => {
    res.json(await NodeFederation.stop(req.params.runId));
  }));

router.get('/limitations', ...gate, asyncHandler(async (req, res) => {
  res.json(await ModelHealth.limitations());
}));

module.exports = router;
