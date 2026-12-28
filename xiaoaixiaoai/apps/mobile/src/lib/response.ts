import type { PairResponse } from "@xiaoaixiaoai/protocol";

/** Pairing spends a one-use code. On a cold phone the first connection can
 * take longer. Always wait for the body and never replay a mutation. */
export function restDeadline(path: string) {
  return path === "/v1/pair" ? 30_000 : 12_000;
}
export function networkMessage(path: string, method: string | undefined, timedOut: boolean) {
  if (path === "/v1/pair")
    return timedOut
      ? "没能及时收到配对结果。请先检查网络和设备列表，仍未连接时再用新的配对码。"
      : "连接中断了。请检查服务器地址和网络，核对设备列表后再配对。";
  if (method && !["GET", "HEAD"].includes(method.toUpperCase()))
    return "没能确认这次操作的结果。请先刷新核对，避免重复操作。";
  return timedOut ? "服务器回复有点慢，请稍后刷新。" : "连不上中转，请检查服务器地址和网络。";
}

export class ConnectionFailure extends Error {
  timedOut: boolean;
  constructor(path: string, method: string | undefined, timedOut: boolean) {
    super(networkMessage(path, method, timedOut));
    this.timedOut = timedOut;
  }
}

/** One request, including body consumption. A successful HTTP header alone
 * does not acknowledge a write. The deadline covers a stalled response too. */
export async function exchange<T>(
  server: string,
  path: string,
  init: RequestInit,
  timeout = restDeadline(path),
  request: typeof fetch = fetch,
) {
  const abort = new AbortController();
  // Some adapters stop observing the signal once headers arrive. Settle the
  // caller at the deadline even if a pending body read ignores abort().
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ConnectionFailure(path, init.method, true));
      abort.abort();
    }, timeout);
  });
  async function receive() {
    let res: Response;
    try {
      res = await request(`${server}${path}`, { ...init, signal: abort.signal });
    } catch {
      throw new ConnectionFailure(path, init.method, abort.signal.aborted);
    }
    const body = await relayBody<T>(res);
    return { res, body };
  }
  try {
    return await Promise.race([receive(), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}

/** A proxy or a lost connection can leave the HTTP status intact and cut off
 * the body. Never turn that into {} on a successful mutation or retry it. */
export async function relayBody<T>(response: Pick<Response, "ok" | "status" | "text">): Promise<T> {
  try {
    const value = JSON.parse((await response.text()).replace(/^\uFEFF/, ""));
    if (value !== null && typeof value === "object") return value as T;
  } catch {
    /* Do not include a body, URL, invitation code or token in an error. */
  }
  if (!response.ok || response.status === 204) return {} as T;
  throw new Error("服务器的回信不完整。请先刷新核对结果，避免重复操作。");
}

export function checkedPairing(pair: Partial<PairResponse> | undefined): PairResponse {
  const device = pair?.device;
  if (
    !device ||
    device.kind !== "viewer" ||
    typeof device.id !== "string" ||
    !device.id.trim() ||
    typeof device.name !== "string" ||
    !device.name.trim() ||
    typeof pair?.token !== "string" ||
    !pair.token.trim()
  )
    throw new Error("没有收到完整的配对信息。请确认服务器地址，再用新的配对码连接。");
  return { device, token: pair.token };
}
