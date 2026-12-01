#!/usr/bin/env node
// backend/scripts/cleanup-test-data.js
// ---------------------------------------------------------------------------
// Remove the throwaway accounts the automated tests create, and everything
// they created, so the Admin Console, surveillance map and confirmed-case
// dataset show only real and demo data.
//
// Removed: accounts whose email matches a test pattern
//   e2e-*@...            (scripts/e2e-*.js and the Playwright live tests)
//   doc-<digits>@example.com, tech-<digits>@example.com   (test/run_layer_tests.js)
// plus, for those accounts: their lab reports and predictions, alerts raised
// by those predictions, confirmed-case records they produced, and their proof
// documents. References to them elsewhere (acknowledged alerts, verified-by)
// are cleared. Never removed: the demo accounts in run-results/demo-accounts.txt
// (they never match the patterns; the script also refuses if one would) and
// the audit log, which is append-only by design.
//
// Runs as the PostgreSQL superuser (the app role cannot delete), in one
// transaction. Without --apply it performs every step and rolls back, so the
// counts it prints are exactly what --apply would do. Back up first:
//   pg_dump -Fc -f run-results/db-backups/<name>.dump fedhealth
//
//   node scripts/cleanup-test-data.js            # dry run
//   node scripts/cleanup-test-data.js --apply
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { Client } = require('pg');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const apply = process.argv.includes('--apply');
const TEST_EMAIL = String.raw`^(e2e-[^@]+@.+|doc-\d+@example\.com|tech-\d+@example\.com)$`;
const DEMO_FILE = path.resolve(__dirname, '../../run-results/demo-accounts.txt');

function demoEmails() {
  if (!fs.existsSync(DEMO_FILE)) return [];
  return fs.readFileSync(DEMO_FILE, 'utf8').split(/\r?\n/)
    .map((l) => l.match(/^\w+\s+(\S+@\S+)\s+password:/)).filter(Boolean).map((m) => m[1].toLowerCase());
}

async function main() {
  if (!process.env.PG_SUPERUSER_PASSWORD) throw new Error('PG_SUPERUSER_PASSWORD is not set in the repository-root .env');
  const db = new Client({
    host: process.env.PGHOST || 'localhost', port: parseInt(process.env.PGPORT || '5432', 10),
    database: process.env.PGDATABASE || 'fedhealth',
    user: process.env.PG_SUPERUSER || 'postgres', password: process.env.PG_SUPERUSER_PASSWORD,
  });
  await db.connect();
  const counts = {};
  const run = async (label, sql, params) => { counts[label] = (await db.query(sql, params)).rowCount; };
  try {
    await db.query('BEGIN');
    await db.query(`CREATE TEMP TABLE t_users ON COMMIT DROP AS SELECT id, email FROM users WHERE email ~* $1`, [TEST_EMAIL]);
    const { rows: picked } = await db.query('SELECT email FROM t_users ORDER BY email');
    const protectedHit = picked.filter((u) => demoEmails().includes(String(u.email).toLowerCase()));
    if (protectedHit.length) throw new Error(`refusing: demo accounts matched the test pattern: ${protectedHit.map((u) => u.email).join(', ')}`);

    await db.query(`CREATE TEMP TABLE t_reports ON COMMIT DROP AS SELECT id FROM lab_reports WHERE created_by IN (SELECT id FROM t_users)`);
    await db.query(`CREATE TEMP TABLE t_preds ON COMMIT DROP AS SELECT id FROM predictions WHERE lab_report_id IN (SELECT id FROM t_reports)`);

    await run('alerts raised by test predictions', `DELETE FROM alerts WHERE prediction_id IN (SELECT id FROM t_preds)`);
    await run('confirmed-case records from tests', `DELETE FROM confirmed_cases
      WHERE prediction_id IN (SELECT id FROM t_preds) OR confirmed_by IN (SELECT id FROM t_users)`);
    await run('other diagnoses confirmed by test accounts (cleared)', `UPDATE predictions SET confirmed_by = NULL, confirmed_condition = NULL,
      confirmed_at = NULL WHERE confirmed_by IN (SELECT id FROM t_users) AND id NOT IN (SELECT id FROM t_preds)`);
    await run('alert acknowledgements by test accounts (cleared)', `UPDATE alerts SET acknowledged_by = NULL WHERE acknowledged_by IN (SELECT id FROM t_users)`);
    await run('"verified by" references to test accounts (cleared)', `UPDATE users SET verified_by = NULL WHERE verified_by IN (SELECT id FROM t_users)`);
    await run('test lab reports (with their predictions)', `DELETE FROM lab_reports WHERE id IN (SELECT id FROM t_reports)`);
    await run('test accounts (with their proofs)', `DELETE FROM users WHERE id IN (SELECT id FROM t_users)`);

    const { rows: [left] } = await db.query(`SELECT (SELECT count(*) FROM users)::int AS users,
      (SELECT count(*) FROM lab_reports)::int AS reports, (SELECT count(*) FROM predictions)::int AS predictions,
      (SELECT count(*) FROM confirmed_cases WHERE is_active)::int AS dataset`);
    await db.query(apply ? 'COMMIT' : 'ROLLBACK');

    console.log(`[cleanup-test-data] ${apply ? 'APPLIED' : 'dry run (rolled back)'}`);
    for (const [k, v] of Object.entries(counts)) console.log(`  ${String(v).padStart(5)}  ${k}`);
    console.log(`  remaining: ${left.users} accounts, ${left.reports} reports, ${left.predictions} predictions, ${left.dataset} dataset records`);
    if (!apply) console.log('[cleanup-test-data] nothing was changed; pass --apply to remove them');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await db.end();
  }
}

main().catch((e) => { console.error(`[cleanup-test-data] ${e.message}`); process.exit(1); });
