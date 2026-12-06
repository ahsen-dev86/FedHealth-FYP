// backend/src/validators/node.js
// Request bodies a lab node may send (routes/node.js). All strict: an unknown
// field is refused, so nothing but these aggregates can arrive from a node.
const { z } = require('zod');
const { CLASSES } = require('../contract');

const heartbeatBody = z.object({
  client_version: z.string().trim().min(1).max(80),
  started_at: z.string().datetime({ offset: true }).optional(),
  encryption: z.object({
    scheme: z.enum(['none', 'paillier']),
    key_bits: z.number().int().min(512).max(8192).nullable().optional(),
    key_loaded: z.boolean(),
    // First 16 hex characters of SHA-256 of the Paillier modulus: shows which
    // federation key the node holds, without revealing anything secret.
    key_id: z.string().regex(/^[0-9a-f]{16}$/).nullable().optional(),
  }).strict().optional(),
}).strict();

const count = z.number().int().min(0).max(100_000_000);
const summaryBody = z.object({
  files: count.max(100_000),
  rows_total: count,
  rows_accepted: count,
  flagged: z.array(z.object({ reason: z.string().trim().min(1).max(120), count }).strict()).max(20),
  by_label: z.array(z.object({ condition: z.enum(CLASSES), count }).strict()).max(CLASSES.length),
}).strict().refine((s) => s.rows_accepted <= s.rows_total, { message: 'rows_accepted cannot exceed rows_total' });

const eventsBody = z.object({
  events: z.array(z.object({
    at: z.string().datetime({ offset: true }).optional(),
    level: z.enum(['info', 'warn', 'error']),
    message: z.string().trim().min(1).max(300),
  }).strict()).min(1).max(20),
}).strict();

// --- federated training (routes/node.js /fl/*, services/nodeFederation.js) ---
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const seconds = z.number().min(0).max(86_400).nullable().optional();
// The network the node received, scored on its own rows: an integer confusion
// matrix (true class x predicted class). Counts only.
const evalReport = z.object({
  rows: z.number().int().min(1).max(100_000_000),
  confusion: z.array(z.array(z.number().int().min(0)).length(CLASSES.length)).length(CLASSES.length),
  loss: z.number().finite().nullable().optional(),
}).strict().refine((e) => e.confusion.flat().reduce((a, b) => a + b, 0) === e.rows,
  { message: 'confusion matrix must add up to rows' });

const flUpdateBody = z.object({
  run_id: z.string().uuid(),
  round: z.number().int().min(1).max(31),
  received_sha256: sha,
  preprocessor_sha256: sha,
  eval: evalReport,
  // Absent in the final evaluation round. Weights (plaintext runs) or ciphertext
  // (Paillier runs) are checked against the run's network in the service.
  fit: z.object({
    train_rows: z.number().int().min(1).max(100_000_000),
    returned_sha256: sha.optional(),
    weights: z.array(z.any()).max(16).optional(),
    cipher: z.string().max(14_000_000).optional(),
    settings: z.object({
      local_epochs: z.number().int(), lr: z.number(), batch_size: z.number().int(), seed: z.number().int(),
    }).strict(),
    train_seconds: seconds,
    encrypt_seconds: seconds,
  }).strict().optional(),
}).strict();

const flDeclineBody = z.object({
  run_id: z.string().uuid(),
  round: z.number().int().min(1).max(31),
  reason: z.string().trim().min(1).max(200),
}).strict();

module.exports = { heartbeatBody, summaryBody, eventsBody, flUpdateBody, flDeclineBody };
