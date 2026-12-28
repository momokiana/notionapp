/** Authenticated confirmation settings and event logs over loopback. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { LogEntry } from "@xiaoaixiaoai/protocol";
import { Relay } from "../src/server.ts";
import { redact } from "../src/eventlog.ts";

const ADMIN = "admin-token-for-actions-tests-0123456789";
let relay: Relay;
let base: string;
let dir: string;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pocket-actions-"));
  relay = new Relay({
    dbPath: join(dir, "t.db"),
    adminToken: ADMIN,
    rpcTimeoutMs: 1500,
    log: () => {},
    assistantTiming: { blockedDelayMs: 30, doneDelayMs: 30, noticeGapMs: 0, reminderTickMs: 20, wakeTimeoutMs: 300, blockedWakeTimeoutMs: 300, promptEpoch: 0 },
  });
  base = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
});

after(async () => {
  await relay.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const raw = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { status: res.status, json, raw, type: res.headers.get("content-type") ?? "" };
}

async function pair(kind: "host" | "viewer", name: string) {
  const code = (await api("/v1/pair/codes", { token: ADMIN, body: { kind } })).json.code;
  return (await api("/v1/pair", { body: { code, name, kind } })).json as { token: string; device: { id: string } };
}

class Sock {
  frames: any[] = [];
  private waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];
  ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (d, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(d.toString());
      this.frames.push(f);
      this.waiters = this.waiters.filter((w) => (w.pred(f) ? (w.resolve(f), false) : true));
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
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout")), ms);
      this.waiters.push({
        pred,
        resolve: (f) => {
          clearTimeout(t);
          this.frames.splice(this.frames.indexOf(f), 1);
          resolve(f);
        },
      });
    });
  }
  send(f: unknown) {
    this.ws.send(JSON.stringify(f));
  }
}

async function fakeHost(name: string) {
  const host = await pair("host", name);
  const h = await Sock.open("/v1/ws", host.token);
  await h.next((f) => f.type === "welcome");
  return { host, h };
}

test("paired owners can opt into manual review but cannot enable unattended sending", async () => {
  const phone = await pair("viewer", "Phone S");
  const viewer = await Sock.open("/v1/ws", phone.token);
  await viewer.next((f) => f.type === "snapshot");
  const { host } = await fakeHost("Mac S");
  assert.deepEqual((await api("/v1/assistant/settings", { token: phone.token })).json, { name: "爱弥斯", confirm: "explicit", default: "explicit" });
  assert.equal((await api("/v1/assistant/settings", { token: host.token })).status, 401);
  assert.equal((await api("/v1/assistant/settings", { token: phone.token, body: { confirm: "sometimes" } })).status, 400);
  assert.deepEqual((await api("/v1/assistant/settings", { token: phone.token, body: { confirm: "always" } })).json, { name: "爱弥斯", confirm: "always" });
  assert.equal((await api("/v1/assistant/settings", { token: phone.token, body: { confirm: "never" } })).status, 400);
  assert.equal((await api("/v1/assistant", { token: phone.token })).json.settings.confirm, "always");
  assert.equal((await api("/v1/assistant/settings", { token: phone.token, body: { confirm: "explicit" } })).json.confirm, "explicit");
});

test("logs: phones and computers upload, tokens never stored, filters and following work, the panel needs the admin token", async () => {
  const phone = await pair("viewer", "Phone L");
  const { host, h } = await fakeHost("Mac L");
  const secret = "hp_abcdefghijklmnopqrstuvwxyz0123456789";
  const up = await api("/v1/logs", {
    token: phone.token,
    body: {
      entries: [
        { ts: Date.now(), level: "warn", kind: "link", msg: `socket closed (token ${secret})`, data: { url: `wss://x/v1/ws?token=${secret}`, attempt: 3 } },
        { ts: Date.now(), level: "info", kind: "voice", msg: "call started" },
        { level: "nope", msg: "" },
      ],
    },
  });
  assert.deepEqual(up.json, { stored: 2 });
  h.send({ type: "log", entries: [{ ts: Date.now(), level: "error", kind: "create", msg: "agent.create failed: herdr-app not found", data: { launcher: "claude" } }] });
  await sleep(60);

  assert.equal((await api("/v1/logs")).status, 401);
  const mine = (await api(`/v1/logs?device=${phone.device.id}`, { token: phone.token })).json.entries as LogEntry[];
  assert.deepEqual(mine.map((e) => [e.source, e.kind, e.level]), [["viewer", "link", "warn"], ["viewer", "voice", "info"]]);
  assert.equal(mine[0]!.deviceName, "Phone L");
  assert.ok(!JSON.stringify(mine).includes(secret));
  assert.match(mine[0]!.msg, /hp_\*\*\*/);
  assert.equal(mine[0]!.data!.url, "wss://x/v1/ws?token=***");

  const errors = (await api("/v1/logs?level=error&device=Mac%20L", { token: ADMIN })).json.entries as LogEntry[];
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.source, "host");
  assert.equal(errors[0]!.device, host.device.id);
  assert.equal(((await api("/v1/logs?text=herdr-app", { token: ADMIN })).json.entries as LogEntry[]).length, 1);
  // Device online lines are there; following picks up only what is new.
  const all = (await api("/v1/logs?since=1h&limit=2000", { token: ADMIN })).json.entries as LogEntry[];
  assert.ok(all.some((e) => e.kind === "device" && e.msg === 'online host "Mac L"'));
  const last = all[all.length - 1]!.id;
  await api("/v1/logs", { token: phone.token, body: { entries: [{ ts: Date.now(), level: "info", kind: "update", msg: "checked for updates" }] } });
  const newer = (await api(`/v1/logs?after=${last}`, { token: ADMIN })).json.entries as LogEntry[];
  assert.deepEqual(newer.map((e) => e.msg), ["checked for updates"]);
  // Nothing in the table looks like a credential.
  assert.ok(!JSON.stringify(all).match(/hp_[A-Za-z0-9_-]{10}/));
  assert.equal(redact(`Bearer ${secret} and sk-1234567890abcdef`), "Bearer *** and sk-***");

  // The panel itself is a page; its data needs the admin token.
  const page = await api("/admin");
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.match(page.raw, /小爱小爱 控制台/);
  assert.equal((await api("/v1/admin/overview", { token: phone.token })).status, 401);
  const overview = (await api("/v1/admin/overview", { token: ADMIN })).json;
  assert.equal(overview.assistant.confirm, "explicit");
  assert.ok(overview.devices >= 2);
  assert.ok(overview.last24h.error >= 1);
});
