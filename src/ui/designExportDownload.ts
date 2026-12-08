import type { DesignClient } from "./api.js";
import { recordGitHubStarValueAction } from "./githubStarPrompt.js";

export function downloadPreparedDesignExport(client: DesignClient, url: string, filename: string): void {
  const link = document.createElement("a");
  link.href = client.sourceExportUrl(url);
  link.download = filename;
  link.referrerPolicy = "no-referrer";
  link.click();
  recordGitHubStarValueAction(client.identity?.mode);
}
