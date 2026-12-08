import { browserUuid } from '../shared/browser-uuid.js';
import type { ArtboardBorderRadius } from "../contracts/artboard-appearance.js";
import type { Artboard } from "../contracts/project.js";
import type { DesignClient } from "./api.js";
import { artboardMutationSchema, type OpenProject } from "./models.js";
import { readUiTheme } from "./uiTheme.js";
import type { SmartSnapResult } from "./smartGuides.js";
import type { GroupMember } from "./artboardSelectionGeometry.js";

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

interface GhostFrame {
  name: string;
  width: number;
  height: number;
  borderRadius: ArtboardBorderRadius;
  x: number;
  y: number;
  snap: SmartSnapResult;
}

export type GhostPlacementState = GhostFrame & (
  | { kind: "create" }
  | { kind: "clone"; sourceArtboardId: string; cloneContent: "full" | "empty_shell" }
  | { kind: "clone-group"; members: GroupMember[] }
);

export function emptyArtboardAppearance(): Pick<Artboard, "theme" | "background"> {
  const theme = readUiTheme();
  return { theme, background: { kind: "solid", color: theme === "dark" ? "#2a2a2a" : "#ffffff" } };
}

export function runCreateArtboardOp(
  client: DesignClient,
  project: OpenProject,
  current: GhostFrame,
  pageId: string,
  x: number,
  y: number,
  operationId: string,
  appearance: ReturnType<typeof emptyArtboardAppearance>,
) {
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
      operationId: `paste-${browserUuid()}`,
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

export interface ExactClonePlacement {
  targetCanvasId: string;
  targetPageId: string;
  position: Artboard["position"];
  cloneContent: "full" | "empty_shell";
}

export function runDuplicateArtboardOp(
  client: DesignClient,
  project: OpenProject,
  sourceArtboardId: string,
  operationId: string,
  target?: ExactClonePlacement,
) {
  return client.operation(
    "design_duplicate_artboard",
    {
      workingCopyId: project.workingCopyId,
      operationId,
      expectedRevision: project.contentRevision,
      sourceArtboardId,
      ...(target ?? { cloneContent: "full", placement: nearbyArtboardPlacement(sourceArtboardId) }),
    },
    artboardMutationSchema,
  );
}

export function nearbyArtboardPlacement(sourceId: string) {
  return { mode: "relative", relativeToArtboardId: sourceId, position: "right", align: "start", avoidOverlap: true } as const;
}
