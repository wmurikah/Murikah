import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Migration } from './types.ts';
export const sql = readFileSync(new URL('./013_projects.sql', import.meta.url), 'utf8').replaceAll(
  '\r\n',
  '\n',
);
export const projects: Migration = {
  id: '013',
  description: 'Project teams, tasks, dependencies, internal costs and handover',
  checksum: createHash('sha256').update(sql).digest('hex'),
  async up(db) {
    await db.executeMultiple(sql);
  },
};
