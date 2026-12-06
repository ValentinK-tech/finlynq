-- Enable Banking operator configuration (self-hosted installs only), 2026-12-04.
--
-- One row, set from Settings by an admin on a self-hosted install
-- (PF_SELF_HOSTED=true). The application id is not secret. The RSA private key is
-- stored only as AES-256-GCM ciphertext under a key derived from PF_STAGING_KEY
-- (src/lib/external-import/enable-banking-config.ts). The fingerprint is a hash of
-- the public key, so the UI can show which key is in use without the key.
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS enable_banking_operator_config (
  id integer PRIMARY KEY CHECK (id = 1),
  application_id text NOT NULL,
  private_key_cipher text NOT NULL,
  key_fingerprint text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);
