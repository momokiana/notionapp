import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRuntimeId, type RuntimeSessionReceipt, type RuntimeSessionSend } from "@xiaoaixiaoai/protocol";
import { INVALID, OFFLINE, UNKNOWN, RuntimeError } from "./runtime-errors.ts";
import { privateDirectory, readPrivate } from "./runtime-files.ts";
import { encodeRuntimeSessionKey } from "./runtime-target.ts";

import { row } from "./runtime-input.ts";

/** Claim before dispatch. An interrupted attempt stays fenced across host restarts. */
export class DispatchLedger {
  private claims = 0;
  private readonly writing = new Set<string>();

  // Serialize calls from this host across *all* writing paths. Never defer a
  // second command past the snapshot it was approved against. Lookup remains
  // available while the original RPC is in flight.
  async write<T>(
    target: Pick<RuntimeSessionSend, "runtime" | "projectId" | "sessionId">,
    apply: () => Promise<T>,
  ): Promise<T> {
    const key = encodeRuntimeSessionKey(target.runtime, target.projectId, target.sessionId);
    if (this.writing.has(key))
      throw new RuntimeError("forbidden", "同一会话正在接收另一条输入。这条未提交，请核对最新原话。");
    this.writing.add(key);
    try {
      return await apply();
    } finally {
      this.writing.delete(key);
    }
  }

  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  private prepare() {
    try {
      mkdirSync(this.dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (!privateDirectory(this.dir)) throw OFFLINE();
  }
  private put(path: string, data: object) {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  claim(key: string, digest: string): RuntimeSessionReceipt | undefined {
    if (this.claims >= 10_000) throw new RuntimeError("unsupported", "本次电脑端运行已达操作上限。");
    this.prepare();
    const path = join(this.dir, key + ".claim");
    try {
      this.put(path, { digest });
      this.claims++;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const result = this.lookup(key, digest);
      if (!result) throw UNKNOWN();
      return result;
    }
  }
  lookup(key: string, digest: string): RuntimeSessionReceipt | undefined {
    const path = join(this.dir, key + ".claim");
    let existing: unknown;
    try {
      existing = readPrivate(path, 512);
    } catch {
      throw UNKNOWN();
    }
    if (row(existing)?.digest !== digest) throw INVALID();
    try {
      const a = row(readPrivate(join(this.dir, key + ".receipt"), 512));
      if (a?.accepted === true && a.requestId === key)
        return { accepted: true, requestId: key, ...(isRuntimeId(a.receiptId) ? { receiptId: a.receiptId } : {}) };
    } catch {
      /* missing or torn receipt: never send again */
    }
    return undefined;
  }
  record(key: string, receipt: RuntimeSessionReceipt) {
    this.put(join(this.dir, key + ".receipt"), receipt);
  }
}
