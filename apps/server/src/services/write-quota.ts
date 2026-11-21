import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { transaction } from '../db.ts';
import type { Db } from '../db.ts';

export interface WriteQuotaConfig { dailyLimit: number; principalDailyLimit: number }

/** Reserves action steps atomically. Call from the same transaction that confirms and queues them. */
export function reserveDemoWrites(db: Db, input: {
  ownerId: string; count: number; day: string; now: string; limits: WriteQuotaConfig;
}): void {
  if (!Number.isInteger(input.count) || input.count < 1) throw new Error('write quota count must be positive');
  transaction(db, () => {
    if ((input.limits.principalDailyLimit > 0 && input.count > input.limits.principalDailyLimit) ||
        (input.limits.dailyLimit > 0 && input.count > input.limits.dailyLimit)) {
      throw new ApiError('RATE_LIMITED', 'the daily demo write limit is used up');
    }
    const reserve = (table: 'demo_write_usage' | 'demo_write_global_usage', key: string, limit: number): boolean => {
      if (limit === 0) return true;
      const columns = table === 'demo_write_usage' ? '(owner_id, day, writes, updated_at)' : '(day, writes, updated_at)';
      const values = table === 'demo_write_usage' ? '?, ?, ?, ?' : '?, ?, ?';
      const conflict = table === 'demo_write_usage' ? '(owner_id, day)' : '(day)';
      const where = table === 'demo_write_usage' ? 'owner_id = excluded.owner_id AND day = excluded.day' : 'day = excluded.day';
      const params = table === 'demo_write_usage'
        ? [key, input.day, input.count, input.now, limit]
        : [input.day, input.count, input.now, limit];
      const result = db.prepare(`INSERT INTO ${table} ${columns} VALUES (${values})
        ON CONFLICT ${conflict} DO UPDATE SET writes = writes + excluded.writes, updated_at = excluded.updated_at
        WHERE ${where} AND writes + excluded.writes <= ?`).run(...params);
      return Number(result.changes) === 1;
    };
    if (!reserve('demo_write_usage', input.ownerId, input.limits.principalDailyLimit) ||
        !reserve('demo_write_global_usage', '', input.limits.dailyLimit)) {
      throw new ApiError('RATE_LIMITED', 'the daily demo write limit is used up');
    }
  });
}

export function pruneDemoWrites(db: Db, cutoffDay: string): void {
  db.prepare('DELETE FROM demo_write_usage WHERE day < ?').run(cutoffDay);
  db.prepare('DELETE FROM demo_write_global_usage WHERE day < ?').run(cutoffDay);
}
