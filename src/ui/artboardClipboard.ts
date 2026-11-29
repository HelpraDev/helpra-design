import { z } from "zod";

const CLIPBOARD_KEY = "helpra.design.artboardClipboard.v1";

const clipboardSchema = z.object({
  workingCopyId: z.string(),
  sourceCanvasId: z.string(),
  sourcePageId: z.string(),
  artboardId: z.string(),
  artboardName: z.string(),
  width: z.number().positive(),
  height: z.number().positive(),
  copiedAt: z.string(),
  pasteCount: z.number().int().min(0),
});

export type ArtboardClipboard = z.infer<typeof clipboardSchema>;

export function readArtboardClipboard(workingCopyId?: string): ArtboardClipboard | null {
  try {
    const raw = window.sessionStorage.getItem(CLIPBOARD_KEY);
    if (!raw) return null;
    const parsed = clipboardSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (workingCopyId && parsed.data.workingCopyId !== workingCopyId) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function writeArtboardClipboard(entry: Omit<ArtboardClipboard, "copiedAt" | "pasteCount">): ArtboardClipboard {
  const payload: ArtboardClipboard = {
    ...entry,
    copiedAt: new Date().toISOString(),
    pasteCount: 0,
  };
  try {
    window.sessionStorage.setItem(CLIPBOARD_KEY, JSON.stringify(payload));
  } catch {
    /* ignore */
  }
  return payload;
}

export function incrementArtboardClipboardPaste(entry: ArtboardClipboard): ArtboardClipboard {
  const next: ArtboardClipboard = { ...entry, pasteCount: entry.pasteCount + 1 };
  try {
    window.sessionStorage.setItem(CLIPBOARD_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}
