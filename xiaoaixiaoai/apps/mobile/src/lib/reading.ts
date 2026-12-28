/** Seeing the top edge of a bubble is not seeing its message. Use the last
 * readable bubble, including a long one that fills the whole view. */
export function readingPosition(
  rows: readonly { id: string }[],
  positions: ReadonlyMap<string, { y: number; height: number }>,
  offset: number,
  height: number,
) {
  if (height <= 0) return;
  return rows.findLast((row) => {
    const rect = positions.get(row.id);
    if (!rect || rect.height <= 0) return false;
    const visible = Math.min(offset + height, rect.y + rect.height) - Math.max(offset, rect.y);
    return visible >= Math.min(60, rect.height);
  })?.id;
}

/** An older alert can move the viewport back without making a newer reply
 * unread. Compare transcript order only. A receipt outside the loaded pages
 * must not prevent reading a new reply. */
export function canAdvanceReading(
  rows: readonly { id: string; partial?: boolean; truncated?: boolean }[],
  reading: string | undefined,
  visible: string | undefined,
) {
  if (!visible || visible === reading) return false;
  const next = rows.findIndex((row) => row.id === visible);
  const row = rows[next];
  if (!row || row.partial || row.truncated) return false;
  return !reading || next > rows.findIndex((r) => r.id === reading);
}
