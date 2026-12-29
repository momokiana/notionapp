import type { AgentGrant, ArtworkImage, AssistantItem, ConvEvent, ImageSource } from "./index.ts";

/** Keep only stable source pointers in a draft. Never infer attribution from
 * the displayed number, a filename in the transcript, a local path or a URL. */
export type ImageQuote = { source: ImageSource; name: string; number: number };

function grantFor(grants: AgentGrant[] | undefined, agent: string, session: string) {
  const matches = grants?.filter(g => g.target.agent === agent && g.target.session === session);
  return matches?.length === 1 && matches[0]!.capabilities.includes("read") ? matches[0] : undefined;
}

export function canReadImage(source: ImageSource, grants: AgentGrant[] | undefined) {
  const grant = grantFor(grants, source.agent, source.session);
  return !!grant && grant.version === source.version;
}

/** The relay supplies a relative expiry and refreshes the grant list. Pin the
 * version here too so an old cell cannot select a replacement session. */
export function originalImages(agent: string, session: string | undefined, row: ConvEvent,
  grants: AgentGrant[] | undefined): ArtworkImage[] {
  if (!session || row.session !== session || row.kind !== "assistant_message" || !row.id || !row.artifacts?.length) return [];
  const grant = grantFor(grants, agent, session);
  if (!grant) return [];
  return row.artifacts.map(({ id, name, mime, bytes }) => ({
    id, name, mime, bytes, source: { agent, session, event: row.id, artifact: id, version: grant.version },
  }));
}

// A user's selection keeps the source only. No invented filename, length or
// file type. The assistant's read dependencies are not a display instruction.
export type GalleryImage = ArtworkImage |
  { id: string; name: string; source: ImageSource; mime?: never; bytes?: never };

export function chatImages(item: AssistantItem): GalleryImage[] {
  if (item.dialogue?.excluded) return [];
  if (item.images?.length) return item.images;
  return item.role === "user" ? (item.imageSources ?? []).map(source => ({
    id: source.artifact, source, name: "引用的原图",
  })) : [];
}

export function imagePath(image: GalleryImage) {
  const s = image.source;
  if (!s) return "/v1/media/" + encodeURIComponent(image.id);
  const params = { agent: s.agent, session: s.session, event: s.event, artifact: s.artifact, version: s.version };
  return "/v1/artifacts?" + Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => k + "=" + encodeURIComponent(String(v))).join("&");
}

export function imageQuote(image: GalleryImage, index: number): ImageQuote | undefined {
  return image.source ? { source: image.source, name: image.name, number: index + 1 } : undefined;
}

export function formatBytes(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}
