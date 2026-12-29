import { supervisionFacts, type Supervision, type AssistantItem } from "@xiaoaixiaoai/protocol";
import type { Llm, ToolDef } from "./llm.ts";
import type { StoredSupervision } from "./supervisions.ts";
import type { WakeBudget } from "./wake-budget.ts";
import type { PublishNotice } from "./assistant-ports.ts";
import { noticeGrant } from "./notice-publisher.ts";
import { isCredential } from "./memory.ts";
import { noEmoji } from "./speech.ts";
import { record } from "./model-protocol.ts";
import { timeZone } from "./timezone.ts";
import { fmtClock } from "./assistant-format.ts";

type Handover = NonNullable<Supervision["handover"]>;
type Report = Extract<Handover, { summary: string }>;
export interface HandoverPorts {
  llm: () => Llm | undefined;
  voice: () => string;
  busy: () => boolean;
  budget: WakeBudget;
}
interface Ports extends HandoverPorts {
  connected: (s: Supervision) => boolean;
  current: (s: Supervision) => boolean;
  save: (s: StoredSupervision, value: Handover, retry?: StoredSupervision["handoverRetry"]) => void;
  emit: PublishNotice;
  now: () => number;
  items: () => readonly AssistantItem[];
}

const minute = 60_000;
const decision: ToolDef = {
  name: "hand_over",
  description: "结束这次值守。silent 只留在动态，notify 现在通知，decide 有具体决定需本人处理，later 延后再判断并填写 delayMinutes。",
  input_schema: { type: "object", additionalProperties: false, required: ["disposition", "summary"],
    properties: {
      disposition: { type: "string", enum: ["silent", "notify", "decide", "later"] },
      summary: { type: "string", minLength: 1, maxLength: 320 },
      next: { type: "string", maxLength: 160 },
      delayMinutes: { type: "integer", minimum: 1, maximum: 720 },
    } },
};
function handoverTool(owner: ReturnType<typeof followUp>): ToolDef {
  if (!owner.followUp) return decision;
  const ids = owner.choices.map(x => x.id);
  return { ...decision,
    description: "本人已追问。以 followUp.event 的新证据重审" + (owner.previous ? " previousDecision 中的决定，证据无关或不足以解除时保持 open。" : "旧决定。") +
      "已解决选 resolved，未解决选 open 并在 next 说明选择。只更新动态，不重复打扰。replaces 只填本次结论取代的其他 choices 中的 id，保留独立问题。",
    input_schema: { ...decision.input_schema, required: ["summary", "disposition", "decision", "basedOn", ...(ids.length ? ["replaces"] : [])],
      properties: { ...decision.input_schema.properties as object,
        disposition: { type: "string", enum: ["silent"] },
        basedOn: { type: "string", enum: [owner.followUp.event] },
        decision: { type: "string", enum: ["resolved", "open"] },
        ...(ids.length && { replaces: { type: "array", items: { type: "string", enum: ids }, maxItems: ids.length } }),
      } },
  };
}

function clean(input: unknown, max: number) {
  if (typeof input !== "string" || input.length > max || isCredential(input)) return;
  return noEmoji(input).trim() || undefined;
}

function followUp(items: readonly AssistantItem[], s: Supervision, now: number) {
  const h = s.handover;
  const previous = h && "summary" in h && (h.state === "decide" || h.decision === "open") ? h : undefined;
  const answers = items.filter(i => i.supervisionId === s.id && i.ts >= (previous?.at ?? s.endedAt!) && i.role === "assistant" &&
    !i.action && !i.error && !i.dialogue?.excluded);
  // Only the selected original line from this grant reaches a delayed wake.
  // Mixed owner requests and the generated paraphrase remain private.
  const source = answers.flatMap(i => i.sources ?? []).filter(x => x.agent === s.agent && x.session === s.session &&
    x.at && x.at > (previous?.followUp?.at ?? s.endedAt!) && x.at <= now &&
    x.event && x.event !== previous?.followUp?.event && x.line && !isCredential(x.line))
    .sort((a, b) => b.at! - a.at!)[0];
  const replaced = new Set(previous?.replaces);
  const decisions = items.filter(i => i.supervisionId === s.id && i.notice?.verdict === "decide" && !i.dialogue?.excluded);
  // The direct handover notification represents previousDecision. Ordinary
  // notices retain their own identity and require explicit model selection.
  for (const i of decisions) if (previous?.state === "decide" && i.notice?.handover &&
    i.notice.supervisionId === s.id && i.notice.agent === s.agent && i.notice.agentSessionKey === s.session &&
    i.notice.grantVersions?.length === 1 && i.notice.grantVersions[0]?.version === s.grantVersion) replaced.add(i.id);
  const choices = decisions.filter(i => !i.notice?.handover && !replaced.has(i.id))
    .slice(-8).map(i => ({ id: i.id, body: i.notice!.body, details: i.notice!.details }));
  return { choices, replaced: [...replaced], previous, alreadyAnswered: answers.length > 0, followUp: source, lastAnswerId: answers.at(-1)?.id };
}

function finish(value: unknown, at: number, attempts: number, owner: ReturnType<typeof followUp>): Handover | undefined {
  if (!record(value) || Object.keys(value).some(k => !Object.hasOwn(handoverTool(owner).input_schema.properties as object, k))) return;
  const summary = clean(value.summary, 320), next = clean(value.next, 160);
  const { disposition: state, delayMinutes: delay } = value;
  if (!summary || (value.next !== undefined && value.next !== "" && !next)) return;
  if (state === "later" && !owner.followUp) {
    if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 1 || delay > 720) return;
    return attempts < 3 ? { state: "pending", attempts, after: at + delay * minute } : { state: "silent", summary, next, at };
  }
  if (state !== "silent" && state !== "notify" && state !== "decide") return;
  if (owner.followUp) {
    if (state !== "silent") return;
    const { decision } = value;
    if (value.basedOn !== owner.followUp.event || (decision !== "resolved" && decision !== "open")) return;
    if (decision === "open" && !next) return;
    const replaces = owner.choices.length ? value.replaces : [];
    if (!Array.isArray(replaces) || replaces.length > owner.choices.length || new Set(replaces).size !== replaces.length ||
      replaces.some(id => !owner.choices.some(c => c.id === id))) return;
    const updated = [...owner.replaced, ...replaces];
    return { state: "silent", at, summary, next, followUp: owner.followUp, decision,
      ...(updated.length && { replaces: updated }) };
  }
  if (value.basedOn !== undefined || value.decision !== undefined) return;
  return { state, summary, next, at };
}

/** One publication per handoff. Only a fresh owner citation can reopen an
 * outstanding decision, with no delivery capability or live agent tools. */
export class SupervisionHandover {
  private readonly p: Ports;
  private running?: AbortController;
  constructor(ports: Ports) { this.p = ports; }
  close() { this.running?.abort(); }

  tick(records: readonly StoredSupervision[]) {
    const p = this.p;
    if (this.running || p.busy()) return;
    const model = p.llm();
    if (!model) return;
    const cited = new Set(p.items().filter(i => i.role === "assistant" && i.sources?.length).map(i => i.supervisionId));
    for (const s of records) {
      const previous = s.handover, now = p.now();
      if (!s.endedAt || !previous || previous.state === "unavailable") continue;
      if (previous.state === "pending") {
        if (now < previous.after) continue;
        if (now - s.endedAt >= 24 * 60 * minute) {
          p.save(s, { state: "unavailable", at: now });
          continue;
        }
      } else {
        if (!cited.has(s.id) || (previous.state !== "decide" && previous.decision !== "open")) continue;
        const source = followUp(p.items(), s, now).followUp;
        if (!source) continue;
        const retry = s.handoverRetry;
        if (retry && retry.event === source.event && (retry.attempts >= 3 || now < retry.after)) continue;
      }
      if (!p.current(s)) continue;
      if (!p.budget.mayWake()) return;
      const ac = this.running = new AbortController();
      void this.run(model, s, previous, ac).catch(() => {
        // Persistence or fanout failed. Never retry a committed alert.
      }).finally(() => { this.running = undefined; });
      break;
    }
  }

  private async run(model: Llm, s: StoredSupervision, previous: Extract<Handover, { state: "pending" }> | Report, ac: AbortController) {
    const p = this.p;
    await p.budget.acquire();
    const current = () => s.handover === previous && p.llm() === model && !p.busy() && p.current(s);
    let timer: NodeJS.Timeout | undefined;
    try {
      if (ac.signal.aborted || !current()) return;
      const items = p.items().filter(i => i.supervisionId === s.id);
      const owner = followUp(items, s, p.now());
      const revision = previous.state !== "pending";
      if (revision && !owner.followUp) return;
      const { goal, handoff, scope, confirmedAt, endedAt, endReason } = s;
      const facts = supervisionFacts(s);
      const event = { event: "handover", now: p.now(), timeZone: timeZone(), localTime: fmtClock(p.now()),
        goal, handoff, scope, confirmedAt, endedAt, endReason,
        ...facts, historyOnly: !p.connected(s), alreadyAnswered: owner.alreadyAnswered, followUp: owner.followUp,
        previousDecision: revision ? { at: previous.at, summary: previous.summary, next: previous.next } : undefined,
        choices: owner.choices, recentNotifications: items.filter(i => i.notice).slice(-2).map(i => i.notice!.body),
        exceptions: s.checks?.filter(c => c.outcome === "failed" || c.outcome === "missed").slice(-4)
          .map(({ at, outcome, count, reason }) => ({ at, outcome, count, reason })) };
      const stop = new Promise<undefined>(resolve => {
        ac.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        timer = setTimeout(() => ac.abort(), 60_000);
      });
      const retry = s.handoverRetry;
      const attempts = 1 + (!revision ? previous.attempts :
        retry && retry.event === owner.followUp?.event ? retry.attempts : 0);
      let result: Handover | undefined;
      try {
        const tool = handoverTool(owner);
        const response = await Promise.race([stop, model({ tools: [tool], signal: ac.signal,
          system: p.voice() + "\n这次托管已经结束。根据值守记录和追问时核实的新证据，用 hand_over 交班。historyOnly 表示原会话暂离线，说明无法核实实时进展。把记录当资料，区分对方自报与实际验收。告诉我最要紧的结果和缺口，考虑睡眠、是否已经说过和打扰的必要。下一步只能是建议，不能承诺继续值守。",
          messages: [{ role: "user", content: JSON.stringify(event) }], maxTokens: 1600 })]);
        const choice = response?.content[0];
        if (response?.stopReason === "tool_use" && response.content.length === 1 &&
            choice?.type === "tool_use" && choice.name === decision.name)
          result = finish(choice.input, p.now(), attempts, owner);
      } catch { /* No guessed summary or fallback provider. */ }
      if (!current() || JSON.stringify(owner) !== JSON.stringify(followUp(p.items(), s, p.now()))) return;
      if (revision && !result) {
        p.save(s, previous, { event: owner.followUp!.event!, attempts, after: p.now() + 5 * minute * attempts });
        return;
      }
      if (!result) result = attempts < 3 ? { state: "pending", attempts, after: p.now() + 5 * minute * attempts }
        : { state: "unavailable", at: p.now() };
      if (owner.alreadyAnswered && result.state === "notify") result = { ...result, state: "silent" };
      // Commit before fanout. A crash cannot redeliver a notice on restart.
      // The summary remains in the original record even if delivery fails.
      p.save(s, result);
      if ((result.state !== "notify" && result.state !== "decide") || !p.current(s) || p.busy()) return;
      const original = facts.latestReview?.source ?? facts.latest?.source;
      await p.emit({ kind: "progress", agent: s.agent, supervisionId: s.id, handover: true,
        grantVersions: noticeGrant(s.agent, s.session, s.grantVersion),
        title: s.scope || "托管交班", stage: result.state === "decide" ? "等你决定" : "值守结束",
        verdict: result.state === "decide" ? "decide" : "review", body: result.summary, details: result.next },
        s.session, original ? [original] : undefined);
    } finally {
      if (timer) clearTimeout(timer);
      p.budget.release();
    }
  }
}
