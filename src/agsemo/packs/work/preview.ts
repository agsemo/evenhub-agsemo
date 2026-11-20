import type { ProposalDue } from '../../../../contracts/agsemo.types.ts';
import { formatDueLabel } from '../../core/due.ts';
import type { ItemDue } from '../../core/due.ts';

/**
 * The due line of a preview. A missing due date is stated plainly, a present one shows the full
 * date, the time and the zone, for example `Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)`.
 */
export function describeDue(due: ProposalDue | null): string {
  if (due === null) return 'No due date will be set';
  return `Due: ${formatDueLabel(due.at, due.timezone)}`;
}

/**
 * The due line of an item card. A due date that could not be resolved says so, so the user sees that
 * nothing was guessed. `timezone` is the zone the date is shown in.
 */
export function describeItemDue(due: ItemDue, timezone: string): string {
  switch (due.status) {
    case 'NONE':
      return 'No due date';
    case 'NEEDS_CLARIFICATION':
      return 'Due: needs clarification';
    case 'SET':
      return describeDue({ at: due.at, timezone });
  }
}
