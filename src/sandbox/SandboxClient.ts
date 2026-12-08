import { z } from "zod";
import { listRecentsInputSchema, touchRecentInputSchema, type RecentItem } from "../contracts/recents.js";
import { uiStateSchema } from "../contracts/ui-session.js";
import { ApiError } from "../ui/ApiError.js";
import type { DesignClient, ClientOperationName } from "../ui/api.js";
import { readUiTheme } from "../ui/uiTheme.js";
import { canvasOperations } from "./canvasOperations.js";
import { commentOperations } from "./commentOperations.js";
import { canvasId, canvasName, manifest, sandboxSystem, startedAt, systemId, workingCopy, workingCopyId } from "./project.js";
import { sandboxArtboardView } from "./previewLocation.js";
import { SandboxPngExports } from "./pngExports.js";
import { missingSandboxItem, SandboxState } from "./SandboxState.js";
import { browseSystem, sandboxResource, systemOverview } from "./system.js";

const workingCopyTarget = z.object({ workingCopyId: z.literal(workingCopyId) });

export class SandboxClient implements DesignClient {
  readonly origin = location.origin;
  readonly identity = null;
  readonly host = undefined;
  private readonly state = new SandboxState(readUiTheme());
  private readonly pngExports = new SandboxPngExports(this.state);
  private uiState?: z.infer<typeof uiStateSchema>;
  private readonly recentOpenedAt = { canvas: startedAt, design_system: startedAt };
  private recentPage?: { id: string; name?: string };

  get copy() { return { ...workingCopy(this.state.topology), uiState: this.uiState }; }

  private recents(): RecentItem[] {
    const copy = this.copy;
    const items: RecentItem[] = [
      { kind: "canvas", canvasId, workingCopyId, projectId: copy.projectId,
        projectName: manifest.name, canvasName, pageCount: this.state.topology.pages.length,
        artboardCount: this.state.topology.artboards.length, designSystemId: systemId, openedAt: this.recentOpenedAt.canvas,
        pageId: this.recentPage?.id, pageName: this.recentPage?.name },
      { kind: "design_system", systemId, name: manifest.name, openedAt: this.recentOpenedAt.design_system },
    ];
    return items.sort((a, b) => b.openedAt.localeCompare(a.openedAt));
  }

  private readonly operations: Partial<Record<ClientOperationName, (input: unknown, signal?: AbortSignal) => unknown>> = {
    ...canvasOperations(this.state),
    ...commentOperations(this.state),
    design_export: (raw, signal) => this.pngExports.prepare(raw, signal),
    design_list_projects: () => ({ projects: [this.copy] }),
    design_list_design_systems: () => ({ systems: [sandboxSystem] }),
    design_browse_design_system: browseSystem,
    design_list_recents: raw => {
      const { limit, workingCopyId } = listRecentsInputSchema.parse(raw);
      return { items: this.recents().filter(item => !workingCopyId || item.kind === "canvas" && item.workingCopyId === workingCopyId).slice(0, limit) };
    },
    design_touch_recent: raw => {
      const input = touchRecentInputSchema.parse(raw);
      const match = input.kind === "canvas" ? input.canvasId === canvasId && input.workingCopyId === workingCopyId : input.systemId === systemId;
      if (!match) return missingSandboxItem();
      if (input.kind === "canvas") {
        const page = this.state.topology.pages.find(row => row.value.id === input.pageId)?.value;
        this.recentPage = page ? { id: page.id, name: page.name } : input.pageId === "*" ? { id: "*" } : undefined;
      }
      this.recentOpenedAt[input.kind] = new Date().toISOString();
      return { item: this.recents().find(item => item.kind === input.kind) };
    },
    design_get_context: raw => {
      const { detail } = workingCopyTarget.extend({ detail: z.enum(["summary", "topology"]) }).parse(raw);
      const base = { ...this.state.scope, manifest, reviewSequence: this.state.reviewSequence };
      if (detail !== "topology") return base;
      const sketchArtboards = this.state.topology.artboards.filter(({ value }) => sandboxArtboardView(value) === "empty")
        .map(({ value }) => ({ artboardId: value.id, isEmptySketch: true }));
      return { ...base, topology: this.state.topology, sketchArtboards };
    },
    design_save_ui_state: raw => {
      const request = uiStateSchema.extend(workingCopyTarget.shape).parse(raw);
      const { camera, pageId, selectedIds } = request;
      this.uiState = { camera, pageId, selectedIds };
      return this.copy;
    },
  };

  can(name: ClientOperationName): boolean {
    return Object.hasOwn(this.operations, name);
  }

  async operation<T>(name: ClientOperationName, input: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const handler = this.can(name) ? this.operations[name] : undefined;
    if (!handler) return this.unsupported();
    if (typeof input === "object" && input !== null && "workingCopyId" in input) workingCopyTarget.parse(input);
    const result = await handler(input, signal);
    signal?.throwIfAborted();
    return schema.parse(result);
  }

  async requestJson<T>(path: string, init: { method: "GET" | "POST" | "DELETE"; signal?: AbortSignal }, schema: z.ZodType<T>): Promise<T> {
    init.signal?.throwIfAborted();
    if (init.method !== "GET" || path !== "/api/design-systems/" + systemId + "/docs") return missingSandboxItem();
    return schema.parse(await systemOverview());
  }

  async resource(path: string, signal?: AbortSignal): Promise<Blob> {
    signal?.throwIfAborted();
    return sandboxResource(path);
  }

  watch(_workingCopyId: string | undefined, _receive: (event: unknown) => void, status: (open: boolean) => void): () => void {
    // This document is the only writer and already receives every mutation receipt.
    status(true);
    return () => undefined;
  }

  async identify(): Promise<never> { return this.unsupported(); }
  async download(id: string, name: string): Promise<void> { this.pngExports.download(id, name); }
  sourceExportUrl(): never { return this.unsupported(); }

  private unsupported(): never {
    throw new ApiError("operation_forbidden", "This action is unavailable in the sandbox.");
  }
}
