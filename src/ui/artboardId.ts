export async function generatedArtboardId(copyId: string, operationId: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([copyId, operationId, "artboard", "created"]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "artboard-" + [...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
