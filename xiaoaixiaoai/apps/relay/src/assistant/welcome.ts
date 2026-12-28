import type { AssistantMemoryItem, AssistantState } from "@xiaoaixiaoai/protocol";

type Cue = NonNullable<AssistantState["welcome"]>;

/** A glanceable home cue is an explicit preference, never inferred from
 * saved prose. Unknown slots and legacy notes produce no personalization. */
export function welcomeCue(rows: readonly AssistantMemoryItem[], now: number): Cue | undefined {
  const row = rows.filter(r => r.category === "preference" && r.source !== "seed" &&
    (!r.expiresAt || r.expiresAt > now) && r.slotKey === "welcome")
    .sort((a,b) => b.updatedAt - a.updatedAt)[0];
  if (!row) return;
  const expiresAt = Math.min(row.expiresAt ?? Infinity, now + 30 * 60_000);
  const value = row.content;
  if (value === "brief" || value === "listen") return { tone: value, expiresAt };
  if (value === "walk" || value === "book" || value === "music" || value === "game") return { topic: value, expiresAt };
}
