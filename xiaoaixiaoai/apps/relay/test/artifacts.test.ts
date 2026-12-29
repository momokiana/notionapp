import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { IMAGE_ARTIFACT_MAX_BYTES, MEDIA_LIMITS, type Agent, type RpcResult } from "@xiaoaixiaoai/protocol";
import { Artifacts, imageSource, imageQuery } from "../src/artifacts.ts";

const source = { agent: "pc/runtime:codex~album~a", session: "runtime~codex~album~a",
  event: "result-1", artifact: "f".repeat(64), version: 2 };
const agent = { key: source.agent, sessionKey: source.session, deviceId: "pc" } as Agent;
const fingerprint = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const signature = Buffer.from("89504e470d0a1a0a00", "hex");

test("artifact sources are typed tuples, not paths or ambiguous query strings", () => {
  const params = new URLSearchParams(Object.entries(source).map(([k, v]) => [k, String(v)]));
  assert.deepEqual(imageQuery(params), source);
  params.append("agent", "another");
  assert.equal(imageQuery(params), undefined);
  for (const entry of [{ path: "/images/x.png" }, { session: "" }, { event: "\t" }, { version: -1 },
    { version: "2" }, { version: null }, { artifact: "pic.png" }, { data: "abc" }, { offset: 1 }])
    assert.equal(imageSource({ ...source, ...entry }), undefined);
});

function fixture(raw: Buffer, edit?: (piece: RpcResult<"artifact.get">, offset: number) => void) {
  const ref = { ...source, artifact: fingerprint(raw) };
  const state = { connected: {}, view: true, version: 2, calls: [] as number[] };
  const api = new Artifacts({
    agents: () => [agent], connection: () => state.connected,
    permissions: () => ({
      owner: () => state.view,
      check: (a, cap, version) => a === agent && cap === "read" && (version === undefined || state.version === version)
        ? state.version : undefined,
    }),
    async read(device, { offset = 0, ...request }) {
      assert.equal(device, "pc");
      assert.deepEqual({ ...request, version: 2 }, ref);
      state.calls.push(offset);
      const end = Math.min(raw.length, offset + MEDIA_LIMITS.fileBytes);
      const piece = { name: "一号.png", mime: "image/png", bytes: raw.length,
        data: raw.subarray(offset, end).toString("base64"), nextOffset: end < raw.length ? end : undefined };
      edit?.(piece, offset);
      return piece;
    },
  });
  return { api, state, ref };
}

test("Astra receives exactly the authenticated image, including a final partial chunk, without a path", async () => {
  const raw = Buffer.concat([signature, Buffer.alloc(MEDIA_LIMITS.fileBytes)]);
  const { api, state, ref } = fixture(raw);
  assert.equal(api.pin({ ...ref, version: 1 }), undefined);
  const read = await api.forModel(agent, ref.event, ref.artifact, 2);
  assert.deepEqual(read.image, { name: "一号.png", mime: "image/png", id: ref.artifact, bytes: raw.length, source: ref });
  assert.ok(Buffer.from(read.data, "base64").equals(raw));
  assert.deepEqual(state.calls, [0, MEDIA_LIMITS.fileBytes]);
});

test("no stale bytes after the viewer, grant or host changed while a read was pending", async () => {
  for (const change of [{ view: false }, { version: 3 }, { connected: {} }]) {
    const { api, state, ref } = fixture(signature, () => { Object.assign(state, change); });
    await assert.rejects(api.read(ref, "viewer"));
  }
});

test("reject substituted files, truncated transfers, extra chunks and mismatched metadata", async () => {
  for (const change of [{ name: "/out/file.png" }, { mime: "image/gif" }, { nextOffset: 9 }, { bytes: 12 },
    { bytes: IMAGE_ARTIFACT_MAX_BYTES + 1 }, { data: "invalid" }, { data: Buffer.alloc(9).toString("base64") }]) {
    const { api, ref } = fixture(signature, piece => { Object.assign(piece, change); });
    await assert.rejects(api.read(ref));
  }
  const { api, ref } = fixture(Buffer.alloc(20));
  await assert.rejects(api.read(ref));
});

test("a closed gallery cannot start queued host reads or consume the next gallery's slots", async () => {
  const { api, state, ref } = fixture(signature);
  let closed = false;
  const pending = Array.from({ length: 6 }, () => api.read(ref, "viewer", () => closed));
  assert.equal(state.calls.length, 4);
  closed = true;
  const result = await Promise.allSettled(pending);
  assert.ok(result.every(r => r.status === "rejected"));
  assert.equal(state.calls.length, 4);
  const next = Array.from({ length: 4 }, () => api.read(ref, "viewer"));
  assert.equal(state.calls.length, 8);
  assert.ok((await Promise.all(next)).every(r => r.data.equals(signature)));
});
