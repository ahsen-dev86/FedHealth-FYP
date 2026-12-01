#!/usr/bin/env node
// backend/scripts/create-reviewer-account.js
// ---------------------------------------------------------------------------
// Create (or renew) a time-limited reviewer login for supervisors and
// evaluators: a USERNAME + PASSWORD only, no MFA, so they can walk through
// every portal without installing an authenticator app.
//
// Safeguards (see init/013_reviewer_access.sql):
//   * it always expires (default 30 days); the database refuses an MFA-free
//     account without an expiry date, and an expired session stops working;
//   * the password is random (18 characters) and is written only to the
//     git-ignored run-results/reviewer-account.txt;
//   * every sign-in is audited as LOGIN_SUCCESS_REVIEWER_NO_MFA;
//   * administrators see it in the Admin Console marked "No MFA", and can
//     suspend it; ALLOW_REVIEWER_LOGIN=false turns all such accounts off.
// The role is administrator, so every portal is reachable.
//
//   node scripts/create-reviewer-account.js                      # supervisor, 30 days
//   node scripts/create-reviewer-account.js --username evaluator --days 7
//   node scripts/create-reviewer-account.js --reset               # new password + expiry
//   node scripts/create-reviewer-account.js --revoke              # expire it now
// ---------------------------------------------------------------------------
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Roles = require('../src/models/roles');
const password = require('../src/auth/password');
const { pool } = require('../src/db/pool');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
}
const username = arg('--username', 'supervisor');
const days = Number(arg('--days', '30'));
const reset = process.argv.includes('--reset');
const revoke = process.argv.includes('--revoke');
// One credentials file per reviewer, so creating another never overwrites the supervisor's.
const OUT = path.resolve(__dirname, '../../run-results',
  username === 'supervisor' ? 'reviewer-account.txt' : `reviewer-${username}.txt`);

// Readable random password: no look-alike characters, grouped for dictation.
function newPassword() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(18);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${chars.slice(0, 6)}-${chars.slice(6, 12)}-${chars.slice(12)}`;
}

async function main() {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,39}$/.test(username)) throw new Error('username: 3-40 letters, digits, . _ -');
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days must be a whole number from 1 to 90');
  const { rows: [existing] } = await pool.query('SELECT id, access_expires_at FROM users WHERE username = $1', [username]);

  if (revoke) {
    if (!existing) throw new Error(`no reviewer account "${username}"`);
    await pool.query('UPDATE users SET access_expires_at = now() WHERE id = $1', [existing.id]);
    console.log(`[reviewer] "${username}" expired now; it can no longer sign in`);
    return;
  }
  if (existing && !reset) {
    console.log(`[reviewer] "${username}" already exists (expires ${new Date(existing.access_expires_at).toISOString().slice(0, 10)}); `
      + 'pass --reset for a new password and expiry');
    return;
  }

  const pw = newPassword();
  const hash = await password.hash(pw);
  const expires = new Date(Date.now() + days * 86400000);
  if (existing) {
    await pool.query(
      `UPDATE users SET password_hash = $2, access_expires_at = $3, status = 'active', failed_login_attempts = 0,
              locked_until = NULL WHERE id = $1`, [existing.id, hash, expires]);
  } else {
    const role = await Roles.getByName('admin');
    await pool.query(
      `INSERT INTO users (email, username, full_name, role_id, organization, password_hash, status,
                          verification_status, mfa_exempt, access_expires_at)
       VALUES ($1, $2, $3, $4, 'Project review', $5, 'active', 'approved', TRUE, $6)`,
      [`${username.toLowerCase()}@reviewer.fedhealth.local`, username, 'Project reviewer (no MFA, time-limited)', role.id, hash, expires]);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, [
    'FedHealth reviewer login (git-ignored; share only with your supervisors).',
    '',
    `  Username:  ${username}`,
    `  Password:  ${pw}`,
    `  Expires:   ${expires.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    '',
    'Sign in on the FedHealth login page with the username (no email, no authenticator code).',
    'It is an administrator account, so every portal is reachable. Every sign-in is recorded in the audit log.',
    `Renew: node scripts/create-reviewer-account.js --username ${username} --reset`,
    `Revoke: node scripts/create-reviewer-account.js --username ${username} --revoke`,
    '',
  ].join('\n'));
  console.log(`[reviewer] "${username}" ${existing ? 'renewed' : 'created'}; expires ${expires.toISOString().slice(0, 10)}; credentials in ${path.relative(process.cwd(), OUT)}`);
}

main().catch((e) => { console.error(`[reviewer] ${e.message}`); process.exitCode = 1; }).finally(() => pool.end());
