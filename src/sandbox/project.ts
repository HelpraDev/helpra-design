import type { Artboard, Manifest } from "../contracts/project.js";
import type { DesignSystemCatalogItem, Topology, WorkingCopy } from "../ui/models.js";
import { adminScreens, adminScreenSource, sandboxAdminPageId } from "./admin/screens.js";
import { sandboxArtboardSources, sandboxTourViewport } from "./previewLocation.js";

export const projectId = "public-helpra-design";
export const workingCopyId = "public-sandbox";
export const sandboxProjectKey = "10000000-0000-4000-8000-000000000001";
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

function tourBoard(id: string, name: string, source: string, order: number, theme: Artboard["theme"]): Artboard {
  return {
    schemaVersion: 1, id, pageId, name, order,
    position: { x: order * 1600, y: 0 },
    viewport: { ...sandboxTourViewport },
    theme, approval: { status: "pending_approval", updatedAt: startedAt },
    entrypoint: { kind: "html", path: source }, scenario: { id: "default" },
  };
}

export function withSandboxAdminPage(topology: Topology): Topology {
  if (topology.pages.some(({ value }) => value.id === sandboxAdminPageId)) return topology;
  const path = `canvases/product/pages/${sandboxAdminPageId}/page.json`;
  const themes = ["dark", "light"] as const;
  const boards = adminScreens.flatMap((screen, index) => themes.map((theme, variant) => {
    const order = index * themes.length + variant;
    const id = `admin-${screen.id}-${theme}`;
    const value: Artboard = {
      schemaVersion: 1, id, pageId: sandboxAdminPageId, order,
      name: `${screen.name} · ${theme === "dark" ? "Dark" : "Light"}`,
      position: { x: order % 4 * 1600, y: Math.floor(order / 4) * 1160 },
      viewport: { width: 1440, height: screen.height },
      theme, entrypoint: { kind: "html", path: adminScreenSource(screen.id) }, scenario: { id: screen.id },
    };
    return { path: boardPath(id, sandboxAdminPageId), value };
  }));
  return {
    canvases: topology.canvases.map(entry => entry.value.id === canvasId ? {
      ...entry, value: { ...entry.value, pagePaths: [...entry.value.pagePaths, path] },
    } : entry),
    pages: [...topology.pages, { path, value: {
      schemaVersion: 1, id: sandboxAdminPageId, canvasId, name: "Admin", order: 1, artboardPaths: boards.map(board => board.path),
    } }],
    artboards: [...topology.artboards, ...boards],
  };
}

export const initialTopology = (theme: Artboard["theme"] = "dark"): Topology => {
  const canvasPath = "canvases/product/canvas.json";
  const pagePath = "canvases/product/pages/welcome/page.json";
  const boards = [
    tourBoard("landing", "Landing", sandboxArtboardSources.landing, 0, theme),
    tourBoard("home", "Home", sandboxArtboardSources.home, 1, theme),
    tourBoard("design-system", "Design System", sandboxArtboardSources.system, 2, theme),
    tourBoard("sketch", "Sketch to AI", sandboxArtboardSources.sketch, 3, theme),
  ].map(value => ({ path: boardPath(value.id, value.pageId), value }));
  return withSandboxAdminPage({
    canvases: [{ path: canvasPath, value: { schemaVersion: 1, id: canvasId, name: canvasName, pagePaths: [pagePath], order: 0 } }],
    pages: [{ path: pagePath, value: { schemaVersion: 1, id: pageId, canvasId, name: "Welcome", artboardPaths: boards.map(board => board.path), order: 0 } }],
    artboards: boards,
  });
};

export function boardPath(id: string, targetPageId: string): string {
  return `canvases/product/pages/${targetPageId}/artboards/${id}/artboard.json`;
}

export function workingCopy(topology: Topology): WorkingCopy {
  const artboardCount = topology.artboards.length;
  const pendingApprovalCount = topology.artboards.filter(({ value }) => value.approval?.status === "pending_approval").length;
  return {
    projectId, workingCopyId, name: manifest.name, description: manifest.description, designSystemRef: manifest.designSystemRef,
    lastOpenedAt: startedAt, pendingApprovalCount,
    canvases: [{ id: canvasId, name: canvasName, pageCount: topology.pages.length, artboardCount, pendingApprovalCount }],
  };
}

export const sandboxSystem: DesignSystemCatalogItem = {
  systemId, name: manifest.name, available: true, lastOpenedAt: startedAt,
  connectedProjects: [{ projectId, workingCopyId, name: manifest.name }],
};
