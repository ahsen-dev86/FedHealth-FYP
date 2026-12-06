// Unit tests: lab node keys, node request validation, live Lab Node telemetry.
const test = require('node:test');
const assert = require('node:assert/strict');
const { liveLabTelemetry, nodeState } = require('../../src/services/labTelemetry');
const { heartbeatBody, summaryBody, eventsBody } = require('../../src/validators/node');
const { KEY_RE, newKey, hashKey } = require('../../src/models/labNodes');
const { CLASSES } = require('../../src/contract');

const NOW = Date.parse('2026-12-05T12:10:00Z');
const MIN = 60000;
const SLOT = 30 * MIN;
const slotAt = (msAgo) => new Date(Math.floor((NOW - msAgo) / SLOT) * SLOT).toISOString();

function inputs(overrides = {}) {
  return {
    status: {
      first_seen_at: new Date(NOW - 3 * 3600000).toISOString(),
      last_heartbeat_at: new Date(NOW - 20000).toISOString(),
      node_started_at: new Date(NOW - 3 * 3600000).toISOString(),
      client_version: 'fedhealth-lab-node 1.0.0',
      encryption: { scheme: 'none', key_bits: null, key_loaded: false },
      transport: 'HTTP',
    },
    slots: [0, SLOT, 2 * SLOT, 3 * SLOT, 4 * SLOT, 5 * SLOT, 6 * SLOT].map((ago) => ({ slot_start: slotAt(ago), beats: 60 })),
    summary: {
      received_at: new Date(NOW - 5 * MIN).toISOString(),
      summary: {
        files: 1, rows_total: 120, rows_accepted: 114,
        flagged: [{ reason: 'Value outside plausible range', count: 4 }, { reason: 'Missing or unknown label', count: 2 }],
        by_label: [{ condition: 'healthy', count: 50 }, { condition: 'anemia', count: 40 }, { condition: 'leukemia', count: 24 }],
      },
    },
    events: [{ at: new Date(NOW - MIN).toISOString(), level: 'info', message: 'Scanned 1 file' }],
    reports: [
      { day: '2026-12-05', source: 'manual', n: 3, last_at: new Date(NOW - 10 * MIN).toISOString() },
      { day: '2026-12-01', source: 'ocr', n: 2, last_at: '2026-12-01T09:00:00Z' },
      { day: '2026-09-01', source: 'manual', n: 7, last_at: '2026-09-01T09:00:00Z' }, // outside 30 days
    ],
    conditions: [{ condition: 'anemia', n: 4 }, { condition: 'healthy', n: 1 }],
    ...overrides,
  };
}

test('node keys: format, prefix, hash', () => {
  const k = newKey();
  assert.match(k.key, KEY_RE);
  assert.equal(k.prefix, k.key.slice(0, 12));
  assert.match(k.prefix, /^fhn_[A-Za-z0-9_-]{8}$/); // matches the DB CHECK in 014
  assert.equal(k.hash, hashKey(k.key));
  assert.notEqual(newKey().key, k.key);
});

test('node state follows the time since the last heartbeat', () => {
  assert.equal(nodeState(NOW - 30000, NOW), 'online');
  assert.equal(nodeState(NOW - 5 * MIN, NOW), 'degraded');
  assert.equal(nodeState(NOW - 20 * MIN, NOW), 'offline');
});

test('live telemetry: same shape as the sample, built from node reports', () => {
  const t = liveLabTelemetry(inputs(), { now: NOW });
  assert.equal(t.source, 'live');
  assert.equal(t.node.status, 'online');
  assert.equal(t.node.heartbeats_24h.length, 48);
  assert.equal(t.node.heartbeats_24h.filter((s) => s.up).length, 7);
  assert.equal(t.node.heartbeats_24h.at(-1).up, true);
  // Slots before the first check-in (3 h ago) are unknown, not "down".
  assert.equal(t.node.heartbeats_24h[0].up, null);
  assert.equal(t.node.heartbeats_24h.filter((s) => s.up === false).length, 0);
  assert.equal(t.node.uptime_30d_pct, 100); // every slot since the first check-in has a heartbeat
  assert.equal(t.node.encryption.transport, 'HTTP (not encrypted)');
  assert.equal(t.data.by_day.length, 30);
  assert.equal(t.data.reports_total, 12);
  assert.equal(t.data.reports_30d, 5);
  assert.equal(t.data.reports_24h, 3);
  assert.deepEqual(t.data.by_source, [{ source: 'lims', count: 0 }, { source: 'manual', count: 3 }, { source: 'ocr', count: 2 }]);
  assert.deepEqual(t.data.by_condition.map((c) => c.condition), CLASSES);
  assert.equal(t.data.quality.accepted_pct, 95);
  assert.equal(t.federation.local_train_rows, 114);
  assert.equal(t.federation.rounds_participated, 0);
  assert.deepEqual(t.federation.recent_rounds, []);
  assert.equal(t.events[0].message, 'Scanned 1 file');
});

test('live telemetry: offline node, missed slots and no summary yet', () => {
  const t = liveLabTelemetry(inputs({
    status: { ...inputs().status, last_heartbeat_at: new Date(NOW - 2 * 3600000).toISOString() },
    slots: [{ slot_start: slotAt(4 * SLOT), beats: 60 }, { slot_start: slotAt(5 * SLOT), beats: 60 }],
    summary: null,
  }), { now: NOW });
  assert.equal(t.node.status, 'offline');
  assert.equal(t.node.container_state, 'unreachable');
  assert.ok(t.node.uptime_30d_pct < 50);
  assert.equal(t.data.quality.rows_total, 0);
  assert.equal(t.federation.local_train_rows, 0);
  assert.equal(t.events[0].level, 'error');
});

test('node bodies: aggregates accepted, anything else refused', () => {
  assert.ok(heartbeatBody.safeParse({ client_version: 'x 1.0', started_at: '2026-12-05T10:00:00Z',
    encryption: { scheme: 'none', key_bits: null, key_loaded: false } }).success);
  assert.ok(!heartbeatBody.safeParse({ client_version: 'x', lab_id: 'someone-else' }).success); // no lab from the body

  const summary = { files: 1, rows_total: 10, rows_accepted: 9, flagged: [{ reason: 'x', count: 1 }], by_label: [{ condition: 'anemia', count: 9 }] };
  assert.ok(summaryBody.safeParse(summary).success);
  assert.ok(!summaryBody.safeParse({ ...summary, rows: [{ HGB: 9 }] }).success); // patient rows refused
  assert.ok(!summaryBody.safeParse({ ...summary, rows_accepted: 11 }).success);
  assert.ok(!summaryBody.safeParse({ ...summary, by_label: [{ condition: 'iron_deficiency', count: 1 }] }).success);

  assert.ok(eventsBody.safeParse({ events: [{ level: 'warn', message: 'Data folder is empty' }] }).success);
  assert.ok(!eventsBody.safeParse({ events: [] }).success);
  assert.ok(!eventsBody.safeParse({ events: [{ level: 'debug', message: 'x' }] }).success);
});
