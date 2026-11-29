import type { ArtboardBorderRadius } from "../contracts/artboard-appearance.js";
import type { Artboard } from "../contracts/project.js";
import type { DesignClient } from "./api.js";
import { artboardMutationSchema, type OpenProject } from "./models.js";
import { readUiTheme } from "./uiTheme.js";
import type { SmartSnapResult } from "./smartGuides.js";

const DOT_GRID_KEY = "helpra.design.showDotGrid";

export function readDotGridPreference(): boolean {
  try {
    const raw = window.localStorage.getItem(DOT_GRID_KEY);
    return raw === null ? true : raw !== "false";
  } catch {
    return true;
  }
}

export function saveDotGridPreference(next: boolean): void {
  try {
    window.localStorage.setItem(DOT_GRID_KEY, String(next));
  } catch {
    /* ignore */
  }
}

export interface GhostPlacementState {
  kind: "create" | "clone";
  sourceArtboardId?: string;
  cloneContent: "full" | "empty_shell";
  name: string;
  width: number;
  height: number;
  borderRadius: ArtboardBorderRadius;
  x: number;
  y: number;
  snap: SmartSnapResult;
}

export interface ArtboardDragState {
  artboardId: string;
  originX: number;
  originY: number;
  startClientX: number;
  startClientY: number;
  width: number;
  height: number;
  x: number;
  y: number;
  moved: boolean;
  snap: SmartSnapResult;
}

export function emptyArtboardAppearance(): Pick<Artboard, "theme" | "background"> {
  const theme = readUiTheme();
  return { theme, background: { kind: "solid", color: theme === "dark" ? "#2a2a2a" : "#ffffff" } };
}

export async function runGhostPlacementOp(
  client: DesignClient,
  project: OpenProject,
  current: GhostPlacementState,
  selectedCanvasId: string,
  pageId: string,
  x: number,
  y: number,
  operationId = `create-ab-${crypto.randomUUID()}`,
  appearance = emptyArtboardAppearance(),
) {
  if (current.kind === "clone" && current.sourceArtboardId) {
    return client.operation(
      "design_duplicate_artboard",
      {
        workingCopyId: project.workingCopyId,
        operationId: `clone-${crypto.randomUUID()}`,
        expectedRevision: project.contentRevision,
        sourceArtboardId: current.sourceArtboardId,
        targetCanvasId: selectedCanvasId,
        targetPageId: pageId,
        cloneContent: current.cloneContent,
        placement: { mode: "exact", x, y, avoidOverlap: false },
      },
      artboardMutationSchema,
    );
  }
  return client.operation(
    "design_create_artboard",
    {
      workingCopyId: project.workingCopyId,
      operationId,
      expectedRevision: project.contentRevision,
      pageId,
      name: current.name,
      viewport: { width: current.width, height: current.height },
      borderRadius: current.borderRadius,
      ...appearance,
      mode: "empty_sketch",
      placement: { mode: "exact", x, y, avoidOverlap: false },
    },
    artboardMutationSchema,
  );
}

export async function runPasteArtboardOp(
  client: DesignClient,
  project: OpenProject,
  sourceArtboardId: string,
  selectedCanvasId: string,
  pageId: string,
  x: number,
  y: number,
) {
  return client.operation(
    "design_duplicate_artboard",
    {
      workingCopyId: project.workingCopyId,
      operationId: `paste-${crypto.randomUUID()}`,
      expectedRevision: project.contentRevision,
      sourceArtboardId,
      targetCanvasId: selectedCanvasId,
      targetPageId: pageId,
      cloneContent: "full",
      placement: { mode: "exact", x, y, avoidOverlap: true },
    },
    artboardMutationSchema,
  );
}

export async function runDuplicateNearbyOp(
  client: DesignClient,
  project: OpenProject,
  source: Artboard,
) {
  return client.operation(
    "design_duplicate_artboard",
    {
      workingCopyId: project.workingCopyId,
      operationId: `dup-${crypto.randomUUID()}`,
      expectedRevision: project.contentRevision,
      sourceArtboardId: source.id,
      cloneContent: "full",
      placement: { mode: "relative", relativeToArtboardId: source.id, position: "right", align: "start", avoidOverlap: true },
    },
    artboardMutationSchema,
  );
}
