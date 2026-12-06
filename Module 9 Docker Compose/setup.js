#!/usr/bin/env node
// One-shot database setup for the Docker stack (the "setup" service).
// The Docker equivalent of `tools/run-local.ps1 -Setup` / deploy/oracle/setup.sh:
//   always:          db-setup.js (role, database, migrations; idempotent)
//   on a fresh DB:   register the seed-42 model (active) and seed-52 backup,
//                    import the Colab FL runs and the Paillier run, seed the
//                    Help Portal sample data
//   always:          create-demo-users.js (keeps accounts whose credentials are
//                    already in run-results/demo-accounts.txt)
// All settings come from the container environment (docker-compose.yml).
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const BACKEND = '/app/Module 1-2 Merged Backend';
const RUNS = '/app/FYP_model_data_drive/FYP/four_class/four_class_v1';
const PAILLIER = '/app/docs/evidence/paillier_seed42_iid_r5';
const { Client } = require(path.join(BACKEND, 'node_modules/pg'));

function run(script, ...args) {
  console.log(`[setup] ${script} ${args.join(' ')}`.trim());
  execFileSync('node', [path.join('scripts', script), ...args], { cwd: BACKEND, stdio: 'inherit' });
}

async function modelCount() {
  const client = new Client({
    host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), database: process.env.PGDATABASE,
    user: process.env.PGUSER, password: process.env.PGPASSWORD,
  });
  await client.connect();
  try {
    const { rows: [r] } = await client.query('SELECT count(*)::int AS n FROM ml_models');
    return r.n;
  } finally {
    await client.end();
  }
}

async function main() {
  run('db-setup.js');
  if ((await modelCount()) === 0) {
    run('register-model.js');
    run('register-model.js', '--bundle', `${RUNS}/seed52/centralized/model`,
      '--metrics', `${RUNS}/final_test/seed52_centralized_metrics.json`, '--no-activate');
    run('import-fl-history.js', '--all', RUNS);
    if (fs.existsSync(path.join(PAILLIER, 'round_history.json'))) {
      run('import-fl-history.js', PAILLIER, '--scenario', 'iid',
        '--base-model', `${RUNS}/seed42/centralized/model`, '--completed-at', '2026-09-26T15:08:14+05:00');
    }
    run('seed-help-portal.js');
  } else {
    console.log('[setup] models already registered; skipping model/FL/sample-data import');
  }
  run('create-demo-users.js');
  console.log('[setup] done');
}

main().catch((e) => { console.error(`[setup] failed: ${e.message}`); process.exit(1); });
