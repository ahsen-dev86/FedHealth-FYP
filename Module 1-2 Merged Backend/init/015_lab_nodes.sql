-- FedHealth — 015_lab_nodes.sql
--
-- Lab nodes: the Docker container a lab runs next to its data. A node proves
-- which lab it belongs to with a node key that the lab engineer (or an admin)
-- creates on the Lab Node page; only the key's SHA-256 is stored. With a key the
-- node may report ONLY aggregates (heartbeats, row counts, validation reasons,
-- label counts, events): no patient rows ever reach these tables.
--
--   lab_node_keys        one active key per lab (a new key revokes the old one)
--   lab_node_status      latest heartbeat details per lab (one row per lab)
--   lab_node_slots       heartbeats bucketed into 30-minute slots (uptime, 24 h strip)
--   lab_node_summaries   the node's latest local-data validation summaries
--   lab_node_events      activity log shown on the Lab Node page

CREATE TABLE lab_node_keys (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    lab_id        UUID NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    key_prefix    TEXT NOT NULL CHECK (key_prefix ~ '^fhn_[A-Za-z0-9_-]{8}$'),
    key_hash      TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
    created_by    UUID REFERENCES users(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ,
    revoked_at    TIMESTAMPTZ,
    revoked_by    UUID REFERENCES users(id)
);
CREATE UNIQUE INDEX uq_lab_node_keys_active ON lab_node_keys(lab_id) WHERE revoked_at IS NULL;

CREATE TABLE lab_node_status (
    lab_id             UUID PRIMARY KEY REFERENCES labs(id) ON DELETE CASCADE,
    key_id             UUID REFERENCES lab_node_keys(id) ON DELETE SET NULL,
    first_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_heartbeat_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    node_started_at    TIMESTAMPTZ,
    client_version     TEXT CHECK (length(client_version) <= 80),
    encryption         JSONB NOT NULL DEFAULT '{}'::jsonb,
    transport          TEXT CHECK (transport IN ('TLS', 'HTTP'))
);

CREATE TABLE lab_node_slots (
    lab_id      UUID NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    slot_start  TIMESTAMPTZ NOT NULL,
    beats       INT NOT NULL DEFAULT 1 CHECK (beats > 0),
    PRIMARY KEY (lab_id, slot_start)
);

CREATE TABLE lab_node_summaries (
    id           BIGSERIAL PRIMARY KEY,
    lab_id       UUID NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- { files, rows_total, rows_accepted, flagged:[{reason,count}], by_label:[{condition,count}] }
    summary      JSONB NOT NULL CHECK (jsonb_typeof(summary) = 'object')
);
CREATE INDEX idx_lab_node_summaries_lab ON lab_node_summaries(lab_id, received_at DESC);

CREATE TABLE lab_node_events (
    id       BIGSERIAL PRIMARY KEY,
    lab_id   UUID NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
    at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    level    TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
    origin   TEXT NOT NULL CHECK (origin IN ('node', 'server')),
    message  TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 300)
);
CREATE INDEX idx_lab_node_events_lab ON lab_node_events(lab_id, at DESC);

GRANT SELECT, INSERT, UPDATE ON lab_node_keys, lab_node_status, lab_node_slots TO fedhealth_app;
GRANT SELECT, INSERT ON lab_node_summaries, lab_node_events TO fedhealth_app;
GRANT USAGE, SELECT ON SEQUENCE lab_node_summaries_id_seq, lab_node_events_id_seq TO fedhealth_app;
