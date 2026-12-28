/** SecureStore and the settings store are written separately. Bind a saved
 * credential to one exact registration even across an interrupted switch. */
export type Registration = { server: string | null; deviceId: string | null };

export function sameRegistration(a: Registration, b: Registration) {
  return a.server === b.server && a.deviceId === b.deviceId;
}

export function encodeCredential(token: string, server: string, deviceId: string) {
  if (!token || !server || !deviceId) throw new Error("配对信息不完整。");
  return JSON.stringify({ version: 1, server, deviceId, token });
}

export async function readCredential(
  expected: Registration,
  current: () => Registration,
  read: () => Promise<string | null>,
): Promise<string | null> {
  if (!expected.server || !expected.deviceId || !sameRegistration(expected, current())) return null;
  try {
    const raw = await read();
    if (!raw || !sameRegistration(expected, current())) return null;
    // Previous releases stored the relay's hp_ token by itself. Only the
    // registration already active at both ends of this read can use it.
    if (/^hp_[a-zA-Z0-9_-]{43}$/.test(raw)) return raw;
    const saved = JSON.parse(raw);
    if (saved?.version !== 1 || !sameRegistration(expected, saved) || typeof saved.token !== "string") return null;
    return saved.token || null;
  } catch {
    return null;
  }
}
