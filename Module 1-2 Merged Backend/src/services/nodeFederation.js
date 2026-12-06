// backend/src/services/nodeFederation.js
// ---------------------------------------------------------------------------
// Federated training across real lab nodes (Module 11), coordinated over the
// node API. Tables: init/016_node_federation.sql.
//
//   1. An administrator starts a run with labs whose nodes are online. The
//      starting network (the deployed Module 3 ANN, or a fresh one) and the
//      shared preprocessor's statistics come from Module 4 FL/network_federation.py.
//   2. Each round, every lab's node asks for its task (GET /node/fl/task), trains
//      on its own rows and sends back only its update (POST /node/fl/update):
//        * plaintext runs: the updated weights; the server runs FedAvg;
//        * Paillier runs: ciphertext. The server holds only the public key: it adds
//          ciphertexts (E(sum n_i w_i)) and sends the sum back; the labs, which
//          hold the private key, decrypt it and divide by N.
//      With every update a lab also reports the confusion matrix of the network it
//      received, scored on its own rows, so progress is visible even when the
//      server cannot see the weights.
//   3. After the last round the labs score the final network once more; the run
//      is then finished. Nothing is registered or deployed: a run is a recorded
//      experiment (the serving model changes only through model registration).
//
// One run at a time. A round waits up to round_timeout_s for every lab; a lab
// that cannot take part declines, and either way the run stops with a reason
// (FedAvg here needs every chosen lab each round, as in Module 4).
// ---------------------------------------------------------------------------
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { query, withTransaction } = require('../db/pool');
const { federation } = require('../config');
const { CLASSES } = require('../contract');

const MAX_ROUNDS = 30;
const ONLINE_MS = 2 * 60 * 1000;
const STUCK_AGGREGATION_MS = 15 * 60 * 1000;
const PYTHON_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULTS = {
  deployed: { local_epochs: 1, lr: 1e-4 }, // fine-tune the verified network, as the evaluated runs did
  scratch: { local_epochs: 3, lr: 3e-3 },  // a fresh network needs a normal learning rate to learn visibly
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

// --- pure helpers (unit-tested) ---------------------------------------------

const keyIdFromN = (n) => crypto.createHash('sha256').update(String(n), 'utf8').digest('hex').slice(0, 16);

function parsePublicKey(publicKey) {
  let obj = publicKey;
  if (typeof publicKey === 'string' && publicKey.trim().startsWith('{')) {
    try { obj = JSON.parse(publicKey); } catch { throw httpError(400, 'The public key file is not valid JSON'); }
  }
  if (obj && typeof obj === 'object') {
    // The server must stay blind: refuse a private key outright rather than strip it.
    if ('p' in obj || 'q' in obj) throw httpError(400, 'That is the PRIVATE key. Give the server public.json only; private.json stays with the labs.');
    obj = obj.n;
  }
  const n = String(obj ?? '').trim();
  if (!/^[0-9]{100,1300}$/.test(n)) throw httpError(400, 'Paste the public key file (public.json, made by Module 5 keygen.py)');
  const bits = BigInt(n).toString(2).length;
  if (bits < 1000) throw httpError(400, `The Paillier key is only ${bits} bits; use 1024 or more`);
  return { n, bits, keyId: keyIdFromN(n) };
}

/** Weight shapes implied by a network spec (as numpy_ann.validate_spec). */
function specShapes(spec) {
  const shapes = [];
  let nIn = spec.input;
  for (const layer of spec.layers) {
    shapes.push([nIn, layer.units], [layer.units]);
    nIn = layer.units;
  }
  return shapes;
}

/** Check a plaintext update against the network's shapes; finite numbers only. */
function checkWeights(spec, weights) {
  const shapes = specShapes(spec);
  if (!Array.isArray(weights) || weights.length !== shapes.length) throw httpError(400, 'Wrong number of weight tensors');
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  shapes.forEach((shape, i) => {
    const w = weights[i];
    const ok = shape.length === 1
      ? Array.isArray(w) && w.length === shape[0] && w.every(finite)
      : Array.isArray(w) && w.length === shape[0] && w.every((row) => Array.isArray(row) && row.length === shape[1] && row.every(finite));
    if (!ok) throw httpError(400, `Weight tensor ${i} must be ${shape.join('x')} finite numbers`);
  });
}

/** Check a serialized Paillier update (Module 5 serialize_encrypted) without decrypting. */
function checkCipher(spec, cipher, publicN) {
  let payload;
  try { payload = JSON.parse(cipher); } catch { throw httpError(400, 'Ciphertext is not valid JSON'); }
  const shapes = specShapes(spec);
  const n = shapes.reduce((a, s) => a + s.reduce((x, y) => x * y, 1), 0);
  if (JSON.stringify(payload?.shapes) !== JSON.stringify(shapes)) throw httpError(400, 'Ciphertext layout does not match the network');
  if (!Array.isArray(payload.data) || payload.data.length !== n) throw httpError(400, `Ciphertext must hold ${n} values`);
  const maxDigits = String(BigInt(publicN) ** 2n).length;
  for (const item of payload.data) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !/^[0-9]+$/.test(item[0])
        || item[0].length > maxDigits || !Number.isInteger(item[1]) || Math.abs(item[1]) > 10_000) {
      throw httpError(400, 'Ciphertext values are malformed');
    }
  }
}

/** Sum the labs' confusion matrices, then score (as aggregation.pooled_confusion_metrics). */
function pooledMetrics(matrices) {
  const k = CLASSES.length;
  const m = Array.from({ length: k }, () => Array(k).fill(0));
  for (const c of matrices) for (let i = 0; i < k; i += 1) for (let j = 0; j < k; j += 1) m[i][j] += c[i][j];
  const total = m.flat().reduce((a, b) => a + b, 0);
  if (!total) return null;
  const support = m.map((row) => row.reduce((a, b) => a + b, 0));
  const predicted = CLASSES.map((_, j) => m.reduce((a, row) => a + row[j], 0));
  const recall = m.map((row, i) => (support[i] ? row[i] / support[i] : 0));
  const precision = m.map((row, i) => (predicted[i] ? row[i] / predicted[i] : 0));
  const f1 = recall.map((r, i) => (precision[i] + r ? (2 * precision[i] * r) / (precision[i] + r) : 0));
  const diag = m.reduce((a, row, i) => a + row[i], 0);
  return {
    rows: total,
    accuracy: diag / total,
    macro_f1: f1.reduce((a, b) => a + b, 0) / k,
    sick_called_healthy: m.slice(1).reduce((a, row) => a + row[0], 0),
    per_class_recall: Object.fromEntries(CLASSES.map((c, i) => [c, recall[i]])),
    confusion: m,
  };
}

// --- Python steps -------------------------------------------------------------

function runPython(command, payload) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(federation.networkScript)) return reject(new Error('network_federation.py is missing on this server'));
    const child = spawn(federation.python, [federation.networkScript, command], {
      cwd: federation.root,
      env: { ...process.env, TF_CPP_MIN_LOG_LEVEL: '2', TF_ENABLE_ONEDNN_OPTS: '0', PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    let err = '';
    const timer = setTimeout(() => child.kill(), PYTHON_TIMEOUT_MS);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => { err = (err + c.toString('utf8')).slice(-2000); });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`could not start Python: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let result = null;
      try { result = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { /* reported below */ }
      if (result?.ok) return resolve(result);
      const tail = err.trim().split(/\r?\n/).slice(-2).join(' | ');
      reject(new Error(result?.error || `network_federation.py ${command} failed (code ${code})${tail ? `: ${tail}` : ''}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

// --- database helpers ------------------------------------------------------------

async function labEvent(db, labIds, level, message) {
  for (const labId of labIds) {
    await db.query(`INSERT INTO lab_node_events (lab_id, level, origin, message) VALUES ($1, $2, 'server', $3)`,
      [labId, level, message.slice(0, 300)]);
  }
}

async function activeRun(db = { query }) {
  const { rows } = await db.query(`SELECT * FROM fl_node_runs WHERE status = 'running'`);
  return rows[0] || null;
}

async function failRun(runId, message, status = 'failed') {
  const run = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE fl_node_runs SET status = $2, error = $3, ended_at = now()
        WHERE id = $1 AND status = 'running' RETURNING *`, [runId, status, message ? message.slice(0, 500) : null]);
    if (!rows[0]) return null;
    // Updates of an unfinished round are never used: drop their payloads.
    await db.query(`UPDATE fl_node_updates SET update_weights = NULL, update_cipher = NULL WHERE run_id = $1`, [runId]);
    await labEvent(db, rows[0].lab_ids, status === 'stopped' ? 'warn' : 'error',
      status === 'stopped' ? 'Federated run stopped by an administrator' : `Federated run failed: ${message}`);
    return rows[0];
  });
  return run;
}

/** Online labs with an active key: candidates for a run. */
async function nodeRoster() {
  const { rows } = await query(
    `SELECT l.id AS lab_id, l.name AS lab_name, s.last_heartbeat_at, s.client_version, s.transport, s.encryption,
            k.key_prefix, sm.summary
       FROM labs l
       JOIN lab_node_status s ON s.lab_id = l.id
       LEFT JOIN lab_node_keys k ON k.lab_id = l.id AND k.revoked_at IS NULL
       LEFT JOIN LATERAL (SELECT summary FROM lab_node_summaries WHERE lab_id = l.id ORDER BY received_at DESC LIMIT 1) sm ON true
      ORDER BY l.name`);
  const now = Date.now();
  return rows.map((r) => {
    const since = now - new Date(r.last_heartbeat_at).getTime();
    return {
      lab_id: r.lab_id,
      lab_name: r.lab_name,
      state: since <= ONLINE_MS ? 'online' : since <= 15 * 60 * 1000 ? 'degraded' : 'offline',
      last_heartbeat_at: r.last_heartbeat_at,
      client_version: r.client_version,
      transport: r.transport,
      has_key: !!r.key_prefix,
      paillier_key_id: r.encryption?.key_loaded ? r.encryption.key_id || null : null,
      paillier_key_bits: r.encryption?.key_loaded ? r.encryption.key_bits || null : null,
      rows_accepted: r.summary?.rows_accepted ?? 0,
    };
  });
}

// --- start / stop ------------------------------------------------------------------

function parseStart(body = {}) {
  const labIds = Array.isArray(body.lab_ids) ? [...new Set(body.lab_ids.map(String))] : [];
  if (!labIds.length) throw httpError(400, 'Choose at least one lab');
  if (labIds.length > 50) throw httpError(400, 'At most 50 labs');
  if (!labIds.every((id) => /^[0-9a-f-]{36}$/i.test(id))) throw httpError(400, 'Invalid lab id');
  const rounds = Number(body.rounds ?? 5);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) throw httpError(400, `rounds must be a whole number from 1 to ${MAX_ROUNDS}`);
  const start = body.start ?? 'deployed';
  if (!(start in DEFAULTS)) throw httpError(400, 'start must be deployed or scratch');
  const encryption = body.encryption ?? 'none';
  if (!['none', 'paillier'].includes(encryption)) throw httpError(400, 'encryption must be none or paillier');
  const key = encryption === 'paillier' ? parsePublicKey(body.public_key) : null;
  const timeout = Number(body.round_timeout_s ?? 900);
  if (!Number.isInteger(timeout) || timeout < 60 || timeout > 86400) throw httpError(400, 'round_timeout_s must be 60 to 86400');
  return { labIds, rounds, start, encryption, key, timeout, ...DEFAULTS[start], batch_size: 32, seed: 42 };
}

async function start(body, actor) {
  const s = parseStart(body);
  if (await activeRun()) throw httpError(409, 'A federated run across lab nodes is already in progress');
  const roster = new Map((await nodeRoster()).map((n) => [n.lab_id, n]));
  const problems = [];
  for (const id of s.labIds) {
    const n = roster.get(id);
    if (!n) { problems.push(`a chosen lab has no connected node`); continue; }
    if (!n.has_key) problems.push(`${n.lab_name}: no active node key`);
    else if (n.state !== 'online') problems.push(`${n.lab_name}: node is ${n.state}`);
    else if (!n.rows_accepted) problems.push(`${n.lab_name}: node reports no usable training rows`);
    else if (s.key && n.paillier_key_id !== s.key.keyId) {
      problems.push(`${n.lab_name}: node ${n.paillier_key_id ? `holds a different Paillier key (${n.paillier_key_id})` : 'has no Paillier private key loaded'}`);
    }
  }
  if (problems.length) throw httpError(409, `Cannot start: ${problems.join('; ')}`);

  const init = await runPython('init', { model_dir: federation.modelDir, start: s.start, seed: s.seed });
  const run = await withTransaction(async (db) => {
    const { rows: [r] } = await db.query(
      `INSERT INTO fl_node_runs (encryption, key_bits, key_id, public_n, start, total_rounds, local_epochs, lr, batch_size, seed,
                                 lab_ids, spec, preprocessor, preprocessor_sha256, parameters, round_timeout_s, start_validation, started_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [s.encryption, s.key?.bits ?? null, s.key?.keyId ?? null, s.key?.n ?? null, s.start, s.rounds, s.local_epochs, s.lr,
        s.batch_size, s.seed, s.labIds, init.spec, init.preprocessor, init.preprocessor_sha256, init.parameters, s.timeout,
        init.validation, actor?.id ?? null]);
    await db.query(
      `INSERT INTO fl_node_rounds (run_id, round_number, input_weights, input_sha256) VALUES ($1, 1, $2, $3)`,
      [r.id, JSON.stringify(init.weights), init.input_sha256]);
    await labEvent(db, s.labIds, 'info',
      `Federated run started: ${s.rounds} round${s.rounds > 1 ? 's' : ''}, ${s.labIds.length} lab${s.labIds.length > 1 ? 's' : ''}, ${
        s.key ? `Paillier ${s.key.bits}-bit encrypted updates` : 'plaintext updates'}`);
    return r;
  }).catch((e) => {
    if (e.code === '23505') throw httpError(409, 'A federated run across lab nodes is already in progress');
    throw e;
  });
  return publicRun(run);
}

async function stop(runId) {
  const run = await failRun(runId, null, 'stopped');
  if (!run) {
    const { rows } = await query('SELECT * FROM fl_node_runs WHERE id = $1', [runId]);
    if (!rows[0]) throw httpError(404, 'Run not found');
    return publicRun(rows[0]);
  }
  return publicRun(run);
}

// --- node side: task, update, decline ---------------------------------------------

/** The running run this lab is in (id and stage), or null. Cheap: used by every heartbeat. */
async function runFor(labId) {
  const { rows } = await query(
    `SELECT id, current_round, total_rounds FROM fl_node_runs WHERE status = 'running' AND $1 = ANY(lab_ids)`, [labId]);
  return rows[0] ? { id: rows[0].id, round: rows[0].current_round, total_rounds: rows[0].total_rounds } : null;
}

async function taskFor(labId) {
  const run = await activeRun();
  if (!run || !run.lab_ids.includes(labId)) return { task: null };
  const { rows: [round] } = await query(
    `SELECT r.*, (u.lab_id IS NOT NULL) AS submitted
       FROM fl_node_rounds r
       LEFT JOIN fl_node_updates u ON u.run_id = r.run_id AND u.round_number = r.round_number AND u.lab_id = $3
      WHERE r.run_id = $1 AND r.round_number = $2`, [run.id, run.current_round, labId]);
  if (!round) return { task: null };
  const base = { run_id: run.id, round: run.current_round, total_rounds: run.total_rounds };
  if (round.submitted || round.aggregating_at) return { task: null, waiting: base };
  return {
    task: {
      ...base,
      kind: run.current_round > run.total_rounds ? 'evaluate' : 'fit',
      spec: run.spec,
      preprocessor: run.preprocessor,
      preprocessor_sha256: run.preprocessor_sha256,
      config: { local_epochs: run.local_epochs, lr: run.lr, batch_size: run.batch_size, seed: run.seed },
      encryption: run.encryption === 'paillier'
        ? { scheme: 'paillier', key_id: run.key_id, key_bits: run.key_bits }
        : { scheme: 'none' },
      input: round.input_weights
        ? { weights: JSON.parse(round.input_weights), sha256: round.input_sha256 }
        : { cipher: round.input_cipher, total: round.input_total },
    },
  };
}

async function submit(labId, b) {
  const run = await activeRun();
  if (!run || run.id !== b.run_id) throw httpError(409, 'This federated run is not in progress');
  if (!run.lab_ids.includes(labId)) throw httpError(403, 'This lab is not part of the run');
  if (b.round !== run.current_round) throw httpError(409, `The run is on round ${run.current_round}, not ${b.round}`);
  if (b.preprocessor_sha256 !== run.preprocessor_sha256) throw httpError(400, 'Update was made with a different shared preprocessor');
  const { rows: [round] } = await query(
    'SELECT input_sha256, aggregating_at FROM fl_node_rounds WHERE run_id = $1 AND round_number = $2', [run.id, b.round]);
  if (!round || round.aggregating_at) throw httpError(409, 'This round is already closed');
  if (round.input_sha256 && b.received_sha256 !== round.input_sha256) {
    throw httpError(409, 'The node trained from a different network than this round sent');
  }
  const finalEval = run.current_round > run.total_rounds;
  let weights = null;
  let cipher = null;
  if (finalEval) {
    if (b.fit) throw httpError(400, 'The final round is evaluation only');
  } else {
    const f = b.fit;
    if (!f) throw httpError(400, 'A training round needs the lab\'s update');
    const expected = { local_epochs: run.local_epochs, lr: run.lr, batch_size: run.batch_size, seed: run.seed };
    if (Object.entries(expected).some(([k, v]) => f.settings[k] !== v)) throw httpError(400, 'Training settings differ from the run');
    if (run.encryption === 'paillier') {
      if (!f.cipher || f.weights) throw httpError(400, 'This run takes Paillier ciphertext only, never plaintext weights');
      checkCipher(run.spec, f.cipher, run.public_n);
      cipher = f.cipher;
    } else {
      if (!f.weights || f.cipher || !f.returned_sha256) throw httpError(400, 'This run takes plaintext weights with their fingerprint');
      checkWeights(run.spec, f.weights);
      weights = JSON.stringify(f.weights);
    }
  }
  try {
    await query(
      `INSERT INTO fl_node_updates (run_id, round_number, lab_id, train_rows, received_sha256, returned_sha256,
                                    update_weights, update_cipher, payload_bytes, eval_rows, eval_confusion, local_loss,
                                    train_seconds, encrypt_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [run.id, b.round, labId, b.fit?.train_rows ?? null, b.received_sha256, b.fit?.returned_sha256 ?? null, weights, cipher,
        Buffer.byteLength(weights || cipher || ''), b.eval.rows, JSON.stringify(b.eval.confusion), b.eval.loss ?? null,
        b.fit?.train_seconds ?? null, b.fit?.encrypt_seconds ?? null]);
  } catch (e) {
    if (e.code === '23505') throw httpError(409, 'This lab already sent its update for this round');
    throw e;
  }
  const { rows: [{ n }] } = await query(
    'SELECT COUNT(*)::int AS n FROM fl_node_updates WHERE run_id = $1 AND round_number = $2', [run.id, b.round]);
  if (n === run.lab_ids.length) closeRound(run.id, b.round).catch(() => {});
  return { accepted: true, round: b.round, waiting_for: run.lab_ids.length - n };
}

async function decline(labId, labName, b) {
  const run = await activeRun();
  if (!run || run.id !== b.run_id || !run.lab_ids.includes(labId)) throw httpError(409, 'This federated run is not in progress');
  await failRun(run.id, `${labName} could not take part in round ${b.round}: ${b.reason}`);
  return { stopped: true };
}

// --- closing a round -------------------------------------------------------------

async function closeRound(runId, roundNumber) {
  // Only one caller may aggregate a round.
  const { rows: [claimed] } = await query(
    `UPDATE fl_node_rounds SET aggregating_at = now()
      WHERE run_id = $1 AND round_number = $2 AND closed_at IS NULL
        AND (aggregating_at IS NULL OR aggregating_at < now() - $3::interval)
      RETURNING opened_at`, [runId, roundNumber, `${STUCK_AGGREGATION_MS / 1000} seconds`]);
  if (!claimed) return;
  const { rows: [run] } = await query(`SELECT * FROM fl_node_runs WHERE id = $1 AND status = 'running'`, [runId]);
  if (!run) return;
  const { rows: updates } = await query(
    `SELECT u.*, l.name AS lab_name FROM fl_node_updates u JOIN labs l ON l.id = u.lab_id
      WHERE u.run_id = $1 AND u.round_number = $2 ORDER BY l.name`, [runId, roundNumber]);
  const pooled = pooledMetrics(updates.map((u) => u.eval_confusion));
  const seconds = (Date.now() - new Date(claimed.opened_at).getTime()) / 1000;
  const finalEval = roundNumber > run.total_rounds;
  try {
    let result = null;
    if (!finalEval) {
      const { rows: [round] } = await query(
        'SELECT input_sha256 FROM fl_node_rounds WHERE run_id = $1 AND round_number = $2', [runId, roundNumber]);
      result = await runPython('aggregate', {
        encryption: run.encryption,
        spec: run.spec,
        public_n: run.public_n,
        input_sha256: round.input_sha256,
        preprocessor_sha256: run.preprocessor_sha256,
        model_dir: run.encryption === 'none' ? federation.modelDir : null,
        updates: updates.map((u) => ({
          lab: u.lab_id, count: u.train_rows, received_sha256: u.received_sha256, returned_sha256: u.returned_sha256,
          preprocessor_sha256: run.preprocessor_sha256,
          ...(u.update_cipher ? { cipher: u.update_cipher } : { weights: JSON.parse(u.update_weights) }),
        })),
      });
    }
    await withTransaction(async (db) => {
      const { rows: [still] } = await db.query(`SELECT status FROM fl_node_runs WHERE id = $1 FOR UPDATE`, [runId]);
      if (still.status !== 'running') return;
      await db.query(
        `UPDATE fl_node_rounds SET closed_at = now(), total_examples = $3, pooled = $4, validation = $5, seconds = $6
          WHERE run_id = $1 AND round_number = $2`,
        [runId, roundNumber, result?.total ?? null, pooled, result?.validation ?? null, seconds]);
      await db.query(
        `UPDATE fl_node_updates SET update_weights = NULL, update_cipher = NULL WHERE run_id = $1 AND round_number = $2`,
        [runId, roundNumber]);
      if (finalEval) {
        const { rows: [last] } = await db.query(
          'SELECT validation FROM fl_node_rounds WHERE run_id = $1 AND round_number = $2', [runId, run.total_rounds]);
        await db.query(
          `UPDATE fl_node_runs SET status = 'finished', ended_at = now(), final_pooled = $2, final_validation = $3 WHERE id = $1`,
          [runId, pooled, last?.validation ?? null]);
        await labEvent(db, run.lab_ids, 'info', `Federated run finished after ${run.total_rounds} round${run.total_rounds > 1 ? 's' : ''}${
          pooled ? `: final network ${(100 * pooled.accuracy).toFixed(1)}% accurate on the labs' own rows` : ''}`);
        return;
      }
      await db.query(
        `INSERT INTO fl_node_rounds (run_id, round_number, input_weights, input_sha256, input_cipher, input_total)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [runId, roundNumber + 1, result.weights ? JSON.stringify(result.weights) : null, result.sha256 ?? null,
          result.cipher ?? null, result.cipher ? result.total : null]);
      await db.query('UPDATE fl_node_runs SET current_round = $2 WHERE id = $1', [runId, roundNumber + 1]);
      await labEvent(db, run.lab_ids, 'info', `Round ${roundNumber}: ${updates.length} ${run.encryption === 'paillier' ? 'encrypted ' : ''}update${
        updates.length > 1 ? 's' : ''} aggregated (${result.total.toLocaleString('en-US')} training rows)`);
    });
  } catch (e) {
    // Name the labs, not their internal ids, in the reason shown to people.
    const message = updates.reduce((m, u) => m.split(u.lab_id).join(u.lab_name), e.message);
    await failRun(runId, `Round ${roundNumber} could not be aggregated: ${message}`);
  }
}

/** Fail rounds that waited too long; retry an aggregation interrupted by a restart. */
async function sweep() {
  const run = await activeRun();
  if (!run) return;
  const { rows: [round] } = await query(
    `SELECT r.opened_at, r.aggregating_at, array_agg(u.lab_id) FILTER (WHERE u.lab_id IS NOT NULL) AS done
       FROM fl_node_rounds r LEFT JOIN fl_node_updates u USING (run_id, round_number)
      WHERE r.run_id = $1 AND r.round_number = $2 GROUP BY r.opened_at, r.aggregating_at`, [run.id, run.current_round]);
  if (!round) return;
  const done = round.done || [];
  if (done.length === run.lab_ids.length) {
    if (!round.aggregating_at || Date.now() - new Date(round.aggregating_at).getTime() > STUCK_AGGREGATION_MS) {
      await closeRound(run.id, run.current_round);
    }
    return;
  }
  if (Date.now() - new Date(round.opened_at).getTime() > run.round_timeout_s * 1000) {
    const { rows } = await query('SELECT name FROM labs WHERE id = ANY($1) ORDER BY name',
      [run.lab_ids.filter((id) => !done.includes(id))]);
    await failRun(run.id, `Round ${run.current_round} timed out after ${Math.round(run.round_timeout_s / 60)} min waiting for ${
      rows.map((r) => r.name).join(', ')}`);
  }
}

let sweeper = null;
function startSweeper(intervalMs = 30_000) {
  if (sweeper) return;
  sweeper = setInterval(() => { sweep().catch(() => {}); }, intervalMs);
  sweeper.unref();
}

// --- read models -------------------------------------------------------------------

function publicRun(r) {
  return {
    id: r.id, status: r.status, encryption: r.encryption, key_bits: r.key_bits, key_id: r.key_id, start: r.start,
    total_rounds: r.total_rounds, current_round: Math.min(r.current_round, r.total_rounds + 1),
    stage: r.status !== 'running' ? r.status : r.current_round > r.total_rounds ? 'final evaluation' : `round ${r.current_round}`,
    local_epochs: r.local_epochs, lr: r.lr, batch_size: r.batch_size, labs: r.lab_ids.length, lab_ids: r.lab_ids,
    parameters: r.parameters, round_timeout_s: r.round_timeout_s, started_at: r.started_at, ended_at: r.ended_at,
    error: r.error, start_validation: r.start_validation, final_validation: r.final_validation, final_pooled: r.final_pooled,
  };
}

async function runDetail(runId) {
  const { rows: [run] } = await query('SELECT * FROM fl_node_runs WHERE id = $1', [runId]);
  if (!run) throw httpError(404, 'Run not found');
  const [{ rows: rounds }, { rows: updates }, { rows: labs }] = await Promise.all([
    query(`SELECT round_number, opened_at, closed_at, total_examples, pooled, validation, seconds,
                  (input_cipher IS NOT NULL) AS encrypted_input
             FROM fl_node_rounds WHERE run_id = $1 ORDER BY round_number`, [runId]),
    query(`SELECT round_number, lab_id, received_at, train_rows, payload_bytes, eval_rows, local_loss, train_seconds, encrypt_seconds
             FROM fl_node_updates WHERE run_id = $1 ORDER BY round_number, received_at`, [runId]),
    query('SELECT id, name FROM labs WHERE id = ANY($1) ORDER BY name', [run.lab_ids]),
  ]);
  return {
    run: publicRun(run),
    labs: labs.map((l) => ({ id: l.id, name: l.name })),
    rounds: rounds.map((r) => ({
      round: r.round_number,
      kind: r.round_number > run.total_rounds ? 'evaluate' : 'fit',
      opened_at: r.opened_at, closed_at: r.closed_at, seconds: r.seconds, total_examples: r.total_examples,
      encrypted_input: r.encrypted_input,
      // The labs score the network they RECEIVED this round: round r shows the result of round r-1.
      pooled: r.pooled ? { ...r.pooled, confusion: undefined } : null,
      validation: r.validation,
      updates: updates.filter((u) => u.round_number === r.round_number).map((u) => ({
        lab_id: u.lab_id, received_at: u.received_at, train_rows: u.train_rows, payload_bytes: u.payload_bytes,
        eval_rows: u.eval_rows, local_loss: u.local_loss, train_seconds: u.train_seconds, encrypt_seconds: u.encrypt_seconds,
      })),
    })),
  };
}

async function overview() {
  const [nodes, active, { rows: recent }] = await Promise.all([
    nodeRoster(),
    activeRun(),
    query('SELECT * FROM fl_node_runs ORDER BY started_at DESC LIMIT 10'),
  ]);
  return {
    available: fs.existsSync(federation.networkScript) && fs.existsSync(path.join(federation.modelDir, 'preprocessor.joblib')),
    nodes,
    active: active ? await runDetail(active.id) : null,
    recent: recent.map(publicRun),
    limits: { maxRounds: MAX_ROUNDS, defaults: DEFAULTS },
  };
}

/** The lab's part in federated runs, for its Lab Node page. */
async function labFederation(labId) {
  const [{ rows: updates }, { rows: [stats] }, run] = await Promise.all([
    query(`SELECT u.run_id, u.round_number, u.received_at, u.train_rows, u.payload_bytes, u.train_seconds, u.encrypt_seconds,
                  r.closed_at, f.status AS run_status, f.total_rounds, f.encryption
             FROM fl_node_updates u
             JOIN fl_node_rounds r USING (run_id, round_number)
             JOIN fl_node_runs f ON f.id = u.run_id
            WHERE u.lab_id = $1 AND u.train_rows IS NOT NULL
            ORDER BY u.received_at DESC LIMIT 8`, [labId]),
    query(`SELECT COUNT(*)::int AS rounds FROM fl_node_updates u JOIN fl_node_rounds r USING (run_id, round_number)
            WHERE u.lab_id = $1 AND u.train_rows IS NOT NULL AND r.closed_at IS NOT NULL`, [labId]),
    activeRun(),
  ]);
  const inRun = run && run.lab_ids.includes(labId) ? run : null;
  return {
    active: inRun ? { current_round: Math.min(inRun.current_round, inRun.total_rounds), total_rounds: inRun.total_rounds, encryption: inRun.encryption } : null,
    rounds_participated: stats.rounds,
    recent_rounds: updates.map((u) => ({
      run_id: u.run_id,
      round: u.round_number,
      total_rounds: u.total_rounds,
      sent_at: u.received_at,
      samples: u.train_rows,
      payload_kb: Math.max(1, Math.round(u.payload_bytes / 1024)),
      duration_s: Math.round((u.train_seconds || 0) + (u.encrypt_seconds || 0)),
      encrypted: u.encryption === 'paillier',
      status: u.closed_at ? 'aggregated' : u.run_status === 'running' ? 'pending' : 'failed',
    })),
  };
}

module.exports = {
  start, stop, runFor, taskFor, submit, decline, sweep, startSweeper, overview, runDetail, labFederation, nodeRoster,
  // exported for tests
  parseStart, parsePublicKey, keyIdFromN, checkWeights, checkCipher, pooledMetrics, specShapes, closeRound,
};
