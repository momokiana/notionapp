import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  IMAGE_ARTIFACT_MAX_BYTES, MEDIA_LIMITS, type Agent, type ArtworkImage,
  type ImageSource, type RpcParams, type RpcResult,
} from "@xiaoaixiaoai/protocol";
import { detectImageMime } from "../../../packages/protocol/src/image-mime.ts";
import type { Permissions } from "./assistant/permissions.ts";

const keys = ["agent", "session", "event", "artifact", "version"];
const identifier = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 2048 && !!s.trim() && !/\p{Cc}/u.test(s);

/** No pathname, URL, inline data, device id or transport-specific fields from a client. */
export function imageSource(input: unknown): ImageSource | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  if (Object.keys(input).some(k => !keys.includes(k))) return;
  const { agent, session, event, artifact, version } = input as ImageSource;
  if (!identifier(agent) || !identifier(session) || !identifier(event) ||
      typeof artifact !== "string" || !/^[a-f0-9]{64}$/.test(artifact) ||
      (version !== undefined && (!Number.isSafeInteger(version) || version < 1))) return;
  return { agent, session, event, artifact, ...(version !== undefined && { version }) };
}

export function imageQuery(q: URLSearchParams) {
  const args: Record<string, unknown> = Object.create(null);
  for (const [name, v] of q) {
    if (name === "download") continue;
    if (name in args) return;
    args[name] = name === "version" && /^[1-9]\d*$/.test(v) ? Number(v) : v;
  }
  return imageSource(args);
}

type Ports = {
  agents(): Agent[];
  connection(device: string): object | undefined;
  permissions(): Pick<Permissions, "owner" | "check">;
  read(device: string, params: RpcParams<"artifact.get">): Promise<RpcResult<"artifact.get">>;
};
type Image = { image: ArtworkImage; data: Buffer };
type Bound = ImageSource & { version: number };
const unavailable = () => new Error("原图已变更或暂时无法读取，请回到原会话核对。");

/** Resolve a single visible message attachment. A viewer and Astra use the same
 * byte path. No files, file paths, or data URLs enter the relay database. */
export class Artifacts {
  private readonly p: Ports;
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(ports: Ports) { this.p = ports; }

  pin(source: ImageSource, actor?: string): Bound | undefined {
    if (actor !== undefined && !this.p.permissions().owner(actor)) return;
    const a = this.p.agents().find(a => a.key === source.agent && a.sessionKey === source.session);
    if (!a || !this.p.connection(a.deviceId)) return;
    const version = this.p.permissions().check(a, "read");
    if (version === undefined || (source.version !== undefined && source.version !== version)) return;
    return { ...source, version };
  }

  async forModel(a: Agent, event: string, artifact: string, version: number) {
    const ref = imageSource({ agent: a.key, session: a.sessionKey, event, artifact, version });
    if (!ref || !ref.version || this.p.permissions().check(a, "read", version) !== version) throw unavailable();
    const result = await this.read({ ...ref, version });
    return { image: result.image, data: result.data.toString("base64") };
  }

  async read(ref: Bound, actor?: string, cancelled = () => false): Promise<Image> {
    const { agent, session, event, artifact, version } = ref;
    const target = this.p.agents().find(a => a.key === agent && a.sessionKey === session);
    if (!target) throw unavailable();
    const connection = this.p.connection(target.deviceId);
    const check = () => {
      if (cancelled() || !connection || connection !== this.p.connection(target.deviceId) ||
          (actor !== undefined && !this.p.permissions().owner(actor)) ||
          this.p.permissions().check(target, "read", version) !== version) throw unavailable();
    };
    check();
    // Bound resident buffers even if a gallery is opened in several clients.
    if (this.active < 4) this.active++;
    else {
      if (this.queue.length >= 32) throw unavailable();
      await new Promise<void>(resolve => this.queue.push(resolve));
    }
    try {
      const digest = createHash("sha256");
      let data: Buffer | undefined;
      let name = "", mime = "", offset = 0;
      for (;;) {
        check();
        const part = await this.p.read(target.deviceId, { agent, session, event, artifact, offset });
        check();
        if (!part || !Number.isSafeInteger(part.bytes) || part.bytes < 1 || part.bytes > IMAGE_ARTIFACT_MAX_BYTES ||
            typeof part.data !== "string" || part.data.length > Math.ceil(MEDIA_LIMITS.fileBytes / 3) * 4 ||
            !identifier(part.name) || /[/\\]/.test(part.name) || !MEDIA_LIMITS.mimes.some(m => m === part.mime))
          throw unavailable();
        if (!data) {
          data = Buffer.alloc(part.bytes);
          name = part.name;
          mime = part.mime;
        }
        const piece = Buffer.from(part.data, "base64");
        const end = offset + piece.length;
        if (data.length !== part.bytes || name !== part.name || mime !== part.mime ||
            piece.length !== Math.min(MEDIA_LIMITS.fileBytes, part.bytes - offset) ||
            part.nextOffset !== (end === data.length ? undefined : end)) throw unavailable();
        piece.copy(data, offset);
        digest.update(piece);
        offset = end;
        if (offset === data.length) break;
      }
      if (digest.digest("hex") !== artifact || detectImageMime(data) !== mime) throw unavailable();
      check();
      return { image: { id: artifact, name, bytes: data.length, mime, source: ref }, data };
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export function sendImage(res: ServerResponse, image: Pick<ArtworkImage, "name" | "mime" | "bytes">,
  data: Buffer, download: boolean, head: boolean) {
  const name = image.name.replace(/[/\\\x00-\x1f\x7f]/g, "_");
  const fallback = name.replace(/[^\x20-\x7e]|["%]/g, "_");
  const encoded = encodeURIComponent(Buffer.from(name).toString("utf8"))
    .replace(/['()*]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
  res.writeHead(200, {
    "Content-Type": image.mime,
    "Content-Length": String(image.bytes),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${fallback}"; filename*=UTF-8''${encoded}`,
  });
  res.end(head ? undefined : data);
}
