import { createContext, useContext } from "react";
import { z } from "zod";
import { externalAccountApi } from "../../contracts/external-account.js";
import { externalSignedInStateSchema } from "../../contracts/external-auth.js";
import { publicSandbox } from "../publicSandbox.js";
import { invalidateAllInFlightReads } from "../inFlightDedupe.js";
import { ExternalAuthError, getExternalSession, requestExternal } from "./api.js";

export const { admin: adminApi, me: profileApi, invitations: invitesApi, emailChange: emailChangeApi } = externalAccountApi;

export const rotatedSessionSchema = externalSignedInStateSchema;
export const issuedLinkSchema = z.strictObject({ url: z.url() });
export { savedMembershipSchema } from "../../contracts/external-account.js";
export const versionHeaders = (version: number) => ({ "If-Match": `"${version}"` });

export type AccountRequestOptions = {
  csrf?: string;
  signal?: AbortSignal;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
  publicRoute?: boolean;
};

export async function accountRequest<T>(path: string, schema: z.ZodType<T>, options: AccountRequestOptions = {}): Promise<T> {
  const { csrf, signal, method = "GET", body, headers } = options;
  const isWrite = method !== "GET";
  if (isWrite) invalidateAllInFlightReads();
  try {
    const result = await requestExternal(path, z.strictObject({ ok: z.literal(true), data: schema }), {
      method, signal,
      headers: { ...(csrf ? { "X-CSRF-Token": csrf } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, !options.publicRoute);
    return result.data;
  } finally {
    if (isWrite) invalidateAllInFlightReads();
  }
}

export const AccountRequestContext = createContext<typeof accountRequest | undefined>(undefined);

async function unavailableAccountRequest(): Promise<never> {
  throw new ExternalAuthError("operation_forbidden");
}

export function useAccountRequest(): typeof accountRequest {
  return useContext(AccountRequestContext) ?? (publicSandbox ? unavailableAccountRequest : accountRequest);
}

export async function publicAccountRequest<T>(path: string, schema: z.ZodType<T>, body: unknown, signal?: AbortSignal) {
  const { csrfToken } = await getExternalSession(signal);
  return accountRequest(path, schema, { csrf: csrfToken, method: "POST", body, signal, publicRoute: true });
}

export async function projectAccountAction<T>(name: string, input: unknown, schema: z.ZodType<T>, csrf: string) {
  return accountRequest("/api/operations/" + name, schema, { csrf, method: "POST", body: input });
}

export async function copyOneTimeLink(url: string): Promise<void> {
  if (!navigator.clipboard?.writeText) throw new ExternalAuthError("clipboard_unavailable");
  await navigator.clipboard.writeText(url);
}
