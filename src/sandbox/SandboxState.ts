import { z } from "zod";
import { artboardTopologyPatchSchema, type ArtboardTopologyPatch } from "../contracts/artboard-topology.js";
import type { Artboard } from "../contracts/project.js";
import { ApiError } from "../ui/ApiError.js";
import { topologySchema } from "../ui/models.js";
import { patchArtboard } from "../ui/projectArtboardEdits.js";
import { initialTopology, projectId, withSandboxAdminPage, workingCopyId } from "./project.js";

const canvasStorageKey = "helpra.design.sandbox.canvas.v1";
const canvasSnapshot = z.object({ topology: topologySchema, sourceSequence: z.int().positive(),
  deleted: z.array(z.tuple([z.string(), z.array(artboardTopologyPatchSchema)])).optional() });

function loadCanvas(): z.infer<typeof canvasSnapshot> | undefined {
  try {
    const saved = sessionStorage.getItem(canvasStorageKey);
    return saved ? canvasSnapshot.safeParse(JSON.parse(saved)).data : undefined;
  } catch {
    return undefined;
  }
}

export function sandboxRevision(sequence: number): string {
  return "sha256:" + sequence.toString(16).padStart(64, "0");
}

export function missingSandboxItem(): never {
  throw new ApiError("not_found", "This item is unavailable in the sandbox.");
}

export class SandboxState {
  topology;
  sourceSequence;
  reviewSequence = 0;
  readonly deleted: Map<string, ArtboardTopologyPatch[]>;
  readonly editReceipts = new Map<string, { input: string; result: unknown }>();

  constructor(theme?: Artboard["theme"]) {
    const saved = loadCanvas();
    this.topology = saved ? withSandboxAdminPage(saved.topology) : initialTopology(theme);
    this.sourceSequence = saved ? saved.sourceSequence + Number(saved.topology !== this.topology) : 1;
    this.deleted = new Map(saved?.deleted);
  }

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

  page(id: string) {
    return this.topology.pages.find(({ value }) => value.id === id) ?? missingSandboxItem();
  }

  boardsOnPage(id: string): Artboard[] {
    return this.topology.artboards.filter(({ value }) => value.pageId === id).map(({ value }) => value);
  }

  commit(artboardPatch: ArtboardTopologyPatch) {
    return { ...this.commitTopology(patchArtboard(this.topology, artboardPatch)), artboardPatch, artboardId: artboardPatch.artboardId };
  }

  commitTopology(topology: typeof this.topology) {
    const previousRevision = this.contentRevision;
    this.topology = topology;
    this.sourceSequence++;
    try {
      sessionStorage.setItem(canvasStorageKey, JSON.stringify({ topology: this.topology, sourceSequence: this.sourceSequence, deleted: [...this.deleted] }));
    } catch {
      // Keep the demo usable when browser storage is restricted or full.
    }
    return { previousRevision, contentRevision: this.contentRevision };
  }
}
