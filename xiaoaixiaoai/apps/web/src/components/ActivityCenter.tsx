import { useState } from "react";
import type { AssistantItem, Supervision } from "@xiaoaixiaoai/protocol";
import { activityTime, checkLabel, visibleActivity, watchSummary } from "../../../../packages/protocol/src/activity.ts";
import { actionDelivery, deliveryEvidence } from "../../../../packages/protocol/src/delivery-evidence.ts";
import { operationLabels, workOperations } from "../../../../packages/protocol/src/assistant-work.ts";
import type { DeskApi, Workspace } from "../lib/workspace";
import { ProjectDirectory } from "./ProjectDirectory";
import { PageIntro } from "./Companion";

const filters = [["all", "全部"], ["pending", "等你决定"], ["projects", "项目"], ["watch", "托管交班"], ["work", "委托与代发"], ["notice", "通知"], ["agenda", "事务"]] as const;

function Handover({ watch: s, stop, original }: {
  watch: Supervision; stop: () => void; original?: () => void;
}) {
  const { count, report } = watchSummary(s);
  const checks = [...(s.checks ?? [])].reverse();
  return <>
    {report && <div className="handover">
      <b>{{ silent: "安静交班", notify: "交班汇报", decide: "交班时需要决定" }[report.state]}</b>
      {report.decision === "resolved" && " · 已有结论"}
      {report.next && report.decision !== "open" && report.state !== "decide" && <p>{report.next}</p>}
    </div>}
    {s.handover?.state === "unavailable" && <p className="warning">交班判断暂不可用</p>}
    <details>
      <summary>{count}　·　查看依据</summary>
      <p>约定　{s.goal}</p>
      <p>{activityTime(s.confirmedAt ?? s.createdAt)} 至 {activityTime(s.endedAt ?? s.expiresAt)}</p>
      {s.handoff && <p>验收　{s.handoff.acceptance}　{s.handoff.confirmBefore}　{s.handoff.reportWhen}</p>}
      {s.grants?.release && <p>发布授权　{s.grants.release.target}　{s.grants.release.condition}</p>}
      <ol className="trail">{checks.map((c, i) => <li key={c.at + "/" + i}>
        <time>{activityTime(c.at)}</time>　<b>{checkLabel(c)}</b>
        {c.assessment && <p>{c.assessment}</p>}
        {c.reason && <p className="warning">{c.reason}</p>}
        {c.next && <p>{c.next}</p>}
        {c.delivery && <p>{{ accepted: "原会话已接收", rejected: "未接收", replied: "已收到回信" }[c.delivery]}</p>}
        {c.excerpt && <details><summary>原会话摘录</summary><blockquote>{c.excerpt}</blockquote></details>}
      </li>)}</ol>
    </details>
    {s.historyOnly ? <small>仅回顾授权内的记录，电脑恢复后才能核对新进度。</small> :
      <div className="desk-actions">
        {original && <button onClick={original}>打开原会话</button>}
        {!s.legacyReceiptOnly && !s.endedAt && s.expiresAt > Date.now() &&
          <button onClick={stop}>停止托管</button>}
      </div>}
  </>;
}

export function ActivityCenter({ view, api, talk, session, agenda, execute, focus }: {
  view: Workspace; api: DeskApi; talk: (item?: AssistantItem) => void;
  session: (s: Pick<Supervision, "agent" | "session">) => (() => void) | undefined; agenda: (id: string) => void;
  execute: (fn: () => Promise<unknown>) => void; focus?: string;
}) {
  const [filter, select] = useState<string>("all");
  const { watches, assistant: a, rows, count } = view;
  const list = filter === "projects" ? [] : filter === "pending" ? visibleActivity(rows, "all").filter(r => r.waiting) : visibleActivity(rows, filter);
  const prioritized = focus && filter === "all" ? list.slice().sort((a,b) =>
    Number(b.kind === "watch" && b.id === focus) - Number(a.kind === "watch" && a.id === focus)) : list;
  return <main className="desk"><div className="paper">
    <PageIntro title="工作动态" hint={count ? "有 " + count + " 件事，等你拿主意。" : "巡查、交班和回信，我都放在这里。"} />
    <div className="desk-actions filters">{filters.map(([key, label]) =>
      <button key={key} aria-pressed={key === filter} onClick={() => select(key)}>{label}</button>)}</div>
    {!a ? <p>正在核对记录…</p> : filter === "projects"
      ? <ProjectDirectory directory={a.projectDirectory} session={session} />
      : !list.length && <p className="empty">这页暂时没有新动静。</p>}
    {prioritized.map(r => {
      const s = r.kind === "watch" ? watches.find(w => w.id === r.id) : undefined;
      const work = r.kind === "work" && a?.works?.find(w => w.id === r.id);
      const item = r.kind === "watch" ? a?.items.find(i => i.id === r.decisionId) :
        r.kind === "card" || r.kind === "notice" ? a?.items.find(i => i.id === r.id) : undefined;
      const action = item?.action;
      const receipt = action && actionDelivery(action);
      return <article key={r.kind + "/" + r.id} className={r.waiting ? "attention" : ""}>
        <div className="byline"><b>{r.label}</b>{r.waiting && <strong>等你决定</strong>}<time>{activityTime(r.time)}</time></div>
        <h3>{r.title}</h3>
        {r.note && <p>{r.note}</p>}
        {r.risk && <p className="warning">{r.risk}</p>}
        {r.decision && <p className="decision">{r.decision}</p>}
        {s && <Handover watch={s} original={session(s)} stop={() => execute(() => api.stopSupervision(s.id))} />}
        {receipt && <p>{deliveryEvidence(receipt).facts.join("　")}</p>}
        {work && <>
          {work.verify && <p className="warning">上次操作可能已经生效，恢复前请先核对记录。</p>}
          {work.details?.map((detail, i) => <p key={i}>{detail}</p>)}
          <div className="desk-actions">{workOperations(work.state).map(op =>
            <button key={op} onClick={() => {
              if (op === "resume" && work.verify && !window.confirm("已核对原记录，确定继续这件委托吗？")) return;
              execute(() => api.work({ id: work.id, version: work.version, op }));
            }}>{operationLabels[op]}</button>)}</div>
        </>}
        <div className="desk-actions">
          {r.kind === "agenda" && <button onClick={() => agenda(r.id)}>查看约定</button>}
          {action?.state === "pending" && <button onClick={() => talk(item)}>查看原卡片</button>}
          {item && !action && <button onClick={() => talk(item)}>引用追问</button>}
          {s && !item && <button onClick={() => talk()}>回到聊天</button>}
        </div>
      </article>;
    })}
  </div></main>;
}
