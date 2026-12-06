# Module 9: FedHealth in Docker

The whole stack in containers. It runs the same services as `tools/run-local.ps1` (local, no
Docker) and `deploy/oracle/setup.sh` (server, no Docker), with the same models and setup steps.

| Service | Image target | What it runs | Port on this machine |
|---|---|---|---|
| `db` | `postgis/postgis:18-3.6` | PostgreSQL 18 + PostGIS | `127.0.0.1:5433` (5432 stays free for a local PostgreSQL) |
| `setup` | `backend` | one-shot: `db-setup.js` migrations, model registry (seed 42 active, seed 52 backup), Colab FL runs + Paillier run import, Help Portal sample data, demo accounts | none (exits) |
| `inference` | `ml` | Flask inference, seed-42 bundle, seed-52 loaded in process as backup | internal `:8000` |
| `inference-backup` | `ml` | backup replica, seed-52 bundle | internal `:8001` |
| `backend` | `backend` | Express API, tesseract OCR, Python for federated training (demo and lab nodes) | `127.0.0.1:4000` |
| `frontend` | `frontend` | Vite build behind nginx, `/api` proxied to the backend; HTTP and HTTPS | `8080` (HTTP), `8443` (HTTPS) |
| `speech` (profile `speech`) | `speech` | Whisper speech-to-text | internal `:8002` |

All images are built from the one multi-target [Dockerfile](Dockerfile) with the repository root as
the build context ([.dockerignore](../.dockerignore) keeps `.env` files, `node_modules`, `.venv` and
bulky files out).

## Run

One click (Windows): double-click `start-fedhealth-docker.cmd` in the repository root. It starts
Docker Desktop if needed, runs the stack, opens the website and prints the demo sign-in codes.
`stop-fedhealth-docker.cmd` stops it (data is kept). Both call `tools/docker-stack.ps1`.

By hand:

```powershell
cd "Module 9 Docker Compose"
copy .env.example .env        # then replace every change_me with a random value
docker compose up -d --build  # first build: ~10-15 min (TensorFlow)
docker compose ps
```

Open http://localhost:8080. Demo accounts (doctor, NIH, lab, admin, with MFA already enrolled) are
written to `run-results/demo-accounts.txt` (git-ignored). The six-digit sign-in code:

```powershell
docker compose exec backend node scripts/demo-code.js
```

Optional speech-to-text (downloads the Whisper model on first use):

```powershell
docker compose --profile speech up -d --build
```

Stop with `docker compose down`. The database lives in the `fedhealth_db-data` volume;
`docker compose down -v` deletes it (the next `up` rebuilds it from scratch; delete
`run-results/demo-accounts.txt` too so new demo credentials are written).

## HTTPS

The website container serves HTTPS on port 8443 (`WEB_TLS_PORT`). On first start
[tls-init.sh](tls-init.sh) makes a private certificate authority and a server certificate in
`./certs` (git-ignored), valid for `localhost`, `127.0.0.1` and `host.docker.internal`.

- **Lab nodes** use HTTPS: give each lab `certs/ca.crt` (it goes in the node's `keys` folder,
  `FEDHEALTH_CA_CERT=/keys/ca.crt`). The Lab Node page then shows the transport as TLS.
- **A server other labs reach:** set `TLS_HOSTNAMES` in `.env` to its DNS names and IPs
  (comma-separated), delete `certs/server.crt` and `certs/server.key`, and restart `frontend`.
- **A real certificate** (e.g. Let's Encrypt): put it in `certs/` as `server.crt` (full chain) and
  `server.key`; it is used as is, and nodes then need no `FEDHEALTH_CA_CERT`.
- Browsers warn about the private CA; for local use http://localhost:8080 is fine.

## Federated training across lab nodes

AI Model Health has a **Federated training (lab nodes)** tab. An administrator picks labs whose
nodes are online, the number of rounds, the starting network (the deployed one, or from scratch) and
plaintext or Paillier-encrypted updates, and starts the run. Each round every lab's node trains on its
own rows and sends back only its update; the tab shows rounds, accuracy of each round's network on the
labs' own rows (counts the labs report), the server's held-out validation (plaintext runs), update
sizes and times. A run is recorded; it does not change the model doctors use.

Encrypted runs need a Paillier keypair:

```powershell
powershell -ExecutionPolicy Bypass -File tools\make-federation-keys.ps1
```

It writes `federation-keys/public.json` (paste or upload it when starting an encrypted run) and
`federation-keys/private.json` (copy it into each lab node's `keys` folder, then restart the node).
The server never receives the private key and refuses it if offered. The Lab Node and Model Health
pages show which key (`key id`) each node holds.

Server side: [network_federation.py](../Module%204%20FL/network_federation.py) (start, FedAvg with
the Module 4 integrity checks, Paillier sum with the Module 5 helpers) and
`src/services/nodeFederation.js` in the backend (rounds, time-outs, the node API).

## Giving a lab its node

```powershell
powershell -ExecutionPolicy Bypass -File tools\make-lab-kit.ps1
```

builds `dist/fedhealth-lab-node-kit.zip` (about 60 MB): the node's compose file, start scripts,
README and example data, plus the node image itself, so the lab needs only Docker. With the image
published to a registry ([.github/workflows/lab-node-image.yml](../.github/workflows/lab-node-image.yml),
run by pushing a tag like `lab-node-v1.1.0`), use
`tools\make-lab-kit.ps1 -Image ghcr.io/<owner>/fedhealth-lab-node:1.1.0 -NoImageFile` for a kit of
a few KB that pulls the image.

## Notes

- `setup` runs on every `up`. Migrations are idempotent; models, FL history and sample data are
  imported only when the `ml_models` table is empty; demo accounts are kept if their credentials are
  in `run-results/demo-accounts.txt`.
- The backend runs with `NODE_ENV=production`, so `CORS_ORIGINS` must list the website address
  (default: localhost and 127.0.0.1 on 8080 and, over HTTPS, 8443; change it with the ports).
- The standalone Flower federation (server + three lab containers) is `Module 4 FL/compose.yml`.
- This stack is the central side. A lab runs only the small node in `Module 11 Lab Node` and
  connects it with a key from the Lab Node page (see that folder's README). To test both on one PC,
  set `FEDHEALTH_URL=https://host.docker.internal:8443/api` and `FEDHEALTH_CA_CERT=/keys/ca.crt` in
  the node's `.env`, with `certs/ca.crt` copied to the node's `keys` folder.
- Windows: if Docker Desktop stops at start-up with `...dockerInference` or `...engine.sock: The file
  cannot be accessed by the system`, run `powershell -ExecutionPolicy Bypass -File tools\start-docker.ps1`
  instead of "Reset to factory defaults".
- `mnt/user-data/...` is a leftover of the old generated layout and is not used.
