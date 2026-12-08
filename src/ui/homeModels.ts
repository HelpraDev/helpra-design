import { z } from "zod";
import { diagnosticSchema, relativePathSchema } from "../contracts/common.js";
import { designSystemRefSchema, manifestSchema } from "../contracts/project.js";
import { projectComponentDirsSchema, sharedPackageDirectorySchema, sharedPackageSourceSchema } from "../contracts/project-component-dirs.js";
import { publicationMetadataSchema } from "../contracts/publication.schemas.js";
import { listRecentsOutputSchema, recentItemSchema, touchRecentOutputSchema, type RecentItem } from "../contracts/recents.js";
import { uiStateSchema } from "../contracts/ui-session.js";
import { workflowVersionSchema } from "../contracts/workflow.js";
import { projectCapabilitiesSchema } from "../contracts/external-editor-events.js";

export { listRecentsOutputSchema, recentItemSchema, touchRecentOutputSchema, type RecentItem };

export const publicationField = import.meta.env.HELPRA_PUBLIC_SANDBOX === "true"
  ? z.never().optional()
  : publicationMetadataSchema.optional();

export const projectCanvasSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  pageCount: z.number().int().min(0),
  artboardCount: z.number().int().min(0),
  pendingApprovalCount: z.number().int().min(0),
});
export type ProjectCanvasSummary = z.infer<typeof projectCanvasSummarySchema>;

export const workingCopySchema = z.object({
  workingCopyId: z.string(),
  projectId: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  designSystemRef: designSystemRefSchema.optional(),
  componentDirs: projectComponentDirsSchema.optional(),
  sharedPackageDirs: z.array(sharedPackageDirectorySchema).optional(),
  availableSharedPackages: z.array(sharedPackageSourceSchema).optional(),
  memberCount: z.number().int().nonnegative().optional(),
  pendingApprovalCount: z.number().int().min(0).optional(),
  canvases: z.array(projectCanvasSummarySchema).optional(),
  lastOpenedAt: z.string(),
  updatedAt: z.iso.datetime().optional(),
  projectFolder: relativePathSchema.optional(),
  publication: publicationField,
  uiState: uiStateSchema.optional(),
  capabilities: projectCapabilitiesSchema.optional(),
});
export const registrySchema = z.object({
  projects: z.array(workingCopySchema),
});
export type WorkingCopy = z.infer<typeof workingCopySchema>;

export const designSystemCatalogItemSchema = z.object({
  systemId: z.string(),
  name: z.string(),
  rootPath: z.string().optional(),
  gitRoot: z.string().optional(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  gitCommit: z.string().optional(),
  lastOpenedAt: z.string(),
  available: z.boolean(),
  canArchive: z.boolean().optional(),
  error: z.string().optional(),
  connectedProjects: z.array(
    z.object({
      workingCopyId: z.string(),
      projectId: z.string(),
      name: z.string(),
    }),
  ),
});
export const designSystemsListSchema = z.object({
  systems: z.array(designSystemCatalogItemSchema),
});
export type DesignSystemCatalogItem = z.infer<typeof designSystemCatalogItemSchema>;

export const projectSchema = z.object({
  projectId: z.string(),
  workingCopyId: z.string(),
  manifest: manifestSchema,
  contentRevision: z.string(),
  visibilityVersion: workflowVersionSchema.optional(),
  gitCommit: z.string().optional(),
  diagnostics: z.array(diagnosticSchema).default([]),
  publication: publicationField,
  capabilities: projectCapabilitiesSchema.optional(),
});
export type OpenProject = z.infer<typeof projectSchema>;

export const mutationSchema = z.object({ contentRevision: z.string() });
export const summaryContextSchema = z.object({ contentRevision: z.string() });
export const projectComponentDirsResultSchema = z.object({
  contentRevision: z.string().optional(),
  componentDirs: projectComponentDirsSchema,
  projectComponentDirs: z.array(z.union([sharedPackageDirectorySchema, z.object({ kind: z.literal('project_relative') })])).optional(),
  defaultWriteTarget: z.string().optional(),
});
export const jsonSchema = z.json();
