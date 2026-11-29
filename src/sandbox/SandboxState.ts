import type { ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import type { Artboard } from "../contracts/project.js";
import { ApiError } from "../ui/ApiError.js";
import { patchArtboard } from "../ui/projectArtboardEdits.js";
import { initialTopology, pageId, projectId, workingCopyId } from "./project.js";

export function sandboxRevision(sequence: number): string {
  return "sha256:" + sequence.toString(16).padStart(64, "0");
}

export function missingSandboxItem(): never {
  throw new ApiError("not_found", "This item is unavailable in the sandbox.");
}

export class SandboxState {
  topology = initialTopology();
  sourceSequence = 1;
  reviewSequence = 0;
  readonly deleted = new Map<string, ArtboardTopologyPatch>();
  readonly editReceipts = new Map<string, { input: string; result: unknown }>();

  get contentRevision(): string { return sandboxRevision(this.sourceSequence); }

  get scope() {
    return { projectId, workingCopyId, contentRevision: this.contentRevision };
  }

  checkRevision(expected: string | undefined): void {
    if (expected && expected !== this.contentRevision) {
      throw new ApiError("source_conflict", "The canvas has changed.", { currentRevision: this.contentRevision });
    }
  }

  board(id: string): Artboard {
    return this.topology.artboards.find(({ value }) => value.id === id)?.value ?? missingSandboxItem();
  }

  boardPatch(board: Artboard): ArtboardTopologyPatch {
    const entry = this.topology.artboards.find(({ value }) => value.id === board.id);
    const page = this.topology.pages.find(({ value }) => value.id === board.pageId)?.value;
    if (!entry || !page) return missingSandboxItem();
    const index = page.artboardPaths.indexOf(entry.path);
    return { artboardId: board.id, pageId: page.id, path: entry.path, index, artboard: board };
  }

  assertPage(id: string): void {
    if (id !== pageId) missingSandboxItem();
  }

  commit(artboardPatch: ArtboardTopologyPatch) {
    const previousRevision = this.contentRevision;
    this.topology = patchArtboard(this.topology, artboardPatch);
    this.sourceSequence++;
    return { previousRevision, contentRevision: this.contentRevision, artboardPatch, artboardId: artboardPatch.artboardId };
  }
}
