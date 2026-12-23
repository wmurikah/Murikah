-- Engr 015. Idempotent. No mail is queued or reset by this script.
CREATE TABLE IF NOT EXISTS email_delivery (
  notification_id TEXT PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  lease TEXT,
  lease_until TEXT,
  first_submit_at TEXT,
  provider_id TEXT,
  accepted_at TEXT,
  receipt TEXT,
  receipt_at TEXT,
  review TEXT
);
CREATE INDEX IF NOT EXISTS ix_email_provider ON email_delivery(provider_id);
