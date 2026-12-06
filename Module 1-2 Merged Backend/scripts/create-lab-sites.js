#!/usr/bin/env node
// backend/scripts/create-lab-sites.js
// ---------------------------------------------------------------------------
// Set up the three partner labs that run a FedHealth lab node (Module 11):
//   Citi Lab, IDC (Islamabad Diagnostic Centre) and Chughtai Lab.
// For each lab it creates (or finds)
//   * the lab (a reporting site on the map and in the admin console),
//   * one lab-technician login linked to that lab, so a technician who signs in
//     sees only that lab's node dashboard (the role's own-lab rule); the admin
//     account already sees every lab,
//   * the lab's node key (the secret the lab's Docker node reports with).
// Everything secret is written only to the git-ignored run-results folder:
//   run-results/lab-sites.txt   readable: logins, authenticator keys, node keys
//   run-results/lab-sites.json  the same, for tools/make-lab-kits.ps1
//
// The e-mail addresses are placeholders: FedHealth sends no e-mail, so they are
// only login names. Use --domain to change the part after "@".
//
//   node scripts/create-lab-sites.js                 # create what is missing, keep the rest
//   node scripts/create-lab-sites.js --api-url https://130-210-106-228.sslip.io
//   node scripts/create-lab-sites.js --reset         # new passwords + authenticator keys
//   node scripts/create-lab-sites.js --rotate-keys   # new node keys (old ones stop working)
// ---------------------------------------------------------------------------
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const speakeasy = require('speakeasy');
const Roles = require('../src/models/roles');
const Users = require('../src/models/users');
const Labs = require('../src/models/labs');
const LabNodes = require('../src/models/labNodes');
const password = require('../src/auth/password');
const { pool } = require('../src/db/pool');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
}
const reset = process.argv.includes('--reset');
const rotateKeys = process.argv.includes('--rotate-keys');
const domain = arg('--domain', 'fedhealth.example');
const apiUrl = arg('--api-url', process.env.PUBLIC_API_URL || 'https://130-210-106-228.sslip.io').replace(/\/+$/, '');

const SITES = [
  { slug: 'citi-lab', name: 'Citi Lab', limsType: null, district: 'Karachi', province: 'Sindh', latitude: 24.8607, longitude: 67.0011,
    emailUser: 'citilab.tech', fullName: 'Citi Lab technician' },
  { slug: 'idc', name: 'IDC (Islamabad Diagnostic Centre)', limsType: null, district: 'Islamabad', province: 'Islamabad', latitude: 33.6844, longitude: 73.0479,
    emailUser: 'idc.tech', fullName: 'IDC technician' },
  { slug: 'chughtai-lab', name: 'Chughtai Lab', limsType: null, district: 'Lahore', province: 'Punjab', latitude: 31.5204, longitude: 74.3587,
    emailUser: 'chughtai.tech', fullName: 'Chughtai Lab technician' },
];

const OUT_DIR = path.resolve(__dirname, '../../run-results');
const OUT_JSON = path.join(OUT_DIR, 'lab-sites.json');
const OUT_TXT = path.join(OUT_DIR, 'lab-sites.txt');

function readSaved() {
  try { return JSON.parse(fs.readFileSync(OUT_JSON, 'utf8')); } catch { return {}; }
}

async function main() {
  const saved = readSaved();
  const role = await Roles.getByName('lab_tech');
  if (!role) throw new Error('role lab_tech not found (run db:setup)');
  const result = {};

  for (const s of SITES) {
    const email = `${s.emailUser}@${domain}`;
    const prev = saved[s.slug] || {};

    let lab = (await Labs.listAll()).find((l) => l.name === s.name);
    if (!lab) {
      lab = await Labs.create({ name: s.name, district: s.district, province: s.province,
        latitude: s.latitude, longitude: s.longitude, limsType: s.limsType });
      console.log(`${s.slug}: lab "${s.name}" created`);
    }

    let user = await Users.findByEmail(email);
    let pw = prev.password;
    let mfaKey = prev.mfa_key;
    if (user && user.lab_id && user.lab_id !== lab.id) throw new Error(`${email} is linked to a different lab`);
    if (!user || reset || !pw || !mfaKey) {
      if (user && !reset && (!pw || !mfaKey)) {
        throw new Error(`${email} exists but its credentials are not in ${path.basename(OUT_JSON)}; rerun with --reset`);
      }
      pw = `Lab-${crypto.randomBytes(9).toString('base64url')}`;
      mfaKey = speakeasy.generateSecret({ length: 20 }).base32;
      const hash = await password.hash(pw);
      if (!user) {
        user = await Users.create({ email, fullName: s.fullName, roleId: role.id, organization: s.name, labId: lab.id, passwordHash: hash });
      } else {
        await Users.setPasswordHash(user.id, hash);
      }
      await Users.setMfaSecret(user.id, mfaKey);
      await Users.confirmMfa(user.id);
      await Users.setStatus(user.id, 'active');
      await Users.resetFailedLogins(user.id);
      console.log(`${s.slug}: login ${email} ${reset ? 'reset' : 'created'}`);
    } else {
      console.log(`${s.slug}: login ${email} already set up`);
    }

    let nodeKey = prev.node_key;
    const active = await LabNodes.activeKey(lab.id);
    if (!active || !nodeKey || rotateKeys) {
      nodeKey = (await LabNodes.issueKey(lab.id, user.id)).key;
      console.log(`${s.slug}: node key ${rotateKeys && active ? 'rotated' : 'issued'}`);
    } else {
      console.log(`${s.slug}: node key already issued`);
    }
    result[s.slug] = { lab_id: lab.id, lab_name: s.name, email, password: pw, mfa_key: mfaKey, node_key: nodeKey };
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify({ _api_url: apiUrl, ...result }, null, 2), { mode: 0o600 });
  fs.writeFileSync(OUT_TXT, [
    'FedHealth lab sites (git-ignored; hand each lab only its own block, privately).',
    '',
    `Portal login: https://fedhealth.vercel.app   (email + password, then the 6-digit code)`,
    `Node address (FEDHEALTH_URL): ${apiUrl}`,
    'Authenticator: add the "authenticator key" as a manual-entry key in Google/Microsoft Authenticator.',
    '',
    ...SITES.flatMap((s) => {
      const r = result[s.slug];
      return [
        `== ${r.lab_name} ==`,
        `  Email:              ${r.email}`,
        `  Password:           ${r.password}`,
        `  Authenticator key:  ${r.mfa_key}`,
        `  Node key:           ${r.node_key}`,
        '',
      ];
    }),
    'A technician sees only their own lab; administrators see every lab.',
    'Rotate a node key (the old one stops working): node scripts/create-lab-sites.js --rotate-keys',
    '',
  ].join('\n'), { mode: 0o600 });
  console.log(`credentials written to ${path.relative(path.resolve(__dirname, '../..'), OUT_TXT)}`);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
