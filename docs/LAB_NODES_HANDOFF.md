# Lab nodes: handoff to finish the live rollout

For **Ahsan** (or anyone with merge rights and SSH access to the Oracle server).
Everything below is on the branch `feat/lab-nodes` (one commit, `e379050`). It works end
to end on a laptop; **it has never run against the live server**. The live server
(`https://130-210-106-228.sslip.io`) still runs the old code and answers `404` for `/node/*`.

Goal: three partner labs (**Citi Lab**, **IDC**, **Chughtai Lab**) each run a Docker node on their
own laptop (Usman's, Annas's and a friend's in Gujranwala). Each node reads that lab's CSV, Excel or PDF CBC report
files and reports to the live FedHealth. A lab technician who signs in sees only their own lab; an
admin sees every lab.

---

## 1. What already exists (and works locally)

| Piece | Where |
|---|---|
| Lab node (Docker): reads CSV and `.xlsx`, reports counts only, trains and takes part in federated rounds, optional Paillier encryption | `Module 11 Lab Node/` |
| Node API (authenticated by a per-lab node key) and the federated-run engine | `Module 1-2 Merged Backend/src/routes/node.js`, `src/services/nodeFederation.js`, `src/models/labNodes.js` |
| Database tables | `init/015_lab_nodes.sql`, `init/016_node_federation.sql` (numbered after `014_function_search_path.sql`; new files, no applied migration was edited) |
| Admin page: **AI Model Health > Federated training (lab nodes)**; **Lab Node** page for technicians | `frontend/src/model-health/NodeFederation.jsx`, `frontend/src/lab/` |
| Creates the three labs, technician logins and node keys | `Module 1-2 Merged Backend/scripts/create-lab-sites.js` |
| Builds one ready-to-run zip per lab | `tools/make-lab-kits.ps1` (data slices from `tools/make-lab-data.py`) |
| Paillier key pair for encrypted runs | `tools/make-federation-keys.ps1` |

Tested locally: 3 nodes from 3 separate kit folders, technician and admin access rules (a technician
asking for another lab gets `403`), and a 3-round federated run across the three labs
(24.0% to 83.3% pooled accuracy). Node and federation pytest suites: 16/16. Backend unit tests:
67/68 (the OCR test needs Tesseract on Windows, unrelated).

## 2. Steps to go live (in order)

### 2.1 Merge and deploy
1. Merge the pull request from `feat/lab-nodes` into `main`. Vercel redeploys the website by itself
   (the new Lab Node and federation screens). `VITE_API_URL` is already set.
2. Update the backend (this applies migrations 015 and 016 and restarts the services). On the server:
   ```bash
   ssh -i ~/.ssh/fedhealth_oracle ubuntu@130.210.106.228
   sudo systemctl start fedhealth-backup.service          # safety backup first
   curl -fsSL https://raw.githubusercontent.com/ahsen-dev86/FedHealth-FYP/main/deploy/oracle/setup.sh -o setup.sh
   sudo WEB_ORIGIN=https://fedhealth.vercel.app bash setup.sh
   ```
   The health table at the end should show `200` five times (see `docs/DEPLOYMENT.md` section 9.1).
3. Check the node API now exists (a `401` or `400` is good; `404` means the old code is still running):
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X POST -H 'content-type: application/json' -d '{}' https://130-210-106-228.sslip.io/node/heartbeat
   ```

### 2.2 Create the labs, logins and node keys (on the server)
```bash
cd "/opt/fedhealth/Module 1-2 Merged Backend"
sudo -u fedhealth node scripts/create-lab-sites.js --api-url https://130-210-106-228.sslip.io
sudo cat /opt/fedhealth/run-results/lab-sites.txt
```
- It creates three labs, three `lab_tech` logins (placeholder emails `citilab.tech@`, `idc.tech@`,
  `chughtai.tech@fedhealth.example`: FedHealth sends no e-mail, they are only login names) and one
  node key per lab.
- Rerunning keeps what exists. `--reset` issues new passwords and authenticator keys; `--rotate-keys`
  issues new node keys (the old ones stop working).
- `lab-sites.txt` and `lab-sites.json` hold **passwords, authenticator keys and node keys**
  (mode 600, git-ignored). Never paste them in chat or commit them. Delete the `.txt` after handing
  the logins out; keep the `.json` until the kits are built.

### 2.3 Build the kits (on a Windows laptop with Docker and this repo)
1. Copy `/opt/fedhealth/run-results/lab-sites.json` from the server into `run-results/` of the repo
   (`scp -i ~/.ssh/fedhealth_oracle ubuntu@130.210.106.228:/opt/fedhealth/run-results/lab-sites.json run-results/`).
2. Build:
   ```powershell
   powershell -ExecutionPolicy Bypass -File tools\make-lab-kits.ps1
   ```
   Output: `dist\lab-kits\fedhealth-citi-lab-node.zip`, `...-idc-node.zip`, `...-chughtai-lab-node.zip`
   (about 63 MB each, node image included). The server has a real Let's Encrypt certificate, so no
   CA file is needed. Each zip contains **that lab's node key**: send each lab only its own zip,
   privately.
3. Each lab: install Docker Desktop, unzip, double-click `start-node.cmd` (Linux/Mac:
   `./start-node.sh`). The first start loads the bundled image. `START-HERE.txt` in the kit says this too.
   Within about 30 s the lab's **Lab Node** page shows **Live**.

### 2.4 Hand out the technician logins
From `lab-sites.txt`: email, password and an **authenticator key** per lab. The technician adds the key
to Google/Microsoft Authenticator (manual entry) and signs in at https://fedhealth.vercel.app with
email, password and the 6-digit code.

## 3. Check it works (acceptance)

1. Each node's log says `connected to FedHealth as lab '<name>'` and `Data check: N rows ...`
   (`docker compose logs node` in the kit folder).
2. Sign in as **admin**: Lab Node (pick each lab) and AI Model Health > **Federated training (lab nodes)**
   list all three labs as online with their row counts.
3. Sign in as a technician: only their own lab appears; asking for another lab is refused.
4. Start a run: AI Model Health > Federated training > pick the three labs, 3 rounds, start from
   scratch, **plaintext**. It should finish in about a minute and the accuracy should climb (about
   24% to about 83% on the demo data).
5. Rows never leave a lab: only counts, summaries and model updates are sent (the API rejects other fields).

## 4. Encrypted (Paillier) runs: optional second stage

Needs one shared key pair. `tools\make-federation-keys.ps1` writes `federation-keys\public.json` and
`private.json` (uses the local `fedhealth-ml:local` Docker image).
- Paste the **public** key into the run form; the server only ever sees the public key and refuses a
  private one.
- Every lab needs the **same `private.json`** in its kit's `keys` folder. Rebuild the kits with
  `-PaillierKey federation-keys\private.json`, or copy the file into each lab's `keys` folder.
- Cost at 2048 bits: about 51 s of encryption per lab per round and about 3.6 MB per update
  (under Caddy's 12 MB cap; the node update route allows 16 MB).

## 5. Things to know / open points

- **Untested on the real server and over the internet.** First real connection may reveal firewall,
  Caddy or timeout issues. Logs: `journalctl -u fedhealth-backend -f`, `journalctl -u caddy -n 50`.
- **Server Python.** The backend runs a Python helper (`Module 4 FL/network_federation.py`) for run setup
  and aggregation, using `/opt/fedhealth/.venv` (`FEDERATION_PYTHON`, already set by `setup.sh`) and
  `Dataset/fedhealth_cbc_4class.csv` from the repo. If starting a run fails with a Python error,
  check that venv has `numpy`, `tensorflow` (for the model parity check) and `phe`.
- **Kit image is Intel/AMD (amd64).** On an Apple Silicon Mac it runs through emulation (slower). The
  workflow `.github/workflows/lab-node-image.yml` publishes a multi-arch image to GHCR when a tag like
  `lab-node-v1.1.0` is pushed; then build kits with
  `-Image ghcr.io/ahsen-dev86/fedhealth-lab-node:1.1.0 -NoImageFile`. Not run yet.
- **`start-node.sh` (Linux/Mac) has not been run on those systems**; the Windows `start-node.cmd` has.
- **One lab-wide Paillier key pair** (no threshold scheme), as in Module 5: a lab holding another lab's
  ciphertext could decrypt it; the server cannot.
- Every chosen lab must answer every round (default timeout 15 min); a silent lab fails the run and
  is named in the reason. No partial aggregation.
- A finished run is **recorded, not deployed**: it does not change the model doctors use.
- The demo data are slices of the public dataset (no real patient data). Real CBC exports must not
  go to the Oracle server without the data owner's permission (`docs/DEPLOYMENT.md` section 6); the
  nodes send only counts and model updates, but keep that policy in mind when labs use real files.
- Rotate or revoke a node key any time: **Lab Node > Replace key / Revoke**, or `--rotate-keys`.
  Revoking stops that node at once.

## 6. Where to look

- Lab-side instructions, data format, keys, limits: `Module 11 Lab Node/README.md` ("Partner labs" section).
- How the deployment works and everyday server tasks: `docs/DEPLOYMENT.md`.
- Protocol and design notes: `Module 4 FL/README.md` and `Module 5 Encryption/README.md` (networked use).
