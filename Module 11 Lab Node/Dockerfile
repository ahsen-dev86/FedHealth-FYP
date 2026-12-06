# FedHealth lab node image. Build context: the repository root
# (docker compose build, from this folder). Contains ONLY the node agent, the
# shared four-class contract and the federated-training client (NumPy network,
# Module 4 weight fingerprint, Module 5 Paillier helpers): no backend, website,
# database, model files or other labs' data.
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/data HEALTH_FILE=/tmp/fedhealth-node-ok
RUN useradd --system --uid 10001 --no-create-home fedhealth
WORKDIR /app
COPY ["Module 11 Lab Node/requirements.txt", "node/requirements.txt"]
RUN pip install --no-cache-dir -r node/requirements.txt
COPY ["fedhealth_ml/__init__.py", "fedhealth_ml/"]
COPY ["Module 3 ML/schema.py", "Module 3 ML/"]
COPY ["Module 4 FL/numpy_ann.py", "Module 4 FL/aggregation.py", "Module 4 FL/"]
COPY ["Module 5 Encryption/paillier_utils.py", "Module 5 Encryption/"]
COPY ["Module 11 Lab Node/node_agent.py", "Module 11 Lab Node/fl_client.py", "node/"]
USER fedhealth
# Healthy = FedHealth accepted a heartbeat in the last 2 minutes.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import os,sys,time; f=os.environ['HEALTH_FILE']; sys.exit(0 if os.path.exists(f) and time.time()-os.path.getmtime(f) < 120 else 1)"
CMD ["python", "node/node_agent.py"]
