import { browserSha256 } from './browser-sha256.js';

export async function generatedArtboardId(copyId: string, operationId: string, sourceId = "created"): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([copyId, operationId, "artboard", sourceId]));
  const digest = await browserSha256(bytes);
  return "artboard-" + [...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
