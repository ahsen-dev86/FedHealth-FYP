#!/usr/bin/env bash
# FedHealth on one Oracle Cloud Always Free VM, without Docker.
#
# Target: VM.Standard.A1.Flex (Ampere ARM), Canonical Ubuntu 24.04.
# Installs PostgreSQL 18 + PostGIS, Node 22, Python 3.12, Tesseract and Caddy,
# then runs the same services as tools/run-local.ps1 under systemd:
#   inference :8000 (seed-42 model, seed-52 loaded in process as backup)
#   inference-backup :8001 (seed-52 replica)
#   speech :8002 (Whisper small, CPU int8)
#   backend :4000 (Express)
# Only Caddy is reachable from outside: https://<public-ip-with-dashes>.sslip.io,
# with a Let's Encrypt certificate, proxying to the backend. The website itself
# is on Vercel and calls this address (VITE_API_URL).
#
# Usage (as the default "ubuntu" user):
#   curl -fsSL https://raw.githubusercontent.com/ahsen-dev86/FedHealth-FYP/main/deploy/oracle/setup.sh -o setup.sh
#   sudo WEB_ORIGIN=https://fedhealth.vercel.app bash setup.sh
#
# Options (environment variables):
#   WEB_ORIGIN    the Vercel address allowed to call the API (CORS). Required.
#   API_HOST      the API host name; default <public-ip>.sslip.io
#   DB_DUMP       a pg_dump -Fc file to restore instead of building fresh demo data
#                 (used to carry the local accounts across); default /tmp/fedhealth.dump if present
#   HMAC_KEY      PATIENT_REF_HMAC_KEY to reuse (must match the dump's legacy patient refs)
#   BRANCH        git branch to deploy; default main
#
# Re-running is safe: secrets in /opt/fedhealth/.env and the backend .env are kept,
# the code is updated with git pull, migrations already applied are skipped.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "run with sudo"; exit 1; }
: "${WEB_ORIGIN:?set WEB_ORIGIN to the Vercel address, e.g. https://fedhealth.vercel.app}"
BRANCH=${BRANCH:-main}
REPO=https://github.com/ahsen-dev86/FedHealth-FYP.git
APP=/opt/fedhealth
BACKEND="$APP/Module 1-2 Merged Backend"
SVC=fedhealth
DB_DUMP=${DB_DUMP:-/tmp/fedhealth.dump}
export DEBIAN_FRONTEND=noninteractive

log() { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
rand() { openssl rand -hex "$1"; }

if [[ -z "${API_HOST:-}" ]]; then
  ip=$(curl -fsS https://api.ipify.org || curl -fsS https://ifconfig.me)
  API_HOST="${ip//./-}.sslip.io"
fi
echo "API address: https://$API_HOST   website: $WEB_ORIGIN"

log "Packages"
apt-get update -q
apt-get install -yq ca-certificates curl gnupg git build-essential python3.12-venv python3-dev \
  libgmp-dev libmpfr-dev libmpc-dev tesseract-ocr ffmpeg iptables-persistent debian-keyring \
  debian-archive-keyring apt-transport-https
install -d /usr/share/postgresql-common/pgdg
if [[ ! -f /etc/apt/sources.list.d/pgdg.list ]]; then
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release; echo "$VERSION_CODENAME")-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list
fi
if [[ ! -f /etc/apt/sources.list.d/nodesource.list ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
fi
if [[ ! -f /etc/apt/sources.list.d/caddy-stable.list ]]; then
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
fi
apt-get update -q
apt-get install -yq postgresql-18 postgresql-18-postgis-3 nodejs caddy

log "Firewall: open 80 and 443 (Oracle images reject everything but SSH)"
for port in 443 80; do
  iptables -C INPUT -p tcp --dport $port -m state --state NEW -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 5 -p tcp --dport $port -m state --state NEW -j ACCEPT
done
netfilter-persistent save

log "Code"
id $SVC &>/dev/null || useradd --system --create-home --home-dir /var/lib/$SVC --shell /usr/sbin/nologin $SVC
if [[ -d $APP/.git ]]; then
  sudo -u $SVC git -C $APP fetch -q origin "$BRANCH" && sudo -u $SVC git -C $APP reset -q --hard "origin/$BRANCH"
else
  install -d -o $SVC -g $SVC $APP
  sudo -u $SVC git clone -q --branch "$BRANCH" "$REPO" $APP
fi
install -d -o $SVC -g $SVC $APP/run-results $APP/run-results/logs

log "Secrets"
if [[ ! -f $APP/.env ]]; then
  echo "PG_SUPERUSER=postgres" > $APP/.env
  echo "PG_SUPERUSER_PASSWORD=$(rand 24)" >> $APP/.env
fi
PG_SUPER_PW=$(grep ^PG_SUPERUSER_PASSWORD= $APP/.env | cut -d= -f2)
sudo -u postgres psql -qc "ALTER USER postgres PASSWORD '$PG_SUPER_PW'"
if [[ ! -f "$BACKEND/.env" ]]; then
  cat > "$BACKEND/.env" <<EOF
PORT=4000
NODE_ENV=production
PGHOST=127.0.0.1
PGPORT=5432
PGUSER=fedhealth_app
PGPASSWORD=$(rand 24)
PGDATABASE=fedhealth
PG_POOL_MAX=10
JWT_SECRET=$(rand 48)
JWT_ISSUER=fedhealth
JWT_ACCESS_TTL=2h
JWT_PREAUTH_TTL=5m
BCRYPT_ROUNDS=12
TOTP_ISSUER=FedHealth
TOTP_WINDOW=1
LOGIN_LOCK_THRESHOLD=5
LOGIN_LOCK_MINUTES=15
PATIENT_REF_HMAC_KEY=${HMAC_KEY:-$(rand 32)}
TRUST_PROXY=loopback
INFERENCE_URL=http://127.0.0.1:8000
INFERENCE_TIMEOUT_MS=20000
INFERENCE_API_KEY=$(rand 24)
INFERENCE_FALLBACK_URL=http://127.0.0.1:8001
INFERENCE_BREAKER_MS=15000
SPEECH_URL=http://127.0.0.1:8002
SPEECH_TIMEOUT_MS=120000
ALERT_CLUSTER_WINDOW_DAYS=7
ALERT_CLUSTER_MIN_CASES=3
FEDERATION_DEMO=on
REQUIRE_PROOF_APPROVAL=true
CORS_ORIGINS=$WEB_ORIGIN
RATE_LIMIT_MAX=600
AUTH_RATE_LIMIT_MAX=30
OCR_LANG=eng
EOF
else
  sed -i "s|^CORS_ORIGINS=.*|CORS_ORIGINS=$WEB_ORIGIN|" "$BACKEND/.env"
fi
chown $SVC:$SVC $APP/.env "$BACKEND/.env"; chmod 600 $APP/.env "$BACKEND/.env"
API_KEY=$(grep ^INFERENCE_API_KEY= "$BACKEND/.env" | cut -d= -f2)

log "Python environments (TensorFlow, XGBoost, Flower; Whisper separately)"
if [[ ! -x $APP/.venv/bin/python ]]; then sudo -u $SVC python3.12 -m venv $APP/.venv; fi
sudo -u $SVC $APP/.venv/bin/pip install -q --upgrade pip
sudo -u $SVC $APP/.venv/bin/pip install -q -r $APP/requirements-test.txt
if [[ ! -x $APP/.venv-speech/bin/python ]]; then sudo -u $SVC python3.12 -m venv $APP/.venv-speech; fi
sudo -u $SVC $APP/.venv-speech/bin/pip install -q --upgrade pip
sudo -u $SVC $APP/.venv-speech/bin/pip install -q -r $APP/requirements-speech.txt

log "Backend packages"
sudo -u $SVC bash -c "cd \"$BACKEND\" && npm ci --omit=dev --no-audit --no-fund"

log "Database"
systemctl enable --now postgresql
RUNS="$APP/FYP_model_data_drive/FYP/four_class/four_class_v1"
as_app() { sudo -u $SVC bash -c "cd \"$BACKEND\" && $*"; }
fresh_db=$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='fedhealth'" || true)
if [[ -z "$fresh_db" && -f "$DB_DUMP" ]]; then
  echo "restoring $DB_DUMP"
  as_app node scripts/db-setup.js >/dev/null   # creates the fedhealth_app role and an empty database
  sudo -u postgres dropdb fedhealth
  sudo -u postgres createdb fedhealth
  sudo -u postgres pg_restore --no-owner --role=postgres -d fedhealth "$DB_DUMP"
  as_app node scripts/db-setup.js               # re-grants and applies any newer migration
elif [[ -z "$fresh_db" ]]; then
  as_app node scripts/db-setup.js
  as_app node scripts/register-model.js
  as_app node scripts/register-model.js --bundle "\"$RUNS/seed52/centralized/model\"" \
    --metrics "\"$RUNS/final_test/seed52_centralized_metrics.json\"" --no-activate
  as_app node scripts/import-fl-history.js --all "\"$RUNS\""
  as_app node scripts/seed-help-portal.js
  as_app node scripts/create-demo-users.js
else
  as_app node scripts/db-setup.js
fi

log "Services"
unit() { # name, description, workdir, exec, extra env lines
  cat > /etc/systemd/system/fedhealth-$1.service <<EOF
[Unit]
Description=FedHealth $2
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=$SVC
WorkingDirectory=$3
ExecStart=$4
Restart=always
RestartSec=5
Environment=TF_CPP_MIN_LOG_LEVEL=2
Environment=INFERENCE_API_KEY=$API_KEY
$5
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
}
unit inference "inference (primary model, seed 42)" "$APP" "$APP/.venv/bin/python \"$APP/Module 6 Domain API/app.py\"" \
"Environment=HOST=127.0.0.1
Environment=PORT=8000
Environment=FEDHEALTH_REPLICA_ROLE=primary
Environment=\"FEDHEALTH_MODEL_DIR=$RUNS/seed42/centralized/model\"
Environment=\"FEDHEALTH_BACKUP_MODEL_DIR=$RUNS/seed52/centralized/model\""
unit inference-backup "inference backup replica (seed 52)" "$APP" "$APP/.venv/bin/python \"$APP/Module 6 Domain API/app.py\"" \
"Environment=HOST=127.0.0.1
Environment=PORT=8001
Environment=FEDHEALTH_REPLICA_ROLE=backup
Environment=\"FEDHEALTH_MODEL_DIR=$RUNS/seed52/centralized/model\""
unit speech "speech-to-text (Whisper)" "$APP" "$APP/.venv-speech/bin/python \"$APP/Module 6 Domain API/speech_service.py\"" \
"Environment=HOST=127.0.0.1
Environment=SPEECH_PORT=8002
Environment=HF_HOME=/var/lib/$SVC/hf"
unit backend "backend API" "$BACKEND" "/usr/bin/node src/bootstrap.js" \
"Environment=FEDERATION_PYTHON=$APP/.venv/bin/python
After=fedhealth-inference.service"
systemctl daemon-reload
for s in inference inference-backup speech backend; do systemctl enable -q fedhealth-$s; systemctl restart fedhealth-$s; done

log "HTTPS (Caddy + Let's Encrypt)"
cat > /etc/caddy/Caddyfile <<EOF
$API_HOST {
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
EOF
systemctl enable -q caddy
systemctl reload caddy || systemctl restart caddy

log "Health"
# TensorFlow takes a minute or two to load the models on first start.
for port in 4000 8000 8001; do
  for i in $(seq 1 60); do curl -fsS http://127.0.0.1:$port/health >/dev/null 2>&1 && break; sleep 3; done
done
for u in 8000/health 8001/health 8002/health 4000/health 4000/health/inference; do
  printf '%-28s %s\n' "127.0.0.1:$u" "$(curl -fsS -o /dev/null -w '%{http_code}' http://127.0.0.1:$u || echo down)"
done
echo
echo "API:      https://$API_HOST   (set VITE_API_URL to this on Vercel)"
echo "Website:  $WEB_ORIGIN"
echo "Logs:     journalctl -u fedhealth-backend -f   (also -inference, -inference-backup, -speech)"

log "Daily database backups"
bash "$APP/deploy/oracle/install-backups.sh"
