import { supervisionFacts, type Agent, type BriefSource, type Supervision, type SupervisionCheck } from "@xiaoaixiaoai/protocol";
import { isCredential } from "./memory.ts";
import { clip, noEmoji, oneLine } from "./speech.ts";

/** A goal, its evidence and its end travel together. Never count the scheduler's
 * reservation, a notification or a delivery receipt as a direction review. */
export function summarizeSupervision(s: Supervision) {
  const { id, agent, session, scope, goal, handoff, createdAt, confirmedAt, expiresAt, endedAt, endReason,
    checkEveryMs, maxTurns, legacyReceiptOnly, checks = [] } = s;
  return {
    id, agent, session, scope, goal, handoff, createdAt, confirmedAt, expiresAt, endedAt, endReason,
    checkEveryMs, maxTurns, legacyReceiptOnly, handover: s.handover, historyOnly: s.historyOnly,
    ...supervisionFacts({ checks }),
  };
}

export const endLabel: Record<NonNullable<Supervision["endReason"]>, string> = {
  expired: "到期", stopped: "已停止", replaced: "已换新交接", limit: "已达到约定轮数",
  takeover: "原窗口有新委托", permission: "授权变化", reassigned: "分工变化",
};

/** A poll belongs to the original clock, independent of extra status wakes.
 * Only the most recent due slot may be attempted. Downtime is never backfilled
 * with reads of the current transcript. The deadline itself is exclusive. */
export function pollsDue(s: Supervision & { nextPollAt?: number }, now: number) {
  const first = s.nextPollAt ?? (s.lastCheckedAt ?? s.createdAt) + s.checkEveryMs;
  const through = Math.min(now, s.expiresAt - 1);
  const count = s.checkEveryMs > 0 && through >= first ? 1 + Math.floor((through - first) / s.checkEveryMs) : 0;
  return { first, count, nextPollAt: first + count * s.checkEveryMs };
}

export function missedPolls(checks: SupervisionCheck[], at: number, count: number, reason: string, now: number) {
  if (!count) return checks;
  const last = checks.at(-1);
  if (last?.trigger === "poll" && last.outcome === "missed" && last.reason === reason)
    return [...checks.slice(0, -1), { ...last, count: (last.count ?? 1) + count, finishedAt: now }];
  return [...checks, { at, finishedAt: now, trigger: "poll", outcome: "missed", count, reason } satisfies SupervisionCheck];
}

export function finishCheck(check: SupervisionCheck, now: number, reason?: string, actionId?: string): SupervisionCheck {
  if (check.outcome !== "running") return check;
  if (actionId) return { ...check, finishedAt: now, outcome: "proposed", actionId };
  if (check.assessment && check.source?.event && check.readAt !== undefined)
    return { ...check, finishedAt: now, outcome: "reviewed" };
  if (check.readAt !== undefined) return {
    ...check, finishedAt: now, outcome: "read",
    reason: reason ?? (check.source ? "未留下方向判断" : "未读到本轮可核对的公开内容"),
  };
  return { ...check, finishedAt: now, outcome: "failed", reason: reason ?? "没有本轮成功读取的记录" };
}

type Evidence = { source: BriefSource; text: string; kind: "progress" | "reply"; turnId?: string };
type ReviewPorts = {
  agent: Agent;
  now: () => number;
  current: () => boolean;
  save: (check: SupervisionCheck) => void;
};

function publicNote(value: unknown) {
  if (typeof value !== "string" || value.length > 500 || isCredential(value)) return;
  return noEmoji(oneLine(value)).trim() || undefined;
}

/** Bound to one run and one target. The model may supply a judgement, never
 * a read time, event, source text, send receipt or an acceptance decision. */
export class SupervisionReview {
  private readonly ports: ReviewPorts;
  private readonly previous?: SupervisionCheck;
  private check: SupervisionCheck;
  private failure?: string;

  constructor(ports: ReviewPorts, check: SupervisionCheck, previous?: SupervisionCheck) {
    this.ports = ports;
    this.check = check;
    this.previous = previous;
  }

  read = (agent: Agent, evidence?: Evidence) => {
    const p = this.ports;
    if (!p.current() || agent.key !== p.agent.key || agent.sessionKey !== p.agent.sessionKey) return;
    const readAt = p.now();
    const { at, trigger } = this.check;
    const check: SupervisionCheck = { at, trigger, outcome: "running", readAt };
    const source = evidence?.source;
    if (evidence && source?.event && source.agent === agent.key && source.session === agent.sessionKey &&
        source.at !== undefined && source.at <= readAt && !isCredential(evidence.text) && !isCredential(source.label)) {
      check.kind = evidence.kind;
      check.turnId = evidence.turnId;
      check.source = { agent: source.agent, session: source.session, event: source.event, at: source.at,
        label: clip(oneLine(source.label), 120) };
      check.excerpt = clip(oneLine(evidence.text), 320);
      if (this.previous?.source)
        check.changed = this.previous.source.event !== source.event || this.previous.source.at !== source.at ||
          this.previous.excerpt !== check.excerpt;
    }
    p.save(check);
    this.check = check;
    this.failure = undefined;
  };

  assess = (value: unknown) => {
    if (!this.ports.current() || !this.check.source?.event || this.failure ||
        !value || typeof value !== "object" || !("assessment" in value)) return;
    const assessment = publicNote(value.assessment);
    const next = "next" in value ? publicNote(value.next) : undefined;
    if (!assessment) return;
    this.check = { ...this.check, assessment, next };
    this.ports.save(this.check);
  };

  fail(reason: string) {
    this.failure ??= reason;
  }

  finish(actionId?: string) {
    return finishCheck(this.check, this.ports.now(), this.failure, actionId);
  }
}
