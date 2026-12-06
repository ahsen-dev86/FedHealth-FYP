# syntax=docker/dockerfile:1
# FedHealth images. Build context: the repository root (see docker-compose.yml).
# One file, several targets, so the large Python layer (TensorFlow, XGBoost,
# Flower) is built once and shared by the inference and backend images.
#
#   ml        Flask inference service (Module 6 Domain API/app.py)
#   backend   Express API + tesseract + Python, for the federated-learning demo
#             (it runs Module 4 FL/live_federation.py) and the setup scripts
#   speech    Whisper speech-to-text (Module 6 Domain API/speech_service.py)
#   frontend  the Vite build served by nginx, proxying /api to the backend

FROM node:22-slim AS node

# ---------------------------------------------------------------- ml --------
FROM python:3.12-slim AS ml
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/app \
    TF_CPP_MIN_LOG_LEVEL=2 TF_ENABLE_ONEDNN_OPTS=0
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements-ml.txt requirements-test.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY fedhealth_ml/ fedhealth_ml/
COPY ["Module 3 ML/", "Module 3 ML/"]
COPY ["Module 4 FL/", "Module 4 FL/"]
COPY ["Module 5 Encryption/", "Module 5 Encryption/"]
COPY ["Module 6 Domain API/", "Module 6 Domain API/"]
COPY FYP_model_data_drive/ FYP_model_data_drive/
ENV HOST=0.0.0.0 PORT=8000
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD python -c "import os,sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('PORT','8000')).status==200 else 1)"
CMD ["python", "Module 6 Domain API/app.py"]

# ---------------------------------------------------------------- backend ---
FROM ml AS backend
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
WORKDIR "/app/Module 1-2 Merged Backend"
COPY ["Module 1-2 Merged Backend/package.json", "Module 1-2 Merged Backend/package-lock.json", "./"]
RUN npm ci --omit=dev --no-audit --no-fund
COPY ["Module 1-2 Merged Backend/", "./"]
# The public four-class dataset and its provenance: read by the setup scripts (model
# registry provenance), the live federated demo and the validation of federated runs
# across lab nodes (held-out validation split).
COPY ["Dataset/fedhealth_cbc_4class.csv", "Dataset/fedhealth_cbc_4class_provenance.csv", "/app/Dataset/"]
COPY ["docs/evidence/", "/app/docs/evidence/"]
COPY ["Module 9 Docker Compose/setup.js", "/app/docker/setup.js"]
ENV NODE_ENV=production PORT=4000 FEDERATION_PYTHON=python
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/bootstrap.js"]

# ---------------------------------------------------------------- speech ----
FROM python:3.12-slim AS speech
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HF_HOME=/cache/hf
WORKDIR /app
COPY requirements-speech.txt ./
RUN pip install --no-cache-dir -r requirements-speech.txt
COPY ["Module 6 Domain API/speech_service.py", "Module 6 Domain API/"]
ENV HOST=0.0.0.0 SPEECH_PORT=8002
EXPOSE 8002
CMD ["python", "Module 6 Domain API/speech_service.py"]

# ---------------------------------------------------------------- frontend --
FROM node:22-slim AS frontend-build
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
# Real API client (not the demo mock); /api is proxied by nginx to the backend.
ENV VITE_USE_MOCK=false
RUN npm run build

FROM nginx:1.27-alpine AS frontend
RUN apk add --no-cache openssl
COPY --from=frontend-build /web/dist /usr/share/nginx/html
COPY ["Module 9 Docker Compose/nginx.conf", "/etc/nginx/conf.d/default.conf"]
# Runs before nginx starts (nginx image entrypoint): makes the HTTPS certificate if there is none.
COPY --chmod=755 ["Module 9 Docker Compose/tls-init.sh", "/docker-entrypoint.d/40-fedhealth-tls.sh"]
EXPOSE 80 443
