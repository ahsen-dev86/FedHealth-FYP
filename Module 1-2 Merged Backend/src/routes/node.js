// backend/src/routes/node.js
// ---------------------------------------------------------------------------
// API for a lab's node (the Docker container a lab runs, Module 11 Lab Node).
// The node authenticates with its node key, not a user session:
//   Authorization: Bearer fhn_...
// The key belongs to exactly one lab, so the lab is never taken from the request.
//
//   POST /node/heartbeat   every 30 s: client version, start time, encryption state
//   POST /node/summary     after each scan of the lab's data: counts only
//   POST /node/events      the node's activity log (startup, scan results, errors)
//   GET  /node/fl/task     federated training: this lab's task in the current round
//   POST /node/fl/update   federated training: the lab's update (weights or Paillier
//                          ciphertext) and the confusion counts of the network it got
//   POST /node/fl/decline  federated training: the node cannot take part (reason)
//
// Every body is strict: unknown fields are refused, so a node cannot send
// patient rows here even by mistake. Responses never reveal other labs.
// ---------------------------------------------------------------------------
const express = require('express');
const { asyncHandler, HttpError } = require('../middleware/errors');
const LabNodes = require('../models/labNodes');
const { heartbeatBody, summaryBody, eventsBody, flUpdateBody, flDeclineBody } = require('../validators/node');
const NodeFederation = require('../services/nodeFederation');

const router = express.Router();

const HEARTBEAT_S = 30;
const SUMMARY_S = 600;

async function requireNodeKey(req, res, next) {
  try {
    const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '');
    const node = m ? await LabNodes.authenticate(m[1]) : null;
    if (!node) {
      throw new HttpError(401, 'Node key not recognised. Create a key on the Lab Node page and put it in the node\'s .env (FEDHEALTH_NODE_KEY).');
    }
    req.node = node;
    next();
  } catch (e) {
    next(e);
  }
}

const minutes = (ms) => Math.round(ms / 60000);

router.post('/heartbeat', requireNodeKey, asyncHandler(async (req, res) => {
  const b = heartbeatBody.parse(req.body);
  const { lab_id: labId, key_id: keyId, lab_name: labName, fl_client_id: flClientId } = req.node;
  const result = await LabNodes.recordHeartbeat({
    labId, keyId, clientVersion: b.client_version, startedAt: b.started_at || null,
    encryption: b.encryption || { scheme: 'none', key_bits: null, key_loaded: false },
    transport: req.secure ? 'TLS' : 'HTTP',
  });
  const events = [];
  if (result.firstEver) events.push({ level: 'info', message: `Node connected for the first time (${b.client_version})` });
  else if (result.gapMs > 15 * 60 * 1000) events.push({ level: 'warn', message: `Heartbeat resumed after ${minutes(result.gapMs)} min without one` });
  if (result.restarted) events.push({ level: 'info', message: `Node restarted (${b.client_version})` });
  if (events.length) await LabNodes.addEvents(labId, events, 'server');
  res.json({
    lab: { id: labId, name: labName, fl_client_id: flClientId },
    server_time: new Date().toISOString(),
    heartbeat_s: HEARTBEAT_S,
    summary_s: SUMMARY_S,
    // Tells the node to ask for federated-training tasks more often while it is in a run.
    federated_run: await NodeFederation.runFor(labId),
  });
}));

router.post('/summary', requireNodeKey, asyncHandler(async (req, res) => {
  const s = summaryBody.parse(req.body);
  await LabNodes.saveSummary(req.node.lab_id, s);
  res.status(201).json({ ok: true });
}));

router.post('/events', requireNodeKey, asyncHandler(async (req, res) => {
  const { events } = eventsBody.parse(req.body);
  // A node's clock may be wrong; never accept events dated in the future.
  const now = Date.now();
  await LabNodes.addEvents(req.node.lab_id, events.map((e) => ({
    ...e, at: e.at && Date.parse(e.at) <= now ? e.at : undefined,
  })));
  res.status(201).json({ ok: true, stored: events.length });
}));

// --- federated training --------------------------------------------------------
// Errors from the service carry an HTTP status (409: wrong round / run not active).
const flHandler = (fn) => asyncHandler(async (req, res) => {
  try { await fn(req, res); } catch (e) { throw e.status ? new HttpError(e.status, e.message) : e; }
});

router.get('/fl/task', requireNodeKey, flHandler(async (req, res) => {
  res.json(await NodeFederation.taskFor(req.node.lab_id));
}));

router.post('/fl/update', requireNodeKey, flHandler(async (req, res) => {
  const b = flUpdateBody.parse(req.body);
  res.status(201).json(await NodeFederation.submit(req.node.lab_id, b));
}));

router.post('/fl/decline', requireNodeKey, flHandler(async (req, res) => {
  const b = flDeclineBody.parse(req.body);
  res.json(await NodeFederation.decline(req.node.lab_id, req.node.lab_name, b));
}));

module.exports = router;
