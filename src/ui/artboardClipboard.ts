import { z } from "zod";

const CLIPBOARD_KEY = "helpra.design.artboardClipboard.v1";

const scope = {
  workingCopyId: z.string(),
  sourceCanvasId: z.string(),
  sourcePageId: z.string(),
  copiedAt: z.string(),
  pasteCount: z.number().int().min(0),
};
const dimensions = { width: z.number().positive(), height: z.number().positive() };
const single = z.object({ ...scope, ...dimensions,
  artboardId: z.string(),
  artboardName: z.string(),
});
const position = { x: z.number().finite(), y: z.number().finite() };
const group = z.object({ ...scope, group: z.object({ ...dimensions, ...position,
  members: z.array(z.object({ ...dimensions, ...position, artboardId: z.string() })).min(2) }) });
const clipboardSchema = z.union([single, group]);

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

type ClipboardContents = Omit<z.infer<typeof single>, "copiedAt" | "pasteCount">
  | Omit<z.infer<typeof group>, "copiedAt" | "pasteCount">;

export function writeArtboardClipboard(entry: ClipboardContents): ArtboardClipboard {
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
