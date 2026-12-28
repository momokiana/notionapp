import { noticeGrant } from "./notice-publisher.ts";
import { effectiveAgentStatus, type Affair, type Agent, type AgentStatus, type Reminder } from "@xiaoaixiaoai/protocol";
import { active, followsTarget, originOf, sameOrigin } from "./affairs.ts";
import type { StoredAffair } from "./agenda.ts";
import type { AssistantOptions, PublishNotice } from "./assistant-ports.ts";
import { sameConversation } from "./project-bindings.ts";
import type { Supervisions } from "./supervisions.ts";
import type { WakeEngine } from "./wake-engine.ts";

interface Ports {
  wake: WakeEngine;
  now: () => number;
  closed: () => boolean;
  agentByKey: (key: string) => Agent | undefined;
  later: (ms: number, fn: () => Promise<void>) => void;
  boardChanged: () => void;
  cancelReminder: (id: string) => boolean;
  emit: PublishNotice;
  handleOf: (a: Agent) => string;
  reminders: () => readonly Reminder[];
  runSupervision: Supervisions["runSupervision"];
  supervisionsFor: Supervisions["supervisionsFor"];
  affairs: () => readonly StoredAffair[];
  opts: Pick<AssistantOptions,
    "batchSize" | "batchWindowMs" | "blockedDelayMs" | "doneDelayMs" |
    "noticeGapMs" | "subagentPollMs" | "subagentWaitMs"
  >;
}

type Target = NonNullable<ReturnType<WakeEngine["target"]>>;
type Transition = {
  agent: Agent;
  status: AgentStatus;
  at: number;
  target?: Target;
  available: boolean;
  completion?: boolean;
  summary?: { reason: string; stage: string };
};

/** A status edge can schedule a wake. It carries no permission, prose,
 * recommendation or implied request to inspect a terminal. */
export class AgentWatches {
  private readonly ports: Ports;
  private seen = new Map<string, Transition>();
  private lastNotice = new Map<string, number>();
  private touched = new Map<string, { at: number; session?: string; origin?: Affair["origin"] }>();
  private stops = new Set<Transition>();

  constructor(ports: Ports) {
    this.ports = ports;
  }

  private annotations(field: "reason" | "stage") {
    const result = new Map<string, string>();
    for (const [key, edge] of this.seen) {
      if (edge.summary && this.current(edge)) result.set(key, edge.summary[field]);
    }
    return result;
  }
  get summaries() {
    return this.annotations("reason");
  }
  get phases() {
    return this.annotations("stage");
  }

  restore(agent: string, at: number, session?: string, origin?: Affair["origin"]) {
    if (session && origin && at > (this.touched.get(agent)?.at ?? 0))
      this.touched.set(agent, { at, session, origin });
  }
  touchedAgent(agent: Agent) {
    this.restore(agent.key, this.ports.now(), agent.sessionKey, originOf(agent));
  }
  noteUserTouch(key: string) {
    const a = this.ports.agentByKey(key);
    if (a && !this.ports.closed()) this.touchedAgent(a);
  }

  onAgents(device: string, agents: Agent[]): void {
    const p = this.ports;
    if (p.closed()) return;
    const snapshot = new Map(agents.filter((a) => a.deviceId === device && !a.isShell).map((a) => [a.key, a]));
    for (const [key, edge] of this.seen) {
      if (edge.agent.deviceId === device && !snapshot.has(key)) this.seen.delete(key);
    }
    for (const a of snapshot.values()) {
      const before = this.seen.get(a.key);
      const prev = before && sameConversation(before.agent, a) ? before : undefined;
      const status = effectiveAgentStatus(a);
      const completion = p.affairs().some(f => f.onCompletion && active(f) && followsTarget(f, a) &&
        p.wake.follows(a, f.grantVersion));
      if (prev && prev.agent.turn === a.turn && (prev.status === status || (prev.status === "done" && status === "idle"))) {
        prev.status = status;
        prev.completion ||= completion;
        continue;
      }
      const target = p.wake.target(a);
      const edge = {
        agent: { ...a }, status, at: p.now(), target, available: p.wake.available,
        // A completion watch owns this status transition, even if it ends
        // between the reply and the delayed generic stop notification.
        completion: completion || (prev?.completion && prev.status === "working" &&
          prev.agent.turn === a.turn && prev.target?.version === target?.version),
      };
      this.seen.set(a.key, edge);
      if (!prev || !edge.target) continue;
      const newTurn = prev.agent.turn !== undefined && a.turn !== undefined && a.turn > prev.agent.turn;
      if (status === "blocked") {
        p.later(p.opts.blockedDelayMs ?? 4_000, () => this.process(edge));
      } else if ((prev.status === "working" || newTurn) && (status === "done" || status === "idle")) {
        this.stops.add(edge);
        p.later(p.opts.doneDelayMs ?? 10_000, () => this.process(edge));
      }
    }
    p.boardChanged();
  }

  private current(edge: Transition) {
    const { agent, target } = edge;
    const a = this.ports.agentByKey(agent.key);
    if (!target || !a || this.ports.closed() || this.seen.get(agent.key) !== edge ||
      !sameConversation(agent, a) || agent.turn !== a.turn ||
      !this.ports.wake.target(a, target.version)) return false;
    const status = effectiveAgentStatus(a);
    return edge.status === "blocked" ? status === "blocked" : status === "done" || status === "idle";
  }

  private watchers(edge: Transition) {
    return this.ports.reminders().filter((r) =>
      r.agent === edge.agent.key && r.until === (edge.status === "blocked" ? "blocked" : "finished") &&
      r.grantVersion === edge.target?.version && this.ports.wake.follows(edge.agent, r.grantVersion),
    );
  }

  private tracked(edge: Transition) {
    return edge.completion || this.ports.affairs().some((f) => active(f) && (f.onCompletion || f.state !== "paused") &&
      followsTarget(f, edge.agent) && this.ports.wake.follows(edge.agent, f.grantVersion));
  }

  private async process(edge: Transition): Promise<void> {
    const p = this.ports;
    const blocked = edge.status === "blocked";
    if (!blocked && !this.stops.delete(edge)) return;
    if (!this.current(edge)) return;
    const a = p.agentByKey(edge.agent.key)!;
    if (!blocked && a.subagentsWorking && p.now() - edge.at < (p.opts.subagentWaitMs ?? 30 * 60_000)) {
      this.stops.add(edge);
      p.later(p.opts.subagentPollMs ?? 15_000, () => this.process(edge));
      return;
    }
    // A previously scheduled, exact status reminder is deterministic.
    // A touch or a free-form goal never creates one.
    const watchers = this.watchers(edge);
    for (const r of watchers) {
      if (!this.current(edge) || !p.cancelReminder(r.id)) continue;
      await p.emit({
        agent: a.key, kind: "reminder", title: p.handleOf(a),
        grantVersions: noticeGrant(a.key, a.sessionKey, r.grantVersion),
        body: r.text, stage: blocked ? "等待输入" : "已停止运行",
      }, a.sessionKey);
    }
    if (!edge.available || !p.wake.available || !this.current(edge)) return;
    const sup = p.supervisionsFor(a)[0];
    if (sup) return p.runSupervision(sup, blocked ? "blocked" : "stopped", a, () => this.current(edge));
    if (watchers.length || this.tracked(edge)) return;
    const gapKey = JSON.stringify([a.key, edge.target!.version, blocked]);
    const last = this.lastNotice.get(gapKey);
    if (last !== undefined && p.now() - last < (p.opts.noticeGapMs ?? 120_000)) return;
    let group = [edge];
    if (!blocked) {
      const related = [...this.stops].filter((s) =>
        s.available && Math.abs(s.at - edge.at) <= (p.opts.batchWindowMs ?? 10_000) &&
        this.current(s) && !p.agentByKey(s.agent.key)?.subagentsWorking && !this.watchers(s).length &&
        !this.tracked(s) && !p.supervisionsFor(s.agent).length,
      );
      if (related.length + 1 >= (p.opts.batchSize ?? 4)) {
        group = [edge, ...related];
        for (const s of related) this.stops.delete(s);
      }
    }
    const result = await p.wake.assess({
      kind: blocked ? "blocked" : "stopped",
      targets: group.map((s) => s.target!),
      current: () => group.every((s) => this.current(s) && !this.tracked(s) && !p.supervisionsFor(s.agent).length),
      facts: group.map(({ agent, at }) => {
        const touch = this.touched.get(agent.key);
        return {
          agent: agent.key, at,
          touchedAt: touch && touch.session === agent.sessionKey && sameOrigin(touch.origin, agent) ? touch.at : undefined,
        };
      }),
    });
    if (!result?.current()) return;
    const single = group.length === 1;
    for (const s of group) {
      this.lastNotice.set(JSON.stringify([s.agent.key, s.target!.version, blocked]), p.now());
      if (single) s.summary = { reason: result.body, stage: result.stage };
    }
    await p.emit({
      kind: blocked ? "blocked" : "done", grantVersions: result.grantVersions,
      title: (single ? p.handleOf(a) : group.length + " 个会话") + " · " + result.title,
      body: result.body, details: result.details, verdict: result.verdict, stage: result.stage,
      agent: single ? a.key : undefined, eventId: single ? result.sources[0]?.event : undefined,
    }, single ? a.sessionKey : undefined, result.sources);
  }
}
