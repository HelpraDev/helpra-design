import { afterEach, expect, test, vi } from "vitest";
import { DesignClient } from "../../src/ui/api.js";
import { handleWorkbenchKey } from "../../src/ui/useWorkbenchKeyboard.js";

function keyboard(overrides: Partial<Parameters<typeof handleWorkbenchKey>[0]> = {}) {
  return Object.assign(new Event("keydown", { cancelable: true }), {
    key: "z", code: "KeyZ", ctrlKey: true, altKey: false, metaKey: false, shiftKey: false,
    repeat: false, isComposing: false, keyCode: 0,
  }, overrides);
}

function workbench(): Parameters<typeof handleWorkbenchKey>[1] {
  return {
    visible: true, fullscreen: false, playMode: false, client: new DesignClient("", "https://example.com"),
    editor: {
      mode: "inspect", sidebarOpen: false, panMode: false, regionMode: false, threadId: "", target: null,
      node: null, artboard: undefined, scene: { canvasId: "", frames: [], groups: [], bounds: null }, selectedPageId: "",
      setSidebarOpen: vi.fn(), setInspectorOpen: vi.fn(), setPanMode: vi.fn(), setRegionMode: vi.fn(),
      setMode: vi.fn(), closeComment: vi.fn(),
    },
    annotations: { editing: false, cancel: vi.fn(), readOnly: false, busy: false },
    approvals: { open: false, close: vi.fn() },
    commands: {
      replay: vi.fn(() => true), canDelete: false, remove: vi.fn(),
      group: { canDelete: false, canClone: false, remove: vi.fn() },
    },
    placement: {
      ghost: null, cancelGhost: vi.fn(), copyGroup: vi.fn(), startCloneGroup: vi.fn(), copyArtboard: vi.fn(),
      canDuplicate: false, hasClipboard: () => false, pasteArtboard: vi.fn(async () => false), duplicateNearby: vi.fn(),
      canCreate: false, startCreateArtboard: vi.fn(),
    },
    drawing: {
      pencilMode: false, pencilComposerOpen: false, drawingCount: 0, drawingRedoCount: 0, drawingGestureActive: false,
      drawingText: { label: undefined, select: vi.fn(), remove: vi.fn() },
      dispatchDrawing: vi.fn(), closeDrawingComposer: vi.fn(), exitPencilMode: vi.fn(), confirmDrawing: vi.fn(),
      selectDrawingTool: vi.fn(), toggleDrawingEraser: vi.fn(), changeDrawingColor: vi.fn(),
    },
    selection: { selectingArtboards: false, groupFrames: [], artboardSelection: { replace: vi.fn() }, clearCanvasSelection: vi.fn() },
    workbenchRoot: { current: null }, dismissComment: vi.fn(), clearDetachedCommentTarget: vi.fn(),
    changeMode: vi.fn(), exitCommentMode: vi.fn(),
    toggleCommentPlacement: vi.fn(), toggleMoveTool: vi.fn(), setAnnotationTool: vi.fn(), fitAll: vi.fn(), setCamera: vi.fn(),
  };
}

function installDocument(querySelector = vi.fn((): object | null => null)) {
  vi.stubGlobal("HTMLElement", class {});
  vi.stubGlobal("Element", class {});
  vi.stubGlobal("document", { querySelector });
}

afterEach(() => vi.unstubAllGlobals());

test("document shortcuts give pencil history precedence over canvas history", () => {
  installDocument();
  const options = workbench();
  const undo = keyboard();
  handleWorkbenchKey(undo, options);
  expect(options.commands.replay).toHaveBeenCalledExactlyOnceWith("undo");
  expect(undo.defaultPrevented).toBe(true);

  options.drawing.pencilMode = true;
  const redo = keyboard({ key: "н", code: "KeyY" });
  handleWorkbenchKey(redo, options);
  expect(options.drawing.dispatchDrawing).toHaveBeenCalledExactlyOnceWith({ type: "redo" });
  expect(options.commands.replay).toHaveBeenCalledTimes(1);
  expect(redo.defaultPrevented).toBe(true);
});

test("a modal or fullscreen preview keeps canvas history from consuming the keyboard", () => {
  const query = vi.fn(() => ({}));
  installDocument(query);
  const options = workbench();
  const undo = keyboard();
  handleWorkbenchKey(undo, options);
  expect(query).toHaveBeenCalledWith("dialog[open], [data-modal-id]");
  expect(undo.defaultPrevented).toBe(false);
  expect(options.commands.replay).not.toHaveBeenCalled();

  options.fullscreen = true;
  query.mockClear();
  handleWorkbenchKey(keyboard(), options);
  expect(query).not.toHaveBeenCalled();
  expect(options.commands.replay).not.toHaveBeenCalled();
});

function escape(overrides: Partial<Parameters<typeof handleWorkbenchKey>[0]> = {}) {
  return keyboard({ key: "Escape", code: "Escape", ctrlKey: false, ...overrides });
}

test("Escape exits placement before dismissing independent panels or clearing the canvas", () => {
  installDocument();
  const options = workbench();
  options.editor.mode = "comment";
  options.editor.sidebarOpen = true;
  options.approvals.open = true;
  const key = escape({ code: "" });
  handleWorkbenchKey(key, options);
  expect(options.exitCommentMode).toHaveBeenCalledExactlyOnceWith();
  expect(options.selection.clearCanvasSelection).not.toHaveBeenCalled();
  expect(options.editor.setSidebarOpen).not.toHaveBeenCalled();
  expect(options.approvals.close).not.toHaveBeenCalled();
  expect(key.defaultPrevented).toBe(true);
});

test("Escape closes the discussion and the next press exits placement", () => {
  installDocument();
  const options = workbench();
  options.editor.mode = "comment";
  options.editor.threadId = "discussion";
  handleWorkbenchKey(escape(), options);
  expect(options.dismissComment).toHaveBeenCalledExactlyOnceWith();
  expect(options.exitCommentMode).not.toHaveBeenCalled();
  options.editor.threadId = "";
  handleWorkbenchKey(escape({ repeat: true }), options);
  expect(options.exitCommentMode).not.toHaveBeenCalled();
  handleWorkbenchKey(escape(), options);
  expect(options.exitCommentMode).toHaveBeenCalledExactlyOnceWith();
});

test("a consumed Escape, IME composition or open modal takes precedence over comment placement", () => {
  const options = workbench();
  options.editor.mode = "comment";
  installDocument();
  const consumed = escape();
  consumed.preventDefault();
  handleWorkbenchKey(consumed, options);
  handleWorkbenchKey(escape({ isComposing: true }), options);
  handleWorkbenchKey(escape({ keyCode: 229 }), options);
  installDocument(vi.fn(() => ({})));
  handleWorkbenchKey(escape(), options);
  expect(options.exitCommentMode).not.toHaveBeenCalled();
});
