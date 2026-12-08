export interface ArtboardLocation {
  workingCopyId: string;
  canvasId: string;
  pageId: string;
  artboardId: string;
}

export function artboardLink(base: string, { workingCopyId, canvasId, pageId, artboardId }: ArtboardLocation): string {
  const url = new URL(base);
  url.search = new URLSearchParams({ workingCopyId, canvasId, pageId, artboardId }).toString();
  url.hash = '';
  return url.href;
}
