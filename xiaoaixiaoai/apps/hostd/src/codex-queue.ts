import { execFile, spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isRuntimeId } from "@xiaoaixiaoai/protocol";
import { normalizeCwd } from "./codex-local-runtime.ts";

export interface QueueInput {
  home: string;
  threadId: string;
  name: string;
  cwd: string;
  requestId: string;
  text: string;
}
export type QueueResult = "queued" | "unknown" | "busy" | "mismatch" | "unavailable";
type Rpc = (method: string, params: object) => Promise<unknown>;
const object = (x: unknown) => x && typeof x === "object" && !Array.isArray(x)
  ? x as Record<string, unknown> : undefined;

// Use the installed Desktop build. A standalone CLI from PATH can have a different
// queue protocol. The script and command line never contain the user's message.
const locate = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$pkg = Get-AppxPackage -Name OpenAI.Codex
if (!$pkg -or $pkg.SignatureKind -ne 'Store' -or $pkg.Status -ne 'Ok') { exit 1 }
$app = Join-Path $pkg.InstallLocation 'app'
$cli = Join-Path $app 'resources\codex.exe'
$desktop = Join-Path $app 'ChatGPT.exe'
if (!(Get-Process -Name ChatGPT | Where-Object { $_.Path -eq $desktop })) { exit 1 }
if (!(Get-Process -Name codex | Where-Object { $_.Path -eq $cli })) { exit 1 }
[Console]::WriteLine($cli)
`;

async function desktopBinary() {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw new Error();
  const ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(ps, ["-NoProfile", "-NonInteractive", "-Command", locate],
    { windowsHide: true, timeout: 4500, maxBuffer: 8192 });
  const path = stdout.trim();
  if (!isAbsolute(path) || /[\r\n]/.test(path) || !path.endsWith("\\app\\resources\\codex.exe")) throw new Error();
  return path;
}

// A separate local stdio client can add to Desktop's shared queue. It must never
// load, resume or run the thread itself. The existing Desktop session consumes it.
export async function queueWith(rpc: Rpc, input: QueueInput, fresh: () => boolean): Promise<QueueResult> {
  const { threadId, requestId, name, cwd, text } = input;
  let attempted = false;
  try {
    const info = object(await rpc("thread/read", { threadId, includeTurns: false }));
    const thread = object(info?.thread);
    if (thread?.id !== threadId || thread.name !== name || typeof thread.cwd !== "string" ||
        normalizeCwd(thread.cwd) !== normalizeCwd(cwd)) return "mismatch";
    // A standalone app-server may not have loaded the thread. Never load it.
    // A conflicting live observation vetoes even a verified local completion.
    if (thread.status !== undefined) {
      const status = object(thread.status);
      if ((status?.type !== "idle" && status?.type !== "notLoaded") ||
          (status.activeFlags !== undefined && (!Array.isArray(status.activeFlags) || status.activeFlags.length))) return "mismatch";
    }
    const page = object(await rpc("thread/queue/list", { threadId, limit: 1 }));
    if (!Array.isArray(page?.data)) return "unavailable";
    if (page.threadId !== undefined && page.threadId !== threadId) return "mismatch";
    if (page.data.length || page.nextCursor != null) return "busy";
    if (!fresh()) return "mismatch";
    attempted = true;
    const ack = object(await rpc("thread/queue/add", {
      threadId, clientUserMessageId: requestId, input: [{ type: "text", text, text_elements: [] }],
    }));
    const queued = object(ack?.queuedSubmission);
    const part = Array.isArray(queued?.input) && queued.input.length === 1 ? object(queued.input[0]) : undefined;
    if ((ack?.threadId !== undefined && ack.threadId !== threadId) ||
        (queued?.threadId !== undefined && queued.threadId !== threadId) ||
        !isRuntimeId(queued?.id) || queued?.clientUserMessageId !== requestId ||
        part?.type !== "text" || part.text !== text) return "unknown";
    return "queued";
  } catch {
    return attempted ? "unknown" : "unavailable";
  }
}

export async function enqueueDesktop(input: QueueInput, fresh: () => boolean): Promise<QueueResult> {
  const exe = await desktopBinary().catch(() => undefined);
  if (!exe) return "unavailable";
  const child = spawn(exe, ["app-server", "--listen", "stdio://"], {
    windowsHide: true, cwd: input.cwd, env: { ...process.env, CODEX_HOME: input.home },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let stopped = false;
  let seq = 0;
  let buffer = "";
  let pending: { resolve: (value: unknown) => void; reject: () => void } | undefined;
  const stop = () => {
    stopped = true;
    pending?.reject();
    pending = undefined;
    if (child.exitCode === null && !child.killed) child.kill();
  };
  const timer = setTimeout(stop, 8500);
  child.on("error", stop).on("exit", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop).setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) return stop();
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      let frame;
      try { frame = object(JSON.parse(buffer.slice(0, end))); } catch { return stop(); }
      buffer = buffer.slice(end + 1);
      if (frame?.id === undefined && typeof frame?.method === "string") continue;
      if (!pending || frame?.id !== seq || frame.method || frame.error || !("result" in frame)) return stop();
      pending.resolve(frame.result);
      pending = undefined;
    }
  });
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + "\n");
  const rpc: Rpc = (method, params) => new Promise((resolve, reject) => {
    if (stopped || pending) return reject();
    pending = { resolve, reject };
    send({ id: ++seq, method, params });
  });
  try {
    await rpc("initialize", {
      clientInfo: { name: "ames_host", title: "Ames", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized", params: {} });
    return await queueWith(rpc, input, fresh);
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (!stopped) setTimeout(stop, 1500).unref();
  }
}
