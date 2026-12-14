import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Migration } from './types.ts';

export const attachmentContent: Migration = {
  id: '012',
  description:
    'Store private request and supporting job card uploads alongside attachment metadata',
  checksum: createHash('sha256')
    .update(readFileSync(new URL(import.meta.url)))
    .digest('hex'),
  async up(db) {
    const result = await db.execute('PRAGMA table_info(attachments)');
    if (!result.rows.some((row) => row.name === 'file_content')) {
      await db.execute('ALTER TABLE attachments ADD COLUMN file_content BLOB');
    }
    await db.execute(`CREATE INDEX IF NOT EXISTS ix_work_order_thread
      ON notifications(org_id, entity_id, sent_at, created_at)
      WHERE entity_type = 'work_order'`);
  },
};
