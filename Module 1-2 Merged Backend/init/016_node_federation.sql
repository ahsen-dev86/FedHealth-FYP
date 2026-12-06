-- FedHealth — 016_node_federation.sql
--
-- Federated training across real lab nodes (Module 11). An administrator
-- starts a run with chosen labs; each round every lab's node downloads the
-- global network, trains on its own rows and sends back only its update:
--   * plaintext runs: the updated weights (FedAvg on the server);
--   * Paillier runs: ciphertext only. The server stores the public modulus,
--     adds ciphertexts and never decrypts (the labs hold the private key).
-- Patient rows never reach these tables. Each lab also reports the integer
-- confusion matrix of the network it received, scored on its own rows, so the
-- server can follow progress even when it cannot see the weights.
--
--   fl_node_runs     one row per run (one running at a time)
--   fl_node_rounds   per round: the global network the labs train from, the result
--   fl_node_updates  per lab and round: counts, fingerprints, timings, the update
--                    itself (cleared once the round is aggregated)

CREATE TABLE fl_node_runs (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    status               TEXT NOT NULL DEFAULT 'running'
                         CHECK (status IN ('running', 'finished', 'failed', 'stopped')),
    encryption           TEXT NOT NULL CHECK (encryption IN ('none', 'paillier')),
    key_bits             INT,
    key_id               TEXT CHECK (key_id ~ '^[0-9a-f]{16}$'),
    -- Paillier modulus n (decimal). PostgreSQL regex repetition stops at 255, hence length().
    public_n             TEXT CHECK (public_n ~ '^[0-9]+$' AND length(public_n) BETWEEN 100 AND 1300),
    start                TEXT NOT NULL CHECK (start IN ('deployed', 'scratch')),
    total_rounds         INT NOT NULL CHECK (total_rounds BETWEEN 1 AND 30),
    current_round        INT NOT NULL DEFAULT 1,
    local_epochs         INT NOT NULL CHECK (local_epochs BETWEEN 1 AND 20),
    lr                   DOUBLE PRECISION NOT NULL CHECK (lr > 0 AND lr < 1),
    batch_size           INT NOT NULL CHECK (batch_size BETWEEN 1 AND 1024),
    seed                 INT NOT NULL,
    lab_ids              UUID[] NOT NULL CHECK (cardinality(lab_ids) BETWEEN 1 AND 50),
    spec                 JSONB NOT NULL,
    preprocessor         JSONB NOT NULL,
    preprocessor_sha256  TEXT NOT NULL CHECK (preprocessor_sha256 ~ '^[0-9a-f]{64}$'),
    parameters           INT NOT NULL,
    round_timeout_s      INT NOT NULL DEFAULT 900 CHECK (round_timeout_s BETWEEN 60 AND 86400),
    start_validation     JSONB,
    final_validation     JSONB,
    final_pooled         JSONB,
    started_by           UUID REFERENCES users(id),
    started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at             TIMESTAMPTZ,
    error                TEXT CHECK (length(error) <= 500),
    CHECK ((encryption = 'paillier') = (public_n IS NOT NULL AND key_id IS NOT NULL AND key_bits IS NOT NULL))
);
CREATE UNIQUE INDEX uq_fl_node_runs_running ON fl_node_runs((true)) WHERE status = 'running';

-- Round r: labs train from `input` (round 1: the starting weights, plaintext;
-- later rounds: the previous aggregate). round total_rounds + 1 is the final
-- evaluation only (labs score the last aggregate; nobody trains).
CREATE TABLE fl_node_rounds (
    run_id          UUID NOT NULL REFERENCES fl_node_runs(id) ON DELETE CASCADE,
    round_number    INT NOT NULL CHECK (round_number >= 1),
    opened_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    input_weights   TEXT,              -- JSON list of tensors (plaintext input)
    input_cipher    TEXT,              -- serialized E(sum n_i * w_i) (Paillier input)
    input_total     INT,               -- N to divide by after decrypting
    input_sha256    TEXT CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),  -- known only for plaintext input
    aggregating_at  TIMESTAMPTZ,
    closed_at       TIMESTAMPTZ,
    total_examples  INT,
    pooled          JSONB,             -- labs' confusion matrices of `input`, summed
    validation      JSONB,             -- server's held-out validation of the aggregate (plaintext only)
    seconds         DOUBLE PRECISION,
    PRIMARY KEY (run_id, round_number),
    CHECK (input_weights IS NOT NULL OR input_cipher IS NOT NULL)
);

CREATE TABLE fl_node_updates (
    run_id           UUID NOT NULL,
    round_number     INT NOT NULL,
    lab_id           UUID NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    train_rows       INT CHECK (train_rows > 0),
    received_sha256  TEXT NOT NULL CHECK (received_sha256 ~ '^[0-9a-f]{64}$'),
    returned_sha256  TEXT CHECK (returned_sha256 ~ '^[0-9a-f]{64}$'),
    update_weights   TEXT,             -- plaintext update, cleared after aggregation
    update_cipher    TEXT,             -- ciphertext update, cleared after aggregation
    payload_bytes    INT NOT NULL CHECK (payload_bytes >= 0),
    eval_rows        INT NOT NULL CHECK (eval_rows > 0),
    eval_confusion   JSONB NOT NULL,
    local_loss       DOUBLE PRECISION,
    train_seconds    DOUBLE PRECISION,
    encrypt_seconds  DOUBLE PRECISION,
    PRIMARY KEY (run_id, round_number, lab_id),
    FOREIGN KEY (run_id, round_number) REFERENCES fl_node_rounds(run_id, round_number) ON DELETE CASCADE
);
CREATE INDEX idx_fl_node_updates_lab ON fl_node_updates(lab_id, received_at DESC);

GRANT SELECT, INSERT, UPDATE ON fl_node_runs, fl_node_rounds, fl_node_updates TO fedhealth_app;
