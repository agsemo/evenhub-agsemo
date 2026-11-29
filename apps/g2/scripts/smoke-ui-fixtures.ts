/** A source timestamp and an explicitly future calendar date for a synthetic handoff. */
export function futureDueFixture(nowMs: number, daysAhead = 7): { messageDate: number; dueDate: string } {
  const messageDate = Math.floor(nowMs / 1000);
  const messageAtMs = messageDate * 1000;
  const dueDate = new Date(messageAtMs + daysAhead * 86_400_000).toISOString().slice(0, 10);
  return { messageDate, dueDate };
}
