import type { Artboard, Manifest } from "../contracts/project.js";
import type { DesignSystemCatalogItem, Topology, WorkingCopy } from "../ui/models.js";
import { sandboxArtboardSources, sandboxTourViewport } from "./previewLocation.js";

export const projectId = "public-helpra-design";
export const workingCopyId = "public-sandbox";
export const systemId = "public-helpra-system";
export const canvasId = "product";
export const canvasName = "Product tour";
export const pageId = "welcome";
export const startedAt = new Date().toISOString();

export const manifest: Manifest = {
  schemaVersion: 1,
  projectId,
  name: "Helpra Design",
  description: "A local-first design workspace for humans and AI agents",
  designSystem: "design-system/system.json",
  designSystemRef: { systemId },
  components: "components",
  canvases: ["canvases/product/canvas.json"],
  sourceRoots: ["src"],
  assetRoots: [],
};

function seedBoard(id: string, name: string, source: string, order: number): Artboard {
  return {
    schemaVersion: 1, id, pageId, name, order,
    position: { x: order * 1600, y: 0 },
    viewport: { ...sandboxTourViewport },
    theme: "dark", approval: { status: "pending_approval", updatedAt: startedAt },
    entrypoint: { kind: "html", path: source }, scenario: { id: "default" },
  };
}

export const initialTopology = (): Topology => {
  const canvasPath = "canvases/product/canvas.json";
  const pagePath = "canvases/product/pages/welcome/page.json";
  const boards = [
    seedBoard("landing", "Landing", sandboxArtboardSources.landing, 0),
    seedBoard("home", "Home", sandboxArtboardSources.home, 1),
    seedBoard("design-system", "Design System", sandboxArtboardSources.system, 2),
    seedBoard("sketch", "Sketch to AI", sandboxArtboardSources.sketch, 3),
  ].map(value => ({ path: boardPath(value.id), value }));
  return {
    canvases: [{ path: canvasPath, value: { schemaVersion: 1, id: canvasId, name: canvasName, pagePaths: [pagePath], order: 0 } }],
    pages: [{ path: pagePath, value: { schemaVersion: 1, id: pageId, canvasId, name: "Welcome", artboardPaths: boards.map(board => board.path), order: 0 } }],
    artboards: boards,
  };
};

export function boardPath(id: string): string {
  return "canvases/product/pages/welcome/artboards/" + id + "/artboard.json";
}

export function workingCopy(topology: Topology): WorkingCopy {
  const artboardCount = topology.artboards.length;
  const pendingApprovalCount = topology.artboards.filter(({ value }) => value.approval?.status === "pending_approval").length;
  return {
    projectId, workingCopyId, name: manifest.name, description: manifest.description, designSystemRef: manifest.designSystemRef,
    lastOpenedAt: startedAt, pendingApprovalCount,
    canvases: [{ id: canvasId, name: canvasName, pageCount: 1, artboardCount, pendingApprovalCount }],
  };
}

export const sandboxSystem: DesignSystemCatalogItem = {
  systemId, name: manifest.name, available: true, lastOpenedAt: startedAt,
  connectedProjects: [{ projectId, workingCopyId, name: manifest.name }],
};
