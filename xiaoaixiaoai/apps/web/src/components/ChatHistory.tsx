import { chatFeed, chatNotice, replyLayout, replySelections, toggleHistory } from "../../../../packages/protocol/src/chat-presentation.ts";
import { splitQuotedPrefix, type ReplyQuote } from "../../../../packages/protocol/src/quote.ts";
import React from "react";
import { assistantPlaybackText, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { Check, Copy, CornerUpLeft, Square, Volume2 } from "lucide-react";
import type { DeskApi, Workspace } from "../lib/workspace";
import type { StoredAuth } from "../lib/api";
import { chatImages, type ImageQuote } from "../../../../packages/protocol/src/artwork-view.ts";
import { ArtworkGallery } from "./ArtworkGallery";
import { Markdown } from "./Markdown";
import avatar from "../../../mobile/assets/brand/aimisi-avatar.png";
import { actionDelivery, deliveryEvidence } from "../../../../packages/protocol/src/delivery-evidence.ts";
import { retiredDraft } from "../../../../packages/protocol/src/assistant-work.ts";

const ACTION_STATE_LABEL: Record<string, string> = {
  pending: "等你确认",
  running: "正在执行",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败了",
  expired: "已作废",
};

const VERDICT_LABELS: Record<string, string> = {
  ok: "已跑通",
  partial: "部分完成",
  review: "待验收",
  working: "阶段进展",
  decide: "等你拍板",
  failed: "报错卡住",
  quota: "限流停机",
  stopped: "中途停下",
  reminder: "提醒",
};

function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function ChatHistory({ auth, api, view, workbench, assistantName, speakingItemId, handleSpeakItem,
  setQuote, onImage, showToast, showWatch, setSelectedAgentKey, execute }: {
  auth: StoredAuth; api: DeskApi; view: Workspace; workbench: boolean; assistantName: string;
  speakingItemId: string | null; handleSpeakItem: (item: AssistantItem) => void;
  onImage: (quote: ImageQuote) => void;
  setQuote: (item: AssistantItem, part?: ReplyQuote) => void; showToast: (text: string) => void;
  showWatch: (id: string) => void; setSelectedAgentKey: (key: string, session?: string) => void;
  execute: (operation: () => Promise<unknown>) => void;
}) {
  const { assistant } = view;
  const [expanded, setExpanded] = React.useState(() => new Set<string>());
  const rows = chatFeed(assistant?.items ?? [], view.watches, expanded);
  let prevTs: number | undefined;
  return <>
    {rows.map(row => {
      if (row.kind === "history") return (
        <button type="button" key={row.id} className="mini-btn" aria-expanded={row.expanded}
          style={{ alignSelf: "center", minHeight: 36 }}
          onClick={() => setExpanded(current => toggleHistory(current, row.id))}>{row.label}</button>
      );
      const { item, watch } = row;
      const showDivider = !prevTs || item.ts - prevTs > 15 * 60_000;
      prevTs = item.ts;

      const receipt = item.action && actionDelivery(item.action);
      const retired = item.action && retiredDraft(item.action);
      if (item.role === "notice") {
        const n = item.notice!;
        const { subject, updated, important, quote } = chatNotice(item, watch);
        const key = updated ? "reminder" : n.verdict ?? (n.kind === "blocked" ? "decide" : n.kind === "progress" ? "working" : "reminder");
        const label = updated ? "已更新" : n.stage?.trim() || (!n.verdict && n.kind === "done" ? "本轮结束" : VERDICT_LABELS[key]);
        return (
          <React.Fragment key={item.id}>
            {showDivider && <div className="time-divider">{fmtClock(item.ts)}</div>}
            <div className="msg-row notice">
              <div className={`notice-card verdict-${key}`} style={{ overflowWrap: "anywhere" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="notice-head">
                    <span className={`notice-badge verdict-${key}`}>{label}</span>
                    {subject !== label && <span className="notice-subject">{subject}</span>}
                    <span className="notice-time">{fmtClock(item.ts)}</span>
                  </div>
                  <div className="notice-body">{n.body || item.text}</div>
                  {n.images && n.images.length > 0 && (
                    <ArtworkGallery images={n.images} server={auth.server} token={auth.token} onQuote={onImage} />
                  )}
                  {n.highlights && n.highlights.length > 0 && (
                    <div className="notice-highlights">
                      {n.highlights.map((h, hIdx) => (
                        <span key={`${h.label}-${hIdx}`} className={`highlight-pill tone-${h.tone ?? "info"}`}>
                          <span className="highlight-label">{h.label}</span>
                          <strong className="highlight-value">{h.value}</strong>
                        </span>
                      ))}
                    </div>
                  )}
                  {n.details && (important ? (
                    <div className="notice-details">
                      <Markdown text={n.details} />
                    </div>
                  ) : (
                    <details className="notice-details">
                      <summary>详情</summary>
                      <Markdown text={n.details} />
                    </details>
                  ))}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}>
                  {watch && <button className="mini-btn" onClick={() => { showWatch(watch.id); }}>查看交班</button>}
                  {!workbench && !watch && n.agent && item.agentSessionKey && (
                    <button
                      type="button"
                      className="icon-btn primary"
                      onClick={() => setSelectedAgentKey(n.agent!, item.agentSessionKey)}
                    >
                      查看会话
                    </button>
                  )}
                  {!workbench && <button type="button" className="mini-btn" onClick={() => void handleSpeakItem(item)}>
                    {speakingItemId === item.id ? <Square size={11} /> : <Volume2 size={11} />}
                    {speakingItemId === item.id ? "停止" : "朗读"}
                  </button>}
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => setQuote(item, quote)}
                  >
                    <CornerUpLeft size={11} /> 引用
                  </button>
                </div>
              </div>
            </div>
          </React.Fragment>
        );
      }

      const isUser = item.role === "user";
      const images = chatImages(item);
      const { body, steps, evidence, attachment, disclosure, attachedSources, warning } = replyLayout(item, item.dialogue?.version);
      const user = isUser && splitQuotedPrefix(item.text);
      const selections = item.error || !item.text.trim() || retired ? [] : replySelections(item, isUser ? "我" : assistantName);
      return (
        <React.Fragment key={item.id}>
          {showDivider && <div className="time-divider">{fmtClock(item.ts)}</div>}
          <div className={`msg-row ${isUser ? "user" : "assistant"}`}>
            {!isUser && <img src={avatar} alt={assistantName} className="msg-avatar" />}
            <div className="bubble">
              {warning && <span className="tag">{warning}</span>}
              {user ? <div style={{ whiteSpace: "pre-wrap" }}>
                {user.quote && <blockquote>{user.quote.author}　{user.quote.text}</blockquote>}
                {user.body}
              </div> : !retired && <Markdown text={body} />}
              {!!disclosure && !retired && <details className="reply-passage">
                <summary>{disclosure}</summary>
                {evidence && <div style={{ whiteSpace: "pre-wrap" }}>{evidence}</div>}
                {attachedSources?.map((src, i) => <p key={i}>{src.label}　{src.line}</p>)}
                {steps.map((s, i) => <span className="tag" key={i}>{s}</span>)}
              </details>}
              {attachment?.passage && <details className="reply-passage" key={item.dialogue?.version}>
                <summary>{attachment.label}</summary>
                <Markdown text={attachment.passage} />
              </details>}

              {images.length > 0 && (
                <ArtworkGallery images={images} server={auth.server} token={auth.token} onQuote={onImage} />
              )}

              {item.action && (
                <div className="action-card" data-card={item.id}>
                  <div style={{ fontSize: 13, fontWeight: 700, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {retired?.title ?? item.action.summary}
                  </div>
                  {item.action.supervisionId && item.action.deviceName && (
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{item.action.deviceName}</div>
                  )}
                  {!retired && item.action.text && (
                    <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.action.text}</div>
                  )}
                  {!retired && !receipt && item.action.result && (
                    <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{item.action.result}</div>
                  )}
                  {receipt ? <small>{deliveryEvidence(receipt).facts.join("　")}</small> :
                  retired ? <small>{retired.note}</small> : item.action.state === "pending" ? (
                    <div className="action-buttons">
                      <button
                        type="button"
                        className="icon-btn primary"
                        onClick={() => void execute(() => api.decideAction(item.action!.id, "confirm"))}
                      >
                        <Check size={14} /> {item.action.replacesSupervisionId ? "确认更新" : item.action.kind === "supervise" ? "确认接班" : item.action.kind === "send" ? "确认发送" : "确认执行"}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => void execute(() => api.decideAction(item.action!.id, "cancel"))}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <span className="tag" style={{ alignSelf: "flex-start" }}>
                      状态：{ACTION_STATE_LABEL[item.action.state] ?? item.action.state}
                    </span>
                  )}
                </div>
              )}

              <div className="bubble-tools" style={{ justifyContent: isUser ? "flex-end" : "flex-start" }}>
                <span>{fmtClock(item.ts)}</span>
                {item.via === "voice" && <span>· 语音</span>}
                {!isUser && !workbench && !retired && !item.error && !!assistantPlaybackText(item) && (
                  <button type="button" className="mini-btn" onClick={() => void handleSpeakItem(item)}>
                    {speakingItemId === item.id ? <Square size={11} /> : <Volume2 size={11} />}
                    {speakingItemId === item.id ? "停止" : "朗读"}
                  </button>
                )}
                {item.dialogue && !item.dialogue.excluded && <button className="mini-btn" onClick={() => {
                  if (window.confirm("标错后将保留原文和回执，停止引用这段回答。引用它的待确认稿会失效。"))
                    void execute(() => api.excludeReply(item.id, item.dialogue!.version));
                }}>标错</button>}
                {selections.map((part, i) => <React.Fragment key={i}>
                  {part.quote && <button className="mini-btn" onClick={() => setQuote(item, part.quote)}>
                    <CornerUpLeft size={11} /> 引用{selections.length > 1 ? part.label : ""}
                  </button>}
                  <button className="mini-btn" title={"复制" + part.label}
                    onClick={() => void navigator.clipboard.writeText(part.text).then(() => showToast("已复制"))}>
                    <Copy size={11} />
                  </button>
                </React.Fragment>)}
              </div>
            </div>
          </div>
        </React.Fragment>
      );
    })}
  </>;
}
