import { z } from "zod";
import { canvasNameEditSchema } from "../contracts/canvas-name.js";
import { artboardApprovalItemSchema } from "../contracts/artboard-approval.js";
import { artboardSchema } from "../contracts/project.js";
import { artboardBorderRadiusSchema, artboardPositionSchema } from "../contracts/artboard-appearance.js";
import { artboardTransitionsPatchSchema } from "../contracts/screen-transition.js";
import { threadSchema } from "./models.js";
import { artboardEditSchema } from "./projectArtboardEdits.js";

export const artboardAppearanceUpdateSchema = z.object({
  artboardId: z.string(),
  borderRadius: artboardBorderRadiusSchema.optional(),
  position: artboardPositionSchema.optional(),
  artboard: artboardSchema.optional(),
});
export type ArtboardAppearanceUpdate = z.infer<typeof artboardAppearanceUpdateSchema>;

export const projectChangedEventSchema = z.object({
  type: z.literal("project-changed"),
  workingCopyId: z.string(),
  contentRevision: z.string(),
  changedPaths: z.array(z.string()),
  verifiedPreviousRevision: z.string().optional(),
  approvalUpdates: z.array(artboardApprovalItemSchema).optional(),
  reviewSequence: z.number().int().nonnegative().optional(),
  transitionUpdates: z.array(artboardTransitionsPatchSchema).optional(),
  appearanceUpdates: z.array(artboardAppearanceUpdateSchema).optional(),
  appearanceOperationId: z.string().optional(),
  artboardEdit: artboardEditSchema.optional(),
  previousRevision: z.string().optional(),
  canvasNameEdit: canvasNameEditSchema.optional(),
  projectMetadata: z.object({ name: z.string(), description: z.string().nullable() }).optional(),
});
export const externalProjectUpdatedSchema = z.object({
  type: z.literal("project-updated"), workingCopyId: z.string(), workflowOnly: z.boolean().optional(),
});
export const reviewChangedEventSchema = z.object({
  type: z.literal("review_changed"),
  workingCopyId: z.string(),
  threadId: z.string().optional(),
  thread: threadSchema.optional(),
  artboardId: z.string().optional(),
  action: z.enum(["created", "replied", "status", "updated", "deleted"]),
});
