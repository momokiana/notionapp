import { effectiveAgentStatus, observationLabel, type Agent, type ImageArtifact, type ArtworkImage, type BriefSource, type NoticeVerdict } from "@xiaoaixiaoai/protocol";
import { headTail, STATUS_ZH } from "./assistant-format.ts";
import { isCredential } from "./memory.ts";
import { clip, noEmoji, oneLine } from "./speech.ts";

/** Ephemeral original used to verify the exact reply again at publication.
 * Never store this object in a notice, a pending job or the event log. */
export type NoticeReply = { source: BriefSource; text: string; progress?: true; artifacts?: ImageArtifact[]; images?: ArtworkImage[] };
export type NoticeHeading = { subject: string } | { title: string; stage?: string };
export function headingFor(heading: NoticeHeading | undefined, stage: string) {
  if (!heading) return { title: stage, stage };
  if ("subject" in heading) return { title: heading.subject + " · " + stage, stage };
  return { title: heading.title, stage: heading.stage ?? stage };
}
export type ReviewedNotice = {
  title: string;
  stage: string;
  verdict?: NoticeVerdict;
  body: string;
  details?: string;
  replies: NoticeReply[];
  images?: ArtworkImage[];
};

function subjectOf(a: Agent) {
  const title = oneLine(a.title ?? "");
  return title && !isCredential(title) ? clip(title, 50) : "原会话";
}

function stageOf(a: Agent) {
  if (a.observation) return observationLabel(a.observation);
  const status = effectiveAgentStatus(a);
  return status === "done" ? "本轮结束" : STATUS_ZH[status];
}

/** The reviewer sees the same lifecycle labels that will appear on the
 * phone. Its judgement can explain a reply, never change a turn event. */
export function noticeEvidence(agents: Agent[], replies: ReadonlyMap<string, NoticeReply>, heading?: NoticeHeading) {
  const single = agents.length === 1 ? agents[0] : undefined;
  const labels = headingFor(heading, single ? stageOf(single) : "会话动态");
  const phase = single?.observation?.phase;
  const verdict = phase === "interrupted" ? "stopped" : phase === "waiting" ? "decide" : undefined;
  const originals = new Map<string, NoticeReply>();
  let remaining = 32_000;
  const subjects = agents.map(a => {
    const reply = replies.get(a.key);
    const subject = { agent: a.key, label: subjectOf(a), stage: stageOf(a), observation: a.observation };
    if (!reply?.source.event || reply.source.agent !== a.key || reply.source.session !== a.sessionKey ||
        !reply.text.trim() || reply.text.length > remaining || isCredential(reply.text)) return subject;
    remaining -= reply.text.length;
    const id = "r" + (originals.size + 1);
    originals.set(id, reply);
    const citation = { id, at: reply.source.at, text: reply.text,
      ...(reply.artifacts?.length && { imagesAvailable: reply.artifacts.length, imagesSeen: reply.images?.length ?? 0 }) };
    return reply.progress ? { ...subject, progress: citation } : { ...subject, reply: citation };
  });
  const review = { ...labels, subjects };

  function publish(vote: { speech: string; details?: string; citations?: readonly string[]; needsDecision?: boolean }): ReviewedNotice | undefined {
    // Older models may return prose without explicit citations. In that
    // case only the actual observation and a sole checked quote can travel.
    const ids = vote.citations ?? (single ? [...originals.keys()] : []);
    if (new Set(ids).size !== ids.length || ids.some(id => !originals.has(id))) return;
    const selected = ids.map(id => originals.get(id)!);
    const lifecycle = subjects.map(s => s.label + " · " + s.stage).join("，");
    const quotes = selected.map(({ source, text, progress }) => {
      const excerpt = headTail(text, 400, 200);
      return (single ? "" : source.label + " ") + (progress ? "公开进度" : "原话") +
        (excerpt === text ? "" : "节选") + "「" + excerpt + "」";
    });
    const grounded = !!vote.citations?.length;
    const speech = grounded ? noEmoji(vote.speech).trim() : "";
    if (grounded && (!speech || speech.length > 220 || isCredential(speech) || isCredential(vote.details ?? ""))) return;
    const line = [lifecycle, ...quotes].join("。");
    const body = speech || (line.length <= 220 ? line : clip(lifecycle, 220));
    const details = [grounded ? vote.details : undefined, ...(body === line ? [] : quotes)]
      .filter(Boolean).join("\n");
    const images = selected.flatMap(r => r.images ?? []);
    return { ...labels, ...(images.length && { images }), verdict: grounded && vote.needsDecision ? "decide" : verdict,
      body, details: details || undefined, replies: selected };
  }
  return { review, publish };
}
