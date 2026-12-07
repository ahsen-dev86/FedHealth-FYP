# Module 11: Lab Node

What a lab runs. A small Docker container next to the lab's own data that connects
the lab to its **Lab Node** page on FedHealth and takes part in federated training.
It holds none of FedHealth's code (backend, website, database, model files) and no
other lab's data: just the node agent, the shared four-class contract and the
training client. Image size: about 180 MB (65 MB as a saved image file).

The node:

1. **checks in** every 30 s (heartbeat), so the Lab Node page shows it live;
2. **checks the lab's data** with the same rules training applies and reports counts;
3. **trains** when an administrator starts a federated run that includes the lab
   ([fl_client.py](fl_client.py)): each round it downloads the global network, trains
   on the lab's rows and sends back only the update;
4. **encrypts** that update with Paillier (Module 5) when the run is encrypted. The
   server adds the ciphertexts without being able to read them; next round the node
   decrypts the sum with the private key only the labs hold.

## What leaves the lab

Only aggregates and model updates, over HTTPS:

| Sent | When | Example |
|---|---|---|
| Heartbeat | every 30 s (5 s during a run) | client version, start time, which Paillier key it holds (fingerprint) |
| Data summary | on start, when files change, every 10 min | 1,152 rows in 3 files, 1,150 ready, 2 flagged: 1 "Value outside plausible range", 1 "Missing or unknown label"; label counts |
| Events | as they happen | "Node started", "Round 2 of 3 (encrypted): trained on 1,150 rows, sent update (3,542 KB)…" |
| Round update | once per round of a run | plaintext runs: 2,916 weights (about 60 KB); encrypted runs: their Paillier ciphertext (about 3.6 MB at 2048 bits) |
| Round score | once per round of a run | the 4x4 confusion counts of the network it received, scored on its own rows |

The API refuses any other field, so a node cannot send patient rows even by
mistake. The data folder is mounted read-only; the private key never leaves the node.

## Set up a lab

The administrator gives the lab the **lab kit** (`tools\make-lab-kit.ps1` makes
`dist\fedhealth-lab-node-kit.zip`, which includes the image), or this folder.

1. **On FedHealth:** sign in as the lab's engineer (or an admin, picking the lab), open
   **Lab Node**, click **Create node key**, and copy the two lines it shows. The key is
   shown once and works only for this lab.
2. **On the lab's machine** (needs Docker), in the kit folder:
   ```
   copy .env.example .env        (Linux: cp .env.example .env)
   ```
   Paste the two lines into `.env`. Put the lab's CSV or Excel (.xlsx) files, or its PDF CBC reports, in `./data`, or set
   `LAB_DATA_DIR` in `.env` to the folder that holds them.
3. **Keys folder** (`./keys`): put FedHealth's `ca.crt` there when the server uses its own
   certificate authority (add `FEDHEALTH_CA_CERT=/keys/ca.crt` to `.env`), and the
   federation's `private.json` if the lab takes part in encrypted runs.
4. Start it: double-click `start-node.cmd` (Windows) or run `./start-node.sh` (Linux/macOS).
   The first start loads the bundled image. Equivalent: `docker compose up -d`.
5. The Lab Node page switches from "Sample data" to **Live** within 30 seconds; with
   HTTPS the transport shows **TLS**, and with a private key, **Paillier 2048-bit, key …**.

Stop: `docker compose down`. Logs: `docker compose logs -f node`.
`docker compose ps` shows `healthy` while FedHealth is accepting the node's heartbeats.

## Federated training

An administrator starts runs on AI Model Health > **Federated training (lab nodes)**,
choosing the labs (online nodes with a key and usable rows), the rounds, the starting
network and plaintext or encrypted updates. Nothing is needed on the lab's side: the
node notices the run at its next heartbeat. A round waits for every chosen lab (15 min
by default); a node that cannot take part (no usable rows, wrong Paillier key) says why
and the run stops with that reason. The Lab Node page lists the rounds the lab took part
in and the activity log shows each one.

Training uses the NumPy port of the Module 3 network
([numpy_ann.py](../Module%204%20FL/numpy_ann.py)): same layers, same weight layout, L2,
dropout and Adam as Keras, so the image needs no TensorFlow. A test checks its outputs
match the Keras model.

Measured on one PC (two labs, 1,090 to 1,150 rows each): a plaintext round takes a few
seconds; an encrypted round with a 2048-bit key about 70 s, most of it each node
encrypting its 2,916 weights (about 51 s).

## Partner labs: Citi Lab, IDC, Chughtai Lab

The live deployment (see [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md)) has three partner labs, each
with its own node on its own laptop and its own technician login:

| Lab | Technician login (placeholder address) | Data slice |
|---|---|---|
| Citi Lab | `citilab.tech@fedhealth.example` | 1 CSV file, 728 rows |
| IDC (Islamabad Diagnostic Centre) | `idc.tech@fedhealth.example` | 1 Excel workbook, 756 rows |
| Chughtai Lab | `chughtai.tech@fedhealth.example` | 2 CSV files, 756 rows |

A technician signing in sees only their own lab's Lab Node page; an administrator sees every lab
(Lab Node with a lab picker, and AI Model Health > Federated training). The addresses are only login
names: FedHealth sends no e-mail. The slices are non-overlapping rows of the public demo dataset with
different condition mixes (no real patient data).

Roll-out, in order:

1. **Deploy this code** (merge to `main`, then re-run `deploy/oracle/setup.sh` on the server, see
   DEPLOYMENT.md section 9.1). It applies migrations 015 and 016.
2. **Create the labs, logins and node keys on the server** (prints nothing secret; writes
   `run-results/lab-sites.txt` and `lab-sites.json`, mode 600):
   ```
   cd "/opt/fedhealth/Module 1-2 Merged Backend"
   sudo -u fedhealth node scripts/create-lab-sites.js --api-url https://130-210-106-228.sslip.io
   sudo cat /opt/fedhealth/run-results/lab-sites.txt
   ```
   Re-running keeps what exists; `--reset` issues new passwords and authenticator keys,
   `--rotate-keys` issues new node keys (the old ones stop working).
3. **Copy `lab-sites.json` to the laptop that builds the kits** (`run-results/`), then:
   ```
   powershell -ExecutionPolicy Bypass -File tools\make-lab-kits.ps1
   ```
   This writes `dist\lab-kits\fedhealth-<lab>-node.zip`, one per lab: the node image, a `.env` with
   the server address and that lab's node key, and that lab's data slice. For encrypted runs add
   `-PaillierKey federation-keys\private.json` (every lab needs the same private key; see Keys).
4. **Give each lab its own zip, privately** (it contains the lab's node key). The lab installs
   Docker, unzips, and double-clicks `start-node.cmd`. Its Lab Node page goes **Live** within 30 s.
5. **Give each technician their login** from `lab-sites.txt`: email, password and an authenticator key
   (Google/Microsoft Authenticator > enter a setup key). Administrators already have access to all labs.

To feed a lab more data, drop CSV, Excel or PDF report files in the kit's `data` folder; the node notices
within a minute. Regenerate the demo slices with `python tools/make-lab-data.py`.

## Data format

CSV or Excel (.xlsx, first row = header, every worksheet is read) files in the data folder, one row per CBC:

| Column | Required | Notes |
|---|---|---|
| `WBC, RBC, HGB, HCT, MCV, MCH, MCHC, RDW, PLT, NEUTp` | yes | canonical units: 10^3/uL, 10^6/uL, g/dL, %, fL, pg, g/dL, %, 10^3/uL, % |
| `label` | yes | `healthy`, `anemia`, `thalassemia` or `leukemia` (the confirmed diagnosis) |
| `row_id` | no | duplicates are flagged |
| `split` | no | rows not marked `train` are not used for training |

### PDF CBC reports

The node also reads a lab's printed CBC reports as PDFs, one patient per file (for example
Citi Lab's "CP (Complete Blood Picture)"). Drop the PDFs in the data folder like any other file.
From each report it reads only:

- the ten CBC values, from lines such as `Haemoglobin 9.1 gm/dL ...`, `WBC Count (TLC) 15,900 /uL`,
  `Platelet Count 2,30,000 /uL`, `Polymorphs 81 %`, `RDW-CV 17.0 %`. Counts per uL are converted
  to 10^3/uL; a missing value (most reports have no RDW) is imputed like an empty CSV cell;
- the label, from a `Diagnosis:` / `Final diagnosis:` line if the report has one, otherwise from the
  pathologist's `Comments:`. The mapping is deliberately conservative:

  | Comment says | Label |
  |---|---|
  | anaemia of any kind (microcytic hypochromic, normocytic, mixed deficiency...) | `anemia` |
  | thalassaemia (trait) as a finding | `thalassemia` |
  | leukaemia or blasts as a finding | `leukemia` |
  | only "normocytic normochromic blood picture" (and "please correlate clinically") | `healthy` |
  | a condition only "to rule out" / "to exclude", another finding (platelets, white cells, erythrocytosis), or no comment | not used: flagged "PDF report without a usable diagnosis comment" |

Names, MR numbers, doctors and any other text on the report are not read, and only counts are reported,
as for CSV files. A pathologist's comment is an opinion on the CBC, not a confirmed diagnosis (no ferritin
or electrophoresis result): fine for demonstrating federated training on a lab's real reports, but a
labelled CSV or Excel export of confirmed diagnoses is the better training source. Scanned (image-only)
PDFs have no text and are counted as "PDF report with no CBC values found".

On Citi Lab's 100-report sample, every value read matches a separate `pdftotext` extraction;
23 reports have a usable comment (18 anaemia, 5 healthy) and train, 77 are flagged.

### Row checks

A row is accepted under the same rules training applies (`Module 4 FL/task.py`):
numeric values inside `fedhealth_ml.schema.PLAUSIBLE_RANGES`, at least one value,
a known label. Empty values are allowed (they are imputed with the shared
preprocessor's medians). See `example-data/example-lab.csv` (60 rows of the public
FedHealth dataset).

## Keys

- **Node key:** one active key per lab. **Replace key** on the Lab Node page stops the old one
  at once; put the new one in `.env` and restart the node. **Revoke** stops the node reporting;
  the node logs "FedHealth refused the node key". Only a SHA-256 of the key is stored;
  creating and revoking keys is in the audit log.
- **Paillier key (encrypted runs):** made with `tools\make-federation-keys.ps1`. Every lab in an
  encrypted run holds the same `private.json`; FedHealth gets only `public.json` and refuses a
  private key. A run cannot start unless every chosen node reports the run's key fingerprint.

## Testing on one PC

With the central stack (`Module 9 Docker Compose`) on the same machine, a node in
Docker cannot use `localhost` for it. In `.env`:

```
FEDHEALTH_URL=https://host.docker.internal:8443/api
FEDHEALTH_CA_CERT=/keys/ca.crt
```

and copy `Module 9 Docker Compose\certs\ca.crt` into `keys\`. A second test lab on the same
PC needs its own folder (an unzipped kit) and its own project name:
`docker compose -p fedhealth-lab-node-lab2 up -d`.

## Publishing the image

`.github/workflows/lab-node-image.yml` tests the node and pushes
`ghcr.io/<owner>/fedhealth-lab-node:<version>` when a tag like `lab-node-v1.1.0` is pushed.
A kit for that image without the bundled image file:
`tools\make-lab-kit.ps1 -Image ghcr.io/<owner>/fedhealth-lab-node:1.1.0 -NoImageFile`.

## Limits

- One Paillier keypair shared by all labs (no threshold Paillier), as in Module 5: any lab
  could decrypt another lab's update if it obtained the ciphertext. The server never can.
- A blind (encrypted) aggregator cannot inspect updates, so it cannot detect a well-formed but
  poisoned update; plaintext runs get the Module 4 integrity checks (fingerprints, shapes,
  finite values) and held-out validation on the server.
- Every chosen lab must answer every round; there is no partial aggregation.
- A run's final network is recorded, not deployed. In an encrypted run only the labs can
  decrypt it.
- CSV and Excel data must be in canonical units (PDF reports are converted); LIMS connectors other than CSV, .xlsx and text PDF reports are not included (old .xls files must be saved as .xlsx; scanned PDFs need OCR first).
