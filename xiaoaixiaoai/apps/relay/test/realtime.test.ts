import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { Relay } from "../src/server.ts";
import { Resampler } from "../src/assistant/realtime.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";

const ADMIN = "admin-token-for-tests-0123456789";
let relay: Relay;
let base: string;
let dir: string;
/** Plays an OpenAI Realtime service. */
let rt: WebSocketServer;
const asked: LlmRequest[] = [];
let script: (req: LlmRequest) => LlmResult = () => text("好");
const llm: Llm = async (req) => {
  asked.push(req);
  return script(req);
};
const text = (t: string): LlmResult => ({ content: [{ type: "text", text: t }], stopReason: "end_turn", model: "test" });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pocket-realtime-"));
  rt = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => rt.once("listening", () => r()));
  const port = (rt.address() as { port: number }).port;
  relay = new Relay({
    dbPath: join(dir, "t.db"),
    adminToken: ADMIN,
    log: process.env.POCKET_TEST_LOG ? (m: string) => console.error(m) : () => {},
    llm,
    live: {
      provider: "openai-realtime",
      url: `ws://127.0.0.1:${port}/v1/realtime`,
      apiKey: "rt-test-key",
      model: "gpt-realtime",
      voice: "marin",
      transcribeModel: "gpt-4o-mini-transcribe",
      language: "zh",
      refreshGapMs: 0,
    },
  });
  base = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
});

after(async () => {
  await relay.close();
  await new Promise<void>((r) => rt.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

async function api(path: string, init: { token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, {
    method: init.body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  return (await res.json()) as any;
}

async function pair(kind: "host" | "viewer", name: string) {
  const code = (await api("/v1/pair/codes", { token: ADMIN, body: { kind } })).code;
  return (await api("/v1/pair", { body: { code, name, kind } })) as { token: string };
}

/** Collects JSON frames (and binary ones); `next` waits for a match and takes it out. */
class Sock {
  frames: any[] = [];
  binary: Buffer[] = [];
  private waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];
  ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (d, isBinary) => {
      if (isBinary) {
        this.binary.push(d as Buffer);
        return;
      }
      const f = JSON.parse(d.toString());
      const w = this.waiters.find((x) => x.pred(f));
      if (w) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(f);
      } else this.frames.push(f);
    });
  }
  static open(path: string, token: string): Promise<Sock> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}${path}?token=${encodeURIComponent(token)}`);
      const s = new Sock(ws);
      ws.once("open", () => resolve(s));
      ws.once("error", reject);
    });
  }
  next(pred: (f: any) => boolean, ms = 3000): Promise<any> {
    const hit = this.frames.find(pred);
    if (hit) {
      this.frames.splice(this.frames.indexOf(hit), 1);
      return Promise.resolve(hit);
    }
    // Made here so a timeout points at the step that waited.
    const err = new Error(`timeout waiting for ${pred.toString().slice(0, 120)}`);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(err), ms);
      this.waiters.push({ pred, resolve: (f) => (clearTimeout(t), resolve(f)) });
    });
  }
  send(f: unknown) {
    this.ws.send(JSON.stringify(f));
  }
}

const pcm = (samples: number, value: number) => {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) b.writeInt16LE(value, i * 2);
  return b;
};
const samplesOf = (b: Buffer) => Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2));

test("resampler: rates in, rates out, a continuous stream across chunks", () => {
  const up = new Resampler(16_000, 24_000);
  const first = up.push(pcm(320, 1000));
  const second = up.push(pcm(320, 1000));
  // 20 ms in, 20 ms out (one sample waits for the next chunk to be interpolated).
  assert.equal(first.length / 2, 479);
  assert.equal(second.length / 2, 480);
  assert.ok(samplesOf(Buffer.concat([first, second])).every((s) => s === 1000));
  // A ramp stays a ramp: 0, 100, 200 at 24 kHz becomes 0, 50, 100, 150 ... at 48 kHz.
  const ramp = Buffer.alloc(6);
  [0, 100, 200].forEach((v, i) => ramp.writeInt16LE(v, i * 2));
  assert.deepEqual(samplesOf(new Resampler(24_000, 48_000).push(ramp)), [0, 50, 100, 150]);
  // An odd byte waits for its other half.
  const odd = new Resampler(24_000, 24_000);
  assert.equal(odd.push(Buffer.from([1, 0, 2])).length, 2);
  assert.deepEqual([...odd.push(Buffer.from([0]))], [2, 0]);
});

test("remote conversation models cannot replace Astra or receive owner audio", async () => {
  const phone = await pair("viewer", "测试手机");
  const health = await api("/v1/health");
  assert.equal(health.voice, null);
  assert.ok(!JSON.stringify(health).includes("rt-test-key"));
  await assert.rejects(Sock.open("/v1/assistant/live", phone.token), /503/);
  assert.equal(rt.clients.size,0);
  assert.deepEqual(asked,[]);
});
