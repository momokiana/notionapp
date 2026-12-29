import { useState } from "react";
import { greeting, presence } from "../../../../packages/protocol/src/companion.ts";
import type { Workspace } from "../lib/workspace";
import portrait from "../../../mobile/assets/brand/aimisi-web.jpg";
import snow from "../../../mobile/assets/brand/fleet-snowfluff.png";

export function Companion({ view, name, recording, speaking, inCall, open }: {
  view: Workspace; name: string; recording: boolean; speaking: boolean; inCall: boolean;
  open: () => void;
}) {
  const [expanded, expand] = useState(false);
  const { assistant: a, now, lead, count } = view;
  const quiet = (a?.quietUntil ?? 0) > now;
  const empty = !!a && !a.items.length;
  const signal = presence({ online: !view.error, ready: !!a?.ready, loaded: !!a, demo: false,
    inCall, speaking, recording, thinking: !!a?.busy, quiet, latest: a?.items.at(-1), follows: a?.affairs ?? [] });
  const [title, line] = greeting(new Date(now).getHours(), quiet, a?.welcome, now);
  return <div className={"companion" + (expanded || empty ? " expanded" : "")}>
    <button className="portrait" title={expanded ? "收起肖像" : "看看爱弥斯"} onClick={() => expand(!expanded)} aria-expanded={expanded}>
      <img src={portrait} alt={name} />
    </button>
    <div className="signal">
      <strong>{empty ? title : signal.line}</strong>
      {empty && <p>{line}</p>}
      {lead && (count > 0 || lead.id !== a?.items.at(-1)?.id) && <button className="lead" onClick={open}>
        <b>{count ? count + " 件等你决定" : lead.label}</b>
        <span>{lead.decision || lead.note || lead.title}</span><span>›</span>
      </button>}
    </div>
    <img className="snow" src={snow} alt="飞行雪绒" />
  </div>;
}

export function PageIntro({ title, hint }: { title: string; hint: string }) {
  return <header className="desk-intro">
    <div><h2>{title}</h2><p>{hint}</p></div>
    <img src={snow} alt="" />
  </header>;
}
