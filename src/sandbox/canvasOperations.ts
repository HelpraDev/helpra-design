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
    const index = state.topology.pages.find(({ value }) => value.id === board.pageId)?.value.artboardPaths.length ?? 0;
    const order = Math.max(-1, ...state.topology.artboards.map(({ value }) => value.order)) + 1;
    return state.commit({ artboardId: board.id, pageId: board.pageId, path: boardPath(board.id), index,
      artboard: { ...board, order } });
  }

  return {
    design_render(raw: unknown): RenderRecord {
      const request = renderRequestSchema.parse(raw);
      const board = state.board(request.artboardId);
      const contentRevision = request.contentRevision ?? state.contentRevision;
      const record: RenderRecord = {
        ...state.scope, ...defaultArtboardScene(board), contentRevision,
        artboardId: board.id, renderId: "render-" + crypto.randomUUID(),
        channelId: crypto.randomUUID(), rendererVersion: "sandbox",
        ...(sandboxArtboardView(board) === "empty" ? { emptySketch: true as const } : {}),
        dependencyDigest: contentRevision, status: "ready", diagnostics: [], createdAt: new Date().toISOString(),
      };
      return { ...record, previewUrl: sandboxPreviewUrl(location.href, board, record) };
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
        state.assertPage(input.pageId);
        const viewport = input.viewport ?? artboardPresets[input.preset ?? "desktop"];
        return append({
          schemaVersion: 1, id, pageId: input.pageId, name: input.name, viewport,
          position: placeArtboard(state.topology.artboards.map(({ value }) => value), viewport, input.placement),
          theme: input.theme ?? "light", borderRadius: input.borderRadius, background: input.background,
          entrypoint: { kind: "html", path: "src/screens/" + id + ".html" }, scenario: { id: "default" },
        });
      });
    },
    async design_duplicate_artboard(raw: unknown) {
      const input = duplicateArtboardInputSchema.parse(raw);
      const id = await generatedArtboardId(input.workingCopyId, input.operationId);
      return once(input, () => {
        const source = state.board(input.sourceArtboardId);
        const targetPageId = input.targetPageId ?? source.pageId;
        state.assertPage(targetPageId);
        if (input.targetCanvasId && input.targetCanvasId !== canvasId) return missingSandboxItem();
        const siblings = state.topology.artboards.map(({ value }) => value);
        const placement = input.placement ?? {
          mode: "relative", relativeToArtboardId: source.id, position: "right", align: "start", avoidOverlap: true,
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
        state.deleted.set(input.operationId, patch);
        return state.commit({ ...patch, artboard: null });
      });
    },
    design_restore_artboard(raw: unknown) {
      const input = restoreArtboardInputSchema.parse(raw);
      return once(input, () => {
        const patch = state.deleted.get(input.deletionOperationId) ?? missingSandboxItem();
        state.deleted.delete(input.deletionOperationId);
        return state.commit(patch);
      });
    },
    design_set_artboard_appearance(raw: unknown) {
      const input = setArtboardAppearanceInputSchema.parse(raw);
      state.checkRevision(input.expectedRevision);
      const board = state.board(input.artboardId);
      const artboard = updateArtboardProperties(board, input, state.topology.artboards.map(({ value }) => value), "human");
      return { ...state.commit({ ...state.boardPatch(board), artboard }), artboard };
    },
    design_mutate_annotation(raw: unknown) {
      const input = annotationMutationInputSchema.parse(raw);
      return once(input, () => {
        const entry = state.topology.pages.find(({ value }) => value.id === input.pageId) ?? missingSandboxItem();
        const existing = entry.value.annotations ?? [];
        const id = input.kind === "create" ? "annotation-" + crypto.randomUUID() : input.id;
        const annotations = input.kind === "create" ? [...existing, { id, ...input.value }]
          : input.kind === "delete" ? existing.filter(note => note.id !== id)
          : existing.map(note => note.id === id ? { ...note, ...input.value } : note);
        state.topology = { ...state.topology, pages: [{ ...entry, value: { ...entry.value, annotations } }] };
        state.sourceSequence++;
        return { contentRevision: state.contentRevision, pageId: input.pageId, annotationId: id };
      });
    },
    design_inspect(raw: unknown) {
      const { artboardId } = z.object({ artboardId: z.string() }).parse(raw);
      state.board(artboardId);
      return { mappingStatus: "missing", componentMapping: "unknown", warnings: [] };
    },
  };
}
