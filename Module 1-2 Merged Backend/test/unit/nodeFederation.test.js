// Unit tests: federated training across lab nodes (services/nodeFederation.js)
// and the node's federated-training request bodies (validators/node.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../../src/services/nodeFederation');
const { flUpdateBody, flDeclineBody, heartbeatBody } = require('../../src/validators/node');

const SPEC = { input: 10, layers: [
  { units: 64, activation: 'relu', l2: 1e-4, dropout: 0.3 },
  { units: 32, activation: 'relu', l2: 1e-4, dropout: 0 },
  { units: 4, activation: 'softmax', l2: 0, dropout: 0 },
] };
const zeros = (shape) => (shape.length === 1 ? Array(shape[0]).fill(0) : Array.from({ length: shape[0] }, () => Array(shape[1]).fill(0)));
// A 1024-bit modulus (any 309-digit number works for the format checks here).
const N = '1'.repeat(309);

test('network shapes follow the spec (Keras kernel/bias order)', () => {
  assert.deepEqual(F.specShapes(SPEC), [[10, 64], [64], [64, 32], [32], [32, 4], [4]]);
});

test('plaintext updates: right shapes and finite numbers only', () => {
  const good = F.specShapes(SPEC).map(zeros);
  assert.doesNotThrow(() => F.checkWeights(SPEC, good));
  const nan = structuredClone(good); nan[5][0] = null;
  assert.throws(() => F.checkWeights(SPEC, nan), /finite/);
  assert.throws(() => F.checkWeights(SPEC, good.slice(0, 5)), /number of weight tensors/);
  const wide = structuredClone(good); wide[0][0].push(0);
  assert.throws(() => F.checkWeights(SPEC, wide), /10x64/);
});

test('Paillier updates: layout checked without decrypting', () => {
  const shapes = F.specShapes(SPEC);
  const n = 10 * 64 + 64 + 64 * 32 + 32 + 32 * 4 + 4;
  const cipher = (data, s = shapes) => JSON.stringify({ shapes: s, data });
  const ok = Array.from({ length: n }, () => ['12345', -14]);
  assert.doesNotThrow(() => F.checkCipher(SPEC, cipher(ok), N));
  assert.throws(() => F.checkCipher(SPEC, cipher(ok.slice(1)), N), /2916 values/);
  assert.throws(() => F.checkCipher(SPEC, cipher(ok, shapes.slice(1)), N), /layout/);
  assert.throws(() => F.checkCipher(SPEC, cipher([[0.5, 1], ...ok.slice(1)]), N), /malformed/);
  assert.throws(() => F.checkCipher(SPEC, cipher([['9'.repeat(700), 1], ...ok.slice(1)]), N), /malformed/); // larger than n^2
  assert.throws(() => F.checkCipher(SPEC, 'not json', N), /JSON/);
});

test('public key: accepted, fingerprinted; a private key is refused', () => {
  const k = F.parsePublicKey(JSON.stringify({ n: N }));
  assert.equal(k.n, N);
  assert.equal(k.keyId, F.keyIdFromN(N));
  assert.match(k.keyId, /^[0-9a-f]{16}$/);
  assert.ok(k.bits >= 1024);
  assert.throws(() => F.parsePublicKey(JSON.stringify({ n: N, p: '3', q: '5' })), /PRIVATE/);
  assert.throws(() => F.parsePublicKey('{"n": "12345"}'), /public key file/);
  assert.throws(() => F.parsePublicKey('{nope'), /not valid JSON/);
});

test('start settings: fixed choices and per-start defaults', () => {
  const lab = '29efc9aa-a0e7-4d04-902a-5e3e1f876e2f';
  const s = F.parseStart({ lab_ids: [lab, lab], rounds: 3, start: 'scratch' });
  assert.deepEqual(s.labIds, [lab]);
  assert.equal(s.local_epochs, 3);
  assert.equal(s.lr, 3e-3);
  assert.equal(F.parseStart({ lab_ids: [lab] }).start, 'deployed');
  assert.throws(() => F.parseStart({ lab_ids: [] }), /at least one lab/);
  assert.throws(() => F.parseStart({ lab_ids: [lab], rounds: 31 }), /rounds/);
  assert.throws(() => F.parseStart({ lab_ids: [lab], encryption: 'rsa' }), /encryption/);
  assert.throws(() => F.parseStart({ lab_ids: [lab], encryption: 'paillier' }), /public key/);
  assert.throws(() => F.parseStart({ lab_ids: ['x; DROP TABLE labs'] }), /Invalid lab id/);
});

test('pooled metrics: confusion matrices are summed before scoring', () => {
  const a = [[8, 2, 0, 0], [0, 10, 0, 0], [0, 0, 10, 0], [1, 0, 0, 9]];
  const b = [[10, 0, 0, 0], [3, 7, 0, 0], [0, 0, 10, 0], [0, 0, 0, 10]];
  const m = F.pooledMetrics([a, b]);
  assert.equal(m.rows, 80);
  assert.equal(m.accuracy, 74 / 80);
  assert.equal(m.sick_called_healthy, 4); // true sick, predicted healthy
  assert.equal(m.per_class_recall.anemia, 17 / 20);
  assert.equal(F.pooledMetrics([]), null);
});

test('node update bodies: counts and model updates only, nothing else', () => {
  const confusion = [[5, 0, 0, 0], [0, 5, 0, 0], [0, 0, 5, 0], [0, 0, 0, 5]];
  const base = {
    run_id: '00000000-0000-4000-8000-000000000001', round: 1, received_sha256: 'a'.repeat(64),
    preprocessor_sha256: 'b'.repeat(64), eval: { rows: 20, confusion, loss: 0.4 },
  };
  const fit = { train_rows: 20, returned_sha256: 'c'.repeat(64), weights: [], settings: { local_epochs: 1, lr: 1e-4, batch_size: 32, seed: 42 } };
  assert.ok(flUpdateBody.safeParse(base).success);
  assert.ok(flUpdateBody.safeParse({ ...base, fit }).success);
  assert.ok(!flUpdateBody.safeParse({ ...base, rows: [{ HGB: 9 }] }).success); // patient rows refused
  assert.ok(!flUpdateBody.safeParse({ ...base, fit: { ...fit, X: [[1]] } }).success);
  assert.ok(!flUpdateBody.safeParse({ ...base, eval: { ...base.eval, rows: 21 } }).success); // counts must add up
  assert.ok(!flUpdateBody.safeParse({ ...base, eval: { ...base.eval, confusion: confusion.slice(1) } }).success);
  assert.ok(!flUpdateBody.safeParse({ ...base, lab_id: 'other' }).success); // the lab comes from the key
  assert.ok(flDeclineBody.safeParse({ run_id: base.run_id, round: 1, reason: 'no key' }).success);
  assert.ok(!flDeclineBody.safeParse({ run_id: base.run_id, round: 1, reason: 'x'.repeat(201) }).success);
  // Heartbeats may carry the Paillier key fingerprint, never the key.
  const enc = { scheme: 'paillier', key_bits: 2048, key_loaded: true, key_id: 'ce91833c437ba4f3' };
  assert.ok(heartbeatBody.safeParse({ client_version: 'x', encryption: enc }).success);
  assert.ok(!heartbeatBody.safeParse({ client_version: 'x', encryption: { ...enc, p: '3' } }).success);
});
