import { localized } from "./localizedCopy.js";
import { ApiError, isAuthRejectionError } from "./ApiError.js";
import { DesignClient } from "./api.js";

export function isLoopbackOrigin(origin: string): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname);
}

export async function identifyBrowserClient(
  token: string | undefined,
  origin: string,
  signal: AbortSignal,
): Promise<DesignClient> {
  const client = new DesignClient(token, origin);
  try {
    const identity = await client.identify(signal);
    if (!token || identity.authMode === "remote_session") return client;
  } catch (error) {
    if (!token || !isLoopbackOrigin(origin) || signal.aborted || !isAuthRejectionError(error)) throw error;
  }

  const anonymous = new DesignClient("", origin);
  const identity = await anonymous.identify(signal);
  if (identity.authMode === "remote_session") {
    throw new ApiError("unauthorized", localized("Ключ доступа недействителен."), undefined, 401);
  }
  return anonymous;
}
