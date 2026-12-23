// Also used by migration 015. Safe on existing databases and on the first
// Worker invocation after a deployment. No historical row is reset.
export const deliverySchema = `CREATE TABLE IF NOT EXISTS email_delivery (
  notification_id TEXT PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  lease TEXT,
  lease_until TEXT,
  first_submit_at TEXT,
  provider_id TEXT,
  accepted_at TEXT,
  receipt TEXT,
  receipt_at TEXT,
  review TEXT
)`;
export const deliveryIndex =
  'CREATE INDEX IF NOT EXISTS ix_email_provider ON email_delivery(provider_id)';
