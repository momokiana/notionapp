import type { AssistantItem, AssistantState } from "@xiaoaixiaoai/protocol";
import { chatFeed } from "../../../../packages/protocol/src/chat-presentation.ts";

export type PresentReport = (item: AssistantItem) => (() => void) | undefined;

/** A broadcast can request attention, never supply its contents. Take a
 * batch when starting the read, leaving later arrivals for the next read. */
export function reportAlerts(present: PresentReport) {
  let pending = new Set<string>();
  const active = new Map<string, () => void>();
  return {
    queue(id: string) { pending.add(id); },
    begin() {
      const batch = pending;
      pending = new Set();
      return (state: AssistantState) => {
        if (!batch.size && !active.size) return;
        const watches = [...(state.supervisions ?? []), ...(state.supervisionHistory ?? [])];
        const visible = new Set<string>();
        for (const row of chatFeed(state.items, watches)) {
          if (row.kind !== "item" || !row.item.notice) continue;
          visible.add(row.id);
          if (!batch.has(row.id) || active.has(row.id)) continue;
          const close = present(row.item);
          if (close) active.set(row.id, close);
        }
        for (const [id, close] of active) {
          if (!visible.has(id)) { close(); active.delete(id); }
        }
      };
    },
    clear() {
      pending.clear();
      for (const close of active.values()) close();
      active.clear();
    },
  };
}
