import { useState } from "react";
import type { Affair, AffairCommand } from "@xiaoaixiaoai/protocol";
import { changeTime, daybook, followSchedule, localTime, newEntry, openAffair, shortTime } from "../../../../packages/protocol/src/agenda.ts";
import type { Workspace } from "../lib/workspace";
import { PageIntro } from "./Companion";

export function Daybook({ view, manage, selected }: {
  view: Workspace; manage: (command: AffairCommand) => Promise<boolean>; selected?: string;
}) {
  const { assistant: a, now } = view;
  const [text, setText] = useState("");
  const [at, setAt] = useState("");
  const [editing, edit] = useState<Affair>();
  const [error, fail] = useState("");
  const { date, hint, records, sections } = daybook(a?.affairs ?? [], a?.reminders ?? [], now, selected);
  const quiet = a?.quietUntil && a.quietUntil > now;
  const reset = () => { edit(undefined); setAt(""); setText(""); fail(""); };
  return <main className="desk"><div className="paper">
    <PageIntro title={date} hint={hint || "今天的约定，慢慢来。"} />
    <div className="desk-actions">
      <button onClick={() => void manage({ op: "quiet", until: quiet ? 0 : Date.now() + 7200000 })}>
        {quiet ? "结束安静时段 · 原定到 " + shortTime(a!.quietUntil!, now) : "安静两小时"}
      </button>
      <form key={a?.briefing?.time ?? "off"} onSubmit={e => {
        e.preventDefault();
        void manage({ op: "briefing", time: String(new FormData(e.currentTarget).get("time")) });
      }}>
        <label>每日简报 {a?.briefing?.zone ?? a?.timeZone} <input type="time" name="time" required defaultValue={a?.briefing?.time} /></label>
        <button>保存</button>
        {a?.briefing && <button type="button" onClick={() => void manage({ op: "briefing", time: null })}>关闭简报</button>}
      </form>
    </div>
    <form className="desk-actions add-entry" onSubmit={async e => {
      e.preventDefault();
      try {
        const cmd = editing ? changeTime(editing, records.get(editing.id), at, Date.now()) : newEntry(text, at, Date.now());
        if (await manage(cmd)) reset();
      } catch (e) { fail((e as Error).message); }
    }}>
      <input aria-label="约定内容" name="entry" placeholder="想让我记下什么？" disabled={!!editing} value={editing?.text ?? text} onChange={e => setText(e.target.value)} />
      <input type="datetime-local" aria-label="提醒时间" value={at} onChange={e => setAt(e.target.value)} />
      <button aria-pressed="true">{editing ? "保存改期" : at ? "定提醒" : "记待办"}</button>
      {editing && <button type="button" onClick={reset}>取消</button>}
    </form>
    {error && <p role="alert">{error}</p>}
    {sections.map(group => <section key={group.title}>
      <h3>{group.title} · {group.items.length}</h3>
      {group.items.map(f => <article key={f.id}>
        <div className="byline"><b>{f.kind === "follow" ? "跟进" : f.kind === "todo" ? "待办" : "提醒"}</b>
          <time>{followSchedule(f, now) || (f.dueAt && shortTime(f.dueAt, now))}</time></div>
        <h3>{f.text}</h3>{f.latest && <p>{f.latest}</p>}{f.problem && <p className="warning">{f.problem}</p>}
        {openAffair(f) && <div className="desk-actions">
          <button onClick={() => void manage({ op: "done", id: f.id })}>已完成</button>
          <button onClick={() => void manage({ op: f.state === "paused" ? "resume" : "pause", id: f.id })}>{f.state === "paused" ? "继续" : "暂停"}</button>
          <button onClick={e => {
            edit(f); fail(""); setAt(f.dueAt ? localTime(f.dueAt).replace(" ", "T") : "");
            e.currentTarget.closest(".paper")?.querySelector<HTMLInputElement>(".add-entry input[type=datetime-local]")?.focus();
          }}>改期</button>
          <button onClick={() => void manage({ op: "cancel", id: f.id })}>取消约定</button>
        </div>}
      </article>)}
    </section>)}
  </div></main>;
}
