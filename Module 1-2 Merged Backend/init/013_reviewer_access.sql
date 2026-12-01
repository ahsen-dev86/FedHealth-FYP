-- FedHealth — 013_reviewer_access.sql
--
-- Time-limited reviewer access (e.g. for project supervisors and evaluators):
--   * users.username: an optional sign-in name, used instead of the email.
--   * users.mfa_exempt: the account signs in with username + password only.
--   * users.access_expires_at: after this moment the account cannot sign in
--     and any session it holds stops working.
-- An MFA-exempt account MUST have an expiry date (enforced below), so a
-- convenience login can never become a permanent weak point. Accounts are
-- created by scripts/create-reviewer-account.js, never through sign-up.

ALTER TABLE users
    ADD COLUMN username CITEXT UNIQUE
        CHECK (username IS NULL OR username ~ '^[a-zA-Z0-9][a-zA-Z0-9._-]{2,39}$'),
    ADD COLUMN mfa_exempt BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN access_expires_at TIMESTAMPTZ,
    ADD CONSTRAINT chk_users_mfa_exempt_expires
        CHECK (NOT mfa_exempt OR access_expires_at IS NOT NULL);

COMMENT ON COLUMN users.mfa_exempt IS
    'Reviewer account that signs in without MFA; always time-limited (access_expires_at)';
