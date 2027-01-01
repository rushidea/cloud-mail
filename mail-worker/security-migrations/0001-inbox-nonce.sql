-- Apply ONLY to an isolated security-metadata D1, never the mailbox D1.
CREATE TABLE inbox_nonce (
  nonce_hash TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX inbox_nonce_expiry ON inbox_nonce(expires_at);
CREATE INDEX inbox_nonce_created ON inbox_nonce(created_at);
