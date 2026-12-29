import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AssistantState } from "@xiaoaixiaoai/protocol";
import { activityRows, visibleActivity } from "../../../../packages/protocol/src/activity.ts";
import { createRelayApi, type StoredAuth } from "./api";
import { reportAlerts, type PresentReport } from "./report-alerts";

export type DeskApi = ReturnType<typeof createRelayApi>;
export interface Workbench {
  auth: StoredAuth;
  subscribe: (update: (online: boolean) => void) => () => void;
  badge: (count: number) => void;
}

// Events invalidate a snapshot. Never merge a broadcast into a private
// approval, receipt or handover. Drop late responses across reset/logout.
export function useWorkspace(api: DeskApi | null, present: PresentReport) {
  const [assistant, set] = useState<(AssistantState & { release: string }) | null>(null);
  const [error, setError] = useState("");
  const [now, tick] = useState(Date.now);
  const request = useRef<(clear: boolean, online: boolean, notice?: string) => void>(() => {});
  const refresh = useCallback((clear = false, online = true, notice?: string) => request.current(clear, online, notice), []);
  useEffect(() => {
    set(null);
    setError("");
    if (!api) return;
    const alerts = reportAlerts(present);
    let current = true, online = true, reading = false, again = false, epoch = 0;
    let retry = 0, expiry = 0, delay = 0;
    const run = async () => {
      if (!current || !online) return;
      if (reading) { again = true; return; }
      reading = true;
      const id = epoch, start = Date.now();
      const confirm = alerts.begin();
      try {
        const state = await api.getAssistant();
        if (!current || id !== epoch) return;
        clearTimeout(expiry);
        const ttl = state.refreshAfter;
        if (ttl !== undefined && ttl <= Date.now() - start) { refresh(true); return; }
        if (ttl !== undefined) expiry = window.setTimeout(() => refresh(true),
          Math.min(2_000_000_000, Math.max(1, ttl - (Date.now() - start))));
        set(state);
        tick(Date.now());
        setError("");
        confirm(state);
      } catch (e) {
        if (current && id === epoch) {
          alerts.clear();
          set(null);
          setError((e as Error).message);
          retry = window.setTimeout(() => refresh(), 5000);
        }
      } finally {
        reading = false;
        if (current && again) { again = false; refresh(false, online); }
      }
    };
    request.current = (clear, connected, notice) => {
      online = connected;
      if (clear || !online) { epoch++; set(null); clearTimeout(expiry); alerts.clear(); }
      clearTimeout(retry);
      if (!online) { setError("连接已断开，恢复后再核对"); return; }
      if (notice) alerts.queue(notice);
      if (!delay) delay = window.setTimeout(() => { delay = 0; void run(); }, 60);
    };
    const resume = () => { if (!document.hidden && online) refresh(true); };
    document.addEventListener("visibilitychange", resume);
    const clock = window.setInterval(() => tick(Date.now()), 30_000);
    return () => {
      current = false;
      alerts.clear();
      request.current = () => {};
      clearTimeout(delay);
      clearTimeout(expiry);
      clearTimeout(retry);
      clearInterval(clock);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [api, refresh, present]);

  const view = useMemo(() => {
    const watches = [...(assistant?.supervisions ?? []), ...(assistant?.supervisionHistory ?? [])];
    const items = assistant?.items ?? [];
    const visible = new Set(assistant?.visibleSends);
    const sends = items.filter(i => i.action && visible.has(i.action.id));
    const rows = activityRows({ watches, items, sends, now, works: assistant?.works ?? [], affairs: assistant?.affairs ?? [] });
    const all = visibleActivity(rows, "all");
    return { watches, rows, lead: all[0], count: all.filter(r => r.waiting).length };
  }, [assistant, now]);
  return { ...view, assistant, error, refresh, now };
}

export type Workspace = ReturnType<typeof useWorkspace>;
