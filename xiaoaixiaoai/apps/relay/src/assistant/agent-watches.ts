import { noticeGrant } from "./notice-publisher.ts";
import {
  effectiveAgentStatus, observationLabel, sameRuntimeObservation,
  type Affair, type Agent, type AgentStatus, type AssistantItem, type Reminder,
} from "@xiaoaixiaoai/protocol";
import { active, followsTarget, originOf, sameOrigin } from "./affairs.ts";
import type { StoredAffair } from "./agenda.ts";
import type { AssistantOptions, PublishNotice } from "./assistant-ports.ts";
import { sameConversation } from "./project-bindings.ts";
import { recentReports } from "./project-report.ts";
import type { Supervisions } from "./supervisions.ts";
import type { WakeEngine } from "./wake-engine.ts";
import { corroborates, observeRuntime, type RuntimeWatch } from "./watch-evidence.ts";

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
  items: () => readonly AssistantItem[];
  reminders: () => readonly Reminder[];
  runSupervision: Supervisions["runSupervision"];
  supervisionsFor: Supervisions["supervisionsFor"];
  affairs: () => readonly StoredAffair[];
  opts: Pick<AssistantOptions,
    "batchSize" | "batchWindowMs" | "blockedDelayMs" | "doneDelayMs" | "noticeGapMs"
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
  runtime?: RuntimeWatch;
  summary?: { reason: string; stage: string };
};
type ProgressWindow = { edge: Transition; checkedAt?: number; through?: number; scheduled?: boolean };

/** A status edge can schedule a wake. It carries no permission, prose,
 * recommendation or implied request to inspect a terminal. */
export class AgentWatches {
  private readonly ports: Ports;
  private seen = new Map<string, Transition>();
  private detached = new Map<string, RuntimeWatch>();
  private lastNotice = new Map<string, number>();
  private touched = new Map<string, { at: number; session?: string; origin?: Affair["origin"] }>();
  private settling = new Set<Transition>();
  private progress = new Map<string, ProgressWindow>();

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

  private detach(edge: Transition) {
    const key = edge.agent.key;
    if (this.seen.get(key) !== edge) return;
    this.seen.delete(key);
    this.progress.delete(key);
    this.settling.delete(edge);
    if (!edge.runtime) return;
    edge.runtime.verify = edge.runtime.pending;
    this.detached.set(key, edge.runtime);
    // At most one full host snapshot of disconnected watermarks.
    if (this.detached.size > 2000) this.detached.delete(this.detached.keys().next().value!);
  }

  onAgents(device: string, agents: Agent[]): void {
    const p = this.ports;
    if (p.closed()) return;
    const snapshot = new Map(agents.filter((a) => a.deviceId === device && !a.isShell).map((a) => [a.key, a]));
    for (const [key, edge] of this.seen) {
      if (edge.agent.deviceId === device && !snapshot.has(key)) this.detach(edge);
    }
    for (const a of snapshot.values()) {
      const before = this.seen.get(a.key);
      const prev = before && sameConversation(before.agent, a) ? before : undefined;
      const target = p.wake.target(a);
      let status = effectiveAgentStatus(a);
      const completion = p.affairs().some(f => f.onCompletion && active(f) && followsTarget(f, a) &&
        p.wake.follows(a, f.grantVersion));
      const runtime = target && observeRuntime(prev?.runtime ?? this.detached.get(a.key), a, target.version, completion);
      this.detached.delete(a.key);
      if (runtime && !corroborates(runtime, a, status)) status = "unknown";
      if (prev && prev.target?.version === target?.version && prev.agent.turn === a.turn &&
          sameRuntimeObservation(prev.agent.observation, a.observation) &&
          (prev.status === status || (prev.status === "done" && status === "idle"))) {
        prev.status = status;
        prev.completion ||= completion;
        if (prev.runtime) prev.runtime.completion ||= completion;
        continue;
      }
      if (before) this.settling.delete(before);
      const edge = {
        agent: target?.agent ?? { ...a }, status, at: p.now(), target, available: p.wake.available, runtime,
        // A completion watch owns this status transition, even if it ends
        // between the reply and the delayed generic status notification.
        completion: runtime ? runtime.completion : completion || (prev?.completion && prev.status === "working" &&
          prev.agent.turn === a.turn && prev.target?.version === target?.version),
      };
      this.seen.set(a.key, edge);
      if (status !== "working" || !runtime || !prev || prev.target?.version !== target?.version ||
          prev.agent.observation?.turnId !== a.observation?.turnId) this.progress.delete(a.key);
      if (!target) continue;
      if (runtime) {
        const observed = runtime.latest;
        const prior = prev?.runtime?.latest;
        if (status === "working" && observed?.phase === "running" && prior && prev?.target?.version === target.version &&
            observed.at! > observed.startedAt! && observed.at! > prior.at!) this.scheduleProgress(edge);
        if (!runtime.pending || status === "unknown" || status === "working") continue;
      } else {
        // Compatibility for hosts without lifecycle events. A lost observation
        // or a backwards counter cannot establish a transition to idle.
        if (!prev || prev.target?.version !== target.version) continue;
        const delta = prev.agent.turn !== undefined && a.turn !== undefined ? a.turn - prev.agent.turn : 0;
        if (delta < 0) continue;
        if (status !== "blocked" && (prev.status === "unknown" || (prev.status !== "working" && !delta))) continue;
      }
      if (status === "blocked") {
        p.later(p.opts.blockedDelayMs ?? 4_000, () => this.process(edge));
      } else if (status === "done" || status === "idle") {
        this.settling.add(edge);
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
    if (edge.runtime) return corroborates(edge.runtime, a, status);
    return !a.observation && (edge.status === "blocked" ? status === "blocked" : status === "done" || status === "idle");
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

  /** Coalesce new public timestamps without polling or interpreting text.
   * A burst keeps the original timer but only the latest edge can be read. */
  private scheduleProgress(edge: Transition) {
    const p = this.ports;
    const key = edge.agent.key;
    if (!edge.available || this.tracked(edge) || this.watchers(edge).length || p.supervisionsFor(edge.agent).length) return;
    const window = this.progress.get(key) ?? { edge };
    window.edge = edge;
    if (window.scheduled || edge.agent.observation!.at! <= (window.through ?? 0)) return;
    this.progress.set(key, window);
    window.scheduled = true;
    const gap = p.opts.noticeGapMs ?? 180_000;
    p.later(Math.max(p.opts.doneDelayMs ?? 10_000, (window.checkedAt ?? -Infinity) + gap - p.now()), async () => {
      if (this.progress.get(key) !== window) return;
      window.scheduled = false;
      window.checkedAt = p.now();
      await this.report([window.edge]);
    });
  }

  private async process(edge: Transition): Promise<void> {
    if (edge.status !== "blocked" && !this.settling.delete(edge)) return;
    if (!this.current(edge)) return;
    const group = [edge];
    try {
      await this.notify(edge, group);
    } finally {
      // A delivered, skipped or failed judgement is consumed. Only a lost
      // observation may be re-established by a later snapshot and fresh read.
      for (const s of group) if (s.runtime && this.current(s)) s.runtime.pending = false;
    }
  }

  private async notify(edge: Transition, group: Transition[]): Promise<void> {
    const p = this.ports;
    const blocked = edge.status === "blocked";
    const a = p.agentByKey(edge.agent.key)!;
    const onGap = () => {
      // A combined judgement cannot be split into independent claims.
      // Re-establish each still-current member separately on fresh facts.
      for (const s of group) this.detach(s);
    };
    // A previously scheduled, exact status reminder is deterministic.
    // A touch or a free-form goal never creates one.
    const watchers = this.watchers(edge);
    for (const r of watchers) {
      if (!this.current(edge) || !await p.wake.recheck(edge.target!, onGap) || !this.current(edge) ||
          !this.watchers(edge).includes(r) || !p.cancelReminder(r.id)) continue;
      if (edge.runtime && !this.watchers(edge).length) edge.runtime.pending = false;
      await p.emit({
        agent: a.key, kind: "reminder", title: p.handleOf(a),
        grantVersions: noticeGrant(a.key, a.sessionKey, r.grantVersion),
        body: r.text, stage: a.observation ? observationLabel(a.observation) : blocked ? "等待输入" : "已空闲",
      }, a.sessionKey);
    }
    if (!edge.available || !p.wake.available || !this.current(edge)) return;
    const sup = p.supervisionsFor(a)[0];
    if (!sup && (watchers.length || this.tracked(edge))) return;
    if (edge.runtime?.verify && !watchers.length &&
        (!await p.wake.recheck(edge.target!, onGap) || !this.current(edge))) return;
    if (sup) return p.runSupervision(sup, blocked ? "blocked" : "status_change", a, () => this.current(edge));
    const gapKey = JSON.stringify([a.key, edge.target!.version, blocked]);
    const last = this.lastNotice.get(gapKey);
    if (!edge.runtime && last !== undefined && p.now() - last < (p.opts.noticeGapMs ?? 120_000)) return;
    if (!blocked) {
      const related = [...this.settling].filter((s) =>
        s.available && !!s.runtime === !!edge.runtime && !s.runtime?.verify &&
        Math.abs(s.at - edge.at) <= (p.opts.batchWindowMs ?? 10_000) &&
        this.current(s) && !this.watchers(s).length &&
        !this.tracked(s) && !p.supervisionsFor(s.agent).length,
      );
      if (related.length + 1 >= (p.opts.batchSize ?? 4)) {
        group.push(...related);
        for (const s of related) this.settling.delete(s);
      }
    }
    await this.report(group, onGap);
  }

  private async report(group: Transition[], onGap?: () => void, revisit = false): Promise<void> {
    const p = this.ports;
    const edge = group[0]!;
    const blocked = edge.status === "blocked";
    const working = edge.status === "working";
    const single = group.length === 1;
    const a = edge.agent;
    const subject = single ? p.handleOf(a) : group.length + " 个会话";
    const window = working ? this.progress.get(a.key) : undefined;
    // An RPC can see further than the directory. The same window catching
    // up to that exact reading is not a second event. Passing it retires us.
    let through = 0;
    const observed = (s: Transition) => this.current(s) ||
      (!!window && window.edge.agent.observation!.at! <= through && this.current(window.edge));
    const current = () => group.every(s => observed(s) && !this.tracked(s) &&
      !p.supervisionsFor(s.agent).length && !this.watchers(s).length &&
      (!revisit || s.runtime || p.agentByKey(s.agent.key)?.updatedAt === s.agent.updatedAt)) &&
      (!single || p.handleOf(p.agentByKey(a.key)!) === subject);
    if (!p.wake.available || !current()) return;
    if (revisit && !working) {
      const verified = await Promise.all(group.map(s => p.wake.recheck(s.target!)));
      if (!verified.every(Boolean) || !current()) return;
    }
    const items = p.items();
    const result = await p.wake.assess({
      kind: working ? "progress" : blocked ? "blocked" : edge.runtime ? "turn_ended" : "status_change",
      heading: { subject },
      targets: group.map((s) => s.target!),
      onGap, current,
      onProgressRead: window && (at => { window.through = through = at; }),
      onRevisit: revisit ? undefined : minutes => p.later(minutes * 60_000, async () => {
        if (current()) await this.report(window ? [window.edge] : group, undefined, true);
      }),
      facts: group.map(({ agent, at, target }) => {
        const touch = this.touched.get(agent.key);
        return {
          agent: agent.key, at,
          recentReports: recentReports(items, agent.key, agent.sessionKey!, target!.version),
          touchedAt: touch && touch.session === agent.sessionKey && sameOrigin(touch.origin, agent) ? touch.at : undefined,
        };
      }),
    });
    if (!result?.current()) return;
    for (const s of group) {
      if (s.runtime) s.runtime.pending = false;
      else this.lastNotice.set(JSON.stringify([s.agent.key, s.target!.version, blocked]), p.now());
      if (single) (window?.edge ?? s).summary = { reason: result.body, stage: result.stage };
    }
    await p.emit({
      projectReport: true, kind: working ? "progress" : blocked ? "blocked" : "done", grantVersions: result.grantVersions,
      title: result.title, images: result.images,
      body: result.body, details: result.details, verdict: result.verdict, stage: result.stage,
      agent: single ? a.key : undefined, eventId: single ? result.sources[0]?.event : undefined,
    }, single ? a.sessionKey : undefined, result.sources);
  }
}
