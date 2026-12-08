import { gitInitialSourceUrl, gitInitialStateSchema, gitPublicationPending, gitPublicationRecovery } from "../contracts/external-integrations.js";
import { ApiError } from "./ApiError.js";
import type { DesignClient } from "./api.js";
import type { useWorkbenchLanguage } from "./workbenchI18n.js";

export function pendingGitPublication(error: unknown) {
  return error instanceof ApiError && error.code === gitPublicationPending.code;
}

export function gitPublicationMessage(error: unknown, t: ReturnType<typeof useWorkbenchLanguage>["t"]) {
  if (pendingGitPublication(error)) return t("gitPublicationPending");
  if (error instanceof ApiError && error.code === gitPublicationRecovery.code) return t("gitPublicationRecovery");
}

export function checkSystemPublication(client: DesignClient, systemId: string) {
  return client.requestJson(gitInitialSourceUrl("system", systemId), { method: "POST", body: { action: "pull" } }, gitInitialStateSchema);
}
