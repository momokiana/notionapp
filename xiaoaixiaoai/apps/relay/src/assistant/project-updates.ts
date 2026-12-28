import type { Affair, AffairCommand, Agent, AssistantItem, BriefSource, Notice } from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import { active, answeredInTime, deadline, followsTarget, future, originOf, sameOrigin } from "./affairs.ts";
import { titleOf } from "./agent-directory.ts";
import { projectFor, projectName, sourceFor, type ProjectView } from "./project-bindings.ts";
import type { WakeEngine } from "./wake-engine.ts";
import type { StoredAffair } from "./agenda.ts";
import { allowedInQuiet } from "./voice-context.ts";

export type Update = Omit<Notice, "id" | "ts">;
export type Publish = (n: Update, session?: string, sources?: BriefSource[]) => Promise<void>;
export type Settings = Pick<Store, "getSetting" | "putSetting">;

// Never persist a second copy of a message, project goal or summary during quiet time.
type Deferred = Pick<BriefSource, "agent" | "session" | "event" | "at"> & {
  affairId?: string;
  origin?: Affair["origin"];
  assignment?: number | null;
  grantVersion: number;
  turnId?: string;
  startedAt?: number;
  completion?: { original?: string; replyAt?: number; goalVersion?: string };
};

const marker = (agent: string, session: string) => JSON.stringify([agent, session]);
const goalVersion = (f: StoredAffair) => f.completionGoal?.version;
const sameTurn = (d: Deferred, a: Agent) => a.observation?.phase !== "unknown" &&
  d.turnId === a.observation?.turnId && d.startedAt === a.observation?.startedAt;

/** Read receipts and deferred updates refer to an exact message. Neither is
 * an answer to a pending question or authorization to close a follow-up. */
export class ProjectUpdates {
  private readonly store: Settings;
  private readonly wake: WakeEngine;
  private readonly view: Pick<ProjectView, "agents" | "affairs" | "links">;
  private readonly items: () => readonly Pick<AssistantItem, "sources" | "ts">[];
  private receipts: Record<string, string>;
  private until: number;
  private waiting: Deferred[];

  constructor(
    store: Settings,
    view: Pick<ProjectView, "agents" | "affairs" | "links">,
    wake: WakeEngine,
    items: () => readonly Pick<AssistantItem, "sources" | "ts">[] = () => [],
  ) {
    this.store = store;
    this.wake = wake;
    this.view = view;
    this.items = items;
    this.receipts = store.getSetting("reading") ?? {};
    this.until = store.getSetting("quietUntil") ?? 0;
    this.waiting = store.getSetting("assistantDeferred") ?? [];
    if (!wake.configured) this.discardCompletion();
  }

  get reading() {
    return this.receipts;
  }

  get quietUntil() {
    return this.until;
  }

  quiet(until: number, now: number) {
    const value = until === 0 ? 0 : Math.min(now + 86_400_000, future(until, now));
    this.store.putSetting("quietUntil", value);
    this.until = value;
  }

  read(command: Extract<AffairCommand, { op: "read" }>): boolean {
    const { agent, session, event, previous } = command;
    if (
      !session ||
      this.view.agents().find((a) => a.key === agent)?.sessionKey !== session ||
      typeof event !== "string" ||
      event.length > 256
    )
      throw new Error("原会话已变化。");
    const key = marker(agent, session);
    if (this.receipts[key] === event || (previous !== undefined && previous !== (this.receipts[key] ?? null)))
      return false;
    if (!event.trim()) throw new Error("请选择有效的消息。");
    const next = Object.fromEntries(
      [...Object.entries(this.receipts).filter(([id]) => id !== key), [key, event]].slice(-1200),
    );
    this.store.putSetting("reading", next);
    this.receipts = next;
    // Reading a deferred reply stays effective even if the viewer later moves on.
    this.cover([{ agent, session, event }]);
    return true;
  }

  private save(next: Deferred[]) {
    this.store.putSetting("assistantDeferred", next);
    this.waiting = next;
  }

  /** A new report policy, manual pause or model shutdown retires the old
   * event, even if the owner later restores identical settings. */
  discardCompletion(affairId?: string) {
    const next = this.waiting.filter(d => !d.completion || (affairId !== undefined && d.affairId !== affairId));
    if (next.length !== this.waiting.length) this.save(next);
  }

  /** Without a reference (undefined), the ordinary new-event rule applies.
   * With a reference, a fresh read claims it once before any model I/O.
   * Even a newer answer has to belong to the same original request. */
  deferredCompletion(f: Affair, proof?: BriefSource[]) {
    if (!f.onCompletion || !this.wake.available) return;
    const d = this.waiting.find(d => d.completion && d.affairId === f.id);
    if (!d?.completion) return;
    if (proof) this.discardCompletion(f.id);
    const a = this.view.agents().find(a => a.key === d.agent);
    if (d.completion.goalVersion !== goalVersion(f) ||
        !a || !sameTurn(d, a) || !followsTarget(f, a) || a.sessionKey !== d.session || !d.origin || !sameOrigin(d.origin, a) ||
        d.assignment !== (projectFor(this.view.links(), a)?.updatedAt ?? null) ||
        !d.event || !f.observed || f.state !== "replied" ||
        (f.observed === d.event ? f.latestAt !== d.completion.replyAt : !proof) ||
        f.grantVersion !== d.grantVersion || !this.wake.target(a, d.grantVersion, true) ||
        this.displayed(d.agent, d.session, f.observed)) return false;
    return !proof || (proof.at(-1)?.event === f.observed && proof.at(-2)?.event === d.completion.original);
  }

  private hold(n: Update, now: number, session?: string, sources: BriefSource[] = []) {
    const refs = n.agent && session ? [{ agent: n.agent, session, event: n.eventId }] : sources;
    if (!refs.length) return;
    let next = this.waiting;
    for (const { agent, session, event } of refs) {
      const current = this.view.agents().find((a) => a.key === agent && a.sessionKey === session && !a.isShell);
      const grantVersion = n.grantVersions?.find((g) => g.agent === agent && g.session === session)?.version;
      if (!current || grantVersion === undefined || !this.wake.target(current, grantVersion)) continue;
      const origin = originOf(current);
      const assignment = current ? (projectFor(this.view.links(), current)?.updatedAt ?? null) : undefined;
      const follow = n.affairId ? this.view.affairs().find(f => f.id === n.affairId) : undefined;
      const completion = follow?.onCompletion
        ? { original: sources.at(-2)?.event, replyAt: follow.latestAt, goalVersion: goalVersion(follow) }
        : undefined;
      if (completion && (!this.wake.configured || !event || sources.at(-1)?.event !== event)) continue;
      next = next.filter(d => d.completion || completion
        ? d.affairId !== n.affairId
        : d.agent !== agent || d.session !== session);
      if (event && this.displayed(agent, session, event)) continue;
      next.push({
        agent, session, event,
        at: now,
        affairId: n.affairId,
        origin, assignment,
        turnId: current.observation?.turnId, startedAt: current.observation?.startedAt,
        grantVersion, completion,
      });
    }
    this.save(next.slice(-100));
  }

  /** A different question, deadline or older page cannot consume a quiet reply. */
  private cover(sources: Pick<BriefSource, "agent" | "session" | "event">[], affairId?: string) {
    if (!this.waiting.length) return;
    const next = this.waiting.filter(
      (d) =>
        !sources.some(
          (s) =>
            s.agent === d.agent &&
            s.session === d.session &&
            (d.event ? s.event === d.event : affairId ? d.affairId === affairId : !s.event),
        ),
    );
    if (next.length !== this.waiting.length) this.save(next);
  }

  /** A manual check or a scheduled brief can race the next follow-up poll.
   * Use its existing visible citation only. No inferred read receipts and
   * no separate message history. A prompt has no event and never matches. */
  private displayed(agent: string, session: string, event: string) {
    if (this.receipts[marker(agent, session)] === event) return true;
    const a = this.view.agents().find((a) => a.key === agent && a.sessionKey === session && !a.isShell);
    if (!a) return false;
    const link = projectFor(this.view.links(), a);
    return this.items().some((item) =>
      (!link || item.ts >= link.updatedAt) &&
      item.sources?.some((s) =>
        s.event === event &&
        s.agent === agent &&
        s.session === session &&
        s.line && s.review?.origin &&
        s.review.updatedAt === a.updatedAt &&
        sameOrigin(s.review.origin, a),
      ),
    );
  }

  admit(n: Update, now: number, session?: string, sources?: BriefSource[]): boolean {
    if (now < this.until && !allowedInQuiet(n)) {
      this.hold(n, now, session, sources);
      return false;
    }
    if (n.agent && session) {
      this.cover([{ agent: n.agent, session, event: n.eventId }], n.affairId);
      if (
        n.eventId && !allowedInQuiet(n) &&
        (n.service === "reply" || n.kind === "done") &&
        this.displayed(n.agent, session, n.eventId)
      ) return false;
    }
    return true;
  }

  coveredByDaily(sources: BriefSource[]) {
    if (!this.waiting.length) return;
    const next = this.waiting.filter(
      (d) => !sources.some((s) => s.agent === d.agent && s.session === d.session && (!d.event || s.event === d.event)),
    );
    if (next.length !== this.waiting.length) this.save(next);
  }

  flush(now: number, publish: Publish) {
    if (now < this.until || !this.waiting.length) return;
    const targets: NonNullable<ReturnType<WakeEngine["target"]>>[] = [];
    const sources: BriefSource[] = [];
    const follows: Affair[] = [];
    const retained: Deferred[] = [];
    for (const d of this.waiting) {
      if (d.event && this.displayed(d.agent, d.session, d.event)) continue;
      const f = d.affairId ? this.view.affairs().find((f) => f.id === d.affairId) : undefined;
      const a = this.view.agents().find((a) => a.key === d.agent);
      if (d.affairId && (!f || !active(f) || f.state === "paused" || (d.event && d.event !== f.observed))) continue;
      // A gap cannot turn a quiet reply into a report about another turn.
      // Keep only its reference while the original grant remains current.
      if (d.turnId && a?.observation?.phase === "unknown") {
        if (this.wake.available && a.sessionKey === d.session && this.wake.target(a, d.grantVersion, !!f))
          retained.push(d);
        continue;
      }
      if (f) {
        // Never downgrade a completion watch to the general quiet digest.
        // A disconnected host may return. A disabled model cannot catch up.
        if (d.completion || f.onCompletion) {
          if (d.completion && f.onCompletion && d.completion.goalVersion === goalVersion(f) && this.wake.available &&
              f.grantVersion === d.grantVersion && f.agent === d.agent && f.session === d.session &&
              (this.wake.mayWaitOffline(d.agent, d.session, d.grantVersion) || this.deferredCompletion(f))) retained.push(d);
          continue;
        }
        // A timely reply silently retires “没回再提醒”. That retirement
        // didn't deliver the reply, even when it happened on this same tick.
        if (!answeredInTime(f) && (deadline(f, now) || (f.reportedAt && f.reportedAt >= (d.at ?? 0)))) continue;
      }
      const origin = d.origin ?? f?.origin;
      const link = a && projectFor(this.view.links(), a);
      if (
        !a ||
        !sameTurn(d, a) ||
        a.sessionKey !== d.session ||
        a.isShell ||
        !origin ||
        !sameOrigin(origin, a) ||
        (f && !followsTarget(f, a)) ||
        (d.assignment !== undefined && d.assignment !== (link?.updatedAt ?? null))
      ) continue;
      if (d.grantVersion === undefined || (f && f.grantVersion !== d.grantVersion)) continue;
      const target = this.wake.target(a, d.grantVersion, !!f);
      if (!target) continue;
      if (f) follows.push(f);
      targets.push(target);
      sources.push(sourceFor(a, link ? projectName(link) : titleOf(a), d.event));
    }
    // Consume the original references before waking. A failed request
    // cannot turn into a silent backlog when the service recovers.
    if (retained.length !== this.waiting.length) this.save(retained);
    if (!targets.length) return;
    const current = () => !this.until && follows.every((f) => this.view.affairs().includes(f)) &&
      sources.every((s) => !s.event || !this.displayed(s.agent, s.session, s.event));
    void this.wake.assess({
      kind: "quiet", targets, current, heading: { title: "安静时间结束了", stage: "汇总" },
      facts: { updates: sources, task: "安静时间结束。按需查看仍有必要提醒的更新。" },
    }).then((result) => {
      if (!result?.current()) return;
      return publish({
        kind: "progress", service: "digest", stage: result.stage, title: result.title,
        body: result.body, details: result.details, verdict: result.verdict,
        grantVersions: result.grantVersions,
      }, undefined, result.reviewed || result.sources.length ? result.sources : sources);
    });
  }
}
