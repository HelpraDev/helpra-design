import { browserUuid } from '../shared/browser-uuid.js';
import { z } from "zod";
import { annotationMutationInputSchema } from "../contracts/annotations.js";
import { setArtboardAppearanceInputSchema } from "../contracts/artboard-appearance.js";
import { setArtboardApprovalInputSchema } from "../contracts/artboard-approval.js";
import { artboardPresets, createArtboardInputSchema, deleteArtboardInputSchema, duplicateArtboardInputSchema, restoreArtboardInputSchema } from "../contracts/artboard-topology.js";
import type { Artboard } from "../contracts/project.js";
import { placeArtboard } from "../project/artboard-placement.js";
import { updateArtboardProperties } from "../project/artboard-properties.js";
import { defaultArtboardScene, renderRequestSchema, type RenderRecord } from "../contracts/render.js";
import { ApiError } from "../ui/ApiError.js";
import { buildOptimisticApprovalItem, deriveApprovalSections, patchTopologyApprovals } from "../ui/approvals/approvalUtils.js";
import { generatedArtboardId } from "../ui/artboardId.js";
import { boardPath, canvasId } from "./project.js";
import { sandboxArtboardView, sandboxPreviewUrl } from "./previewLocation.js";
import { missingSandboxItem, type SandboxState } from "./SandboxState.js";
import { applyArtboardBatch, batchTopologyInputSchema } from "./artboardBatch.js";
import { patchArtboard } from "../ui/projectArtboardEdits.js";
import { currentLanguage } from "../ui/workbenchI18n.js";

export function canvasOperations(state: SandboxState) {
  type MutationInput = { operationId: string; expectedRevision: string };
  function once(input: MutationInput, run: () => unknown): unknown {
    const encoded = JSON.stringify(input);
    const prior = state.editReceipts.get(input.operationId);
    if (prior) {
      if (prior.input !== encoded) throw new ApiError("operation_conflict", "This operation ID is already in use.");
      return prior.result;
    }
    state.checkRevision(input.expectedRevision);
    const result = run();
    state.editReceipts.set(input.operationId, { input: encoded, result });
    return result;
  }

  function append(board: Omit<Artboard, "order">) {
    const index = state.page(board.pageId).value.artboardPaths.length;
    const order = Math.max(-1, ...state.boardsOnPage(board.pageId).map(board => board.order)) + 1;
    return state.commit({ artboardId: board.id, pageId: board.pageId, path: boardPath(board.id, board.pageId), index,
      artboard: { ...board, order } });
  }

  return {
    design_render(raw: unknown): RenderRecord {
      const request = renderRequestSchema.parse(raw);
      const board = state.board(request.artboardId);
      const contentRevision = request.contentRevision ?? state.contentRevision;
      const record: RenderRecord = {
        ...state.scope, ...defaultArtboardScene(board), contentRevision,
        artboardId: board.id, renderId: "render-" + browserUuid(),
        channelId: browserUuid(), rendererVersion: "sandbox",
        ...(sandboxArtboardView(board) === "empty" ? { emptySketch: true as const } : {}),
        dependencyDigest: contentRevision, status: "ready", diagnostics: [], createdAt: new Date().toISOString(),
      };
      return { ...record, previewUrl: sandboxPreviewUrl(location.href, board, record, currentLanguage()) };
    },
    design_set_artboard_approval(raw: unknown) {
      const input = setArtboardApprovalInputSchema.parse(raw);
      state.checkRevision(input.expectedRevision);
      const ids = input.artboardIds ?? (input.artboardId ? [input.artboardId] : []);
      const updated = ids.map(id =>
        buildOptimisticApprovalItem(state.topology, id, input.status, input.note ?? undefined) ?? missingSandboxItem(),
      );
      state.topology = patchTopologyApprovals(state.topology, updated);
      return {
        workingCopyId: state.scope.workingCopyId,
        previousRevision: state.contentRevision, contentRevision: state.contentRevision,
        reviewSequence: ++state.reviewSequence,
        updated, counts: deriveApprovalSections(state.topology).counts,
      };
    },
    async design_create_artboard(raw: unknown) {
      const input = createArtboardInputSchema.parse(raw);
      const id = await generatedArtboardId(input.workingCopyId, input.operationId);
      return once(input, () => {
        state.page(input.pageId);
        const viewport = input.viewport ?? artboardPresets[input.preset ?? "desktop"];
        return append({
          schemaVersion: 1, id, pageId: input.pageId, name: input.name, viewport,
          position: placeArtboard(state.boardsOnPage(input.pageId), viewport, input.placement),
          theme: input.theme ?? "light", borderRadius: input.borderRadius, background: input.background,
          entrypoint: { kind: "html", path: "src/screens/" + id + ".html" }, scenario: { id: "default" },
        });
      });
    },
    async design_duplicate_artboard(raw: unknown) {
      const input = duplicateArtboardInputSchema.parse(raw);
      const id = await generatedArtboardId(input.workingCopyId, input.operationId, input.sourceArtboardId);
      return once(input, () => {
        const source = state.board(input.sourceArtboardId);
        const targetPageId = input.targetPageId ?? source.pageId;
        state.page(targetPageId);
        if (input.targetCanvasId && input.targetCanvasId !== canvasId) return missingSandboxItem();
        const siblings = state.boardsOnPage(targetPageId);
        const samePage = targetPageId === source.pageId;
        const placement = input.placement ?? {
          mode: "relative", align: "start", avoidOverlap: true,
          ...(samePage ? { relativeToArtboardId: source.id, position: "right" } : { position: "row_end" }),
        };
        const empty = input.cloneContent === "empty_shell";
        return append({
          ...source, id, pageId: targetPageId, name: input.name ?? source.name + " copy",
          approval: undefined, reference: undefined,
          theme: input.theme ?? source.theme,
          position: input.position ?? placeArtboard(siblings, source.viewport, placement),
          entrypoint: empty ? { kind: "html", path: "src/screens/" + id + ".html" } : source.entrypoint,
          scenario: input.scenario ?? (empty ? { id: "default" } : source.scenario),
        });
      });
    },
    design_delete_artboard(raw: unknown) {
      const input = deleteArtboardInputSchema.parse(raw);
      return once(input, () => {
        const patch = state.boardPatch(state.board(input.artboardId));
        state.deleted.set(input.operationId, [patch]);
        return state.commit({ ...patch, artboard: null });
      });
    },
    design_restore_artboard(raw: unknown) {
      const input = restoreArtboardInputSchema.parse(raw);
      return once(input, () => {
        const patches = state.deleted.get(input.deletionOperationId) ?? missingSandboxItem();
        const patch = patches[0];
        if (!patch || (input.group ? patches.length < 2 : patches.length !== 1)) return missingSandboxItem();
        for (const item of patches) {
          state.page(item.pageId);
          if (state.topology.artboards.some(({ value }) => value.id === item.artboardId)) return missingSandboxItem();
        }
        state.deleted.delete(input.deletionOperationId);
        if (!input.group) return state.commit(patch);
        return state.commitTopology(patches.toSorted((a, b) => a.index - b.index).reduce(patchArtboard, state.topology));
      });
    },
    design_batch_topology(raw: unknown) {
      const input = batchTopologyInputSchema.parse(raw);
      return once(input, () => applyArtboardBatch(state, input));
    },
    design_set_artboard_appearance(raw: unknown) {
      const input = setArtboardAppearanceInputSchema.parse(raw);
      state.checkRevision(input.expectedRevision);
      const board = state.board(input.artboardId);
      const artboard = updateArtboardProperties(board, input, state.boardsOnPage(board.pageId), "human");
      return { ...state.commit({ ...state.boardPatch(board), artboard }), artboard };
    },
    design_mutate_annotation(raw: unknown) {
      const input = annotationMutationInputSchema.parse(raw);
      return once(input, () => {
        const entry = state.page(input.pageId);
        const existing = entry.value.annotations ?? [];
        const id = input.kind === "create" ? "annotation-" + browserUuid() : input.id;
        const annotations = input.kind === "create" ? [...existing, { id, ...input.value }]
          : input.kind === "delete" ? existing.filter(note => note.id !== id)
          : existing.map(note => note.id === id ? { ...note, ...input.value } : note);
        const pages = state.topology.pages.map(page => page === entry ? { ...entry, value: { ...entry.value, annotations } } : page);
        return { ...state.commitTopology({ ...state.topology, pages }), pageId: input.pageId, annotationId: id };
      });
    },
    design_inspect(raw: unknown) {
      const { artboardId } = z.object({ artboardId: z.string() }).parse(raw);
      state.board(artboardId);
      return { mappingStatus: "missing", componentMapping: "unknown", warnings: [] };
    },
  };
}
