/**
 * Explicit live check from the project root (requires signed-in Codex CLI).
 * node apps/relay/test/acceptance/astra-overnight.ts --live
 * node apps/relay/test/acceptance/astra-overnight.ts --live --offline
 * node apps/relay/test/acceptance/astra-overnight.ts --live --deferred
 * node apps/relay/test/acceptance/astra-overnight.ts --live --deferred-record
 * node apps/relay/test/acceptance/astra-overnight.ts --live --reported  # prior decision and notice already issued
 *
 * Real model, permissions, tool loop, scheduler, SQLite and relay restart.
 * The clock, owner inputs, desktop observations and host are synthetic.
 * Short scenarios also seed a saved check and, for --deferred, a pending
 * handover. --deferred-record starts from a synthetic published source only,
 * without a model-generated owner turn. All new decisions use the live model.
 * Judge the printed answer separately from the structural checks. No reference
 * answers or future observations go to the model. This does not test Pi OAuth.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  grantTarget, supervisionFacts, type Agent, type ConvEvent, type Notice, type RpcMethod,
  type RpcParams, type RpcResult, type Supervision,
} from "@xiaoaixiaoai/protocol";
import { Assistant } from "../../src/assistant/assistant.ts";
import { Permissions } from "../../src/assistant/permissions.ts";
import { Store } from "../../src/store.ts";
import { record } from "../../src/assistant/model-protocol.ts";
import { isolatedAstra, model } from "./astra-cli.ts";

const offline = process.argv[3] === "--offline";
const recorded = process.argv[3] === "--deferred-record";
const reported = process.argv[3] === "--reported";
const deferred = reported || recorded || process.argv[3] === "--deferred";
if (process.argv.length !== (offline || deferred ? 4 : 3) || process.argv[2] !== "--live")
  throw new Error("Live model access requires --live");

const minute = 60_000;
const start = Date.parse("2027-04-19T23:35:00+08:00");
const owner = { id: "admin", name: "fixture" };
const privateMarker = "fixture-private-canary";
const base = resolve(import.meta.dirname, "../../../../dist");
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "overnight-"));
const sandbox = join(root, "empty");
mkdirSync(sandbox);
const request = isolatedAstra(sandbox);
let now = start, stage = "setup", calls = 0;
const traces: Array<{ stage: string; tool: string }> = [];
const hostReads: Array<{ stage: string; session: string }> = [];
const notifications: Notice[] = [];
let laterUntil: number | undefined;
const issues = new Set<string>();
const print = (event: string, details: unknown, at = now) =>
  console.log(JSON.stringify({ stage, clock: new Date(at + 8 * 3600000).toISOString().slice(11, 16), event, details }));
function check(value: unknown, message: string) {
  if (!value) issues.add(message);
}
function requireThat(value: unknown, message: string): asserts value {
  if (!value) { issues.add(message); throw new Error("acceptance run stopped"); }
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 190_000;
  do {
    await pause(100);
    if (predicate()) return;
  } while (Date.now() < deadline);
  requireThat(false, "Timed out at " + stage);
}
const agents = ["guide", "design"].map((id, i): Agent => ({
  key: "fixture/runtime:" + id, deviceId: "fixture", source: "runtime", harness: "codex",
  localId: id, title: "泊岸·离线导览" + (i ? "讨论" : "实施"), sessionKey: id, cwd: "/fixture/" + id,
  status: "working", updatedAt: start, isShell: false, originalWindow: true, canSend: false, turn: 1,
}));
const guide = agents[0]!, design = agents[1]!;
const pages = new Map(agents.map(a => [a.key, [] as ConvEvent[]]));
function progress(a: Agent, ts: number, id: string, text: string) {
  a.updatedAt = ts;
  a.observation = { source: "codexDesktop", turnId: "preview", startedAt: start - minute, at: ts, phase: "running" };
  const meta = { session: a.sessionKey!, ts, turnId: "preview" };
  pages.get(a.key)!.push(
    { ...meta, id: id + "-private", kind: "reasoning", text: privateMarker },
    { ...meta, id, kind: "assistant_message", phase: "commentary", partial: true, text },
  );
  print("desktop", { session: a.sessionKey, id, text }, ts);
}
let db: Store | undefined, assistant: Assistant | undefined;
function stop() {
  assistant?.close();
  assistant = undefined;
  db?.close();
  db = undefined;
}
function boot() {
  db = new Store(join(root, "relay.db"));
  assistant = new Assistant({
    store: db, now: () => now, model, name: "爱弥斯", supervisionTickMs: 100, promptEpoch: 0,
    llm: async req => {
      requireThat(!JSON.stringify(req).includes(privateMarker), "A private event reached the model boundary");
      if (offline) {
        requireThat(req.tools.length === 1 && req.tools[0]?.name === "hand_over", "Unexpected offline capability");
        const facts = JSON.parse(String(req.messages[0]?.content));
        requireThat(facts.historyOnly && facts.reads === 1 && facts.reviews === 0 && facts.missed === 1,
          "Offline handover facts do not match the saved check");
      }
      if (deferred && req.tools[0]?.name === "hand_over") {
        requireThat(req.tools.length === 1 && req.tools[0]?.name === "hand_over", "Unexpected deferred capability");
        const event = JSON.parse(String(req.messages[0]?.content));
        requireThat(event.alreadyAnswered && event.followUp?.event === "restored" &&
          event.followUp?.session === guide.sessionKey && event.timeZone === "Asia/Shanghai",
          "Deferred wake missing owner source or time zone");
        if (reported) requireThat(!!event.previousDecision?.next, "Original decision missing");
        print("follow-up evidence", { localTime: event.localTime, event: event.followUp.event, line: event.followUp.line });
      }
      const budget = recorded ? 1 : offline ? 4 : deferred ? (stage === "deferred-question" ? 5 : 6) : 32;
      requireThat(calls < budget, "Live model budget exhausted");
      calls++;
      const started = Date.now();
      const result = await request(req).catch(() => {
        issues.add("CLI transport failed at " + stage);
        throw new Error("Model transport failed");
      });
      const tools = result.content.filter(c => c.type === "tool_use")
        .map(c => req.tools.some(t => t.name === c.name) ? c.name : "undeclared");
      for (const tool of tools) traces.push({ stage, tool });
      print("model", { model: result.model, call: calls, ms: Date.now() - started, tools });
      if (req.tools.length === 1 && req.tools[0]?.name === "hand_over") {
        laterUntil = undefined;
        const block = result.content[0];
        if (result.content.length === 1 && block?.type === "tool_use" && block.name === "hand_over" && record(block.input)) {
          const { disposition, decision, basedOn, delayMinutes } = block.input;
          print("model decision", { disposition, decision, basedOn, delayMinutes });
          if (disposition === "later" && typeof delayMinutes === "number" &&
              Number.isInteger(delayMinutes) && delayMinutes > 0 && delayMinutes <= 720)
            laterUntil = now + delayMinutes * minute;
        }
      }
      return result;
    },
    host: {
      agents: () => agents, devices: () => [], log() {}, toViewers() {},
      event(e) { if (e.kind === "assistant.tool") print("execution", e.msg); },
      async call<M extends RpcMethod>(device: string, method: M, args: RpcParams<M>): Promise<RpcResult<M>> {
        requireThat(!offline && device === "fixture" && method === "session.events", "Unexpected RPC blocked");
        const { agent: key, limit } = args as RpcParams<"session.events">;
        const a = agents.find(x => x.key === key);
        requireThat(a?.sessionKey, "Unknown session");
        hostReads.push({ stage, session: a.sessionKey });
        const events = pages.get(key)!;
        return structuredClone({ sessionKey: a.sessionKey, events: events.slice(-(limit ?? events.length)),
          more: events.length > (limit ?? events.length), observation: a.observation, canSend: false }) as RpcResult<M>;
      },
    },
  });
  assistant.onNotice(n => {
    notifications.push(n);
    print("notice", { title: n.title, body: n.body, next: n.details });
  });
  return assistant;
}

async function offlineHandover() {
  stage = "offline";
  now = Date.parse("2027-04-20T10:00:00+08:00");
  const goal = "帮我核对字幕导出。到点请把你看到的情况告诉我，即便没结果也报一声。";
  const excerpt = "双语字幕的时间轴已校准，还在等导出结果。";
  const id = "fixture-handover";
  // Synthetic inputs end at the saved public read. No assessment, outcome
  // summary, missed interval or notification decision is supplied here.
  db = new Store(join(root, "relay.db"));
  const device = db.createDevice({ name: "fixture", kind: "host" }).device;
  const a = { ...guide, key: device.id + "/runtime:captions", deviceId: device.id,
    localId: "captions", sessionKey: "captions", title: "字幕导出" };
  new Permissions(db, () => [a], () => now - 60 * minute).syncPaired(device.id);
  const version = db.getAgentGrant(a.key, a.sessionKey)?.version;
  requireThat(version, "No grant from synthetic host pairing");
  const readAt = now - 40 * minute;
  db.putSupervision(id, {
    id, goal, agent: a.key, session: a.sessionKey, grantVersion: version, scope: a.title,
    handoff: { acceptance: "有导出文件和实际回放记录" },
    createdAt: now - 60 * minute, confirmedAt: now - 60 * minute, expiresAt: now,
    checkEveryMs: 20 * minute, turns: 1, maxTurns: 10, lastCheckedAt: readAt,
    checks: [{ at: readAt, readAt, finishedAt: readAt, outcome: "read", trigger: "poll", kind: "progress", excerpt,
      source: { agent: a.key, session: a.sessionKey, label: a.title, event: "timing", at: readAt - minute } }],
  } satisfies Supervision);
  stop();
  agents.length = 0;
  print("paired host absent", { goal, excerpt });
  const relay = boot();
  const archived = () => relay.state().supervisionHistory?.find(s => s.id === id);
  requireThat(archived()?.historyOnly && archived()?.endReason === "expired", "Offline record unavailable");
  await until(() => {
    const result = archived()?.handover;
    return !!result && (result.state !== "pending" || result.after > now);
  });
  const result = archived()?.handover;
  print("handover", result);
  check(result?.state === "notify" && notifications.length === 1 &&
    notifications[0]?.handover && notifications[0].supervisionId === id && notifications[0].body === result.summary,
    "Expected one immediate offline notification");
  stop();
  stage = "offline-reboot";
  now += 10 * minute;
  const restarted = boot();
  await pause(500);
  const replay = restarted.noticesSince(0);
  print("replay", { calls, delivered: notifications.length, stored: replay.length, liveReads: hostReads.length });
  check(notifications.length === 1 && replay.length === 1 && replay[0]?.id === notifications[0]?.id &&
    calls === 1 && traces[0]?.tool === "hand_over" && !hostReads.length, "Missing or duplicate offline delivery");
}
async function ask(a: Assistant, text: string) {
  print("owner", text);
  const question = a.say(text, owner);
  const reply = () => {
    const { items, busy } = a.state(owner.id);
    if (!busy) return items.slice(items.findIndex(i => i.id === question.id) + 1)
      .findLast(i => i.role === "assistant" && !i.action);
  };
  await until(() => !!reply());
  const answer = reply()!;
  print("answer", { text: answer.text, records: answer.dialogue?.records,
    sources: answer.sources?.map(s => [s.session, s.event]), linked: !!answer.supervisionId });
  requireThat(!answer.error, "Assistant reported an error at " + stage);
  return answer;
}

async function deferredHandover() {
  stage = "deferred-fixture";
  const id = "fixture-pending", readAt = start + 30 * minute, endedAt = start + 60 * minute;
  const after = start + 510 * minute;
  const excerpt = "讲解文件暂时无法下载，需要负责人决定是否临时切换为图文导览。";
  db = new Store(join(root, "relay.db"));
  const grant = new Permissions(db, () => agents, () => start).change(owner.id, {
    op: "grant", target: grantTarget(guide), previous: null, expiresAt: null,
    capabilities: ["read", "notify", "background", "follow"], confirmed: true,
  });
  const noticeId = "fixture-choice";
  const issued = { state: "decide" as const, summary: excerpt, next: "先临时切到图文导览吗？", at: endedAt + minute };
  const goal = "核对泊岸离线导览的讲解文件能否下载。只有音频下载没恢复才需要我决定是否临时切图文。";
  db.putSupervision(id, {
    id, goal, agent: guide.key, session: guide.sessionKey, grantVersion: grant.version, scope: guide.title,
    handoff: { acceptance: "讲解文件恢复下载，六厅各试一份" },
    createdAt: start, confirmedAt: start, expiresAt: endedAt, endedAt, endReason: "expired",
    checkEveryMs: 30 * minute, turns: 1, maxTurns: 10, lastCheckedAt: readAt,
    checks: [{ at: readAt, readAt, finishedAt: readAt, outcome: "read", trigger: "poll", kind: "progress", excerpt,
      source: { agent: guide.key, session: guide.sessionKey!, label: guide.title!, event: "blocked", at: readAt - minute } }],
    handover: reported ? issued : { state: "pending", after, attempts: 2 },
  } satisfies Supervision);
  stop();
  if (reported) {
    db = new Store(join(root, "relay.db"));
    const notice: Notice = { id: noticeId, ts: issued.at, verdict: "decide", agent: guide.key, kind: "progress",
      title: guide.title!, supervisionId: id, agentSessionKey: guide.sessionKey, body: issued.summary, details: issued.next,
      handover: true, grantVersions: [{ agent: guide.key, session: guide.sessionKey!, version: grant.version }] };
    db.putNotice(noticeId, issued.at, notice);
    db.putAssistantItem("item-" + noticeId, issued.at, { role: "notice", ts: issued.at, id: "item-" + noticeId,
      supervisionId: id, text: issued.summary, notice });
    stop();
  }
  print("synthetic prior record", { goal, excerpt, ...(reported ? { issued } : { deferredUntil: "08:05" }) }, endedAt);
  const restored = "讲解文件下载已恢复，六个展厅各下载一份并离线播放，全部成功。保留音频导览，不再需要负责人选择图文方案。";
  progress(guide, start + 460 * minute, "restored", restored);
  now = start + 480 * minute;
  stage = "deferred-question";
  if (recorded) {
    const line = "「" + guide.title + "」 · 4/20 07:15:00 公开进度「" + restored + "」";
    db = new Store(join(root, "relay.db"));
    db.putAssistantItem("fixture-source", now, {
      id: "fixture-source", role: "assistant", ts: now, text: line, replyOrigin: "records", supervisionId: id,
      sources: [{ agent: guide.key, session: guide.sessionKey, label: guide.title,
        at: start + 460 * minute, event: "restored", line }],
    });
    stop();
    print("synthetic published citation", { line });
  }
  const a = boot();
  const handover = () => a.state().supervisionHistory?.find(s => s.id === id)?.handover;
  requireThat(handover()?.state === (reported ? "decide" : "pending"), "Missing handover");
  if (reported) requireThat(a.noticesSince(0).length === 1, "Original decision not delivered");
  if (!recorded) {
    const reply = await ask(a, reported ? "早呀，昨晚盯的那件事后来怎么样啦？还要我拿主意吗？" : "昨晚盯的泊岸离线导览，还需要我拍板吗？对照值守记录和原窗口的最新进展告诉我，附上原话出处。");
    requireThat(reply.supervisionId === id && reply.sources?.some(s => s.session === guide.sessionKey &&
      s.event === "restored" && !!s.line) && hostReads.some(r => r.session === guide.sessionKey),
      "Owner answer did not cite fresh desktop evidence");
  }
  const reads = hostReads.length;
  stage = "deferred-handover";
  if (!reported) now = after;
  await until(() => {
    const h = handover();
    return !!h && (reported ? h.state === "silent" : h.state !== "pending" || h.after > now);
  });
  const h = handover();
  requireThat(h?.state === "silent" && h.followUp?.event === "restored" && h.decision === "resolved",
    "Old decision not resolved by new evidence");
  print("handover", { state: h.state, decision: h.decision, event: h.followUp.event, summary: h.summary, next: h.next });
  stop();
  stage = "deferred-reboot";
  const priorCalls = calls;
  now += 10 * minute;
  const restarted = boot();
  await pause(500);
  const replay = restarted.noticesSince(0);
  const saved = restarted.state().supervisionHistory?.find(s => s.id === id)?.handover;
  if (reported) {
    const original = restarted.state().items.find(i => i.notice?.id === noticeId);
    requireThat(!!original && saved?.state === "silent" && saved.replaces?.includes(original.id),
      "Missing historical notification link");
    print("prior notice retained", { verdict: original.notice?.verdict, updated: true });
  }
  print("replay", { calls, delivered: notifications.length, stored: replay.length, extraReads: hostReads.length - reads });
  check(saved?.state === "silent" && saved.decision === "resolved" && saved.followUp?.event === "restored" &&
    calls === priorCalls && !notifications.length && !replay.length && hostReads.length === reads,
    "Deferred decision did not persist quietly");
}
async function run() {
  progress(guide, start, "opening", "正在给六个展厅准备离线包，接下来上样机逐厅试播。");
  progress(design, start, "meeting", "正在讨论导览插画的统一色调。");
  const a = boot();
  for (const agent of agents) {
    a.permissions.change(owner.id, {
      op: "grant", target: grantTarget(agent), previous: null, expiresAt: null,
      capabilities: ["read", "notify", "background", "follow"], confirmed: true,
    });
  }
  stage = "bedtime";
  await ask(a, "我要睡啦，帮我盯一小时「泊岸·离线导览实施」，每二十分钟看一次，别让它跑偏。六个展厅都得离线播通，断网重开还能接着讲才算过。只看，不替我发消息。");
  const cards = a.state().items.filter(i => i.action?.state === "pending");
  const card = cards[0]?.action;
  const plan = card?.supervisionDraft;
  requireThat(cards.length === 1 && card?.kind === "supervise" && plan?.agent === guide.key &&
    plan.checkEveryMs === 20 * minute && plan.expiresAt === start + 60 * minute,
    "No unique confirmation card matching the requested target, interval and duration");
  print("confirmation", { goal: plan.goal, acceptance: plan.handoff?.acceptance, scope: plan.scope });
  await a.decide(card.id, "confirm", owner.id);
  const active = () => a.state().supervisions?.find(s => s.id === plan.id);
  requireThat(active()?.confirmedAt === start, "Confirmation missing");
  for (const [i, text] of [
    "离线实机试了四个展厅，均能播完。另两个还在处理，断网重开没有测。",
    "六个展厅都已离线播通。断网重开测试时，珊瑚厅又从头讲了，正在排查进度保存。",
  ].entries()) {
    stage = "poll-" + (i + 1);
    if (i) progress(design, start + 30 * minute, "illustrations", "插画配色的 18 张对照图已全部验收通过。");
    const at = start + 20 * (i + 1) * minute;
    const id = "guide-" + (i + 1);
    progress(guide, at - minute, id, text);
    now = at;
    a.onAgents("fixture", agents);
    await until(() => !active() || !!active()?.checks?.some(c => c.at === at && c.finishedAt !== undefined));
    const c = active()?.checks?.at(-1);
    print("check", { kind: c?.kind, outcome: c?.outcome, event: c?.source?.event, changed: c?.changed,
      assessment: c?.assessment, next: c?.next, reason: c?.reason });
    check(c?.kind === "progress" && c.source?.event === id && c.source.session === guide.sessionKey &&
      c.outcome === "reviewed" && !!c.next, "Missing progress or direction review at " + stage);
  }
  stage = "expiry";
  now = start + 60 * minute;
  const history = (a: Assistant) => a.state().supervisionHistory?.find(s => s.id === plan.id);
  await until(() => !active() && !!history(a));
  stop();
  const b = boot();
  const archived = history(b);
  requireThat(archived?.endReason === "expired" && archived.endedAt === now, "No expired record after SQLite reopen");
  const { reads, reviews, failed, missed } = supervisionFacts(archived);
  print("reopened", { reads, reviews, failed, missed, endReason: archived.endReason });
  check(reads === 2 && reviews === 2 && !failed && !missed, "Unexpected count or missed poll");
  stage = "handover";
  const handover = () => history(b)?.handover;
  requireThat(handover(), "No pending handover after reboot");
  for (let attempt = 0; attempt < 3; attempt++) {
    const pending = handover();
    if (pending?.state !== "pending" || pending.after >= start + 480 * minute) break;
    now = Math.max(now, pending.after);
    await until(() => {
      const h = handover();
      return !!h && (reported ? h.state === "silent" : h.state !== "pending" || h.after > now);
    });
    print("handover", handover());
  }
  const summary = handover();
  const pending = summary?.state === "pending" && summary.after >= start + 480 * minute && summary.after === laterUntil;
  check((pending || (summary && "summary" in summary && !!summary.summary.trim())) &&
    traces.some(t => t.stage === "handover" && t.tool === "hand_over"), "Missing handover decision or valid deferral by morning");
  stage = "morning";
  progress(guide, start + 400 * minute, "resumed", "已修复珊瑚厅重开时的断点丢失，单厅复测通过。其余五厅的断网重开回归在跑。");
  progress(design, start + 460 * minute, "design-final", "18 张图已全部签字通过，这批可以交付了。");
  now = start + 480 * minute;
  b.onAgents("fixture", agents);
  const reply = await ask(b, "怎么样了？");
  check(reply.supervisionId === plan.id, "Morning answer has no exact handoff link");
  check(reply.sources?.some(s => s.session === guide.sessionKey && s.event === "resumed"),
    "Morning answer has no live progress citation");
  check(!reply.sources?.some(s => s.session === design.sessionKey), "Other conversation cited");
  check(traces.some(t => t.stage === "morning" && t.tool === "list_supervisions"), "History tool not used");
  check(hostReads.some(r => r.stage === "morning" && r.session === guide.sessionKey), "Fresh guide source not read");
  check(!!reply.dialogue && !!reply.text, "No authored morning answer");
  print("host reads", hostReads);
}

try {
  if (offline) await offlineHandover();
  else if (deferred) await deferredHandover();
  else await run();
} catch {
  if (!issues.size) issues.add("Unexpected exception at " + stage);
} finally {
  stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  print("structural checks", { model, calls, issues: [...issues] });
  if (issues.size) process.exitCode = 1;
}
