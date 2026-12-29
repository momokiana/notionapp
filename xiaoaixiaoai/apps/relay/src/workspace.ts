import type { ServerResponse } from "node:http";
import type { Agent, AssistantState, Device } from "@xiaoaixiaoai/protocol";
import { authorizedWatches } from "../../../packages/protocol/src/activity.ts";
import { viewerSends } from "../../../packages/protocol/src/visibility.ts";

// An HTTP client doesn't need a second, less restricted agent directory.
// Join a single authenticated view to the live directory before serialising it.
export function workspace(state: AssistantState, devices: Device[], agents: Agent[], now: number) {
  const live = {
    link: "online", projects: state.projects,
    devices: Object.fromEntries(devices.map(d => [d.id, d])),
    agents: Object.create(null) as Record<string, Agent[]>,
  };
  for (const agent of agents) (live.agents[agent.deviceId] ??= []).push(agent);
  const { watches, deadline } = authorizedWatches(
    [...(state.supervisions ?? []), ...(state.supervisionHistory ?? [])], state.grants, live, now);
  const sends = viewerSends(state, live, now);
  const ids = new Set(watches.map(w => w.id));
  const history = new Set(state.supervisionHistory?.map(s => s.id));
  const until = Math.min(deadline, sends.expiresAt ?? Infinity, now + (state.refreshAfter ?? Infinity));
  return {
    ...state,
    items: state.items.filter(i => {
      const id = i.supervisionId ?? i.action?.supervisionId;
      return !id || ids.has(id);
    }),
    supervisions: watches.filter(s => !history.has(s.id)),
    supervisionHistory: watches.filter(s => history.has(s.id)),
    visibleSends: sends.items.map(i => i.action!.id),
    ...(Number.isFinite(until) && { refreshAfter: Math.max(1, until - now) }),
  };
}

// Admin credentials never open a viewer socket. Wake a bounded HTTP read
// with a cursor only. Actual content always goes through a fresh auth check.
export class WorkspaceChanges {
  private generation = Date.now().toString(36);
  private revision = 0;
  private waiting = new Set<() => void>();

  get cursor() { return this.generation + "-" + this.revision; }

  invalidate() {
    this.revision++;
    for (const wake of this.waiting) wake();
  }

  watch(res: ServerResponse, cursor: string | null, send: (revision: string) => void) {
    if (cursor !== this.cursor) return send(this.cursor);
    if (this.waiting.size >= 32) return res.writeHead(503).end();
    const cancel = () => {
      clearTimeout(timer);
      this.waiting.delete(wake);
      res.off("close", cancel);
    };
    const wake = () => {
      cancel();
      if (!res.destroyed) send(this.cursor);
    };
    const timer = setTimeout(wake, 22_000);
    this.waiting.add(wake);
    res.once("close", cancel);
  }
}
