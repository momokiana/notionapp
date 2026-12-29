import type { AssistantState } from "@xiaoaixiaoai/protocol";
import { projectGroups, projectStatus } from "../../../../packages/protocol/src/project-groups.ts";
import { activityTime } from "../../../../packages/protocol/src/activity.ts";

export function ProjectDirectory({ directory, session }: {
  directory: AssistantState["projectDirectory"];
  session: (s: { agent: string; session: string }) => (() => void) | undefined;
}) {
  const groups = projectGroups(directory ?? []);
  if (!groups.length) return <p className="empty">还没看到能归入项目的会话。电脑上线后，我会重新核对。</p>;
  return <>{groups.map(({ id, title, manual, members, summary }, i) =>
    <article key={id}>
      <details open={i === 0}>
        <summary>
          <b>{title}</b>
          <div className="byline">{manual ? "手动分工" : "自动识别"} · {summary}</div>
        </summary>
        {members.map(m => {
          const open = session(m);
          return <section key={m.agent}>
            <h3>{m.role ? m.role + " · " : ""}{m.title}</h3>
            <div className="byline">
              <span>{m.harness}</span>
              {m.status === "blocked" ? <strong>{projectStatus[m.status]}</strong> : <span>{projectStatus[m.status]}</span>}
              <time>{activityTime(m.updatedAt)}</time>
            </div>
            {m.goal && <p>{m.goal}</p>}
            {open && <div className="desk-actions"><button onClick={open}>打开原会话</button></div>}
          </section>;
        })}
      </details>
    </article>)}</>;
}
