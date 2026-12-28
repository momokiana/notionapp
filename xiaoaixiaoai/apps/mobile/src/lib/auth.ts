import * as SecureStore from "expo-secure-store";
import { useSettings } from "./store";
import { isMockServer } from "./mock";
import { encodeCredential, readCredential, sameRegistration } from "./registration";

const KEY = "xiaoaixiaoai.device-token";

export async function loadToken(server: string | null, deviceId: string | null): Promise<string | null> {
  return readCredential({ server, deviceId }, useSettings.getState, () => SecureStore.getItemAsync(KEY));
}

export async function requireToken(server: string | null, deviceId: string | null) {
  if (isMockServer(server) && sameRegistration({ server, deviceId }, useSettings.getState())) return "mock-token";
  const token = await loadToken(server, deviceId);
  if (!token) throw new Error("配对已变化，请重新打开。");
  return token;
}

export async function saveToken(token: string, server: string, deviceId: string): Promise<void> {
  await SecureStore.setItemAsync(KEY, encodeCredential(token, server, deviceId));
}

export async function clearToken(): Promise<void> {
  await SecureStore.deleteItemAsync(KEY).catch(() => undefined);
}
