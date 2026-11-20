import type { ProposalDue } from '../../../../contracts/agsemo.types.ts';
import { instantToLocalDue, zoneOffsetMs } from '../../core/proposal.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function utcOffsetLabel(offsetMs: number): string {
  const sign = offsetMs < 0 ? '-' : '+';
  const minutes = Math.abs(Math.round(offsetMs / 60_000));
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

/**
 * The due line of a preview. A missing due date is stated plainly, a present one shows the full
 * date, the time and the zone, for example `Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)`.
 */
export function describeDue(due: ProposalDue | null): string {
  if (due === null) return 'No due date will be set';
  const local = instantToLocalDue(due.at, due.timezone);
  const [date, time] = local.split('T') as [string, string];
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const offset = utcOffsetLabel(zoneOffsetMs(Date.parse(due.at), due.timezone));
  return `Due: ${MONTHS[month - 1]} ${day}, ${year}, ${time.slice(0, 5)} ${offset} (${due.timezone})`;
}
