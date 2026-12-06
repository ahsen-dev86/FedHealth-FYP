# FedHealth — how the live deployment works

This guide explains how FedHealth runs on the internet, why it is built this way,
and how to update, check, back up and rebuild it. It is written for the whole
group: you do not need to have set it up to follow it.

**Live app:** <https://fedhealth.vercel.app>
**Backend API:** `https://130-210-106-228.sslip.io`
**Monthly cost:** US$0 (everything runs on free tiers)

> For running FedHealth on a laptop for development, see [RUN_GUIDE.md](RUN_GUIDE.md).
> Nothing in this guide changes how the local setup works.

---

## Contents

1. [The big picture](#1-the-big-picture)
2. [What a request goes through](#2-what-a-request-goes-through)
3. [The frontend on Vercel](#3-the-frontend-on-vercel)
4. [The backend server on Oracle Cloud](#4-the-backend-server-on-oracle-cloud)
5. [HTTPS without buying a domain](#5-https-without-buying-a-domain)
6. [Security measures](#6-security-measures)
7. [Accounts and data on the server](#7-accounts-and-data-on-the-server)
8. [Daily backups](#8-daily-backups)
9. [Everyday tasks: update, check, restart, logs](#9-everyday-tasks)
10. [Getting SSH access to the server](#10-getting-ssh-access-to-the-server)
11. [Disaster recovery: rebuilding from nothing](#11-disaster-recovery-rebuilding-from-nothing)
12. [How the free server was obtained (the GitHub retry job)](#12-how-the-free-server-was-obtained)
13. [Cost and free-tier rules](#13-cost-and-free-tier-rules)
14. [Where every secret lives](#14-where-every-secret-lives)
15. [Troubleshooting](#15-troubleshooting)
16. [Problems we hit while deploying, and their fixes](#16-problems-we-hit-while-deploying)
17. [Files that make up the deployment](#17-files-that-make-up-the-deployment)
18. [Limitations and possible next steps](#18-limitations-and-possible-next-steps)

---

## 1. The big picture

FedHealth is split across two free hosting services:

| Part | Where it runs | What it is |
|---|---|---|
| **Website** (React, `frontend/`) | **Vercel** (free Hobby plan) | Static HTML/JS/CSS files served from Vercel's global network |
| **Everything else** | **One Oracle Cloud server** (Always Free) | Backend API, both ML models, speech-to-text, PostgreSQL database |

```mermaid
flowchart LR
    U["Browser / phone<br/>(doctor, NIH, lab, NGO, admin)"]
    subgraph Vercel["Vercel (free)"]
        W["fedhealth.vercel.app<br/>React build (static files)"]
    end
    subgraph Oracle["Oracle Cloud, Mumbai — 1 ARM VM (Always Free)<br/>4 CPU · 24 GB RAM · 100 GB disk · Ubuntu 24.04"]
        C["Caddy :443<br/>HTTPS + Let's Encrypt"]
        B["Backend (Express) :4000"]
        I1["Inference primary :8000<br/>seed-42 model (+ seed-52 in process)"]
        I2["Inference backup :8001<br/>seed-52 replica"]
        S["Speech (Whisper) :8002"]
        P[("PostgreSQL 18 + PostGIS :5432")]
        BK["Nightly backup timer"]
    end
    U -- "1. loads the page" --> W
    U -- "2. API calls (HTTPS)" --> C
    C --> B
    B --> I1
    B -. "if primary fails" .-> I2
    B --> S
    B --> P
    BK --> P
```

**Why this split?**

- Vercel is excellent and free for a **static website**, but it cannot run our
  Python models (TensorFlow + XGBoost), Whisper or a database: its free tier only
  runs short-lived functions.
- Oracle's **Always Free** tier gives a real Linux server with 4 CPUs and 24 GB
  of memory at no cost, permanently. That is enough for every backend piece
  together (they use about 2 GB of memory at rest).
- Other free options were checked and rejected: Hugging Face Spaces now need a
  paid plan for Docker; Render's free tier has 512 MB of memory and sleeps;
  Azure for Students gives credit that runs out.

**No Docker on the server.** The services run directly on Ubuntu under
`systemd` (Linux's service manager), the same way `tools/run-local.ps1` runs them
on a laptop. Docker (Module 9) is still being prepared separately; the live
deployment does not depend on it.

---

## 2. What a request goes through

Example: a doctor presses **Predict** on the live site.

```mermaid
sequenceDiagram
    participant D as Doctor's browser
    participant V as Vercel
    participant C as Caddy (server)
    participant B as Backend :4000
    participant I as Inference :8000
    participant DB as PostgreSQL
    D->>V: GET fedhealth.vercel.app (page, JS, CSS)
    V-->>D: static files (VITE_API_URL is baked in)
    D->>C: POST https://130-210-106-228.sslip.io/predict (JWT in header)
    C->>B: forwards to 127.0.0.1:4000
    B->>B: checks JWT, role permission, CORS origin, rate limit
    B->>I: POST /infer (X-API-Key) with the CBC values
    I-->>B: scores, top condition, Shapley explanation
    B->>DB: saves report + prediction, writes audit log
    B-->>C: JSON result (+ recommendations)
    C-->>D: HTTPS response
```

Points worth knowing:

- The browser talks to **two addresses**: Vercel for the page, and the Oracle
  server for data. That is why the backend has a **CORS allow-list** containing
  `https://fedhealth.vercel.app` (see [Security](#6-security-measures)).
- Only **Caddy** (ports 80/443) is reachable from the internet. The backend,
  models, speech service and database listen on `127.0.0.1` only, so they
  cannot be reached from outside even if someone knows the port.
- If the primary model fails or times out, the backend's circuit breaker sends
  requests to the backup replica on `:8001` (task 3, "no single point of
  failure"). The result screen then says it was served by the backup model.

---

## 3. The frontend on Vercel

**Project:** `fedhealth` in the Vercel team **FedHealth** (Hobby plan), linked
to this GitHub repository.

| Setting | Value | Why |
|---|---|---|
| Root directory | `frontend` | The React app lives there |
| Framework preset | Vite | Set by `frontend/vercel.json` |
| Install / build | `npm ci` / `npm run build` | Reproducible install from `package-lock.json` |
| Output | `dist` | Vite's build folder |
| Production branch | `main` | |

**Environment variables** (Vercel → project → Settings → Environment Variables):

| Name | Value | Meaning |
|---|---|---|
| `VITE_API_URL` | `https://130-210-106-228.sslip.io` | Where the website sends API calls |
| `VITE_USE_MOCK` | *(deleted)* | When it was `true`, the site used fake demo data. It is removed so the real backend is used |

> `VITE_*` values are **baked into the JavaScript at build time**. After changing
> one you must **redeploy** (Deployments → ⋯ → Redeploy, or push any commit to
> `main`) or the live site keeps the old value. They are visible to anyone who
> opens the site's JS, so never put a secret in a `VITE_` variable.

**`frontend/vercel.json`** adds:

- a **single-page-app fallback**: every path such as `/login` or `/app` serves
  `index.html`, so links and page refreshes work (React Router then shows the
  right page);
- **long caching** for the hashed files in `/assets/` (their names change on every
  build, so caching them for a year is safe);
- **security headers**: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`
  (the site cannot be put inside another site's frame), a strict referrer policy,
  and a permissions policy that allows the **microphone** (voice symptom input)
  but blocks the camera and location.

**How the website updates:** every push or merge to `main` makes Vercel rebuild
and publish automatically within about a minute. Pull requests get their own
preview link from Vercel. (Preview builds do **not** have `VITE_API_URL` set, so
they cannot reach the backend; use them only to check layout.)

---

## 4. The backend server on Oracle Cloud

### 4.1 The machine

| | |
|---|---|
| Provider / region | Oracle Cloud Infrastructure, **India West (Mumbai)** — the closest region to Pakistan (there is no Pakistan region). The home region of an Oracle account can never change. |
| Shape | `VM.Standard.A1.Flex` (Ampere **ARM**, `aarch64`), **4 OCPU, 24 GB RAM** |
| Disk | 100 GB boot volume |
| OS | Canonical Ubuntu 24.04 LTS |
| Public IP | `130.210.106.228` |
| Instance name | `fedhealth-server` |
| Network | VCN `fedhealth-vcn`, public subnet `fedhealth-subnet`, internet gateway; the security list admits only TCP 22 (SSH), 80 and 443 |

### 4.2 Software installed

| Software | Version | Source |
|---|---|---|
| PostgreSQL + PostGIS | 18 + PostGIS 3 | PostgreSQL's official apt repository (same major version as our laptops, so database dumps move between them) |
| Node.js | 22 | NodeSource |
| Python | 3.12 | Ubuntu |
| TensorFlow, XGBoost, Flower, Paillier (`phe`) … | from `requirements-test.txt` | pip, in `/opt/fedhealth/.venv` |
| faster-whisper (speech) | from `requirements-speech.txt` | pip, in a **separate** `/opt/fedhealth/.venv-speech` (kept apart so its libraries cannot clash with TensorFlow) |
| Tesseract OCR | Ubuntu package | for reading CBC report photos |
| Caddy | 2.x | Caddy's apt repository |

### 4.3 Folder layout

```
/opt/fedhealth/                      ← this git repository (branch main), owned by user "fedhealth"
├── .env                             ← PostgreSQL superuser password (generated; mode 600)
├── .venv/                           ← Python for the models and the federation demo
├── .venv-speech/                    ← Python for Whisper
├── Module 1-2 Merged Backend/.env   ← backend secrets (generated; mode 600)
└── run-results/                     ← logs and federation-demo replays (not in git)
/etc/systemd/system/fedhealth-*.service, fedhealth-backup.timer
/etc/caddy/Caddyfile
/var/backups/fedhealth/              ← nightly database dumps
/var/lib/fedhealth/hf/               ← downloaded Whisper model
```

The services run as a dedicated system user **`fedhealth`** that has no login
shell, not as `root` or `ubuntu`.

### 4.4 The services

| systemd unit | Port (localhost only) | What it runs | Memory at rest |
|---|---|---|---|
| `fedhealth-inference` | 8000 | `Module 6 Domain API/app.py` with the **seed-42** model; also keeps the **seed-52** model loaded in-process as an instant fallback | ~300 MB |
| `fedhealth-inference-backup` | 8001 | Same program, **seed-52** model only (separate process: survives a crash of the primary) | ~300 MB |
| `fedhealth-speech` | 8002 | `Module 6 Domain API/speech_service.py` (Whisper *small*, CPU, int8; English, Urdu, mixed) | ~1.2 GB |
| `fedhealth-backend` | 4000 | `Module 1-2 Merged Backend/src/bootstrap.js` (Express API) | ~75 MB |
| `caddy` | **80, 443 (public)** | HTTPS reverse proxy → `127.0.0.1:4000` | small |
| `postgresql` | 5432 | the `fedhealth` database | |
| `fedhealth-backup.timer` | — | nightly database dump ([section 8](#8-daily-backups)) | |

Every unit is `enabled` (starts at boot) and has `Restart=always`, so a crashed
service comes back within 5 seconds and a reboot brings everything back on its
own. The model services take **1–2 minutes** after a start to load TensorFlow;
during that time the backend answers but `/health/inference` reports them down.

Hardening on each unit: `NoNewPrivileges`, `ProtectSystem=full`, `PrivateTmp`.

### 4.5 Backend settings that differ from a laptop

The server's backend `.env` is generated by `setup.sh` with fresh random secrets.
The notable values:

| Setting | Server value | Why |
|---|---|---|
| `NODE_ENV` | `production` | The app refuses to start with a weak `JWT_SECRET` in production |
| `CORS_ORIGINS` | `https://fedhealth.vercel.app` | Only our website may call the API from a browser |
| `TRUST_PROXY` | `loopback` | Caddy (on the same machine) passes the real client IP, so rate limits apply per visitor |
| `REQUIRE_PROOF_APPROVAL` | `true` | New sign-ups stay locked until an admin approves their proof document |
| `FEDERATION_DEMO` | `on` | The federated-learning **demonstration** in Model Health (it never changes the real model) |
| `PATIENT_REF_HMAC_KEY` | copied from the original laptop | Must match the key used when existing patient references were created, otherwise old records cannot be looked up |
| `INFERENCE_URL` / `INFERENCE_FALLBACK_URL` / `SPEECH_URL` | `127.0.0.1:8000` / `:8001` / `:8002` | Services on the same machine |

---

## 5. HTTPS without buying a domain

Browsers block an `https://` website (Vercel) from calling an `http://` API
("mixed content"), so the backend **must** have HTTPS, which needs a domain name
for a certificate. Instead of buying one we use **sslip.io**, a free public DNS
service where the name *is* the IP address:

```
130-210-106-228.sslip.io   →  resolves to  130.210.106.228
```

**Caddy** requests a free **Let's Encrypt** certificate for that name
automatically on first start and renews it before it expires (every ~60 days),
with no action needed from us. The whole Caddy configuration is:

```
130-210-106-228.sslip.io {
	encode gzip
	request_body {
		max_size 12MB
	}
	reverse_proxy 127.0.0.1:4000
	header {
		Strict-Transport-Security "max-age=31536000"
		-Server
	}
}
```

(`max_size 12MB` lets proof documents of up to 5 MB and voice recordings
through; `-Server` hides the server software name.)

If the server's IP ever changes (new server), the name changes with it: rerun
`setup.sh` (it works the name out from the new IP) and update `VITE_API_URL` on
Vercel. If we ever buy a real domain, put it in `API_HOST` when running
`setup.sh` and point its DNS A-record at the server.

---

## 6. Security measures

Everything the app already does locally (bcrypt passwords, mandatory TOTP MFA,
role-based permissions, append-only audit log, pseudonymised patient IDs,
proof-of-identity sign-up, rate limits) applies on the server too. In addition:

- **Network:** only ports 22, 80 and 443 are open, both in Oracle's security
  list and in the server's own firewall (`iptables`, saved with
  `netfilter-persistent`). Oracle's Ubuntu images block everything except SSH by
  default; `setup.sh` adds 80/443.
- **Internal services** listen on `127.0.0.1` only.
- **SSH** accepts keys only (no passwords). See [section 10](#10-getting-ssh-access-to-the-server).
- **Model-service API key:** the backend calls the inference and speech services
  with a random `X-API-Key`; they reject calls without it.
- **Database roles:** the app connects as `fedhealth_app`, which cannot delete
  audit-log rows; only setup scripts use the PostgreSQL superuser.
- **Secrets** are generated on the server (`openssl rand`) into files readable
  only by their owner (mode 600). None are in git. See [section 14](#14-where-every-secret-lives).
- **CORS** allows only `https://fedhealth.vercel.app`.
- **HSTS** tells browsers to always use HTTPS for the API.
- **Patient data policy:** the server is in **India**. Real patient data
  (e.g. the CITI lab CBC export) must **not** be uploaded to it without the data
  provider's permission. Process such data on a laptop with `tools/citi_intake.py`.
  The server holds only demo and test data.

---

## 7. Accounts and data on the server

The server's database was created by **restoring a dump of the original
laptop's database**, so the live site has exactly the same accounts and history:

- the demo accounts (doctor, NIH, lab, admin) listed in
  `run-results/demo-accounts.txt` on Ahsan's laptop (git-ignored; ask Ahsan);
- the time-limited **supervisor reviewer** login (username + password, no MFA,
  expires automatically), in `run-results/reviewer-account.txt` (git-ignored);
- the NGO accounts, Help Portal entries, past predictions, alerts, the
  confirmed-case dataset, imported FL history and the audit log.

New sign-ups on the live site go into the **server's** database only; the
laptop's database does not change. To add a reviewer account on the server:

```bash
ssh -i ~/.ssh/fedhealth_oracle ubuntu@130.210.106.228
cd "/opt/fedhealth/Module 1-2 Merged Backend"
sudo -u fedhealth node scripts/create-reviewer-account.js --username examiner1 --days 14
sudo cat /opt/fedhealth/run-results/reviewer-examiner1.txt     # the generated password
```

---

## 8. Daily backups

Two layers, because a backup that exists only on the server would be lost
together with the server.

```mermaid
flowchart LR
    DB[("PostgreSQL on server")] -->|"every night 02:00 PKT<br/>pg_dump, checked readable"| SB["/var/backups/fedhealth/<br/>newest 14 kept"]
    SB -->|"laptop task: daily 10:00<br/>and at Windows sign-in"| LB["laptop: run-results/db-backups/server/<br/>newest 30 kept"]
```

**On the server** (`deploy/oracle/install-backups.sh`, installed by `setup.sh`):
a `systemd` timer runs `/usr/local/bin/fedhealth-backup` every day at
**21:00 UTC (02:00 Pakistan time)**. It writes
`fedhealth-YYYYMMDD-HHMM.dump`, checks that `pg_restore` can read it before
keeping it, keeps the newest 14 and points `latest.dump` at the newest.
If the server was off at that time, the timer runs at the next start.

**On a laptop** (`tools/pull-server-backup.ps1`): a Windows scheduled task named
*FedHealth server backup pull* copies the newest server dump into
`run-results\db-backups\server\` (git-ignored), skips files it already has, and
keeps the newest 30. It needs the server's SSH key on that laptop.

```powershell
# one-off pull
powershell -ExecutionPolicy Bypass -File tools\pull-server-backup.ps1
# install / remove the daily task on your own laptop (needs SSH access, section 10)
powershell -ExecutionPolicy Bypass -File tools\pull-server-backup.ps1 -Install
powershell -ExecutionPolicy Bypass -File tools\pull-server-backup.ps1 -Uninstall
```

Take a backup right now (before a risky change):

```bash
sudo systemctl start fedhealth-backup.service && ls -l /var/backups/fedhealth/
```

**Verified:** a pulled dump was restored into an empty database and every table
count (accounts, reports, predictions, alerts, confirmed cases, 1,577 audit-log
rows) matched the live server.

---

## 9. Everyday tasks

All commands below are run **on the server** after connecting with SSH
([section 10](#10-getting-ssh-access-to-the-server)).

### 9.1 Deploy new code

**Website only** (anything under `frontend/`): merge to `main`. Vercel rebuilds
by itself. Nothing to do on the server.

**Backend, models, scripts or database migrations:** merge to `main`, then rerun
the setup script on the server. It is safe to rerun: it keeps all secrets and
data, pulls `main`, installs any new packages, applies only new migrations
(`init/*.sql`), and restarts the services.

```bash
ssh -i ~/.ssh/fedhealth_oracle ubuntu@130.210.106.228
sudo systemctl start fedhealth-backup.service          # safety backup first
curl -fsSL https://raw.githubusercontent.com/ahsen-dev86/FedHealth-FYP/main/deploy/oracle/setup.sh -o setup.sh
sudo WEB_ORIGIN=https://fedhealth.vercel.app bash setup.sh
```

It finishes with a health table; all five lines should say `200`.

> **Never edit an already-applied migration file** (`init/0xx_*.sql`). The setup
> records each file's SHA-256 and refuses to run if an applied file changed.
> Add a new numbered file instead (as `014_function_search_path.sql` did).

**Quick restart after a small backend change** (no new packages or migrations):

```bash
sudo -u fedhealth git -C /opt/fedhealth pull
sudo systemctl restart fedhealth-backend
```

### 9.2 Check health

From anywhere:

```bash
curl https://130-210-106-228.sslip.io/health              # backend
curl https://130-210-106-228.sslip.io/health/inference    # backend → models (shows primary/backup status)
```

On the server, everything at once:

```bash
for u in 8000/health 8001/health 8002/health 4000/health 4000/health/inference; do
  printf '%-24s %s\n' $u "$(curl -s -o /dev/null -w %{http_code} http://127.0.0.1:$u)"; done
systemctl status fedhealth-backend fedhealth-inference fedhealth-inference-backup fedhealth-speech caddy --no-pager | grep -E '●|Active'
```

The **Admin Console → Model serving** card and **Model Health** page in the app
show the same information, including whether the backup model is available.

### 9.3 Logs

```bash
journalctl -u fedhealth-backend -f                # live backend log (Ctrl+C to stop)
journalctl -u fedhealth-inference -n 100          # last 100 lines of the primary model service
journalctl -u fedhealth-speech --since "1 hour ago"
journalctl -u caddy -n 50                         # HTTPS / certificate messages
journalctl -u fedhealth-backup.service            # backup results
```

### 9.4 Restart / stop

```bash
sudo systemctl restart fedhealth-backend          # or -inference, -inference-backup, -speech, caddy
sudo systemctl stop fedhealth-speech              # voice input then falls back to the browser's own recognition
sudo reboot                                       # everything comes back on its own (~2 min for models)
```

### 9.5 Look at the database

```bash
sudo -u postgres psql fedhealth
-- e.g.  SELECT email, verification_status FROM users ORDER BY created_at DESC LIMIT 10;
```

### 9.6 Approve sign-ups

Use the **Admin Console** on the live site (sign in as an admin). New doctor,
lab, NIH and NGO accounts stay locked until their proof document is approved.

---

## 10. Getting SSH access to the server

The server accepts only SSH **keys**. The original key is on Ahsan's laptop at
`C:\Users\Ahsan\.ssh\fedhealth_oracle` and must never be shared or committed.
Each member should use **their own** key:

1. On your laptop, create a key (PowerShell or Git Bash):
   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/fedhealth_oracle -C "your-name"
   ```
2. Send the **public** file `~/.ssh/fedhealth_oracle.pub` (one line starting
   `ssh-ed25519`) to someone who already has access. Never send the file
   without `.pub`.
3. They add it on the server:
   ```bash
   echo 'ssh-ed25519 AAAA... your-name' >> ~/.ssh/authorized_keys
   ```
4. Connect:
   ```bash
   ssh -i ~/.ssh/fedhealth_oracle ubuntu@130.210.106.228
   ```

To remove someone's access, delete their line from `~/.ssh/authorized_keys`.

---

## 11. Disaster recovery: rebuilding from nothing

Use this if the server is deleted or reclaimed, or to move to a new one. You
need: a laptop with the repository, an SSH key, and the newest backup
(`run-results\db-backups\server\fedhealth-*.dump`).

1. **Get a server.** In the Oracle console open **Cloud Shell** (the `>_` icon,
   top right) and run, with your SSH public key:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/ahsen-dev86/FedHealth-FYP/main/deploy/oracle/create-vm.sh -o create-vm.sh
   bash create-vm.sh "ssh-ed25519 AAAA... your-key"
   ```
   It reuses the existing network and launches the free ARM server, printing
   `PUBLIC_IP=...` at the end. If Oracle answers *"Out of host capacity"*,
   turn the GitHub retry job back on instead ([section 12](#12-how-the-free-server-was-obtained)).
2. **Copy the backup and the patient-reference key to the server** (from the
   repository folder on your laptop):
   ```bash
   scp -i ~/.ssh/fedhealth_oracle run-results/db-backups/server/<newest>.dump ubuntu@NEW_IP:/tmp/fedhealth.dump
   ```
   The `PATIENT_REF_HMAC_KEY` must be the same as before. Copy the value from the
   old server's backend `.env` or from the laptop's
   `Module 1-2 Merged Backend\.env`.
3. **Run the setup** on the new server (15–25 minutes, mostly Python packages):
   ```bash
   ssh -i ~/.ssh/fedhealth_oracle ubuntu@NEW_IP
   curl -fsSL https://raw.githubusercontent.com/ahsen-dev86/FedHealth-FYP/main/deploy/oracle/setup.sh -o setup.sh
   sudo WEB_ORIGIN=https://fedhealth.vercel.app HMAC_KEY='<the key>' bash setup.sh
   rm /tmp/fedhealth.dump
   ```
   It restores the dump because the database does not exist yet. Without a dump
   at `/tmp/fedhealth.dump` it builds a fresh demo database instead (models
   registered, FL history imported, demo users created).
4. **Point the website at it:** on Vercel set `VITE_API_URL` to
   `https://NEW-IP-WITH-DASHES.sslip.io` and redeploy.
5. **Check:** the health table at the end of setup shows `200` five times, then
   sign in on <https://fedhealth.vercel.app> and run one prediction.
6. Update the IP in this guide and in `tools/pull-server-backup.ps1`.

---

## 12. How the free server was obtained

Oracle's free ARM servers are popular, and Mumbai repeatedly answered
**"Out of host capacity"**. Rather than retrying by hand, a GitHub Actions job
kept asking until a server was free:

- **Workflow:** `.github/workflows/oracle-capacity-retry.yml`, running
  `deploy/oracle/retry_launch.py`.
- Each run tries **4 OCPU / 24 GB**, then **2 / 12**, every 5 minutes for about
  5½ hours, then **starts the next run itself** (GitHub's own scheduler never
  started the 5-minute schedule, so the job chains itself; a 6-hourly schedule
  remains as a backup).
- On success it opened issue #24 ("Oracle server is ready: \<IP\>"), which
  emails the repository owner, and **switched itself off**. It succeeded on
  **2 Dec 2026** after about 7 hours of trying.
- It signs in to Oracle as a separate, restricted Oracle user,
  **`fedhealth-launcher`**. This user has an API key only (no console password)
  and belongs to the group `fedhealth-launcher`, whose policy allows only:
  `manage instance-family`, `use volume-family`, `use virtual-network-family`,
  `inspect compartments`. It cannot touch billing, users or anything else.
- Its credentials are GitHub **encrypted secrets** (`OCI_USER`, `OCI_TENANCY`,
  `OCI_FINGERPRINT`, `OCI_KEY`). The job never prints Oracle IDs because the
  logs of this public repository are public.

**To use it again** (e.g. after the server was reclaimed): GitHub → Actions →
*Oracle capacity retry* → *Enable workflow*, then *Run workflow*. It first
checks whether a `fedhealth-server` already exists and stops if so, so it never
creates a second one.

---

## 13. Cost and free-tier rules

| Resource | Free allowance | We use |
|---|---|---|
| ARM compute (A1) | 4 OCPU + 24 GB RAM, all month | all of it (1 server) |
| Block storage | 200 GB | 100 GB |
| Outbound traffic | 10 TB / month | tiny |
| VCN, public IP, security list | free | yes |
| Vercel Hobby | free for non-commercial projects | 1 project |
| Let's Encrypt, sslip.io, GitHub Actions (public repo) | free | yes |

**Total: US$0 per month.** The Oracle account is on the free tier (not upgraded
to Pay As You Go), so it **cannot be charged at all**.

**Rules to keep it free:**

- Do **not** create anything in the Oracle console that is not marked
  *Always Free* (another non-ARM server, a bigger shape, managed databases,
  extra disks beyond 200 GB in total). On a free-tier account such things either
  fail or stop when the trial credit ends; nothing is billed, but they would
  disappear.
- Vercel Hobby is for non-commercial use, which fits an FYP.

**The idle-reclaim risk.** On a free-tier account Oracle may reclaim an Always
Free server that is **idle for 7 days** (CPU, network and memory all under 20%).
During active use this does not happen. If the project will sit unused for long
periods after the evaluation, either accept the risk (backups +
[section 11](#11-disaster-recovery-rebuilding-from-nothing) rebuild it in ~20
minutes), or upgrade the account to Pay As You Go: that removes the idle rule
and is still US$0 while only Always Free resources exist, but needs a card and
Oracle may place a temporary authorisation hold on it.

---

## 14. Where every secret lives

Values are **never** in git. This table says where each one is, so nobody has to
guess.

| Secret | Where | Who needs it |
|---|---|---|
| Backend secrets: `JWT_SECRET`, DB app password, `INFERENCE_API_KEY` | server: `/opt/fedhealth/Module 1-2 Merged Backend/.env` (mode 600) | only the server |
| PostgreSQL superuser password | server: `/opt/fedhealth/.env` (mode 600) | setup and backup scripts |
| `PATIENT_REF_HMAC_KEY` | server backend `.env` **and** Ahsan's laptop backend `.env` (same value) | needed again when rebuilding |
| SSH private key | each member's own laptop (`~/.ssh/fedhealth_oracle`) | whoever administers the server |
| Oracle `fedhealth-launcher` API key | GitHub secrets + Ahsan's laptop `~/.oci/` | only the retry job |
| Oracle and Vercel console sign-in | the project's shared account (held by Ahsan) | account owner |
| Demo / reviewer passwords | `run-results/*.txt` on Ahsan's laptop (git-ignored); copies live in the database | presenters and supervisors |
| Let's Encrypt certificate | managed by Caddy on the server | nobody (automatic) |

If a secret leaks: change it in the server's `.env`, restart the affected
service, and (for `JWT_SECRET`) everyone is simply signed out. Do **not** change
`PATIENT_REF_HMAC_KEY`: that would make existing patient references
unlinkable.

---

## 15. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Site says it **cannot reach the FedHealth server** | Server down, or `VITE_API_URL` wrong | `curl https://130-210-106-228.sslip.io/health`; if that fails, SSH in and check services (9.2). If it works, check the Vercel variable and redeploy |
| Browser console shows a **CORS** error | Site served from an address not in `CORS_ORIGINS` (e.g. a Vercel preview URL) | Use `https://fedhealth.vercel.app`, or add the origin to `CORS_ORIGINS` in the server's backend `.env` and restart the backend |
| Predictions fail with **"analysis service is not ready"** (503) right after a restart | Models still loading TensorFlow | Wait 1–2 minutes |
| Result says **served by the backup model** | Primary inference crashed or timed out | `journalctl -u fedhealth-inference -n 100`; `sudo systemctl restart fedhealth-inference`. The circuit breaker returns to the primary by itself |
| **Voice input** falls back to browser recognition | Speech service down or still downloading the Whisper model on first start | `journalctl -u fedhealth-speech -n 50` |
| **HTTPS / certificate** error on the API | Let's Encrypt could not verify (ports 80/443 closed, or DNS) | `journalctl -u caddy -n 50`; check the Oracle security list and `sudo iptables -L INPUT -n` show 80 and 443 |
| SSH: **Permission denied (publickey)** | Your key is not in `authorized_keys`, or the wrong `-i` file | [Section 10](#10-getting-ssh-access-to-the-server) |
| SSH **times out** | Server stopped or reclaimed | Oracle console → Compute → Instances. If it is gone: [section 11](#11-disaster-recovery-rebuilding-from-nothing) |
| `setup.sh` stops at **Database** with `pg_restore` errors | Dump made before migration 014, or from a different PostgreSQL major version | Make a fresh dump from a database that has all migrations applied; use PostgreSQL 18 |
| Sign-in fails with **too many attempts** (429) | Rate limit (30 credential attempts per IP per 15 min) | Wait 15 minutes |
| New user cannot sign in: **pending verification** | Proof not yet approved | Approve in the Admin Console |

---

## 16. Problems we hit while deploying

Recorded so nobody has to rediscover them:

1. **Oracle out of host capacity** (Mumbai, both 4- and 2-OCPU sizes). Solved
   by the GitHub retry job ([section 12](#12-how-the-free-server-was-obtained)).
2. **GitHub never ran the `*/5` schedule** (18 hours, zero runs; a known issue
   with new or busy cron schedules). Solved by making each run loop and start the next.
3. **Oracle rate limit (429)** when two launch attempts were sent back-to-back.
   Solved by a 30-second pause between attempts.
4. **The Oracle web console froze** while scrolling the *Create instance* form
   when driven by automation, so the server and network are created with the
   OCI CLI from Cloud Shell (`create-vm.sh`) instead. It is also repeatable.
5. **Database restore failed:** `function fedhealth_cbc_ranges() does not exist`.
   `pg_restore` runs with an empty `search_path`, and our CHECK-constraint
   functions called each other without the schema name, so the `predictions`
   table did not load. Fixed by migration
   `014_function_search_path.sql`, which pins `search_path = public, pg_temp` on
   every `fedhealth_*` function (also a small security improvement). Restores now
   load every table.
6. **Health check showed the models as down** at the end of the first setup,
   because TensorFlow needs 1–2 minutes to load. `setup.sh` now waits for them.
7. **A Vercel deploy needs an emailed one-time code** the first time
   (identity check). The account owner enters it.

---

## 17. Files that make up the deployment

| File | Purpose |
|---|---|
| `frontend/vercel.json` | Vercel build settings, page fallback, caching, security headers |
| `deploy/oracle/create-vm.sh` | Run in Oracle Cloud Shell: creates the network and the free ARM server |
| `deploy/oracle/setup.sh` | Run on the server: installs and configures everything; rerun to deploy updates |
| `deploy/oracle/install-backups.sh` | Nightly database backup timer (called by `setup.sh`) |
| `deploy/oracle/retry_launch.py` | One launch attempt (or a loop) against Oracle's free capacity |
| `.github/workflows/oracle-capacity-retry.yml` | GitHub Actions job that runs `retry_launch.py` until a server exists (now disabled) |
| `tools/pull-server-backup.ps1` | Copies server backups to a laptop; installs the daily task |
| `Module 1-2 Merged Backend/init/014_function_search_path.sql` | Makes database dumps restorable |
| `deploy/.gitattributes` | Forces Unix line endings for the shell scripts (Windows line endings break `bash`) |

---

## 18. Limitations and possible next steps

- **One server.** The backup *model* removes the model as a single point of
  failure, but the machine itself is still one machine. Nightly backups cap data
  loss at one day; rebuilding takes ~20 minutes plus waiting for free capacity.
- **Flask's built-in web server** serves the model APIs. It is fine for our load
  (they are only reachable from the backend), but a production system would run
  them behind `gunicorn`/`waitress`.
- **The API name depends on the IP** (sslip.io). A real domain would survive a
  server move without a website rebuild.
- **Docker / real lab clients:** the live federated-learning view is a
  demonstration that never changes the deployed model. Real lab devices running
  Docker containers (Module 9) are the next stage and are being prepared
  separately.
- **Region:** Mumbai is the closest Oracle region but is outside Pakistan, which
  matters for real patient data (see [section 6](#6-security-measures)).
