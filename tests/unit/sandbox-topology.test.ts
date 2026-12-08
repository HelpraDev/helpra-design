import { expect, test, vi } from "vitest";
import { sandboxAdminPageId } from "../../src/sandbox/admin/screens.js";
import { canvasOperations } from "../../src/sandbox/canvasOperations.js";
import { initialTopology, pageId, workingCopyId } from "../../src/sandbox/project.js";
import { SandboxState, sandboxRevision } from "../../src/sandbox/SandboxState.js";

test("upgrades a stored tour, preserves its edits, and keeps the two pages after annotating", () => {
  const initial = initialTopology();
  const oldPages = initial.pages.filter(page => page.value.id === pageId);
  let stored = JSON.stringify({ topology: {
    canvases: initial.canvases.map(canvas => ({ ...canvas, value: { ...canvas.value, pagePaths: oldPages.map(page => page.path) } })),
    pages: oldPages,
    artboards: initial.artboards.filter(board => board.value.pageId === pageId).map(board => ({
      ...board, value: { ...board.value, name: board.value.id === "landing" ? "Edited landing" : board.value.name },
    })),
  }, sourceSequence: 3 });
  vi.stubGlobal("sessionStorage", {
    getItem: () => stored,
    setItem: (_key: string, value: string) => { stored = value; },
  });
  try {
    const upgraded = new SandboxState();
    expect(upgraded.contentRevision).toBe(sandboxRevision(4));
    expect(upgraded.board("landing").name).toBe("Edited landing");
    expect(upgraded.page(sandboxAdminPageId).value.artboardPaths).toHaveLength(14);
    expect(upgraded.page(pageId).value.artboardPaths).toHaveLength(4);
    canvasOperations(upgraded).design_mutate_annotation({
      kind: "create", operationId: "add-admin-label", workingCopyId,
      pageId: sandboxAdminPageId, expectedRevision: upgraded.contentRevision,
      value: { kind: "text", position: { x: 1, y: 1 }, width: 100, text: "Sample", fontSize: 18, weight: 500, italic: false, textColor: "#abcdef" },
    });
    const reloaded = new SandboxState();
    expect(reloaded.contentRevision).toBe(sandboxRevision(5));
    expect(reloaded.board("landing").name).toBe("Edited landing");
    expect(reloaded.page(sandboxAdminPageId).value.annotations?.[0]?.text).toBe("Sample");
    expect(reloaded.page(pageId).value.annotations).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
