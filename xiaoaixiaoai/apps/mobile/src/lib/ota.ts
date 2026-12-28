import * as Updates from "expo-updates";
import { create } from "zustand";
import { XiaoaiNative } from "../../modules/xiaoaixiaoai-native";
import { isMockServer } from "./mock";
import { useSettings } from "./store";
import { createOtaCheck, type OtaPhase } from "./ota-policy";

export const useOta = create<{ phase: OtaPhase }>(() => ({ phase: "idle" }));

export const checkForOta = createOtaCheck({
  paired() {
    const { hydrated, server, deviceId } = useSettings.getState();
    if (!Updates.isEnabled || !hydrated || !deviceId || !server || isMockServer(server)) return null;
    return server.trim().replace(/\/+$/, "");
  },
  active: () => XiaoaiNative?.otaServer?.() ?? null,
  available: async () => {
    const result = await Updates.checkForUpdateAsync();
    if (result.reason === Updates.UpdateCheckResultNotAvailableReason.UPDATE_PREVIOUSLY_FAILED) {
      throw new Error("Update failed on an earlier launch");
    }
    return result.isAvailable;
  },
  download: async () => (await Updates.fetchUpdateAsync()).isNew,
  set: (phase) => useOta.setState({ phase }),
});

export function otaStatus(phase: OtaPhase): string | null {
  const current = Updates.isEmbeddedLaunch ? "内置版" : "热更新 " + Updates.updateId?.slice(0, 8);
  switch (phase) {
    case "idle": return null;
    case "restart": return "请完全退出应用再打开，以启用热更新";
    case "checking": return "正在检查热更新…";
    case "downloading": return "正在后台下载热更新…";
    case "ready": return "热更新已就绪，下次启动生效";
    case "current": return current + " · 暂无可用热更新";
    case "failed": return current + " · 热更新检查未完成，稍后重试";
  }
}

export async function applyOta() {
  if (useOta.getState().phase !== "ready") return;
  try {
    await Updates.reloadAsync();
  } catch {
    useOta.setState({ phase: "restart" });
  }
}
