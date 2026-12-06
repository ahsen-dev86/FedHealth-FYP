// backend/src/models/labNodes.js
// ---------------------------------------------------------------------------
// Lab nodes (init/015_lab_nodes.sql): node keys, heartbeats, the node's local
// data summaries and its activity log. Aggregates only; no patient rows.
//
// A node key looks like fhn_<43 base64url chars>. Only its SHA-256 is stored;
// the full key is returned once, when it is created.
// ---------------------------------------------------------------------------
const crypto = require('crypto');
const { query, withTransaction } = require('../db/pool');

const KEY_RE = /^fhn_[A-Za-z0-9_-]{43}$/;
const SLOT_MS = 30 * 60 * 1000;

const hashKey = (key) => crypto.createHash('sha256').update(key, 'utf8').digest('hex');

function newKey() {
  const key = `fhn_${crypto.randomBytes(32).toString('base64url')}`;
  return { key, prefix: key.slice(0, 12), hash: hashKey(key) };
}

// Issue a key for a lab, revoking its current one (one active key per lab).
async function issueKey(labId, userId) {
  const { key, prefix, hash } = newKey();
  const row = await withTransaction(async (db) => {
    const { rowCount } = await db.query(
      `UPDATE lab_node_keys SET revoked_at = now(), revoked_by = $2
        WHERE lab_id = $1 AND revoked_at IS NULL`, [labId, userId]);
    const { rows: [created] } = await db.query(
      `INSERT INTO lab_node_keys (lab_id, key_prefix, key_hash, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id, key_prefix, created_at`, [labId, prefix, hash, userId]);
    await db.query(
      `INSERT INTO lab_node_events (lab_id, level, origin, message) VALUES ($1, 'info', 'server', $2)`,
      [labId, rowCount ? `New node key ${prefix}… created; the previous key no longer works` : `Node key ${prefix}… created`]);
    return created;
  });
  return { ...row, key };
}

async function revokeKey(labId, userId) {
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE lab_node_keys SET revoked_at = now(), revoked_by = $2
        WHERE lab_id = $1 AND revoked_at IS NULL RETURNING key_prefix`, [labId, userId]);
    if (rows.length) {
      await db.query(
        `INSERT INTO lab_node_events (lab_id, level, origin, message) VALUES ($1, 'warn', 'server', $2)`,
        [labId, `Node key ${rows[0].key_prefix}… revoked; the node can no longer report`]);
    }
    return rows.length > 0;
  });
}

// The active key's public details (never the key itself).
async function activeKey(labId) {
  const { rows } = await query(
    `SELECT id, key_prefix, created_at, last_seen_at FROM lab_node_keys
      WHERE lab_id = $1 AND revoked_at IS NULL`, [labId]);
  return rows[0] || null;
}

// Resolve a presented key to its lab; null for a malformed, unknown or revoked key.
async function authenticate(key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return null;
  const { rows } = await query(
    `UPDATE lab_node_keys k SET last_seen_at = now()
       FROM labs l
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND l.id = k.lab_id
      RETURNING k.id AS key_id, k.key_prefix, l.id AS lab_id, l.name AS lab_name, l.fl_client_id`, [hashKey(key)]);
  return rows[0] || null;
}

// Record one heartbeat. Returns { firstEver, gapMs, restarted } so the route can log changes.
async function recordHeartbeat({ labId, keyId, clientVersion, startedAt, encryption, transport }) {
  return withTransaction(async (db) => {
    const { rows: [prev] } = await db.query(
      'SELECT last_heartbeat_at, node_started_at FROM lab_node_status WHERE lab_id = $1 FOR UPDATE', [labId]);
    await db.query(
      `INSERT INTO lab_node_status (lab_id, key_id, node_started_at, client_version, encryption, transport)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (lab_id) DO UPDATE SET key_id = EXCLUDED.key_id, last_heartbeat_at = now(),
         node_started_at = EXCLUDED.node_started_at, client_version = EXCLUDED.client_version,
         encryption = EXCLUDED.encryption, transport = EXCLUDED.transport`,
      [labId, keyId, startedAt, clientVersion, encryption, transport]);
    await db.query(
      `INSERT INTO lab_node_slots (lab_id, slot_start)
       VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 1800) * 1800))
       ON CONFLICT (lab_id, slot_start) DO UPDATE SET beats = lab_node_slots.beats + 1`, [labId]);
    const restarted = !!(prev && startedAt && prev.node_started_at
      && new Date(prev.node_started_at).getTime() !== new Date(startedAt).getTime());
    return { firstEver: !prev, gapMs: prev ? Date.now() - new Date(prev.last_heartbeat_at).getTime() : 0, restarted };
  });
}

async function saveSummary(labId, summary) {
  await query('INSERT INTO lab_node_summaries (lab_id, summary) VALUES ($1, $2)', [labId, summary]);
}

async function addEvents(labId, events, origin = 'node') {
  for (const e of events) {
    await query(
      `INSERT INTO lab_node_events (lab_id, at, level, origin, message)
       VALUES ($1, COALESCE($2::timestamptz, now()), $3, $4, $5)`, [labId, e.at || null, e.level, origin, e.message]);
  }
}

// Everything the live Lab Node dashboard needs for one lab (see services/labTelemetry.js).
async function dashboardInputs(labId) {
  const [status, slots, summary, events, reports, conditions, key] = await Promise.all([
    query('SELECT * FROM lab_node_status WHERE lab_id = $1', [labId]).then((r) => r.rows[0] || null),
    query(`SELECT slot_start, beats FROM lab_node_slots
            WHERE lab_id = $1 AND slot_start >= now() - interval '30 days' ORDER BY slot_start`, [labId]).then((r) => r.rows),
    query(`SELECT summary, received_at FROM lab_node_summaries
            WHERE lab_id = $1 ORDER BY received_at DESC LIMIT 1`, [labId]).then((r) => r.rows[0] || null),
    query(`SELECT at, level, message FROM lab_node_events
            WHERE lab_id = $1 ORDER BY at DESC, id DESC LIMIT 20`, [labId]).then((r) => r.rows),
    // Reports this lab sent into FedHealth (portal entry, OCR, LIMS), per day and source.
    query(`SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, source, count(*)::int AS n,
                  max(created_at) AS last_at
             FROM lab_reports WHERE lab_id = $1 GROUP BY 1, 2`, [labId]).then((r) => r.rows),
    query(`SELECT p.top_condition AS condition, count(*)::int AS n
             FROM predictions p JOIN lab_reports r ON r.id = p.lab_report_id
            WHERE r.lab_id = $1 AND p.created_at >= now() - interval '30 days' GROUP BY 1`, [labId]).then((r) => r.rows),
    activeKey(labId),
  ]);
  return { status, slots, summary, events, reports, conditions, key };
}

module.exports = {
  KEY_RE, SLOT_MS, hashKey, newKey, issueKey, revokeKey, activeKey, authenticate,
  recordHeartbeat, saveSummary, addEvents, dashboardInputs,
};
