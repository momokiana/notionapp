import * as Updates from "expo-updates";
import { XiaoaiNative } from "../../modules/xiaoaixiaoai-native";
import { isMockServer } from "./mock";
import { useSettings } from "./store";

export const ota = {
  paired() {
    const { hydrated, server, deviceId } = useSettings.getState();
    if (!hydrated || !deviceId || !server || isMockServer(server)) return null;
    return { server: server.trim().replace(/\/+$/, ""), device: deviceId };
  },
  active: () => XiaoaiNative?.otaServer?.() ?? null,
  async available() {
    if (!Updates.isEnabled) throw new Error("OTA unavailable");
    const result = await Updates.checkForUpdateAsync();
    if (result.reason === Updates.UpdateCheckResultNotAvailableReason.UPDATE_PREVIOUSLY_FAILED) {
      throw new Error("Update failed on an earlier launch");
    }
    return result.isAvailable;
  },
  download: async () => (await Updates.fetchUpdateAsync()).isNew,
  reload: () => Updates.reloadAsync(),
};
