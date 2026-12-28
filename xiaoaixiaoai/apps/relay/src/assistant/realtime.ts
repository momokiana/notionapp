export interface RealtimeConfig {
  provider: "openai-realtime";
  /** e.g. wss://api.openai.com/v1/realtime; `model` is added as a query parameter unless the URL has one. */
  url: string;
  apiKey: string;
  model: string;
  /** `api-key` header (Azure) instead of `Authorization: Bearer`. */
  auth?: "bearer" | "api-key";
  voice?: string;
  /** Speaking rate (GA only), 0.25–1.5. */
  speed?: number;
  /** `ga`: the current OpenAI interface. `beta`: flat session fields and `response.audio.*` events. */
  dialect?: "ga" | "beta";
  /** Speech-to-text model for the person's captions; none means no captions of what they said. */
  transcribeModel?: string;
  language?: string;
  vad?: "server_vad" | "semantic_vad";
  /** Sample rates the service takes and gives (24 kHz for OpenAI). */
  inputRate?: number;
  outputRate?: number;
  /** Least time between two refreshes of the voice's instructions. */
  refreshGapMs?: number;
}

export class Resampler {
  private step: number;
  private same: boolean;
  private pos = 0;
  private prev: number | null = null;
  private odd: Buffer | null = null;

  constructor(from: number, to: number) {
    this.step = from / to;
    this.same = from === to;
  }

  push(chunk: Buffer): Buffer {
    let buf = this.odd ? Buffer.concat([this.odd, chunk]) : chunk;
    this.odd = null;
    if (buf.length % 2) {
      this.odd = Buffer.from(buf.subarray(buf.length - 1));
      buf = buf.subarray(0, buf.length - 1);
    }
    if (this.same || !buf.length) return buf;
    const off = this.prev === null ? 0 : 1;
    const len = (buf.length >> 1) + off;
    const at = (k: number) => (k < off ? this.prev! : buf.readInt16LE((k - off) * 2));
    const max = Math.max(0, Math.ceil((len - 1 - this.pos) / this.step));
    const out = Buffer.alloc(max * 2);
    let t = this.pos;
    let w = 0;
    while (t < len - 1 && w < max) {
      const i = Math.floor(t);
      const a = at(i);
      out.writeInt16LE(Math.round(a + (at(i + 1) - a) * (t - i)), w * 2);
      w++;
      t += this.step;
    }
    this.prev = at(len - 1);
    this.pos = t - (len - 1);
    return w === max ? out : out.subarray(0, w * 2);
  }
}
