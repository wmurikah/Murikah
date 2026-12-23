import { createHash } from 'node:crypto';
import { deliverySchema, deliveryIndex } from '../../src/lib/engr/notify/deliverySchema.ts';
import type { Migration } from './types.ts';

export const emailDelivery: Migration = {
  id: '015',
  description: 'Email dispatch claims, provider acknowledgements and receipts',
  checksum: createHash('sha256')
    .update(deliverySchema + deliveryIndex)
    .digest('hex'),
  async up(db) {
    await db.execute(deliverySchema);
    await db.execute(deliveryIndex);
  },
};
