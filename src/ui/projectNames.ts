import { z } from "zod";
import { canvasNameEditSchema, type CanvasNameEdit } from "../contracts/canvas-name.js";
import type { DesignClient } from "./api.js";

type NameChange = { name: string; expectedRevision: string } & (
  { kind: "project" } | { kind: "canvas"; canvasId: string }
);
export type NameEdit = { workingCopyId: string } & (
  { kind: "canvas" } & CanvasNameEdit |
  { kind: "project"; name: string; description?: string | null; previousRevision?: string; contentRevision: string }
);

const projectNameReceipt = z.object({ previousRevision: z.string(), contentRevision: z.string() });

export async function saveName(client: DesignClient, workingCopyId: string, change: NameChange): Promise<NameEdit> {
  const { name, expectedRevision } = change;
  const scope = { workingCopyId, expectedRevision, name };
  if (change.kind === "canvas") {
    const receipt = await client.operation("design_rename_canvas", { ...scope, canvasId: change.canvasId }, canvasNameEditSchema);
    return { kind: "canvas", workingCopyId, ...receipt };
  }
  const receipt = await client.operation("design_update_project", scope, projectNameReceipt);
  return { kind: "project", workingCopyId, name, ...receipt };
}
