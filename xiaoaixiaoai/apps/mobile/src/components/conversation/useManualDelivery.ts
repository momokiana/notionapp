import { useEffect, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { isRuntimeRequestId, reconcileDelivery, type ConvEvent, type OriginalRequest } from "@xiaoaixiaoai/protocol";
import { confirmedOriginal } from "../../lib/original-author";
import { call } from "../../lib/relay";
import { restoredRequest, verifiedReceipt, type Pending } from "../../lib/manual-request";

function requestId() {
  const native = globalThis.crypto?.randomUUID?.();
  if (isRuntimeRequestId(native)) return native;
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (part) => {
    const bits = Math.floor(Math.random() * 16);
    return (part === "x" ? bits : (bits & 3) | 8).toString(16);
  });
}

/** Only manual replies use the phone outbox. Persistence precedes the one
 * allowed submit. Every later check, including after restart, is read-only. */
export function useManualDelivery({
  account, agent, session, host, active, revision, events, onError,
}: {
  account: string; agent: string; session: string; host?: string;
  active: boolean; revision: number; events: ConvEvent[]; onError: (message: string) => void;
}) {
  const storage = "original:" + account;
  const [pending, setPending] = useState<Pending>();
  const [ready, setReady] = useState(false);
  const generation = useRef(0);
  const uncertain = !!pending && (pending.result.status === "unknown" || pending.result.status === "queued");
  const receipt = pending && reconcileDelivery(pending.result, session, pending.request.input, events);

  useEffect(() => {
    let live = true;
    AsyncStorage.getItem(storage).then(raw => {
      if (!live) return;
      if (raw) setPending(restoredRequest(raw, agent, session, isRuntimeRequestId));
      setReady(true);
    }).catch(() => { if (live) onError("无法核对本机未决请求，请先查看原会话。"); });
    return () => { live = false; };
  }, [storage, agent, session, onError]);

  useEffect(() => {
    if (!active || !ready || !host || !pending || !uncertain) return;
    let live = true;
    const started = generation.current;
    const { request } = pending;
    void call(host, "runtimeSessions.receipt", request, 5000).then(async response => {
      const result = verifiedReceipt(request, response);
      if (!live || started !== generation.current || (result.status !== "accepted" && result.status !== "rejected")) return;
      const row = { ...pending, result };
      await AsyncStorage.setItem(storage, JSON.stringify(row));
      if (live && started === generation.current) setPending(row);
    }).catch(() => {});
    return () => { live = false; };
  }, [active, ready, host, pending, uncertain, revision, storage]);

  async function deliver(input: { text: string; after: string | null } | null) {
    if (!ready || !active || !host || (input ? uncertain || !input.text.trim() : !pending || !uncertain))
      throw new Error("请先核对原会话和上次发送的状态。");
    generation.current++;
    const request: OriginalRequest = input
      ? { agent, session, after: input.after, input: input.text, requestId: requestId() }
      : pending!.request;
    const previous = pending?.previous?.slice(-39) ?? [];
    if (input && receipt?.originalId && receipt.turnId &&
        confirmedOriginal(events, receipt.originalId, session, receipt.turnId, pending?.request.input))
      previous.push({ id: receipt.originalId, turn: receipt.turnId });
    async function save(row: Pending) {
      await AsyncStorage.setItem(storage, JSON.stringify(row));
      setPending(row);
    }
    if (input) await save({ request, result: verifiedReceipt(request), previous });
    const result = await call(host, input ? "runtimeSessions.submit" : "runtimeSessions.receipt", request, 20000)
      .catch(() => undefined);
    const verified = verifiedReceipt(request, result);
    await save({ request, result: verified, previous });
    return verified;
  }
  return { deliver, ready, pending, uncertain, receipt };
}
