import { describe, expect, it } from "vitest";
import { resolveCanvasScene } from "../../src/ui/HomeRecents.js";

describe("resolveCanvasScene", () => {
  it("preserves the canonical Business light scene after renaming project and canvas", () => {
    const resolved = resolveCanvasScene({
      workingCopyId: "wc-renamed-business",
      projectId: "project-example-business",
      canvasId: "canvas-business-dashboard",
      projectName: "Sales Workspace",
      canvasName: "Dashboard",
    });
    expect(resolved).toEqual({ scene: "business", theme: "light" });
  });

  it("preserves canonical Works and Design scenes even when renamed to misleading labels", () => {
    expect(
      resolveCanvasScene({
        workingCopyId: "wc-works",
        projectId: "project-example-workspace",
        canvasId: "canvas-workspace-overview",
        projectName: "Admin Portal",
        canvasName: "Business Dashboard",
      }),
    ).toEqual({ scene: "works", theme: "dark" });

    expect(
      resolveCanvasScene({
        workingCopyId: "wc-design",
        projectId: "project-helpra-design-demo",
        canvasId: "canvas-helpra-design",
        projectName: "Works Draft",
        canvasName: "Business Screen",
      }),
    ).toEqual({ scene: "design" });
  });

  it("prefers stable ID slugs over mutable display names", () => {
    expect(
      resolveCanvasScene({
        workingCopyId: "wc-1",
        projectId: "example-business",
        canvasId: "canvas-primary",
        projectName: "Works Rename",
        canvasName: "Overview",
      }),
    ).toEqual({ scene: "business", theme: "light" });
  });

  it("falls back to display names only for unknown IDs", () => {
    expect(
      resolveCanvasScene({
        workingCopyId: "wc-custom",
        projectId: "project-custom-1",
        canvasId: "canvas-custom-1",
        projectName: "Acme Admin",
        canvasName: "Reports",
      }),
    ).toEqual({ scene: "business", theme: "light" });
  });
});
