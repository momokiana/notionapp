import { Platform } from "react-native";
import { pairDevice, normalizeServer, revokeDevice, stopLink, RelayError } from "./relay";
import { clearToken, loadToken, saveToken } from "./auth";
import { isMockServer } from "./mock";
import { useSettings } from "./store";

/** The phone's own model name, so several phones are tellable apart in the device list. */
export function defaultDeviceName(): string {
  const c = Platform.constants as { Model?: string; Brand?: string };
  const model = c.Model?.trim();
  if (!model) return "我的安卓手机";
  const brand = c.Brand?.trim();
  const named = brand && !model.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${model}` : model;
  return named.slice(0, 40);
}

type Registration = { server: string; token: string; deviceId: string };

/** This phone's current registration on a real relay, if it has one. */
async function currentRegistration(): Promise<Registration | null> {
  const { server, deviceId } = useSettings.getState();
  if (!server || !deviceId || isMockServer(server)) return null;
  const token = await loadToken(server, deviceId);
  return token ? { server, token, deviceId } : null;
}

/** Best effort: the relay forgets a registration this phone no longer uses. */
function forget(reg: Registration | null): void {
  if (!reg || isMockServer(reg.server)) return;
  void revokeDevice(reg.server, reg.token, reg.deviceId).catch(() => undefined);
}

// Network replies can arrive in either order. Serialize only local writes so
// a new invite needn't wait for an older HTTP request or a remote revocation.
let revision = 0;
let writing = Promise.resolve();
const pairing = new Map<string, Promise<void>>();

function commit(change: () => Promise<void>): Promise<void> {
  const result = writing.then(change);
  writing = result.catch(() => undefined);
  return result;
}

function checkCurrent(attempt: number): void {
  if (attempt !== revision) throw new Error("已切换配对，这次邀请不再生效。");
}

/** Exchange a pair code for a device token and remember the server. */
export async function completePairing(serverInput: string, code: string, name: string): Promise<void> {
  if (!serverInput.trim()) throw new RelayError("bad_request", "先填一下服务器地址");
  const server = normalizeServer(serverInput);
  if (!code.trim()) throw new RelayError("bad_request", "配对码不能为空");
  const key = JSON.stringify([server, code.trim().toUpperCase()]);
  const pending = pairing.get(key);
  if (pending) return pending;
  const result = connect(++revision, server, code, name);
  pairing.set(key, result);
  try {
    await result;
  } finally {
    pairing.delete(key);
  }
}

async function connect(attempt: number, server: string, code: string, name: string): Promise<void> {
  await writing;
  checkCurrent(attempt);
  const previous = await currentRegistration();
  checkCurrent(attempt);
  const res = await pairDevice(server, code, name.trim() || defaultDeviceName(), Platform.OS, previous?.server === server ? previous.token : undefined);
  await commit(async () => {
    try {
      checkCurrent(attempt);
      await saveToken(res.token, server, res.device.id);
      // A new intent may arrive while native storage is writing. Restore the
      // previous local credential before any queued read or sign-out runs.
      if (attempt !== revision) {
        if (previous) await saveToken(previous.token, previous.server, previous.deviceId);
        else await clearToken();
        checkCurrent(attempt);
      }
    } catch (error) {
      // A spent code can leave a new registration behind even if we never adopt it.
      forget({ server, deviceId: res.device.id, token: res.token });
      throw error;
    }
    stopLink();
    useSettings.getState().set({
      server,
      deviceId: res.device.id,
      deviceName: res.device.name,
      ...(isMockServer(server) ? {} : { lastServer: server }),
    });
    if (previous && (previous.server !== server || previous.deviceId !== res.device.id)) forget(previous);
  });
  checkCurrent(attempt);
}

export async function signOut(): Promise<void> {
  revision++;
  await commit(async () => {
    const previous = await currentRegistration();
    stopLink();
    await clearToken();
    useSettings.getState().signOut();
    forget(previous);
  });
}

/**
 * The invite this phone's own scanner just read. Scanning is a clear intent, so the pair
 * screen connects at once; a link opened from elsewhere asks first when the phone is
 * already connected, so a stray link cannot move it to another server.
 */
let scannedInvite: string | null = null;
export function markScannedInvite(server: string, code: string): void {
  scannedInvite = `${server} ${code}`;
}
export function takeScannedInvite(server: string, code: string): boolean {
  const hit = scannedInvite === `${server} ${code}`;
  scannedInvite = null;
  return hit;
}

/** Relay messages are already written for people; only fill in when there is none. */
export function friendlyError(e: unknown): string {
  if (e instanceof RelayError) return e.message || "出了点小问题，再试一次吧";
  return e instanceof Error ? e.message : "出了点小问题，再试一次吧";
}
